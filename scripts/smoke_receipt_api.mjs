/**
 * smoke_receipt_api.mjs — регрессия HTTP-маршрута POST /v1/attempts/:attemptId/receipt,
 * который вызывает PgAttemptRepository.recordExternalRunId(attemptId, fencingToken, externalRunId).
 *
 * Контракт маршрута (apps/api/src/index.ts):
 *   - storage без метода recordExternalRunId (включая memory) -> 501 RECEIPT_STORAGE_UNAVAILABLE;
 *   - невалидный/пустой/отсутствующий externalRunId или нецелый fencingToken -> 400 INVALID_EXTERNAL_RUN_ID;
 *   - успешная первая запись и точный повтор того же ID -> 200 с {attemptId, jobId, externalRunId};
 *   - конфликт другого ID / неверный fencing token / истекшая аренда / терминальное состояние
 *     -> 409 FENCING_REJECTED_OR_INVALID_STATE без перезаписи сохранённого значения.
 * Существующий bearer preHandler (QWEN_API_TOKEN) применяется маршрутом без изменений:
 *   - запрос без авторизации при заданном токене -> 401 UNAUTHORIZED;
 *   - валидный Bearer-токен проходит дальше к маршруту.
 *
 * По образцу scripts/smoke_receipt_persistence.mjs: guard ./lib/test-database.mjs требует
 * QWEN_TEST_DATABASE_URL c loopback-хостом и именем БД *_test; изолированная *_test PostgreSQL;
 * синтетические seed project/scene/shot/job/node с уникальными UUID и runTag для аудита;
 * только app.inject — без сетевых слушателей, реальных backend/сервисов/ComfyUI.
 * Тестовые записи НЕ удаляются (без rm/DELETE) — остаются в изолированной базе для аудита.
 * Запуск: QWEN_TEST_DATABASE_URL=postgresql://.../<db>_test node --import tsx scripts/smoke_receipt_api.mjs
 */

import './lib/test-database.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import pg from 'pg';

process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';
// Локальный synthetic token: preHandler проверяет его без реальных секретов.
const TEST_TOKEN = `receipt-api-smoke-${randomUUID()}`;
process.env.QWEN_API_TOKEN = TEST_TOKEN;

const { app } = await import('../apps/api/src/index.ts');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const runTag = `smoke-receipt-api-${randomUUID()}`;
const authHeaders = { authorization: `Bearer ${TEST_TOKEN}` };

// Seed: project/scene/shot/job/node с уникальными ID и тегом для аудита.
async function seedScenario(tag) {
  const [projectId, sceneId, shotId, jobId, nodeId] = Array.from({ length: 5 }, randomUUID);
  await pool.query('insert into projects(id,name) values($1,$2)', [projectId, tag]);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId, projectId, 'receipt-api']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotId, sceneId, 'shot']);
  await pool.query("insert into nodes(id,instance_id,capabilities,status,heartbeat_at) values($1,$2,'{}','online',now())", [nodeId, tag]);
  await pool.query("insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash) values($1,$2,'queued','p',$3,$4)", [jobId, shotId, randomUUID(), randomUUID()]);
  const { PgAttemptRepository } = await import('../apps/api/src/pg-repository.ts');
  const repo = new PgAttemptRepository(pool);
  const attempt = await repo.claim(jobId, nodeId, 60);
  assert.equal(Number(attempt.fencingToken), 1, 'first attempt of a fresh job must carry fencing token 1');
  return { projectId, sceneId, shotId, jobId, nodeId, attempt };
}

async function readAttempt(attemptId) {
  const row = (await pool.query(
    'select state,error_detail,error_at,external_run_id,heartbeat_seq from attempts where id=$1',
    [attemptId],
  )).rows[0];
  assert.ok(row, `attempt row must exist for ${attemptId}`);
  return row;
}

const postReceipt = (attemptId, payload, headers = authHeaders) =>
  app.inject({ method: 'POST', url: `/v1/attempts/${attemptId}/receipt`, payload, headers });

try {
  // === Сценарий 0: bearer preHandler применяется маршрутом без изменений ===
  const s0 = await seedScenario(`${runTag}-0`);
  const backendRunId0 = `backend-run-0-${randomUUID()}`;

  // Без авторизации при заданном QWEN_API_TOKEN — 401, запись не происходит.
  const unauthenticated = await postReceipt(s0.attempt.id, { fencingToken: Number(s0.attempt.fencingToken), externalRunId: backendRunId0 }, {});
  assert.equal(unauthenticated.statusCode, 401, `unauthorized receipt must be rejected with 401 (got ${unauthenticated.statusCode})`);
  assert.equal(unauthenticated.json().code, 'UNAUTHORIZED');
  const afterUnauthenticated = await readAttempt(s0.attempt.id);
  assert.equal(afterUnauthenticated.external_run_id, null, 'unauthorized request must not record anything');

  // Неверный bearer-токен — тот же 401.
  const wrongToken = await postReceipt(s0.attempt.id, { fencingToken: Number(s0.attempt.fencingToken), externalRunId: backendRunId0 }, { authorization: 'Bearer definitely-wrong' });
  assert.equal(wrongToken.statusCode, 401, `wrong-token receipt must be rejected with 401 (got ${wrongToken.statusCode})`);

  // Валидный токен проходит дальше к маршруту.
  const authenticated = await postReceipt(s0.attempt.id, { fencingToken: Number(s0.attempt.fencingToken), externalRunId: backendRunId0 });
  assert.equal(authenticated.statusCode, 200, `valid-token receipt must succeed (got ${authenticated.statusCode}: ${authenticated.body})`);
  const afterAuthenticated = await readAttempt(s0.attempt.id);
  assert.equal(afterAuthenticated.external_run_id, backendRunId0, 'valid-token request must record the backend ID');

  console.log('SCENARIO_0_RESULT', JSON.stringify({
    runTag: `${runTag}-0`,
    ids: { jobId: s0.jobId, attemptId: s0.attempt.id },
    unauthenticatedStatus: unauthenticated.statusCode,
    wrongTokenStatus: wrongToken.statusCode,
    authenticatedStatus: authenticated.statusCode,
    externalRunIdColumn: afterAuthenticated.external_run_id,
  }));

  // === Сценарий 1: 200 первая запись и точный повтор того же ID ===
  const s1 = await seedScenario(`${runTag}-1`);
  const backendRunId1 = `backend-run-1-${randomUUID()}`;

  const beforeFirst = await readAttempt(s1.attempt.id);
  assert.equal(beforeFirst.state, 'leased', 'fresh claim must leave the attempt leased');
  assert.equal(beforeFirst.external_run_id, null, 'external_run_id must start empty');

  const first = await postReceipt(s1.attempt.id, { fencingToken: Number(s1.attempt.fencingToken), externalRunId: backendRunId1 });
  assert.equal(first.statusCode, 200, `first receipt must return 200 (got ${first.statusCode}: ${first.body})`);
  const firstBody = first.json();
  assert.equal(firstBody.attemptId, s1.attempt.id);
  assert.equal(firstBody.jobId, s1.jobId);
  assert.equal(firstBody.externalRunId, backendRunId1, 'route must return the persisted ID');

  const afterFirst = await readAttempt(s1.attempt.id);
  assert.equal(afterFirst.external_run_id, backendRunId1, 'first write must persist the backend ID verbatim');
  assert.equal(afterFirst.state, 'leased', 'receipt must not change attempt state');
  assert.equal(Number(afterFirst.heartbeat_seq), Number(beforeFirst.heartbeat_seq), 'receipt must not touch heartbeat_seq');
  assert.equal(afterFirst.error_detail, null, 'receipt must not write error_detail');

  // Точный повтор того же ID — идемпотентный 200, значение не меняется.
  const repeat = await postReceipt(s1.attempt.id, { fencingToken: Number(s1.attempt.fencingToken), externalRunId: backendRunId1 });
  assert.equal(repeat.statusCode, 200, `exact repeat must return 200 (got ${repeat.statusCode}: ${repeat.body})`);
  assert.equal(repeat.json().externalRunId, backendRunId1, 'idempotent repeat must return the same ID');
  const afterRepeat = await readAttempt(s1.attempt.id);
  assert.equal(afterRepeat.external_run_id, backendRunId1, 'repeat of the same ID must not change the stored value');
  assert.equal(afterRepeat.state, beforeFirst.state, 'repeat must not change attempt state');

  console.log('SCENARIO_1_RESULT', JSON.stringify({
    runTag: `${runTag}-1`,
    ids: { jobId: s1.jobId, attemptId: s1.attempt.id },
    backendRunId: backendRunId1,
    firstStatus: first.statusCode,
    repeatStatus: repeat.statusCode,
    externalRunIdColumn: afterRepeat.external_run_id,
  }));

  // === Сценарий 2: 409 конфликт другого ID / неверный токен / истекшая аренда — без перезаписи ===
  const s2 = await seedScenario(`${runTag}-2`);
  const backendRunId2a = `backend-run-2a-${randomUUID()}`;
  const backendRunId2b = `backend-run-2b-${randomUUID()}`;
  const firstWrite = await postReceipt(s2.attempt.id, { fencingToken: Number(s2.attempt.fencingToken), externalRunId: backendRunId2a });
  assert.equal(firstWrite.statusCode, 200, `setup write must succeed (got ${firstWrite.statusCode}: ${firstWrite.body})`);

  // Другой ID — 409, первый ID остаётся.
  const conflicting = await postReceipt(s2.attempt.id, { fencingToken: Number(s2.attempt.fencingToken), externalRunId: backendRunId2b });
  assert.equal(conflicting.statusCode, 409, `conflicting ID must return 409 (got ${conflicting.statusCode}: ${conflicting.body})`);
  assert.equal(conflicting.json().code, 'FENCING_REJECTED_OR_INVALID_STATE');
  const afterConflict = await readAttempt(s2.attempt.id);
  assert.equal(afterConflict.external_run_id, backendRunId2a, 'conflicting ID must not overwrite the first receipt');

  // Неверный fencing token — 409, значение не меняется.
  const wrongTokenReceipt = await postReceipt(s2.attempt.id, { fencingToken: Number(s2.attempt.fencingToken) + 1, externalRunId: `backend-run-2-wrong-${randomUUID()}` });
  assert.equal(wrongTokenReceipt.statusCode, 409, `wrong token must return 409 (got ${wrongTokenReceipt.statusCode}: ${wrongTokenReceipt.body})`);
  assert.equal(wrongTokenReceipt.json().code, 'FENCING_REJECTED_OR_INVALID_STATE');
  const afterWrongToken = await readAttempt(s2.attempt.id);
  assert.equal(afterWrongToken.external_run_id, backendRunId2a, 'wrong token must not overwrite the stored ID');

  // Идемпотентный повтор того же ID при неверном токене тоже отклоняется.
  const wrongTokenRepeat = await postReceipt(s2.attempt.id, { fencingToken: Number(s2.attempt.fencingToken) + 1, externalRunId: backendRunId2a });
  assert.equal(wrongTokenRepeat.statusCode, 409, `wrong-token repeat must return 409 (got ${wrongTokenRepeat.statusCode}: ${wrongTokenRepeat.body})`);

  // Просроченная аренда: даже верный токен и тот же ID отклоняются без перезаписи.
  const beforeExpired = await readAttempt(s2.attempt.id);
  await pool.query("update attempts set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1", [s2.attempt.id]);
  const expiredLease = await postReceipt(s2.attempt.id, { fencingToken: Number(s2.attempt.fencingToken), externalRunId: backendRunId2a });
  assert.equal(expiredLease.statusCode, 409, `expired lease must return 409 (got ${expiredLease.statusCode}: ${expiredLease.body})`);
  assert.equal(expiredLease.json().code, 'FENCING_REJECTED_OR_INVALID_STATE');
  const afterExpired = await readAttempt(s2.attempt.id);
  assert.equal(afterExpired.external_run_id, backendRunId2a, 'expired lease must not overwrite the stored ID');
  assert.equal(afterExpired.state, beforeExpired.state, 'rejection must not change attempt state');

  // Первая запись при просроченной аренде (null -> ID) тоже отклоняется.
  const s2b = await seedScenario(`${runTag}-2b`);
  await pool.query("update attempts set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1", [s2b.attempt.id]);
  const expiredFirst = await postReceipt(s2b.attempt.id, { fencingToken: Number(s2b.attempt.fencingToken), externalRunId: `backend-run-2b-${randomUUID()}` });
  assert.equal(expiredFirst.statusCode, 409, `expired first write must return 409 (got ${expiredFirst.statusCode}: ${expiredFirst.body})`);
  const afterExpiredFirst = await readAttempt(s2b.attempt.id);
  assert.equal(afterExpiredFirst.external_run_id, null, 'expired lease must block the first write too');

  console.log('SCENARIO_2_RESULT', JSON.stringify({
    runTag: `${runTag}-2`,
    ids: { jobId: s2.jobId, attemptId: s2.attempt.id },
    firstId: backendRunId2a,
    rejectedId: backendRunId2b,
    conflictingStatus: conflicting.statusCode,
    wrongTokenStatus: wrongTokenReceipt.statusCode,
    expiredLeaseStatus: expiredLease.statusCode,
    externalRunIdColumn: afterExpired.external_run_id,
    expiredFirstWriteBlocked: afterExpiredFirst.external_run_id === null,
  }));

  // === Сценарий 3: 400 пустой и отсутствующий ID ===
  const s3 = await seedScenario(`${runTag}-3`);
  const token = Number(s3.attempt.fencingToken);

  const emptyId = await postReceipt(s3.attempt.id, { fencingToken: token, externalRunId: '   ' });
  assert.equal(emptyId.statusCode, 400, `empty ID must return 400 (got ${emptyId.statusCode}: ${emptyId.body})`);
  assert.equal(emptyId.json().code, 'INVALID_EXTERNAL_RUN_ID');

  const missingId = await postReceipt(s3.attempt.id, { fencingToken: token });
  assert.equal(missingId.statusCode, 400, `missing ID must return 400 (got ${missingId.statusCode}: ${missingId.body})`);
  assert.equal(missingId.json().code, 'INVALID_EXTERNAL_RUN_ID');

  const nonStringId = await postReceipt(s3.attempt.id, { fencingToken: token, externalRunId: 42 });
  assert.equal(nonStringId.statusCode, 400, `non-string ID must return 400 (got ${nonStringId.statusCode}: ${nonStringId.body})`);
  assert.equal(nonStringId.json().code, 'INVALID_EXTERNAL_RUN_ID');

  const noBody = await postReceipt(s3.attempt.id, {});
  assert.equal(noBody.statusCode, 400, `empty body must return 400 (got ${noBody.statusCode}: ${noBody.body})`);
  assert.equal(noBody.json().code, 'INVALID_EXTERNAL_RUN_ID');

  const afterInvalid = await readAttempt(s3.attempt.id);
  assert.equal(afterInvalid.external_run_id, null, 'invalid IDs must not record anything');
  assert.equal(afterInvalid.state, 'leased', 'invalid IDs must not change attempt state');

  console.log('SCENARIO_3_RESULT', JSON.stringify({
    runTag: `${runTag}-3`,
    ids: { jobId: s3.jobId, attemptId: s3.attempt.id },
    emptyStatus: emptyId.statusCode,
    missingStatus: missingId.statusCode,
    nonStringStatus: nonStringId.statusCode,
    noBodyStatus: noBody.statusCode,
    externalRunIdColumn: afterInvalid.external_run_id,
  }));

  // === Сценарий 4: memory storage без метода — явный 501 RECEIPT_STORAGE_UNAVAILABLE ===
  // Отдельный процесс с QWEN_STORAGE=memory: InMemoryAttemptRepository не имеет
  // recordExternalRunId, маршрут обязан вернуть 501, а не имитировать успех.
  // QWEN_LOG_LEVEL='silent' подавляет Fastify request logs в дочернем процессе,
  // чтобы stdout содержал только JSON-результат без смешения с логами.
  const memoryProbe = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    process.env.QWEN_STORAGE='memory';
    process.env.QWEN_API_AUTOSTART='false';
    process.env.QWEN_API_TOKEN='${TEST_TOKEN}';
    process.env.QWEN_LOG_LEVEL='silent';
    const { app } = await import('./apps/api/src/index.ts');
    const response = await app.inject({ method: 'POST', url: '/v1/attempts/any-attempt/receipt', payload: { fencingToken: 1, externalRunId: 'memory-probe' }, headers: { authorization: 'Bearer ${TEST_TOKEN}' } });
    console.log(JSON.stringify({ status: response.statusCode, code: response.json().code }));
    await app.close();
  `], { cwd: process.cwd(), encoding: 'utf8', env: process.env });
  const memoryResult = JSON.parse(memoryProbe.trim());
  assert.equal(memoryResult.status, 501, `memory storage must return 501 (got ${memoryResult.status})`);
  assert.equal(memoryResult.code, 'RECEIPT_STORAGE_UNAVAILABLE');

  console.log('SCENARIO_4_RESULT', JSON.stringify({ memoryProbe: memoryResult }));

  // === Сценарий 5: synthetic storage failure -> 500, не 409 ===
  // Временно подменяем recordExternalRunId на генерацию неожиданной ошибки БД.
  // Ожидаем 500 (generic storage error), а не ложный 409 FENCING_REJECTED_OR_INVALID_STATE.
  const s5 = await seedScenario(`${runTag}-5`);
  const { PgAttemptRepository } = await import('../apps/api/src/pg-repository.ts');
  const repoPrototype = Object.getPrototypeOf(await new PgAttemptRepository(pool));
  const originalRecordExternalRunId = repoPrototype.recordExternalRunId;
  try {
    repoPrototype.recordExternalRunId = async () => {
      throw new Error('synthetic storage failure for smoke test');
    };

    const syntheticFailure = await postReceipt(s5.attempt.id, {
      fencingToken: Number(s5.attempt.fencingToken),
      externalRunId: `backend-run-5-${randomUUID()}`,
    });
    assert.equal(syntheticFailure.statusCode, 500, `unexpected storage error must return 500 (got ${syntheticFailure.statusCode}: ${syntheticFailure.body})`);
    assert.notEqual(syntheticFailure.json().code, 'FENCING_REJECTED_OR_INVALID_STATE', 'unexpected storage failure must not masquerade as fencing conflict');
    // Verify no internal text leaked: response body should only contain generic code.
    const bodyText = syntheticFailure.body;
    assert.ok(!bodyText.includes('synthetic'), 'response must not expose internal error message');

    console.log('SCENARIO_5_RESULT', JSON.stringify({
      runTag: `${runTag}-5`,
      ids: { jobId: s5.jobId, attemptId: s5.attempt.id },
      syntheticFailureStatus: syntheticFailure.statusCode,
      code: syntheticFailure.json().code,
    }));
  } finally {
    repoPrototype.recordExternalRunId = originalRecordExternalRunId;
  }

  console.log('OK: POST /v1/attempts/:attemptId/receipt — bearer preHandler unchanged (401 without auth, valid token passes); 200 first write and exact idempotent repeat; 409 FENCING_REJECTED_OR_INVALID_STATE for conflicting ID/wrong token/expired lease without overwrite; 400 INVALID_EXTERNAL_RUN_ID for empty/missing/non-string ID; 501 RECEIPT_STORAGE_UNAVAILABLE on storage without recordExternalRunId (memory); 500 for unexpected storage failures without leaking internal text');
} finally {
  await pool.end();
  await app.close();
  // Тестовые записи НЕ удаляются — остаются в изолированной базе для аудита координатора.
  console.log(`runTag (preserved for audit): ${runTag}`);
}