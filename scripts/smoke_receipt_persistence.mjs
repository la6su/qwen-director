/**
 * smoke_receipt_persistence.mjs — регрессия нижнего слоя persistence backend receipt:
 * PgAttemptRepository.recordExternalRunId(attemptId, fencingToken, externalRunId).
 *
 * Контекст: при недоставке сообщений fail/unknown после истечения аренды и
 * reconcileExpired attempt=unknown, job=reconciling, backend ID нигде не сохранён.
 * Этот smoke проверяет только новый метод recordExternalRunId — колонку
 * attempts.external_run_id (существующая, text). Логика fail/unknown/reconcile
 * не меняется и здесь не трогается.
 *
 * Правила метода под транзакционной блокировкой строки (select ... for update):
 *   - разрешено: null -> непустой ID (первая запись) либо идемпотентный повтор
 *     ТОГО ЖЕ ID (точное совпадение строки, без trim), только при совпадении fencingToken,
 *     state in ('leased','running') и lease_expires_at > clock_timestamp();
 *   - запрещено (ошибка FENCING_REJECTED_OR_INVALID_STATE без перезаписи):
 *     другой ID, неверный токен, состояние не leased/running, истекшая аренда;
 *   - пустой/слишком длинный ID -> INVALID_EXTERNAL_RUN_ID до обращения к БД;
 *   - произвольный backend ID сохраняется побайтово (не превращается в UUID,
 *     не trim-ится), не пишется в error_detail, state и heartbeat_seq не меняются.
 *
 * Сценарии:
 *   1. первая запись истинного ID (leased -> external_run_id записан);
 *   2. повтор того же ID (идемпотентность, значение не меняется);
 *   3. конфликт другого ID — ошибка, первый ID остаётся;
 *   4. неверный токен и просроченный lease — ошибки, ID не меняется;
 *   5. два конкурентных разных ID — максимум один победитель, нет перезаписи;
 *   6. reconcileExpired: ранее записанный ID остаётся в колонке при unknown/reconciling.
 *
 * Только in-process PgAttemptRepository + прямой pg pool; без app.inject, без
 * реальных backend/сервисов/сети. Guard ./lib/test-database.mjs требует
 * QWEN_TEST_DATABASE_URL c loopback-хостом и именем БД *_test.
 * Тестовые записи НЕ удаляются — остаются в изолированной базе для аудита.
 * Запуск: QWEN_TEST_DATABASE_URL=postgresql://.../<db>_test node --import tsx scripts/smoke_receipt_persistence.mjs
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

const runTag = `smoke-receipt-persistence-${randomUUID()}`;

// Seed: project/scene/shot/node/job с уникальными ID и тегом для аудита.
async function seedScenario(tag) {
  const [projectId, sceneId, shotId, jobId, nodeId] = Array.from({ length: 5 }, randomUUID);
  await pool.query('insert into projects(id,name) values($1,$2)', [projectId, tag]);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId, projectId, 'receipt-persistence']);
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

// Ожидание ошибки с точным сообщением; БД при этом не должна менять строку.
async function expectRepoError(fn, message) {
  await assert.rejects(fn, (error) => {
    assert.equal(String(error?.message), message, `expected error ${message}, got ${error?.message}`);
    return true;
  });
}

try {
  // === Сценарий 1: первая запись истинного ID ===
  const s1 = await seedScenario(`${runTag}-1`);
  const backendRunId1 = `backend-run-1-${randomUUID()}`;
  assert.notEqual(backendRunId1, s1.attempt.id, 'backend ID must differ from attempt ID');

  const before1 = await readAttempt(s1.attempt.id);
  assert.equal(before1.state, 'leased', 'fresh claim must leave the attempt leased');
  assert.equal(before1.external_run_id, null, 'external_run_id must start empty');
  assert.equal(Number(before1.heartbeat_seq), 0, 'claim must not touch heartbeat_seq');

  const recorded1 = await repo.recordExternalRunId(s1.attempt.id, Number(s1.attempt.fencingToken), backendRunId1);
  assert.equal(recorded1.attemptId, s1.attempt.id);
  assert.equal(recorded1.jobId, s1.jobId);
  assert.equal(recorded1.externalRunId, backendRunId1, 'recordExternalRunId must return the persisted ID');

  const after1 = await readAttempt(s1.attempt.id);
  assert.equal(after1.external_run_id, backendRunId1, 'first write must persist the backend ID verbatim');
  assert.equal(after1.state, 'leased', 'recordExternalRunId must not change attempt state');
  assert.equal(Number(after1.heartbeat_seq), Number(before1.heartbeat_seq), 'recordExternalRunId must not touch heartbeat_seq');
  assert.equal(after1.error_detail, null, 'recordExternalRunId must not write error_detail');
  assert.equal(after1.error_at, null, 'recordExternalRunId must not write error_at');
  const jobRow1 = await readJob(s1.jobId);
  assert.equal(jobRow1.state, 'leased', 'recordExternalRunId must not change job state');

  // getJobResult and listAttempts must expose external_run_id via the API layer.
  const resultAfterRecord = await repo.getJobResult(s1.jobId);
  assert.ok(resultAfterRecord, 'getJobResult must return a row for the job after recordExternalRunId');
  assert.equal(resultAfterRecord.external_run_id, backendRunId1, 'getJobResult must expose external_run_id verbatim after record');

  const attemptsAfterRecord = await repo.listAttempts(s1.jobId);
  assert.ok(attemptsAfterRecord.length >= 1, 'listAttempts must return at least one attempt');
  const listedAttempt = attemptsAfterRecord.find((a) => a.id === s1.attempt.id);
  assert.ok(listedAttempt, 'listAttempts must include the seeded attempt');
  assert.equal(listedAttempt.external_run_id, backendRunId1, 'listAttempts must expose external_run_id verbatim after record');

  // Arbitrary ID with spaces (no trim) must be preserved and visible via API.
  const s1b = await seedScenario(`${runTag}-1b`);
  const arbitraryId = `comfy/backend run #42 — не UUID, пробелы и юникод`;
  const recordedArbitrary = await repo.recordExternalRunId(s1b.attempt.id, Number(s1b.attempt.fencingToken), arbitraryId);
  assert.equal(recordedArbitrary.externalRunId, arbitraryId, 'arbitrary backend IDs must be preserved verbatim');
  const afterArbitrary = await readAttempt(s1b.attempt.id);
  assert.equal(afterArbitrary.external_run_id, arbitraryId, 'column must store the arbitrary ID without UUID coercion or trimming');

  const resultAfterArbitrary = await repo.getJobResult(s1b.jobId);
  assert.ok(resultAfterArbitrary, 'getJobResult must return a row for the job with arbitrary ID');
  assert.equal(resultAfterArbitrary.external_run_id, arbitraryId, 'getJobResult must expose arbitrary ID verbatim (no trim) after record');

  const attemptsAfterArbitrary = await repo.listAttempts(s1b.jobId);
  const listedArbitrary = attemptsAfterArbitrary.find((a) => a.id === s1b.attempt.id);
  assert.ok(listedArbitrary, 'listAttempts must include the arbitrary-ID attempt');
  assert.equal(listedArbitrary.external_run_id, arbitraryId, 'listAttempts must expose arbitrary ID verbatim (no trim) after record');

  // Legacy attempt without receipt: external_run_id must be null via API.
  const s1c = await seedScenario(`${runTag}-1c`);
  const resultLegacy = await repo.getJobResult(s1c.jobId);
  assert.ok(resultLegacy, 'getJobResult must return a row for legacy job without receipt');
  assert.equal(resultLegacy.external_run_id, null, 'getJobResult must expose null external_run_id for legacy attempt without receipt');

  const attemptsLegacy = await repo.listAttempts(s1c.jobId);
  const listedLegacy = attemptsLegacy.find((a) => a.id === s1c.attempt.id);
  assert.ok(listedLegacy, 'listAttempts must include the legacy attempt');
  assert.equal(listedLegacy.external_run_id, null, 'listAttempts must expose null external_run_id for legacy attempt without receipt');

  // Пустой и слишком длинный ID отклоняются до обращения к БД; строка не меняется.
  const beforeInvalid = await readAttempt(s1b.attempt.id);
  await expectRepoError(() => repo.recordExternalRunId(s1b.attempt.id, Number(s1b.attempt.fencingToken), '   '), 'INVALID_EXTERNAL_RUN_ID');
  await expectRepoError(() => repo.recordExternalRunId(s1b.attempt.id, Number(s1b.attempt.fencingToken), ''), 'INVALID_EXTERNAL_RUN_ID');
  await expectRepoError(() => repo.recordExternalRunId(s1b.attempt.id, Number(s1b.attempt.fencingToken), 'x'.repeat(513)), 'INVALID_EXTERNAL_RUN_ID');
  await expectRepoError(() => repo.recordExternalRunId(s1b.attempt.id, Number(s1b.attempt.fencingToken), 42), 'INVALID_EXTERNAL_RUN_ID');
  const afterInvalid = await readAttempt(s1b.attempt.id);
  assert.equal(afterInvalid.external_run_id, arbitraryId, 'invalid IDs must not overwrite the stored receipt');
  assert.equal(afterInvalid.state, beforeInvalid.state, 'invalid IDs must not change attempt state');

  console.log('SCENARIO_1_RESULT', JSON.stringify({
    runTag: `${runTag}-1`,
    ids: { jobId: s1.jobId, attemptId: s1.attempt.id },
    backendRunId: backendRunId1,
    externalRunIdColumn: after1.external_run_id,
    attemptState: after1.state,
    jobState: jobRow1.state,
    heartbeatSeq: Number(after1.heartbeat_seq),
    errorDetail: after1.error_detail,
    arbitraryIdStored: afterArbitrary.external_run_id === arbitraryId,
  }));

  // === Сценарий 2: повтор того же ID — идемпотентность ===
  const s2 = await seedScenario(`${runTag}-2`);
  const backendRunId2 = `backend-run-2-${randomUUID()}`;
  await repo.recordExternalRunId(s2.attempt.id, Number(s2.attempt.fencingToken), backendRunId2);
  const beforeRepeat = await readAttempt(s2.attempt.id);
  assert.equal(beforeRepeat.external_run_id, backendRunId2, 'first write must persist before the repeat');

  const repeated = await repo.recordExternalRunId(s2.attempt.id, Number(s2.attempt.fencingToken), backendRunId2);
  assert.equal(repeated.externalRunId, backendRunId2, 'idempotent repeat must return the same ID');
  const afterRepeat = await readAttempt(s2.attempt.id);
  assert.equal(afterRepeat.external_run_id, backendRunId2, 'repeat of the same ID must not change the stored value');
  assert.equal(afterRepeat.state, beforeRepeat.state, 'repeat must not change attempt state');
  assert.equal(Number(afterRepeat.heartbeat_seq), Number(beforeRepeat.heartbeat_seq), 'repeat must not touch heartbeat_seq');
  assert.equal(afterRepeat.error_detail, null, 'repeat must not write error_detail');

  // ID с добавленными пробелами — другая строка, конфликтует и не перезаписывает первый.
  const padded = `  ${backendRunId2}  `;
  await expectRepoError(
    () => repo.recordExternalRunId(s2.attempt.id, Number(s2.attempt.fencingToken), padded),
    'FENCING_REJECTED_OR_INVALID_STATE',
  );
  const afterPadded = await readAttempt(s2.attempt.id);
  assert.equal(afterPadded.external_run_id, backendRunId2, 'padded ID must not overwrite the stored value');

  console.log('SCENARIO_2_RESULT', JSON.stringify({
    runTag: `${runTag}-2`,
    ids: { jobId: s2.jobId, attemptId: s2.attempt.id },
    backendRunId: backendRunId2,
    externalRunIdColumn: afterPadded.external_run_id,
    attemptState: afterPadded.state,
  }));

  // === Сценарий 3: конфликт другого ID — ошибка без перезаписи ===
  const s3 = await seedScenario(`${runTag}-3`);
  const backendRunId3a = `backend-run-3a-${randomUUID()}`;
  const backendRunId3b = `backend-run-3b-${randomUUID()}`;
  await repo.recordExternalRunId(s3.attempt.id, Number(s3.attempt.fencingToken), backendRunId3a);
  const beforeConflict = await readAttempt(s3.attempt.id);
  assert.equal(beforeConflict.external_run_id, backendRunId3a, 'first ID must be stored before the conflict');

  await expectRepoError(
    () => repo.recordExternalRunId(s3.attempt.id, Number(s3.attempt.fencingToken), backendRunId3b),
    'FENCING_REJECTED_OR_INVALID_STATE',
  );
  const afterConflict = await readAttempt(s3.attempt.id);
  assert.equal(afterConflict.external_run_id, backendRunId3a, 'conflicting ID must not overwrite the first receipt');
  assert.equal(afterConflict.state, beforeConflict.state, 'conflict must not change attempt state');
  assert.equal(Number(afterConflict.heartbeat_seq), Number(beforeConflict.heartbeat_seq), 'conflict must not touch heartbeat_seq');
  assert.equal(afterConflict.error_detail, null, 'conflict must not write error_detail');

  console.log('SCENARIO_3_RESULT', JSON.stringify({
    runTag: `${runTag}-3`,
    ids: { jobId: s3.jobId, attemptId: s3.attempt.id },
    firstId: backendRunId3a,
    rejectedId: backendRunId3b,
    externalRunIdColumn: afterConflict.external_run_id,
  }));

  // === Сценарий 4: неверный токен и просроченный lease — ID не меняется ===
  const s4 = await seedScenario(`${runTag}-4`);
  const backendRunId4 = `backend-run-4-${randomUUID()}`;
  await repo.recordExternalRunId(s4.attempt.id, Number(s4.attempt.fencingToken), backendRunId4);
  const beforeWrongToken = await readAttempt(s4.attempt.id);
  assert.equal(beforeWrongToken.external_run_id, backendRunId4, 'receipt must be stored before token/lease checks');

  // Неверный fencing token.
  await expectRepoError(
    () => repo.recordExternalRunId(s4.attempt.id, Number(s4.attempt.fencingToken) + 1, `backend-run-4-wrong-${randomUUID()}`),
    'FENCING_REJECTED_OR_INVALID_STATE',
  );
  const afterWrongToken = await readAttempt(s4.attempt.id);
  assert.equal(afterWrongToken.external_run_id, backendRunId4, 'wrong token must not overwrite or change the stored ID');

  // Идемпотентный повтор того же ID при неверном токене тоже отклоняется.
  await expectRepoError(
    () => repo.recordExternalRunId(s4.attempt.id, Number(s4.attempt.fencingToken) + 1, backendRunId4),
    'FENCING_REJECTED_OR_INVALID_STATE',
  );
  const afterWrongTokenRepeat = await readAttempt(s4.attempt.id);
  assert.equal(afterWrongTokenRepeat.external_run_id, backendRunId4, 'wrong-token repeat must not change the stored ID');

  // Просроченная аренда: даже верный токен и тот же ID отклоняются.
  await pool.query("update attempts set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1", [s4.attempt.id]);
  await expectRepoError(
    () => repo.recordExternalRunId(s4.attempt.id, Number(s4.attempt.fencingToken), backendRunId4),
    'FENCING_REJECTED_OR_INVALID_STATE',
  );
  const afterExpired = await readAttempt(s4.attempt.id);
  assert.equal(afterExpired.external_run_id, backendRunId4, 'expired lease must not overwrite the stored ID');
  assert.equal(afterExpired.state, beforeWrongToken.state, 'expired-lease rejection must not change attempt state');

  // Первая запись при просроченной аренде (null -> ID) тоже отклоняется.
  const s4b = await seedScenario(`${runTag}-4b`);
  await pool.query("update attempts set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1", [s4b.attempt.id]);
  await expectRepoError(
    () => repo.recordExternalRunId(s4b.attempt.id, Number(s4b.attempt.fencingToken), `backend-run-4b-${randomUUID()}`),
    'FENCING_REJECTED_OR_INVALID_STATE',
  );
  const afterExpiredFirst = await readAttempt(s4b.attempt.id);
  assert.equal(afterExpiredFirst.external_run_id, null, 'expired lease must block the first write too');

  console.log('SCENARIO_4_RESULT', JSON.stringify({
    runTag: `${runTag}-4`,
    ids: { jobId: s4.jobId, attemptId: s4.attempt.id },
    backendRunId: backendRunId4,
    externalRunIdColumn: afterExpired.external_run_id,
    expiredFirstWriteBlocked: afterExpiredFirst.external_run_id === null,
  }));

  // === Сценарий 5: два конкурентных разных ID — максимум один победитель ===
  const s5 = await seedScenario(`${runTag}-5`);
  const backendRunId5a = `backend-run-5a-${randomUUID()}`;
  const backendRunId5b = `backend-run-5b-${randomUUID()}`;
  assert.notEqual(backendRunId5a, backendRunId5b, 'competing IDs must differ');

  // Promise.all: обе транзакции стартуют одновременно; row lock сериализует их.
  const raceResults = await Promise.allSettled([
    repo.recordExternalRunId(s5.attempt.id, Number(s5.attempt.fencingToken), backendRunId5a),
    repo.recordExternalRunId(s5.attempt.id, Number(s5.attempt.fencingToken), backendRunId5b),
  ]);
  const winners = raceResults.filter((r) => r.status === 'fulfilled');
  const losers = raceResults.filter((r) => r.status === 'rejected');
  assert.equal(winners.length, 1, `exactly one competing receipt may win (got ${winners.length})`);
  assert.equal(losers.length, 1, `exactly one competing receipt must be rejected (got ${losers.length})`);
  assert.equal(String(losers[0].reason?.message), 'FENCING_REJECTED_OR_INVALID_STATE', 'loser must be rejected without overwrite');

  const winnerId = winners[0].value.externalRunId;
  assert.ok(winnerId === backendRunId5a || winnerId === backendRunId5b, `winner must be one of the two competing IDs (got ${winnerId})`);

  const afterRace = await readAttempt(s5.attempt.id);
  assert.equal(afterRace.external_run_id, winnerId, 'stored ID must be exactly the winner — no overwrite by the loser');
  assert.notEqual(afterRace.external_run_id, winnerId === backendRunId5a ? backendRunId5b : backendRunId5a, 'loser ID must not appear in the column');
  assert.equal(afterRace.state, 'leased', 'race must not change attempt state');
  assert.equal(Number(afterRace.heartbeat_seq), 0, 'race must not touch heartbeat_seq');
  assert.equal(afterRace.error_detail, null, 'race must not write error_detail');

  console.log('SCENARIO_5_RESULT', JSON.stringify({
    runTag: `${runTag}-5`,
    ids: { jobId: s5.jobId, attemptId: s5.attempt.id },
    competingIds: [backendRunId5a, backendRunId5b],
    winnerId,
    externalRunIdColumn: afterRace.external_run_id,
    winners: winners.length,
    losers: losers.length,
  }));

  // === Сценарий 6: reconcileExpired сохраняет ранее записанный ID ===
  const s6 = await seedScenario(`${runTag}-6`);
  const backendRunId6 = `backend-run-6-${randomUUID()}`;
  await repo.recordExternalRunId(s6.attempt.id, Number(s6.attempt.fencingToken), backendRunId6);
  const beforeReconcile = await readAttempt(s6.attempt.id);
  assert.equal(beforeReconcile.external_run_id, backendRunId6, 'receipt must be stored before reconciliation');

  // Просрочиваем аренду и запускаем sweep — attempt -> unknown, job -> reconciling.
  await pool.query("update attempts set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1", [s6.attempt.id]);
  const reconciled = await repo.reconcileExpired();
  assert.ok(reconciled.attempts.includes(s6.attempt.id), 'reconcileExpired must sweep the expired attempt');

  const afterReconcile = await readAttempt(s6.attempt.id);
  assert.equal(afterReconcile.state, 'unknown', 'expired attempt must become unknown');
  assert.equal(afterReconcile.external_run_id, backendRunId6, 'reconcileExpired must preserve the previously stored backend ID');
  const jobRow6 = await readJob(s6.jobId);
  assert.equal(jobRow6.state, 'reconciling', 'job must be reconciling after the sweep');

  // getJobResult and listAttempts must still expose external_run_id after reconcileExpired.
  const resultAfterReconcile = await repo.getJobResult(s6.jobId);
  assert.ok(resultAfterReconcile, 'getJobResult must return a row for the job after reconcileExpired');
  assert.equal(resultAfterReconcile.external_run_id, backendRunId6, 'getJobResult must expose external_run_id verbatim after reconcileExpired');

  const attemptsAfterReconcile = await repo.listAttempts(s6.jobId);
  const listedAfterReconcile = attemptsAfterReconcile.find((a) => a.id === s6.attempt.id);
  assert.ok(listedAfterReconcile, 'listAttempts must include the reconciled attempt');
  assert.equal(listedAfterReconcile.external_run_id, backendRunId6, 'listAttempts must expose external_run_id verbatim after reconcileExpired');

  console.log('SCENARIO_6_RESULT', JSON.stringify({
    runTag: `${runTag}-6`,
    ids: { jobId: s6.jobId, attemptId: s6.attempt.id },
    backendRunId: backendRunId6,
    attemptState: afterReconcile.state,
    jobState: jobRow6.state,
    externalRunIdColumn: afterReconcile.external_run_id,
  }));

  console.log('OK: recordExternalRunId persists the backend receipt under row lock — first write, idempotent repeat (exact match only), conflict/wrong-token/expired-lease/padded-ID rejected without overwrite, concurrent race yields one winner, reconcileExpired preserves the stored ID; arbitrary IDs kept verbatim byte-for-byte, no error_detail/state/heartbeat_seq side effects');
} finally {
  await pool.end();
  // Тестовые записи НЕ удаляются — остаются в изолированной базе для аудита координатора.
  console.log(`runTag (preserved for audit): ${runTag}`);
}