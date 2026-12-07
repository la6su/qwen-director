/**
 * smoke_pg_api_query.mjs — интеграционный тест: POST /v1/jobs и cancel с query string.
 *
 * Проверяет:
 * 1. POST /v1/jobs (без query) создаёт запись в PostgreSQL, возвращает 201 + jobId.
 * 2. POST /v1/jobs?trace=1 создаёт запись в PostgreSQL, возвращает 201 + jobId.
 * 3. Повтор с тем же idempotencyKey/requestHash (с query или без) → replayed=true, тот же ID.
 * 4. Cancel с query (?trace=1) для queued job → 200, state=cancelled в БД.
 * 5. Cancel без query для queued job → 200, state=cancelled в БД.
 * 6. Cancel неизвестного job → 409 (INVALID_STATE — фактическое поведение pg-jobs.cancel).
 * 7. Ошибки входа на create (отсутствует обязательное поле) → 400, без записи в БД.
 * 8. Сквозной кейс: create c ?source=test → approve стандартным POST → cancel с ?trace=1 → cancelled в БД.
 * 9. Фиктивный unknown query не меняет выбранное хранилище (postgres-ветка активна).
 * 10. Memory-mode негативная/регрессионная проверка (отдельный subprocess).
 *
 * Очистка: удаляются только собственные случайные UUID.
 * Первый импорт: scripts/lib/test-database.mjs (обязательно).
 *
 * Запуск: node --import tsx scripts/smoke_pg_api_query.mjs
 */

import './lib/test-database.mjs';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import pg from 'pg';

process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

// Синтетические UUID — удаляем только их при очистке.
const projectIds = [];
const sceneIds = [];
const shotIds = [];
const returnedJobIds = [];

let app;
let exitCode = 0;

try {
  // --- импорт app (postgres-режим, без автозапуска) ---
  const mod = await import('../apps/api/src/index.ts');
  app = mod.app;

  // ============================================================
  // БЛОК A: PostgreSQL — create с query и без query
  // ============================================================

  // Seed для блока A
  const projectIdA = randomUUID(); projectIds.push(projectIdA);
  const sceneIdA = randomUUID(); sceneIds.push(sceneIdA);
  const shotIdA = randomUUID(); shotIds.push(shotIdA);
  await pool.query('insert into projects(id,name) values($1,$2)', [projectIdA, `smoke-query-project-${randomUUID().slice(0,8)}`]);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneIdA, projectIdA, 'smoke-scene']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotIdA, sceneIdA, 'smoke-shot']);

  const planHash = createHash('sha256').update(`smoke-plan-${randomUUID()}`).digest('hex');
  const requestHash = createHash('sha256').update(`smoke-request-${randomUUID()}`).digest('hex');
  const idempotencyKey = `smoke-key-${randomUUID()}`;

  // A1: POST /v1/jobs без query → 201, запись в БД
  const bodyPlain = { shotId: shotIdA, planHash, idempotencyKey, requestHash, adapterId: 'llama.cpp' };
  const resPlain = await app.inject({ method: 'POST', url: '/v1/jobs', payload: bodyPlain });
  assert.equal(resPlain.statusCode, 201, `A1 plain create: expected 201, got ${resPlain.statusCode}: ${resPlain.body}`);
  const jobIdPlain = resPlain.json().jobId;
  returnedJobIds.push(jobIdPlain);
  const dbRowPlain = (await pool.query('select id,state,shot_id,plan_hash,request_hash from jobs where id=$1', [jobIdPlain])).rows[0];
  assert.ok(dbRowPlain, 'A1: no jobs row found after plain create');
  assert.equal(dbRowPlain.state, 'awaiting_approval', 'A1: expected awaiting_approval');
  assert.equal(dbRowPlain.shot_id, shotIdA, 'A1: shot_id mismatch');

  // A2: POST /v1/jobs?trace=1 → 201, запись в БД (другой idempotencyKey)
  const requestHash2 = createHash('sha256').update(`smoke-request2-${randomUUID()}`).digest('hex');
  const idempotencyKey2 = `smoke-key2-${randomUUID()}`;
  const bodyQuery = { shotId: shotIdA, planHash, idempotencyKey: idempotencyKey2, requestHash: requestHash2, adapterId: 'llama.cpp' };
  const resQuery = await app.inject({ method: 'POST', url: '/v1/jobs?trace=1', payload: bodyQuery });
  assert.equal(resQuery.statusCode, 201, `A2 query create: expected 201, got ${resQuery.statusCode}: ${resQuery.body}`);
  const jobIdQuery = resQuery.json().jobId;
  returnedJobIds.push(jobIdQuery);
  const dbRowQuery = (await pool.query('select id,state from jobs where id=$1', [jobIdQuery])).rows[0];
  assert.ok(dbRowQuery, 'A2: no jobs row found after query create');
  assert.equal(dbRowQuery.state, 'awaiting_approval', 'A2: expected awaiting_approval');

  // A3: повтор с тем же idempotencyKey/requestHash (без query) → replayed=true, тот же ID
  const resReplayPlain = await app.inject({ method: 'POST', url: '/v1/jobs', payload: bodyPlain });
  assert.equal(resReplayPlain.statusCode, 200, `A3 replay plain: expected 200, got ${resReplayPlain.statusCode}: ${resReplayPlain.body}`);
  assert.equal(resReplayPlain.json().jobId, jobIdPlain, 'A3: replayed jobId mismatch');
  assert.equal(resReplayPlain.json().replayed, true, 'A3: expected replayed=true');

  // A4: повтор с тем же idempotencyKey/requestHash (с query) → replayed=true, тот же ID
  const resReplayQuery = await app.inject({ method: 'POST', url: '/v1/jobs?trace=1&debug=1', payload: bodyPlain });
  assert.equal(resReplayQuery.statusCode, 200, `A4 replay query: expected 200, got ${resReplayQuery.statusCode}: ${resReplayQuery.body}`);
  assert.equal(resReplayQuery.json().jobId, jobIdPlain, 'A4: replayed jobId mismatch');
  assert.equal(resReplayQuery.json().replayed, true, 'A4: expected replayed=true');

  // A5: IDEMPOTENCY_CONFLICT — тот же idempotencyKey, другой requestHash → 409
  const resConflict = await app.inject({ method: 'POST', url: '/v1/jobs?x=1', payload: { ...bodyPlain, requestHash: createHash('sha256').update(`conflict-${randomUUID()}`).digest('hex') } });
  assert.equal(resConflict.statusCode, 409, `A5 conflict: expected 409, got ${resConflict.statusCode}: ${resConflict.body}`);

  // A6: ошибки входа — отсутствует обязательное поле → 400, без записи в БД
  const countBefore = (await pool.query('select count(*) from jobs where shot_id=$1', [shotIdA])).rows[0].count;
  const resBadInput = await app.inject({ method: 'POST', url: '/v1/jobs?trace=1', payload: { shotId: shotIdA, planHash, idempotencyKey: `bad-${randomUUID()}` } });
  assert.equal(resBadInput.statusCode, 400, `A6 bad input: expected 400, got ${resBadInput.statusCode}: ${resBadInput.body}`);
  const countAfter = (await pool.query('select count(*) from jobs where shot_id=$1', [shotIdA])).rows[0].count;
  assert.equal(countBefore, countAfter, 'A6: bad input should not create a job row');

  // ============================================================
  // БЛОК B: PostgreSQL — cancel с query и без query
  // ============================================================

  // Seed для блока B: два queued jobs (минуя approve)
  const projectIdB = randomUUID(); projectIds.push(projectIdB);
  const sceneIdB = randomUUID(); sceneIds.push(sceneIdB);
  const shotIdB = randomUUID(); shotIds.push(shotIdB);
  await pool.query('insert into projects(id,name) values($1,$2)', [projectIdB, `smoke-cancel-project-${randomUUID().slice(0,8)}`]);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneIdB, projectIdB, 'cancel-scene']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotIdB, sceneIdB, 'cancel-shot']);

  const jobIdB1 = randomUUID(); returnedJobIds.push(jobIdB1);
  const jobIdB2 = randomUUID(); returnedJobIds.push(jobIdB2);
  await pool.query(
    `insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,required_capabilities,adapter_id,plan_json,origin,director_created_catalog)
     values($1,$2,'queued',$3,$4,$5,$6,$7,$8,'user',false)`,
    [jobIdB1, shotIdB, 'smoke-plan-cancel', `smoke-cancel-key-${randomUUID()}`, 'smoke-cancel-req', '{}', 'llama.cpp', '{}']
  );
  await pool.query(
    `insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,required_capabilities,adapter_id,plan_json,origin,director_created_catalog)
     values($1,$2,'queued',$3,$4,$5,$6,$7,$8,'user',false)`,
    [jobIdB2, shotIdB, 'smoke-plan-cancel2', `smoke-cancel-key2-${randomUUID()}`, 'smoke-cancel-req2', '{}', 'llama.cpp', '{}']
  );

  // B1: cancel без query → 200, state=cancelled в БД
  const resCancelPlain = await app.inject({ method: 'POST', url: `/v1/jobs/${jobIdB1}/cancel` });
  assert.equal(resCancelPlain.statusCode, 200, `B1 plain cancel: expected 200, got ${resCancelPlain.statusCode}: ${resCancelPlain.body}`);
  const dbStateB1 = (await pool.query('select state from jobs where id=$1', [jobIdB1])).rows[0]?.state;
  assert.equal(dbStateB1, 'cancelled', `B1: expected cancelled in DB, got ${dbStateB1}`);

  // B2: cancel с ?trace=1 → 200, state=cancelled в БД
  const resCancelQuery = await app.inject({ method: 'POST', url: `/v1/jobs/${jobIdB2}/cancel?trace=1` });
  assert.equal(resCancelQuery.statusCode, 200, `B2 query cancel: expected 200, got ${resCancelQuery.statusCode}: ${resCancelQuery.body}`);
  const dbStateB2 = (await pool.query('select state from jobs where id=$1', [jobIdB2])).rows[0]?.state;
  assert.equal(dbStateB2, 'cancelled', `B2: expected cancelled in DB, got ${dbStateB2}`);

  // B3: cancel неизвестного job — pg-jobs.cancel выбрасывает INVALID_STATE при rowCount=0,
  // что маппится в 409 в preHandler. Это фактическое поведение PostgreSQL-ветки.
  const unknownJobId = randomUUID();
  const resCancelUnknown = await app.inject({ method: 'POST', url: `/v1/jobs/${unknownJobId}/cancel?trace=1` });
  assert.equal(resCancelUnknown.statusCode, 409, `B3 unknown cancel: expected 409 (INVALID_STATE), got ${resCancelUnknown.statusCode}: ${resCancelUnknown.body}`);

  // ============================================================
  // БЛОК C: сквозной кейс — create c ?source=test → approve → cancel с ?trace=1
  // ============================================================

  const projectIdC = randomUUID(); projectIds.push(projectIdC);
  const sceneIdC = randomUUID(); sceneIds.push(sceneIdC);
  const shotIdC = randomUUID(); shotIds.push(shotIdC);
  await pool.query('insert into projects(id,name) values($1,$2)', [projectIdC, `smoke-e2e-project-${randomUUID().slice(0,8)}`]);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneIdC, projectIdC, 'e2e-scene']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotIdC, sceneIdC, 'e2e-shot']);

  const planHashC = createHash('sha256').update(`smoke-e2e-plan-${randomUUID()}`).digest('hex');
  const requestHashC = createHash('sha256').update(`smoke-e2e-request-${randomUUID()}`).digest('hex');
  const idempotencyKeyC = `smoke-e2e-key-${randomUUID()}`;

  // C1: create c ?source=test → 201, запись в БД
  const resCreateC = await app.inject({ method: 'POST', url: '/v1/jobs?source=test', payload: { shotId: shotIdC, planHash: planHashC, idempotencyKey: idempotencyKeyC, requestHash: requestHashC, adapterId: 'llama.cpp' } });
  assert.equal(resCreateC.statusCode, 201, `C1 create with query: expected 201, got ${resCreateC.statusCode}: ${resCreateC.body}`);
  const jobIdC = resCreateC.json().jobId;
  returnedJobIds.push(jobIdC);
  assert.equal((await pool.query('select state from jobs where id=$1', [jobIdC])).rows[0]?.state, 'awaiting_approval', 'C1: expected awaiting_approval');

  // C2: approve стандартным POST (без query) → 200, state=queued
  const resApproveC = await app.inject({ method: 'POST', url: `/v1/jobs/${jobIdC}/approve`, payload: { planHash: planHashC, actor: 'smoke-test' } });
  assert.equal(resApproveC.statusCode, 200, `C2 approve: expected 200, got ${resApproveC.statusCode}: ${resApproveC.body}`);
  assert.equal((await pool.query('select state from jobs where id=$1', [jobIdC])).rows[0]?.state, 'queued', 'C2: expected queued');

  // C3: cancel с ?trace=1 → 200, state=cancelled в БД
  const resCancelC = await app.inject({ method: 'POST', url: `/v1/jobs/${jobIdC}/cancel?trace=1` });
  assert.equal(resCancelC.statusCode, 200, `C3 cancel with query: expected 200, got ${resCancelC.statusCode}: ${resCancelC.body}`);
  const dbStateC = (await pool.query('select state from jobs where id=$1', [jobIdC])).rows[0]?.state;
  assert.equal(dbStateC, 'cancelled', `C3: expected cancelled in DB, got ${dbStateC}`);

  // C4: фиктивный unknown query не меняет хранилище (postgres-ветка активна)
  const dbRowC = (await pool.query('select id from jobs where id=$1', [jobIdC])).rows[0];
  assert.ok(dbRowC, 'C4: job must exist in PostgreSQL (postgres storage active)');

  // ============================================================
  // БЛОК D: memory-mode негативная/регрессионная проверка (subprocess)
  // ============================================================

  await app.close();

  // Запускаем memory-тесты в отдельном процессе, чтобы избежать кэширования модуля.
  // Используем абсолютный путь к index.ts, чтобы subprocess не зависел от cwd.
  const indexPath = new URL('../apps/api/src/index.ts', import.meta.url).pathname;
  const memScript = `
    import assert from 'node:assert/strict';
    process.env.QWEN_STORAGE='memory';
    process.env.QWEN_API_AUTOSTART='false';
    process.env.QWEN_API_TOKEN='smoke-memory-token';
    const { app } = await import('${indexPath}');
    try {
      // D1: auth — запрос без токена → 401
      assert.equal((await app.inject({method:'POST',url:'/v1/jobs?trace=1',payload:{shotId:'s1',planHash:'p1',idempotencyKey:'k1',requestHash:'r1'}})).statusCode, 401, 'D1');
      // D2: auth — запрос с правильным токеном → не 401
      const d2 = await app.inject({method:'POST',url:'/v1/jobs?trace=1',headers:{authorization:'Bearer smoke-memory-token'},payload:{shotId:'s1',planHash:'p1',idempotencyKey:'k1',requestHash:'r1'}});
      assert.notEqual(d2.statusCode, 401, 'D2');
      // D3: invalid input с query → 400 (memory-mode)
      assert.equal((await app.inject({method:'POST',url:'/v1/jobs?trace=1',headers:{authorization:'Bearer smoke-memory-token'},payload:{shotId:'s1'}})).statusCode, 400, 'D3');
      // D4: idempotency conflict в memory-mode с query → 409
      const memBody={shotId:'smoke-shot-d',planHash:'plan-d',idempotencyKey:'key-d',requestHash:'req-d'};
      const d4create=await app.inject({method:'POST',url:'/v1/jobs?trace=1',headers:{authorization:'Bearer smoke-memory-token'},payload:memBody});
      assert.equal(d4create.statusCode,201,'D4 create');
      assert.equal((await app.inject({method:'POST',url:'/v1/jobs?trace=1',headers:{authorization:'Bearer smoke-memory-token'},payload:{...memBody,requestHash:'req-different'}})).statusCode,409,'D4 conflict');
      // D5: cancel в memory-mode с query → 200
      const jobIdMem=d4create.json().jobId;
      await app.inject({method:'POST',url:'/v1/jobs/'+jobIdMem+'/approve',headers:{authorization:'Bearer smoke-memory-token'},payload:{planHash:'plan-d',actor:'smoke'}});
      assert.equal((await app.inject({method:'POST',url:'/v1/jobs/'+jobIdMem+'/cancel?trace=1',headers:{authorization:'Bearer smoke-memory-token'}})).statusCode,200,'D5');
      // D6: health с query требует auth (существующее поведение auth hook)
      // Без токена → 401, с токеном → 200
      assert.equal((await app.inject({method:'GET',url:'/health?trace=1'})).statusCode,401,'D6 no-auth');
      assert.equal((await app.inject({method:'GET',url:'/health?trace=1',headers:{authorization:'Bearer smoke-memory-token'}})).statusCode,200,'D6 with-auth');
      console.log('OK: memory-mode checks passed');
    } finally { await app.close(); }
  `;

  try {
    execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', memScript], {
      cwd: process.cwd(),
      env: { ...process.env, QWEN_STORAGE: 'memory', QWEN_API_AUTOSTART: 'false', QWEN_API_TOKEN: 'smoke-memory-token' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (memErr) {
    const stderr = memErr.stderr?.toString() ?? '';
    throw new Error(`D-block memory subprocess failed:\n${stderr}`);
  }

  console.log('OK: smoke_pg_api_query — all PostgreSQL and memory-mode checks passed');

} catch (err) {
  console.error('FAIL:', err.message);
  if (err.cause) console.error('CAUSE:', err.cause.message);
  exitCode = 1;
} finally {
  // --- очистка: удаляем только свои случайные UUID ---
  try {
    for (const jobId of returnedJobIds) {
      await pool.query('delete from attempt_manifests where attempt_id in (select id from attempts where job_id=$1)', [jobId]);
      await pool.query('delete from attempts where job_id=$1', [jobId]);
      await pool.query('delete from approvals where job_id=$1', [jobId]);
      await pool.query('delete from jobs where id=$1', [jobId]);
    }
    for (const shotId of shotIds) {
      await pool.query('delete from shots where id=$1', [shotId]);
    }
    for (const sceneId of sceneIds) {
      await pool.query('delete from scenes where id=$1', [sceneId]);
    }
    for (const projectId of projectIds) {
      await pool.query('delete from projects where id=$1', [projectId]);
    }
  } catch (cleanupErr) {
    console.error('CLEANUP WARNING:', cleanupErr.message);
  }

  if (app && !app.closed) await app.close();
  await pool.end();
}

process.exit(exitCode);