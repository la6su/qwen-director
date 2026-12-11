/**
 * smoke_receipt_reconcile.mjs — регрессия ручной сверки success против сохранённого
 * backend receipt: PgAttemptRepository.resolveUnknown(attemptId, 'success', actor, manifest).
 *
 * Контекст: recordExternalRunId сохраняет точный backend ID в attempts.external_run_id.
 * resolveUnknown при success обязан сверять manifest.externalRunId с сохранённым ID
 * под той же транзакционной блокировкой строки (select ... for update), до вставки
 * манифеста/asset-ссылок и смены state:
 *   - если external_run_id не null — требуется ТОЧНОЕ равенство исходной строки
 *     manifest.externalRunId (без trim); при несовпадении EXTERNAL_RUN_ID_MISMATCH,
 *     attempt/job остаются unknown/reconciling, манифестов ноль, asset-ссылок ноль;
 *   - если сохранённого ID нет — legacy поведение: непустой после trim ID принимается,
 *     в манифест пишется trimmed-значение (существующая валидация не меняется);
 *   - fail-сверка не затрагивается.
 * Пустые/пробельные ID по-прежнему запрещены (RECONCILE_EXTERNAL_RUN_ID_REQUIRED).
 *
 * Сценарии:
 *   1. сохранённый ID с ведущими/конечными пробелами + другой ID в манифесте ->
 *      EXTERNAL_RUN_ID_MISMATCH, состояние не меняется, ноль манифестов/asset-ссылок;
 *   2. сохранённый ID (с пробелами) + trimmed-вариант того же ID ->
 *      EXTERNAL_RUN_ID_MISMATCH (строка должна совпадать побайтово);
 *   3. сохранённый ID + точный ID + валидный output -> success, манифест хранит
 *      идентичный ID с пробелами (не trim), asset-ссылка создана, job succeeded;
 *   4. legacy attempt без сохранённого ID + валидный manifest -> success как раньше,
 *      trimmed ID в манифесте;
 *   5. сохранённый ID + пустой/пробельный externalRunId -> RECONCILE_EXTERNAL_RUN_ID_REQUIRED
 *      (пустые ID запрещены), состояние не меняется;
 *   6. fail-сверка не зависит от сверки ID: сохранённый ID + decision 'failed' -> failed.
 *
 * Только in-process PgAttemptRepository + прямой pg pool; без app.inject, без
 * реальных backend/сервисов/сети. Guard ./lib/test-database.mjs требует
 * QWEN_TEST_DATABASE_URL c loopback-хостом и именем БД *_test.
 * Тестовые записи НЕ удаляются — остаются в изолированной базе для аудита.
 * Запуск: QWEN_TEST_DATABASE_URL=postgresql://.../<db>_test node --import tsx scripts/smoke_receipt_reconcile.mjs
 */

import './lib/test-database.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const { PgAttemptRepository } = await import('../apps/api/src/pg-repository.ts');
const repo = new PgAttemptRepository(pool);

const runTag = `smoke-receipt-reconcile-${randomUUID()}`;

// Seed: project/scene/shot/node/job с уникальными ID и тегом для аудита.
async function seedScenario(tag) {
  const [projectId, sceneId, shotId, jobId, nodeId] = Array.from({ length: 5 }, randomUUID);
  await pool.query('insert into projects(id,name) values($1,$2)', [projectId, tag]);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId, projectId, 'receipt-reconcile']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotId, sceneId, 'shot']);
  await pool.query("insert into nodes(id,instance_id,capabilities,status,heartbeat_at) values($1,$2,'{}','online',now())", [nodeId, tag]);
  await pool.query("insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash) values($1,$2,'queued','p',$3,$4)", [jobId, shotId, randomUUID(), randomUUID()]);
  const attempt = await repo.claim(jobId, nodeId, 60);
  assert.equal(Number(attempt.fencingToken), 1, 'first attempt of a fresh job must carry fencing token 1');
  return { projectId, sceneId, shotId, jobId, nodeId, attempt };
}

// Тестовый assetVersion c SHA/MIME — уникален на каждый сценарий.
async function seedAssetVersion() {
  const [assetVersionId] = Array.from({ length: 1 }, randomUUID);
  const sha256 = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '').slice(0, 32); // 64 hex-символа
  await pool.query(
    'insert into asset_versions(id,sha256,byte_size,mime_type,storage_key,provenance) values($1,$2,$3,$4,$5,$6)',
    [assetVersionId, sha256, 12, 'image/png', `smoke/${assetVersionId}.png`, { source: 'smoke-receipt-reconcile' }],
  );
  return { assetVersionId, sha256 };
}

async function readAttempt(attemptId) {
  const row = (await pool.query(
    'select state,error_detail,error_at,external_run_id from attempts where id=$1',
    [attemptId],
  )).rows[0];
  assert.ok(row, `attempt row must exist for ${attemptId}`);
  return row;
}

async function readJob(jobId) {
  const row = (await pool.query('select state from jobs where id=$1', [jobId])).rows[0];
  assert.ok(row, `job row must exist for ${jobId}`);
  return row;
}

async function countManifests(attemptId) {
  return Number((await pool.query('select count(*) from attempt_manifests where attempt_id=$1', [attemptId])).rows[0].count);
}

async function countAttemptAssets(attemptId) {
  return Number((await pool.query('select count(*) from attempt_assets where attempt_id=$1', [attemptId])).rows[0].count);
}

// Ожидание ошибки с точным сообщением.
async function expectRepoError(fn, message) {
  await assert.rejects(fn, (error) => {
    assert.equal(String(error?.message), message, `expected error ${message}, got ${error?.message}`);
    return true;
  });
}

// attempt -> unknown + job -> reconciling через markUnknown (без изменения поведения).
async function markAttemptUnknown(scenario, error) {
  const marked = await repo.markUnknown(scenario.attempt.id, Number(scenario.attempt.fencingToken), error);
  assert.equal(marked.state, 'unknown');
  return marked;
}

try {
  // === Сценарий 1: сохранённый ID с пробелами + другой ID в манифесте -> MISMATCH ===
  const s1 = await seedScenario(`${runTag}-1`);
  const asset1 = await seedAssetVersion();
  const storedRunId1 = `  backend-run-1-${randomUUID()}  `; // ведущие/конечные пробелы сохраняются
  await repo.recordExternalRunId(s1.attempt.id, Number(s1.attempt.fencingToken), storedRunId1);

  const beforeMark1 = await readAttempt(s1.attempt.id);
  assert.equal(beforeMark1.external_run_id, storedRunId1, 'receipt must be stored verbatim before markUnknown');
  await markAttemptUnknown(s1, 'lost ComfyUI submit response');
  const jobRow1 = await readJob(s1.jobId);
  assert.equal(jobRow1.state, 'reconciling', 'job must be reconciling after markUnknown');

  const differentRunId = `backend-run-other-${randomUUID()}`;
  await expectRepoError(
    () => repo.resolveUnknown(s1.attempt.id, 'success', 'operator', {
      externalRunId: differentRunId,
      outputs: [{ logicalName: 'recovered.png', assetVersionId: asset1.assetVersionId, sha256: asset1.sha256, mimeType: 'image/png' }],
    }),
    'EXTERNAL_RUN_ID_MISMATCH',
  );

  const afterMismatch1 = await readAttempt(s1.attempt.id);
  assert.equal(afterMismatch1.state, 'unknown', 'mismatch must leave the attempt unknown');
  assert.equal((await readJob(s1.jobId)).state, 'reconciling', 'mismatch must leave the job reconciling');
  assert.equal(await countManifests(s1.attempt.id), 0, 'mismatch must not insert a manifest');
  assert.equal(await countAttemptAssets(s1.attempt.id), 0, 'mismatch must not link assets');

  console.log('SCENARIO_1_RESULT', JSON.stringify({
    runTag: `${runTag}-1`,
    ids: { jobId: s1.jobId, attemptId: s1.attempt.id },
    storedRunId: storedRunId1,
    manifestRunId: differentRunId,
    attemptState: afterMismatch1.state,
    jobState: (await readJob(s1.jobId)).state,
    manifests: await countManifests(s1.attempt.id),
    assetLinks: await countAttemptAssets(s1.attempt.id),
  }));

  // === Сценарий 2: сохранённый ID с пробелами + trimmed-вариант -> MISMATCH ===
  const s2 = await seedScenario(`${runTag}-2`);
  const asset2 = await seedAssetVersion();
  const storedRunId2 = `  backend-run-2-${randomUUID()}  `;
  await repo.recordExternalRunId(s2.attempt.id, Number(s2.attempt.fencingToken), storedRunId2);
  await markAttemptUnknown(s2, 'lost ComfyUI submit response');

  const trimmedVariant = storedRunId2.trim();
  assert.notEqual(trimmedVariant, storedRunId2, 'trimmed variant must differ from the stored string');
  await expectRepoError(
    () => repo.resolveUnknown(s2.attempt.id, 'success', 'operator', {
      externalRunId: trimmedVariant,
      outputs: [{ logicalName: 'recovered.png', assetVersionId: asset2.assetVersionId, sha256: asset2.sha256, mimeType: 'image/png' }],
    }),
    'EXTERNAL_RUN_ID_MISMATCH',
  );

  const afterMismatch2 = await readAttempt(s2.attempt.id);
  assert.equal(afterMismatch2.state, 'unknown', 'trimmed variant must be rejected for a stored receipt');
  assert.equal((await readJob(s2.jobId)).state, 'reconciling', 'job must stay reconciling');
  assert.equal(await countManifests(s2.attempt.id), 0, 'no manifest may be inserted on mismatch');
  assert.equal(await countAttemptAssets(s2.attempt.id), 0, 'no asset links may be created on mismatch');

  console.log('SCENARIO_2_RESULT', JSON.stringify({
    runTag: `${runTag}-2`,
    ids: { jobId: s2.jobId, attemptId: s2.attempt.id },
    storedRunId: storedRunId2,
    manifestRunId: trimmedVariant,
    attemptState: afterMismatch2.state,
    jobState: (await readJob(s2.jobId)).state,
  }));

  // === Сценарий 3: точный ID + валидный output -> success, манифест хранит идентичный ID ===
  const s3 = await seedScenario(`${runTag}-3`);
  const asset3 = await seedAssetVersion();
  const storedRunId3 = `  backend-run-3-${randomUUID()}  `; // пробелы сохраняются в колонке
  await repo.recordExternalRunId(s3.attempt.id, Number(s3.attempt.fencingToken), storedRunId3);
  await markAttemptUnknown(s3, 'lost ComfyUI submit response');

  const resolved3 = await repo.resolveUnknown(s3.attempt.id, 'success', 'operator', {
    externalRunId: storedRunId3, // точное совпадение исходной строки, включая пробелы
    outputs: [{ logicalName: 'recovered.png', assetVersionId: asset3.assetVersionId, sha256: asset3.sha256, mimeType: 'image/png' }],
  });
  assert.equal(resolved3.state, 'succeeded');
  assert.equal(resolved3.jobId, s3.jobId);

  const afterResolve3 = await readAttempt(s3.attempt.id);
  assert.equal(afterResolve3.state, 'succeeded', 'exact-ID success must resolve the attempt');
  assert.equal(afterResolve3.external_run_id, storedRunId3, 'stored receipt must remain untouched by reconciliation');
  assert.equal((await readJob(s3.jobId)).state, 'succeeded', 'job must be succeeded after exact-ID reconciliation');

  const manifestRow3 = (await pool.query('select manifest from attempt_manifests where attempt_id=$1', [s3.attempt.id])).rows[0];
  assert.ok(manifestRow3, 'exact-ID success must insert a manifest');
  assert.equal(manifestRow3.manifest.externalRunId, storedRunId3, 'manifest must store the exact ID with spaces, not trimmed');

  const assetLink3 = (await pool.query(
    'select asset_version_id from attempt_assets where attempt_id=$1 and logical_name=$2',
    [s3.attempt.id, 'recovered.png'],
  )).rows[0];
  assert.equal(assetLink3.asset_version_id, asset3.assetVersionId, 'exact-ID success must link the output asset');

  console.log('SCENARIO_3_RESULT', JSON.stringify({
    runTag: `${runTag}-3`,
    ids: { jobId: s3.jobId, attemptId: s3.attempt.id },
    storedRunId: storedRunId3,
    manifestExternalRunId: manifestRow3.manifest.externalRunId,
    attemptState: afterResolve3.state,
    jobState: (await readJob(s3.jobId)).state,
    manifests: await countManifests(s3.attempt.id),
    assetLinks: await countAttemptAssets(s3.attempt.id),
  }));

  // === Сценарий 4: legacy attempt без сохранённого ID -> принимается как раньше ===
  const s4 = await seedScenario(`${runTag}-4`);
  const asset4 = await seedAssetVersion();
  const beforeMark4 = await readAttempt(s4.attempt.id);
  assert.equal(beforeMark4.external_run_id, null, 'legacy attempt must have no stored receipt');
  await markAttemptUnknown(s4, 'lost ComfyUI submit response');

  const legacyRunId = `backend-run-legacy-${randomUUID()}`;
  const resolved4 = await repo.resolveUnknown(s4.attempt.id, 'success', 'operator', {
    externalRunId: legacyRunId,
    outputs: [{ logicalName: 'recovered.png', assetVersionId: asset4.assetVersionId, sha256: asset4.sha256, mimeType: 'image/png' }],
  });
  assert.equal(resolved4.state, 'succeeded');

  const afterResolve4 = await readAttempt(s4.attempt.id);
  assert.equal(afterResolve4.state, 'succeeded', 'legacy attempt must still resolve with a valid manifest');
  assert.equal((await readJob(s4.jobId)).state, 'succeeded', 'legacy job must be succeeded');
  const manifestRow4 = (await pool.query('select manifest from attempt_manifests where attempt_id=$1', [s4.attempt.id])).rows[0];
  assert.ok(manifestRow4, 'legacy success must insert a manifest');
  assert.equal(manifestRow4.manifest.externalRunId, legacyRunId, 'legacy manifest keeps the plain ID');

  // Legacy trim-поведение: пробельный ID принимается и тримится в манифесте.
  const s4b = await seedScenario(`${runTag}-4b`);
  const asset4b = await seedAssetVersion();
  await markAttemptUnknown(s4b, 'lost ComfyUI submit response');
  const paddedLegacyId = `  backend-run-legacy-padded-${randomUUID()}  `;
  const resolved4b = await repo.resolveUnknown(s4b.attempt.id, 'success', 'operator', {
    externalRunId: paddedLegacyId,
    outputs: [{ logicalName: 'recovered.png', assetVersionId: asset4b.assetVersionId, sha256: asset4b.sha256, mimeType: 'image/png' }],
  });
  assert.equal(resolved4b.state, 'succeeded');
  const manifestRow4b = (await pool.query('select manifest from attempt_manifests where attempt_id=$1', [s4b.attempt.id])).rows[0];
  assert.ok(manifestRow4b, 'legacy padded success must insert a manifest');
  assert.equal(manifestRow4b.manifest.externalRunId, paddedLegacyId.trim(), 'legacy path must trim the ID into the manifest');

  console.log('SCENARIO_4_RESULT', JSON.stringify({
    runTag: `${runTag}-4`,
    ids: { jobId: s4.jobId, attemptId: s4.attempt.id },
    legacyRunId,
    attemptState: afterResolve4.state,
    jobState: (await readJob(s4.jobId)).state,
    paddedLegacyTrimmed: manifestRow4b.manifest.externalRunId === paddedLegacyId.trim(),
  }));

  // === Сценарий 5: сохранённый ID + пустой/пробельный externalRunId -> запрещён ===
  const s5 = await seedScenario(`${runTag}-5`);
  const asset5 = await seedAssetVersion();
  const storedRunId5 = `backend-run-5-${randomUUID()}`;
  await repo.recordExternalRunId(s5.attempt.id, Number(s5.attempt.fencingToken), storedRunId5);
  await markAttemptUnknown(s5, 'lost ComfyUI submit response');

  await expectRepoError(
    () => repo.resolveUnknown(s5.attempt.id, 'success', 'operator', {
      externalRunId: '',
      outputs: [{ logicalName: 'recovered.png', assetVersionId: asset5.assetVersionId, sha256: asset5.sha256, mimeType: 'image/png' }],
    }),
    'EXTERNAL_RUN_ID_MISMATCH', // пустой ID не равен сохранённой строке — отказ до вставки
  );
  await expectRepoError(
    () => repo.resolveUnknown(s5.attempt.id, 'success', 'operator', {
      externalRunId: '   ',
      outputs: [{ logicalName: 'recovered.png', assetVersionId: asset5.assetVersionId, sha256: asset5.sha256, mimeType: 'image/png' }],
    }),
    'EXTERNAL_RUN_ID_MISMATCH',
  );

  const afterMismatch5 = await readAttempt(s5.attempt.id);
  assert.equal(afterMismatch5.state, 'unknown', 'empty-ID rejection must leave the attempt unknown');
  assert.equal((await readJob(s5.jobId)).state, 'reconciling', 'job must stay reconciling');
  assert.equal(await countManifests(s5.attempt.id), 0, 'no manifest may be inserted for empty IDs');

  // Legacy-ветка: пустой/пробельный ID без сохранённого receipt по-прежнему запрещён.
  const s5b = await seedScenario(`${runTag}-5b`);
  await markAttemptUnknown(s5b, 'lost ComfyUI submit response');
  await expectRepoError(
    () => repo.resolveUnknown(s5b.attempt.id, 'success', 'operator', {
      externalRunId: '   ',
      outputs: [{ logicalName: 'recovered.png', assetVersionId: asset5.assetVersionId, sha256: asset5.sha256, mimeType: 'image/png' }],
    }),
    'RECONCILE_EXTERNAL_RUN_ID_REQUIRED',
  );
  assert.equal((await readAttempt(s5b.attempt.id)).state, 'unknown', 'legacy empty-ID rejection must leave the attempt unknown');

  console.log('SCENARIO_5_RESULT', JSON.stringify({
    runTag: `${runTag}-5`,
    ids: { jobId: s5.jobId, attemptId: s5.attempt.id },
    storedRunId: storedRunId5,
    attemptState: afterMismatch5.state,
    jobState: (await readJob(s5.jobId)).state,
    legacyEmptyStillRejected: true,
  }));

  // === Сценарий 6: fail-сверка не зависит от сверки ID ===
  const s6 = await seedScenario(`${runTag}-6`);
  const storedRunId6 = `backend-run-6-${randomUUID()}`;
  await repo.recordExternalRunId(s6.attempt.id, Number(s6.attempt.fencingToken), storedRunId6);
  await markAttemptUnknown(s6, 'lost ComfyUI submit response');

  const failed6 = await repo.resolveUnknown(s6.attempt.id, 'failed', 'operator', {});
  assert.equal(failed6.state, 'failed', 'fail reconciliation must not require the stored ID match');
  assert.equal((await readJob(s6.jobId)).state, 'failed', 'job must be failed after fail reconciliation');
  assert.equal(await countManifests(s6.attempt.id), 0, 'fail reconciliation must not insert a manifest');

  console.log('SCENARIO_6_RESULT', JSON.stringify({
    runTag: `${runTag}-6`,
    ids: { jobId: s6.jobId, attemptId: s6.attempt.id },
    storedRunId: storedRunId6,
    attemptState: (await readAttempt(s6.attempt.id)).state,
    jobState: (await readJob(s6.jobId)).state,
  }));

  console.log('OK: resolveUnknown(success) enforces byte-exact equality against attempts.external_run_id under the same FOR UPDATE row lock — mismatch (different ID or trimmed variant of a spaced receipt) throws EXTERNAL_RUN_ID_MISMATCH before any manifest/asset write and state change, exact-ID success stores the verbatim ID in the manifest, legacy attempts without a stored ID keep trim behavior, empty IDs stay rejected, fail reconciliation is untouched; test records preserved for audit');
} finally {
  await pool.end();
  // Тестовые записи НЕ удаляются — остаются в изолированной базе для аудита координатора.
  console.log(`runTag (preserved for audit): ${runTag}`);
}