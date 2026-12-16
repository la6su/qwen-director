/**
 * smoke_unknown_exact_id.mjs — регрессия точного backend ID при markUnknown:
 * PgAttemptRepository.markUnknown(attemptId, fencingToken, error, externalRunId?).
 *
 * Контекст (воспроизведено scripts/smoke_unknown_exact_id_probe.mjs): прежний
 * markUnknown применял .trim() к externalRunId и писал его только в error_detail;
 * колонка attempts.external_run_id оставалась null — точный ID терялся.
 * Контракт: при валидном непустом строковом externalRunId длиной не более 512
 * оригинал сохраняется побайтово (без trim) в attempts.external_run_id, только если
 * колонка null или содержит точно ту же строку. Существующий ID НИКОГДА не
 * перезаписывается: конфликт отклоняется (FENCING_REJECTED_OR_INVALID_STATE) до
 * изменения state/error_detail/job — всё в одной транзакции под row lock и
 * атомарным UPDATE с fencing-условием. Пустой/невалидный ID не записывается.
 * Разрешённые состояния: leased/running, либо unknown с error_detail IS NULL
 * (late unknown после reconcileExpired) при валидном ID. Повторный unknown с тем
 * же ID и непустым error_detail отклоняется 409 как раньше, ничего не меняя.
 * Первый/late unknown всегда пишет error_detail и error_at и переводит job в
 * reconciling. Формат error_detail прежний: typeof externalRunId === 'string' ?
 * externalRunId.trim() : '' — БЕЗ ограничения 512 (backward compatibility);
 * длина 512 ограничивает только колонку ID.
 *
 * Сценарии:
 *   1. первый валидный ID -> attempt unknown, job reconciling, error_detail
 *      непуст и содержит точный ID; колонка хранит оригинал побайтово;
 *   2. конфликт другого ID — ошибка, сохранённый ID/state/error_detail/job не меняются;
 *   3. повторный тот же ID с непустым error_detail — прежний отказ (409), ничего
 *      не меняется: state/error_detail/error_at/job сохраняют первичное свидетельство;
 *   4. без ID (undefined/пустой/пробельный) и >512: колонка null, error_detail
 *      сохраняет полный входной ID (прежний формат); late unknown после
 *      reconcileExpired с detail null проходит;
 *   5. активная попытка (leased/running) с уже совпадающим ID проходит;
 *      просроченный unknown с null error_detail и тем же token — старая ветка
 *      принимает ID и не меняет state;
 *   6. конкурентные разные ID — не более одного победителя, колонка = победитель.
 *   7. late unknown после reconcileExpired: ID длиной 513 принимается (gate
 *      Boolean(runId), без ограничения 512), в external_run_id НЕ записывается,
 *      но попадает в error_detail; job остаётся reconciling. Ограничение 512
 *      действует только на колонку external_run_id.
 *
 * Только in-process PgAttemptRepository + прямой pg pool; без app.inject, без
 * реальных backend/сервисов/сети. Guard ./lib/test-database.mjs требует
 * QWEN_TEST_DATABASE_URL c loopback-хостом и именем БД *_test.
 * Тестовые записи НЕ удаляются — остаются в изолированной базе для аудита.
 * Запуск: QWEN_TEST_DATABASE_URL=postgresql://.../<db>_test node --import tsx scripts/smoke_unknown_exact_id.mjs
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

const runTag = `smoke-unknown-exact-id-${randomUUID()}`;

// Seed: project/scene/shot/node/job с уникальными ID и тегом для аудита.
async function seedScenario(tag) {
  const [projectId, sceneId, shotId, jobId, nodeId] = Array.from({ length: 5 }, randomUUID);
  await pool.query('insert into projects(id,name) values($1,$2)', [projectId, tag]);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId, projectId, 'unknown-exact-id']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotId, sceneId, 'shot']);
  await pool.query("insert into nodes(id,instance_id,capabilities,status,heartbeat_at) values($1,$2,'{}','online',now())", [nodeId, tag]);
  await pool.query("insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash) values($1,$2,'queued','p',$3,$4)", [jobId, shotId, randomUUID(), randomUUID()]);
  const attempt = await repo.claim(jobId, nodeId, 60);
  assert.equal(Number(attempt.fencingToken), 1, 'first attempt of a fresh job must carry fencing token 1');
  return { projectId, sceneId, shotId, jobId, nodeId, attempt };
}

async function readAttempt(attemptId) {
  const row = (await pool.query(
    'select state,error_detail,error_at,external_run_id,heartbeat_seq,lease_expires_at from attempts where id=$1',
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

// Ожидание ошибки с точным сообщением.
async function expectRepoError(fn, message) {
  await assert.rejects(fn, (error) => {
    assert.equal(String(error?.message), message, `expected error ${message}, got ${error?.message}`);
    return true;
  });
}

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  try { await fn(); passed++; console.log(`  PASS: ${name}`); }
  catch (err) { failed++; failures.push(`${name}: ${err.message}`); console.error(`  FAIL: ${name}\n        ${err.message}`); }
}

console.log('smoke_unknown_exact_id: markUnknown persists the exact backend ID byte-for-byte');
console.log('(no real ComfyUI, no production DB, no generation; test fixtures preserved)\n');

try {
  // === Сценарий 1: оригинал с пробелами записывается побайтово и читается точно ===
  await test('scenario 1: original ID with spaces is stored byte-for-byte and read exactly', async () => {
    const s1 = await seedScenario(`${runTag}-1`);
    const EXACT_BACKEND_ID = '  synthetic-backend-id  '; // ровно два пробела по краям
    assert.notEqual(EXACT_BACKEND_ID, EXACT_BACKEND_ID.trim(), 'probe ID must differ from its trimmed variant');

    const before1 = await readAttempt(s1.attempt.id);
    assert.equal(before1.state, 'leased', 'fresh claim must leave the attempt leased');
    assert.equal(before1.external_run_id, null, 'external_run_id must start empty');

    const errorMessage = 'synthetic submit outcome unknown';
    const marked1 = await repo.markUnknown(s1.attempt.id, Number(s1.attempt.fencingToken), errorMessage, EXACT_BACKEND_ID);
    assert.equal(marked1.state, 'unknown', 'markUnknown must return unknown state');
    assert.equal(marked1.jobId, s1.jobId);

    const after1 = await readAttempt(s1.attempt.id);
    assert.equal(after1.external_run_id, EXACT_BACKEND_ID,
      `external_run_id must store the original ID byte-for-byte (got ${JSON.stringify(after1.external_run_id)})`);
    assert.notEqual(after1.external_run_id, EXACT_BACKEND_ID.trim(), 'stored ID must not be trimmed');
    assert.equal(after1.state, 'unknown', 'attempt must be unknown after markUnknown');
    // error_detail остаётся в совместимом формате (trimmed ID для старых читателей).
    assert.ok(after1.error_detail, 'error_detail must be non-null for compatibility');
    assert.ok(after1.error_detail.includes(`externalRunId=${EXACT_BACKEND_ID.trim()}`),
      `error_detail must keep the compatible trimmed externalRunId marker (got ${after1.error_detail})`);
    const jobRow1 = await readJob(s1.jobId);
    assert.equal(jobRow1.state, 'reconciling', 'job must be reconciling after markUnknown');

    // Точный ID читается через API-слой репозитория.
    const result1 = await repo.getJobResult(s1.jobId);
    assert.ok(result1, 'getJobResult must return a row for the job');
    assert.equal(result1.external_run_id, EXACT_BACKEND_ID, 'getJobResult must expose the exact ID verbatim');
    const listed1 = (await repo.listAttempts(s1.jobId)).find((a) => a.id === s1.attempt.id);
    assert.ok(listed1, 'listAttempts must include the attempt');
    assert.equal(listed1.external_run_id, EXACT_BACKEND_ID, 'listAttempts must expose the exact ID verbatim');

    console.log('SCENARIO_1_RESULT', JSON.stringify({
      runTag: `${runTag}-1`,
      ids: { jobId: s1.jobId, attemptId: s1.attempt.id },
      exactBackendId: EXACT_BACKEND_ID,
      externalRunIdColumn: after1.external_run_id,
      byteForBytePreserved: after1.external_run_id === EXACT_BACKEND_ID,
      errorDetail: after1.error_detail,
      jobState: jobRow1.state,
    }));
  });

  // === Сценарий 2: конфликт другого ID — ошибка, ничего не меняется ===
  await test('scenario 2: conflicting ID is rejected without overwriting state/error_detail/job', async () => {
    const s2 = await seedScenario(`${runTag}-2`);
    const storedRunId2 = `backend-run-2-${randomUUID()}`;
    await repo.markUnknown(s2.attempt.id, Number(s2.attempt.fencingToken), 'first unknown report', storedRunId2);
    const beforeConflict2 = await readAttempt(s2.attempt.id);
    assert.equal(beforeConflict2.external_run_id, storedRunId2, 'first ID must be stored before the conflict');
    assert.equal(beforeConflict2.state, 'unknown');
    const jobBeforeConflict2 = await readJob(s2.jobId);
    assert.equal(jobBeforeConflict2.state, 'reconciling');

    const conflictingRunId = `backend-run-2-conflict-${randomUUID()}`;
    await expectRepoError(
      () => repo.markUnknown(s2.attempt.id, Number(s2.attempt.fencingToken), 'conflicting late report', conflictingRunId),
      'FENCING_REJECTED_OR_INVALID_STATE',
    );

    const afterConflict2 = await readAttempt(s2.attempt.id);
    assert.equal(afterConflict2.external_run_id, storedRunId2, 'conflicting ID must not overwrite the stored ID');
    assert.equal(afterConflict2.state, beforeConflict2.state, 'conflict must not change attempt state');
    assert.equal(afterConflict2.error_detail, beforeConflict2.error_detail, 'conflict must not change error_detail');
    assert.equal(String(afterConflict2.error_at), String(beforeConflict2.error_at), 'conflict must not change error_at');
    const jobAfterConflict2 = await readJob(s2.jobId);
    assert.equal(jobAfterConflict2.state, jobBeforeConflict2.state, 'conflict must not change job state');

    console.log('SCENARIO_2_RESULT', JSON.stringify({
      runTag: `${runTag}-2`,
      ids: { jobId: s2.jobId, attemptId: s2.attempt.id },
      storedRunId: storedRunId2,
      conflictingRunId,
      externalRunIdColumn: afterConflict2.external_run_id,
      stateUnchanged: afterConflict2.state === beforeConflict2.state,
      errorDetailUnchanged: afterConflict2.error_detail === beforeConflict2.error_detail,
      jobStateUnchanged: jobAfterConflict2.state === jobBeforeConflict2.state,
    }));
  });

  // === Сценарий 3: повторный тот же ID с непустым error_detail — прежний отказ ===
  await test('scenario 3: repeat of the same ID with non-empty error_detail is rejected as before, nothing changes', async () => {
    const s3 = await seedScenario(`${runTag}-3`);
    const storedRunId3 = `  backend-run-3-${randomUUID()}  `; // пробелы сохраняются
    await repo.markUnknown(s3.attempt.id, Number(s3.attempt.fencingToken), 'first unknown report', storedRunId3);
    const beforeRepeat3 = await readAttempt(s3.attempt.id);
    assert.equal(beforeRepeat3.external_run_id, storedRunId3, 'first ID must be stored verbatim');
    assert.equal(beforeRepeat3.state, 'unknown', 'attempt must be unknown after the first report');
    assert.ok(beforeRepeat3.error_detail, 'first report must write error_detail');
    assert.ok(beforeRepeat3.error_at, 'first report must write error_at');
    const jobBeforeRepeat3 = await readJob(s3.jobId);
    assert.equal(jobBeforeRepeat3.state, 'reconciling', 'job must be reconciling after the first report');

    // Повтор с тем же ID и другим текстом ошибки: state='unknown' с непустым
    // error_detail больше не разрешён — прежний отказ 409 (FENCING_REJECTED_OR_INVALID_STATE),
    // ни error_detail, ни error_at, ни state, ни job не изменяются.
    await expectRepoError(
      () => repo.markUnknown(s3.attempt.id, Number(s3.attempt.fencingToken), 'repeat of the same report', storedRunId3),
      'FENCING_REJECTED_OR_INVALID_STATE',
    );
    const afterRepeat3 = await readAttempt(s3.attempt.id);
    assert.equal(afterRepeat3.external_run_id, storedRunId3, 'rejected repeat must not change the stored value');
    assert.equal(afterRepeat3.state, beforeRepeat3.state, 'rejected repeat must not change attempt state');
    assert.equal(afterRepeat3.error_detail, beforeRepeat3.error_detail,
      `rejected repeat must not overwrite error_detail (before=${JSON.stringify(beforeRepeat3.error_detail)}, after=${JSON.stringify(afterRepeat3.error_detail)})`);
    assert.equal(String(afterRepeat3.error_at), String(beforeRepeat3.error_at),
      'rejected repeat must not overwrite error_at');
    const jobAfterRepeat3 = await readJob(s3.jobId);
    assert.equal(jobAfterRepeat3.state, jobBeforeRepeat3.state, 'rejected repeat must not change job state');

    console.log('SCENARIO_3_RESULT', JSON.stringify({
      runTag: `${runTag}-3`,
      ids: { jobId: s3.jobId, attemptId: s3.attempt.id },
      storedRunId: storedRunId3,
      externalRunIdColumn: afterRepeat3.external_run_id,
      stateBefore: beforeRepeat3.state,
      stateAfter: afterRepeat3.state,
      errorDetailUnchanged: afterRepeat3.error_detail === beforeRepeat3.error_detail,
      errorAtUnchanged: String(afterRepeat3.error_at) === String(beforeRepeat3.error_at),
      jobStateUnchanged: jobAfterRepeat3.state === jobBeforeRepeat3.state,
      repeatRejectedAsBefore: true,
    }));
  });

  // === Сценарий 4: без ID / невалидный ID — прежнее поведение ===
  await test('scenario 4: absent/invalid IDs keep the legacy behavior', async () => {
    const s4 = await seedScenario(`${runTag}-4`);
    const before4 = await readAttempt(s4.attempt.id);
    assert.equal(before4.external_run_id, null, 'external_run_id must start empty');

    const marked4 = await repo.markUnknown(s4.attempt.id, Number(s4.attempt.fencingToken), 'legacy unknown without ID');
    assert.equal(marked4.state, 'unknown');
    const after4 = await readAttempt(s4.attempt.id);
    assert.equal(after4.external_run_id, null, 'markUnknown without an ID must not write the column');
    assert.equal(after4.state, 'unknown', 'attempt must be unknown');
    assert.ok(after4.error_detail, 'error_detail must be written for compatibility');
    assert.ok(!after4.error_detail.includes('externalRunId='), 'error_detail must not carry externalRunId when no ID was given');
    const jobRow4 = await readJob(s4.jobId);
    assert.equal(jobRow4.state, 'reconciling', 'job must be reconciling');

    // Пустой ID не записывается (прежнее поведение: колонка null).
    const s4b = await seedScenario(`${runTag}-4b`);
    await repo.markUnknown(s4b.attempt.id, Number(s4b.attempt.fencingToken), 'empty-ID unknown', '');
    const after4b = await readAttempt(s4b.attempt.id);
    assert.equal(after4b.external_run_id, null, 'empty ID must not be written');

    // Пробельный ID не записывается (отдельная попытка: повтор на уже unknown
    // с заполненным error_detail отклоняется — это прежнее поведение).
    const s4bWs = await seedScenario(`${runTag}-4b-ws`);
    await repo.markUnknown(s4bWs.attempt.id, Number(s4bWs.attempt.fencingToken), 'whitespace-ID unknown', '   ');
    const after4bWs = await readAttempt(s4bWs.attempt.id);
    assert.equal(after4bWs.external_run_id, null, 'whitespace-only ID must not be written');

    // Слишком длинный ID (>512) не записывается в колонку, но прежний формат
    // error_detail сохраняется: входной ID (даже длиннее 512) включается в
    // detail как externalRunId=<trimmed>, ограничение 512 касается только колонки.
    const s4c = await seedScenario(`${runTag}-4c`);
    const tooLongId = 'x'.repeat(513);
    await repo.markUnknown(s4c.attempt.id, Number(s4c.attempt.fencingToken), 'too-long-ID unknown', tooLongId);
    const after4c = await readAttempt(s4c.attempt.id);
    assert.equal(after4c.external_run_id, null, 'ID longer than 512 must not be written');
    assert.ok(after4c.error_detail.includes(`externalRunId=${tooLongId.trim()}`),
      `error_detail must keep the legacy format with the full input ID even when it exceeds 512 (got ${after4c.error_detail})`);
    const jobRow4c = await readJob(s4c.jobId);
    assert.equal(jobRow4c.state, 'reconciling', 'job must be reconciling even for an over-length ID');

    // Late unknown после reconcileExpired: attempt уже unknown с error_detail —
    // повторный markUnknown отклоняется (прежнее поведение сохранено).
    const s4d = await seedScenario(`${runTag}-4d`);
    await repo.markUnknown(s4d.attempt.id, Number(s4d.attempt.fencingToken), 'first unknown report');
    const beforeLate4d = await readAttempt(s4d.attempt.id);
    assert.equal(beforeLate4d.state, 'unknown');
    await expectRepoError(
      () => repo.markUnknown(s4d.attempt.id, Number(s4d.attempt.fencingToken), 'late duplicate', 'other-run'),
      'FENCING_REJECTED_OR_INVALID_STATE',
    );
    const afterLate4d = await readAttempt(s4d.attempt.id);
    assert.equal(afterLate4d.state, 'unknown', 'late unknown must not change state');
    assert.equal(afterLate4d.external_run_id, null, 'late unknown must not write the column');

    // Late unknown после reconcileExpired с detail null и валидным ID проходит.
    const s4e = await seedScenario(`${runTag}-4e`);
    await pool.query("update attempts set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1", [s4e.attempt.id]);
    const swept4e = await repo.reconcileExpired();
    assert.ok(swept4e.attempts.includes(s4e.attempt.id), 'reconcileExpired must reconcile the expired attempt');
    const beforeSweep4e = await readAttempt(s4e.attempt.id);
    assert.equal(beforeSweep4e.state, 'unknown', 'expired attempt must be unknown after reconcileExpired');
    assert.equal(beforeSweep4e.error_detail, null, 'swept attempt must have null error_detail');
    const sweptRunId4e = `  backend-run-4e-${randomUUID()}  `;
    const marked4e = await repo.markUnknown(s4e.attempt.id, Number(s4e.attempt.fencingToken), 'late receipt after sweep', sweptRunId4e);
    assert.equal(marked4e.state, 'unknown', 'late unknown on a swept attempt must succeed');
    const afterSweep4e = await readAttempt(s4e.attempt.id);
    assert.equal(afterSweep4e.state, 'unknown', 'state must stay unknown');
    assert.equal(afterSweep4e.external_run_id, sweptRunId4e,
      `swept attempt must accept the exact ID (got ${JSON.stringify(afterSweep4e.external_run_id)})`);
    assert.ok(afterSweep4e.error_detail, 'error_detail must be filled by the late unknown');
    const jobRow4e = await readJob(s4e.jobId);
    assert.equal(jobRow4e.state, 'reconciling', 'job must stay reconciling after the late unknown');

    console.log('SCENARIO_4_RESULT', JSON.stringify({
      runTag: `${runTag}-4`,
      ids: { jobId: s4.jobId, attemptId: s4.attempt.id },
      externalRunIdColumn: after4.external_run_id,
      errorDetail: after4.error_detail,
      emptyIdNotWritten: after4b.external_run_id === null,
      whitespaceIdNotWritten: after4bWs.external_run_id === null,
      tooLongIdNotWritten: after4c.external_run_id === null,
      tooLongIdInErrorDetail: after4c.error_detail.includes(`externalRunId=${tooLongId.trim()}`),
      lateUnknownRejected: true,
      lateSweptWithNullDetailAccepted: afterSweep4e.external_run_id === sweptRunId4e,
    }));
  });

  // === Сценарий 5: активная попытка с уже совпадающим ID проходит; просроченный unknown с null detail ===
  await test('scenario 5: active attempt with a matching stored ID passes; swept unknown with null error_detail accepts the exact ID', async () => {
    // Активная попытка (leased/running) с уже совпадающим ID: recordExternalRunId
    // сохраняет ID до markUnknown; повторный unknown с тем же ID проходит через
    // ветку leased/running и не меняет колонку.
    const s5a = await seedScenario(`${runTag}-5a`);
    const activeRunId = `  backend-run-5a-${randomUUID()}  `;
    const receipt5a = await repo.recordExternalRunId(s5a.attempt.id, Number(s5a.attempt.fencingToken), activeRunId);
    assert.equal(receipt5a.externalRunId, activeRunId, 'receipt must store the exact ID on the live attempt');
    const beforeActive5a = await readAttempt(s5a.attempt.id);
    assert.equal(beforeActive5a.state, 'leased', 'attempt must still be leased before markUnknown');
    assert.equal(beforeActive5a.external_run_id, activeRunId, 'receipt ID must be stored before markUnknown');
    const marked5a = await repo.markUnknown(s5a.attempt.id, Number(s5a.attempt.fencingToken), 'unknown after receipt', activeRunId);
    assert.equal(marked5a.state, 'unknown', 'active attempt with matching ID must pass markUnknown');
    const afterActive5a = await readAttempt(s5a.attempt.id);
    assert.equal(afterActive5a.external_run_id, activeRunId, 'matching ID must not be overwritten');
    assert.equal(afterActive5a.state, 'unknown', 'attempt must be unknown');
    assert.ok(afterActive5a.error_detail, 'error_detail must be written by the first unknown');
    const jobRow5a = await readJob(s5a.jobId);
    assert.equal(jobRow5a.state, 'reconciling', 'job must be reconciling after markUnknown');

    // reconcileExpired переводит просроченную попытку в unknown без error_detail.
    // Старая ветка markUnknown (state='unknown' and error_detail is null) принимает
    // ID и не меняет state — поведение сохранено, плюс точный ID пишется в колонку.
    const s5 = await seedScenario(`${runTag}-5`);
    await pool.query("update attempts set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1", [s5.attempt.id]);
    const reconciled5 = await repo.reconcileExpired();
    assert.ok(reconciled5.attempts.includes(s5.attempt.id), 'reconcileExpired must reconcile the expired attempt');
    const beforeSweep5 = await readAttempt(s5.attempt.id);
    assert.equal(beforeSweep5.state, 'unknown', 'expired attempt must be unknown after reconcileExpired');
    assert.equal(beforeSweep5.error_detail, null, 'swept attempt must have null error_detail');
    const jobRow5 = await readJob(s5.jobId);
    assert.equal(jobRow5.state, 'reconciling', 'job must be reconciling after sweep');

    const sweptRunId = `  backend-run-5-${randomUUID()}  `;
    const marked5 = await repo.markUnknown(s5.attempt.id, Number(s5.attempt.fencingToken), 'late receipt after sweep', sweptRunId);
    assert.equal(marked5.state, 'unknown', 'late unknown on a swept attempt must succeed');
    const afterSweep5 = await readAttempt(s5.attempt.id);
    assert.equal(afterSweep5.state, 'unknown', 'state must stay unknown');
    assert.equal(afterSweep5.external_run_id, sweptRunId,
      `swept attempt must accept the exact ID (got ${JSON.stringify(afterSweep5.external_run_id)})`);
    assert.ok(afterSweep5.error_detail, 'error_detail must be filled by the late unknown');

    // Конфликтующий второй late unknown отклоняется, сохранённый ID не меняется.
    await expectRepoError(
      () => repo.markUnknown(s5.attempt.id, Number(s5.attempt.fencingToken), 'conflicting second late report', `backend-run-5-conflict-${randomUUID()}`),
      'FENCING_REJECTED_OR_INVALID_STATE',
    );
    const afterSecondSweep5 = await readAttempt(s5.attempt.id);
    assert.equal(afterSecondSweep5.external_run_id, sweptRunId, 'conflicting second late report must not change the stored ID');
    assert.equal(afterSecondSweep5.state, 'unknown', 'conflicting second late report must not change state');

    console.log('SCENARIO_5_RESULT', JSON.stringify({
      runTag: `${runTag}-5`,
      ids: { jobId: s5.jobId, attemptId: s5.attempt.id },
      activeAttemptMatchingIdPassed: afterActive5a.external_run_id === activeRunId,
      sweptRunId,
      externalRunIdColumn: afterSweep5.external_run_id,
      stateUnchanged: afterSweep5.state === beforeSweep5.state,
      conflictingSecondLateRejected: true,
    }));
  });

  // === Сценарий 7: late unknown после reconcileExpired принимает ID длиной 513 ===
  // Прежнее поведение: Boolean(runId) разрешал любой непустой trimmed ID, даже
  // >512 — он сохранялся в error_detail (без ограничения длины). Ограничение 512
  // касается только колонки external_run_id. Возврат к Boolean(runId) в gate
  // late-unknown ветки восстанавливает это; fence/конфликтные условия не меняются.
  await test('scenario 7: late unknown after reconcileExpired accepts a 513-char ID into error_detail only', async () => {
    const s7 = await seedScenario(`${runTag}-7`);
    await pool.query("update attempts set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1", [s7.attempt.id]);
    const swept7 = await repo.reconcileExpired();
    assert.ok(swept7.attempts.includes(s7.attempt.id), 'reconcileExpired must reconcile the expired attempt');
    const beforeSweep7 = await readAttempt(s7.attempt.id);
    assert.equal(beforeSweep7.state, 'unknown', 'expired attempt must be unknown after reconcileExpired');
    assert.equal(beforeSweep7.error_detail, null, 'swept attempt must have null error_detail before the late report');

    const tooLongLateId = `late-${'y'.repeat(508)}`; // ровно 513 символов
    assert.equal(tooLongLateId.length, 513, 'probe ID must be exactly 513 chars');
    const marked7 = await repo.markUnknown(s7.attempt.id, Number(s7.attempt.fencingToken), 'late over-length receipt after sweep', tooLongLateId);
    assert.equal(marked7.state, 'unknown', 'late unknown with a 513-char ID must be accepted as before');

    const afterSweep7 = await readAttempt(s7.attempt.id);
    assert.equal(afterSweep7.external_run_id, null,
      `over-length ID must not be written to external_run_id (got ${JSON.stringify(afterSweep7.external_run_id)})`);
    assert.ok(afterSweep7.error_detail, 'error_detail must be filled by the late unknown');
    assert.ok(afterSweep7.error_detail.includes(`externalRunId=${tooLongLateId.trim()}`),
      `error_detail must keep the full 513-char ID in the legacy format (got ${afterSweep7.error_detail})`);
    assert.equal(afterSweep7.state, 'unknown', 'attempt state must stay unknown');
    const jobRow7 = await readJob(s7.jobId);
    assert.equal(jobRow7.state, 'reconciling', 'job must be reconciling after the late over-length unknown');

    console.log('SCENARIO_7_RESULT', JSON.stringify({
      runTag: `${runTag}-7`,
      ids: { jobId: s7.jobId, attemptId: s7.attempt.id },
      tooLongLateIdLength: tooLongLateId.length,
      externalRunIdColumn: afterSweep7.external_run_id,
      overLengthIdNotWritten: afterSweep7.external_run_id === null,
      overLengthIdInErrorDetail: afterSweep7.error_detail.includes(`externalRunId=${tooLongLateId.trim()}`),
      jobState: jobRow7.state,
    }));
  });

  // === Сценарий 6: конкурентные разные ID — не более одного победителя ===
  await test('scenario 6: concurrent different IDs yield at most one winner', async () => {
    const s6 = await seedScenario(`${runTag}-6`);
    const raceIdA = `backend-run-6a-${randomUUID()}`;
    const raceIdB = `backend-run-6b-${randomUUID()}`;
    assert.notEqual(raceIdA, raceIdB, 'competing IDs must differ');

    // Promise.all: обе транзакции стартуют одновременно; row lock сериализует их.
    const raceResults = await Promise.allSettled([
      repo.markUnknown(s6.attempt.id, Number(s6.attempt.fencingToken), 'competing unknown A', raceIdA),
      repo.markUnknown(s6.attempt.id, Number(s6.attempt.fencingToken), 'competing unknown B', raceIdB),
    ]);
    const winners = raceResults.filter((r) => r.status === 'fulfilled');
    const losers = raceResults.filter((r) => r.status === 'rejected');
    assert.ok(winners.length <= 1, `at most one competing markUnknown may win (got ${winners.length})`);
    assert.equal(losers.length + winners.length, 2, 'both calls must resolve');

    const afterRace6 = await readAttempt(s6.attempt.id);
    if (winners.length === 1) {
      const winnerId = afterRace6.external_run_id;
      assert.ok(winnerId === raceIdA || winnerId === raceIdB, `winner must be one of the two competing IDs (got ${winnerId})`);
      assert.equal(afterRace6.external_run_id, winnerId, 'stored ID must be exactly the winner — no overwrite by the loser');
      assert.equal(String(losers[0].reason?.message), 'FENCING_REJECTED_OR_INVALID_STATE', 'loser must be rejected without overwrite');
    } else {
      // Оба отклонены (обе транзакции увидели чужой ID) — колонка пуста.
      assert.equal(afterRace6.external_run_id, null, 'no winner means no stored ID');
    }
    assert.equal(afterRace6.state, 'unknown', 'attempt must end unknown after the race');
    const jobRow6 = await readJob(s6.jobId);
    assert.equal(jobRow6.state, 'reconciling', 'job must be reconciling after the race');

    console.log('SCENARIO_6_RESULT', JSON.stringify({
      runTag: `${runTag}-6`,
      ids: { jobId: s6.jobId, attemptId: s6.attempt.id },
      competingIds: [raceIdA, raceIdB],
      winners: winners.length,
      losers: losers.length,
      externalRunIdColumn: afterRace6.external_run_id,
      atMostOneWinner: winners.length <= 1,
    }));
  });

} catch (err) {
  failed++;
  failures.push(`setup: ${err.message}`);
  console.error(`FAIL: setup phase\n        ${err.message}`);
} finally {
  await pool.end();
  // Тестовые записи НЕ удаляются — остаются в изолированной базе для аудита.
  console.log(`\nrunTag (preserved for audit): ${runTag}`);
}

console.log(`\nResults: ${passed} passed, ${failed} failed out of ${passed + failed}`);
if (failures.length) {
  console.error('\nUnmet conditions:');
  for (const line of failures) console.error(`  - ${line}`);
}
process.exit(failed > 0 ? 1 : 0);