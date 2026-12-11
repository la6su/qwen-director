/**
 * smoke_fail_report_reconcile.mjs — регрессия: потеря подтверждения failure-отчёта (ack POST /cancel)
 * при реальном PgAttemptRepository и реальных HttpExecutionHooks.
 *
 * Адаптер тестовый: submit возвращает receipt с externalRunId, отличным от ID попытки; poll → failed.
 * execute() бросает ошибку backend-failure и вызывает hooks.fail → POST /v1/attempts/:id/cancel через app.inject.
 *
 * Вариант A (PostgreSQL): первый POST /cancel доведён до app.inject и получил 200 — БД записала failed;
 *   затем смоделирована потеря ack-ответа через throw. execute() превращает это в ExternalRunUnknownError
 *   (FAILURE_REPORT_UNREACHABLE) и вызывает hooks.unknown → POST /unknown, но attempt уже 'failed',
 *   поэтому API отвечает 409 и запись не перезаписывается. Конечные states: failed/failed;
 *   ровно один cancel и один unknown; error_detail остался от fail(), backend ID не подмешан.
 *
 * Вариант B (PostgreSQL): первый POST /cancel смоделирован как transport throw ДО app.inject — БД не видела
 *   отчёта, attempt остаётся 'running'. execute() маршрутизирует в hooks.unknown; следующий POST /unknown
 *   реально проходит через app.inject: attempt → unknown, job → reconciling, backend ID в error_detail.
 *   Конечные states: unknown/reconciling; ровно один cancel и один unknown.
 *
 * Все HTTP подменены mock fetch + app.inject (без слушателей и сети). Миграции уже применены.
 * Тестовые записи НЕ удаляются — остаются в изолированной базе для аудита.
 * Запуск: QWEN_TEST_DATABASE_URL=postgresql://.../<db>_test node --import tsx scripts/smoke_fail_report_reconcile.mjs
 */

import './lib/test-database.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { execute, ExternalRunUnknownError } from '../apps/worker/src/executor.ts';
import { HttpExecutionHooks } from '../apps/worker/src/http-hooks.ts';

// Env до динамического импорта app: postgres-режим, без автозапуска, без TLS, без токена.
const assetRoot = await mkdtemp(join(tmpdir(), 'qwendirector-fail-report-reconcile-'));
process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';
process.env.QWEN_LOG_LEVEL = 'error';
process.env.QWEN_ASSET_ROOT = assetRoot;
delete process.env.QWEN_API_TOKEN;
delete process.env.QWEN_TLS_CERT_FILE;
delete process.env.QWEN_TLS_KEY_FILE;

const { app } = await import('../apps/api/src/index.ts');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const runTag = `smoke-fail-report-reconcile-${randomUUID()}`;
const backendFailureMessage = 'SMOKE_BACKEND_EXECUTION_ERROR';

// Тестовый адаптер: receipt.externalRunId ≠ attempt ID, poll всегда failed.
// Счётчики submitCount/pollCount инкрементируются здесь, а не в mock fetch.
function makeAdapter(externalRunId) {
  return {
    async prepare() {},
    async submit() { submitCount++; return { externalRunId }; },
    async poll() { pollCount++; return { state: 'failed', error: backendFailureMessage }; },
    async collect() { throw new Error('collect must not run on failed execution'); },
    async cancel() { throw new Error('adapter.cancel must not run — failure path uses hooks.fail'); },
  };
}

// Граф image-generate: 4 обязательных класса для boundary workbenchKind='image-generate'.
const graph = {
  '1': { class_type: 'TextEncodeQwenImage21', inputs: {} },
  '4': { class_type: 'EmptyLatentImage', inputs: {} },
  '7': { class_type: 'KSampler', inputs: {} },
  '9': { class_type: 'SaveImageAdvanced', inputs: {} },
};
const requiredClasses = Object.values(graph).map((n) => n.class_type).sort();

async function seedScenario(tag) {
  const [projectId, sceneId, shotId, jobId, nodeId] = Array.from({ length: 5 }, randomUUID);
  const probeId = randomUUID();
  const backendId = randomUUID();
  const planHash = `plan-${randomUUID()}`;
  await pool.query('insert into projects(id,name) values($1,$2)', [projectId, tag]);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId, projectId, 'fail-report-reconcile']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotId, sceneId, 'shot']);
  await pool.query(
    "insert into nodes(id,instance_id,capabilities,status,heartbeat_at) values($1,$2,$3,'online',now())",
    [nodeId, tag, { comfyInventory: { version: 1, probeId, backendId, checkedAt: new Date().toISOString(), classes: requiredClasses } }],
  );
  await pool.query(
    "insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,adapter_id,required_capabilities,plan_json) values($1,$2,'awaiting_approval',$3,$4,$5,'comfyui',$6,$7)",
    [jobId, shotId, planHash, randomUUID(), randomUUID(),
      { comfyInventory: { version: 1, classes: requiredClasses } },
      { workflowProfile: { graph, boundary: { workbenchKind: 'image-generate' } } }],
  );
  const { PgAttemptRepository } = await import('../apps/api/src/pg-repository.ts');
  const repo = new PgAttemptRepository(pool);
  await repo.jobs.approve(jobId, planHash, 'smoke-fail-report-reconcile');
  const attempt = await repo.claim(jobId, nodeId, 60, probeId);
  assert.equal(Number(attempt.fencingToken), 1, 'first attempt of a fresh job must carry fencing token 1');
  return { projectId, sceneId, shotId, jobId, nodeId, probeId, backendId, planHash, repo, attempt };
}

let cancelInjectCount = 0;
let unknownInjectCount = 0;
let submitCount = 0;
let pollCount = 0;

const originalFetch = globalThis.fetch;

try {
  // === Вариант A: ack потерян ПОСЛЕ записи failed в БД ===

  const scenarioA = await seedScenario(`${runTag}-A`);
  const backendRunIdA = `backend-run-a-${randomUUID()}`;
  assert.notEqual(backendRunIdA, scenarioA.attempt.id, 'backend ID must differ from attempt ID');
  const ctxA = { jobId: scenarioA.jobId, attemptId: scenarioA.attempt.id, fencingToken: Number(scenarioA.attempt.fencingToken), planHash: scenarioA.planHash };
  const hooksA = new HttpExecutionHooks('http://api.inject.local');

  let cancelAckLostAfterPersist = false;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.inject.local') {
      const pathname = url.pathname;
      if (pathname.endsWith('/cancel')) {
        cancelInjectCount++;
        const result = await app.inject({
          method: init?.method ?? 'POST',
          url: pathname + url.search,
          payload: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        if (result.statusCode === 200 && !cancelAckLostAfterPersist) {
          // Первый отчёт persist'ился (БД записала failed); теряем только ack-ответ.
          cancelAckLostAfterPersist = true;
          throw new TypeError('simulated lost failure-report ack after persisted cancel');
        }
        return { ok: result.statusCode >= 200 && result.statusCode < 300, status: result.statusCode, json: async () => result.json(), text: async () => result.body };
      }
      if (pathname.endsWith('/unknown')) {
        unknownInjectCount++;
        const result = await app.inject({
          method: init?.method ?? 'POST',
          url: pathname + url.search,
          payload: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return { ok: result.statusCode >= 200 && result.statusCode < 300, status: result.statusCode, json: async () => result.json(), text: async () => result.body };
      }
      if (pathname.endsWith('/heartbeat')) {
        const result = await app.inject({
          method: init?.method ?? 'POST',
          url: pathname + url.search,
          payload: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return { ok: result.statusCode >= 200 && result.statusCode < 300, status: result.statusCode, json: async () => result.json(), text: async () => result.body };
      }
      throw new Error(`UNEXPECTED_API_ROUTE:${pathname}`);
    }
    throw new Error(`UNEXPECTED_HOST:${url.hostname}`);
  };

  // execute должен бросить ExternalRunUnknownError(FAILURE_REPORT_UNREACHABLE) — ack потерян после persist.
  let failureA;
  await assert.rejects(execute(ctxA, makeAdapter(backendRunIdA), hooksA), (error) => {
    failureA = error;
    assert.ok(error instanceof ExternalRunUnknownError, `failure must be ExternalRunUnknownError (got ${error?.name}: ${error?.message})`);
    assert.equal(error.code, 'EXTERNAL_SUBMIT_UNKNOWN');
    assert.match(String(error.message), /FAILURE_REPORT_UNREACHABLE/, 'lost ack after persisted cancel must route to unreachable failure report');
    return true;
  });

  // Ровно один submit, один poll (адаптер), один cancel и один unknown через app.inject — никаких повторных отправок.
  assert.equal(submitCount, 1, 'exactly one adapter.submit call — no resubmit');
  assert.equal(pollCount, 1, 'exactly one adapter.poll call');
  assert.equal(cancelInjectCount, 1, 'exactly one POST /cancel attempt via app.inject');
  assert.equal(unknownInjectCount, 1, 'exactly one POST /unknown after lost ack via app.inject');

  // БД: attempt failed (записан первым cancel), job failed — unknown не перезаписал ничего.
  const attemptRowA = (await pool.query('select state,error_detail,error_at,external_run_id,heartbeat_seq from attempts where id=$1', [scenarioA.attempt.id])).rows[0];
  assert.ok(attemptRowA, 'attempt row must exist');
  assert.equal(attemptRowA.state, 'failed', 'persisted failure must survive the lost-ack unknown attempt (409)');
  assert.match(String(attemptRowA.error_detail), new RegExp(backendFailureMessage), 'error_detail must carry the backend failure message');
  assert.ok(!String(attemptRowA.error_detail).includes('FAILURE_REPORT_UNREACHABLE'), 'lost ack must not overwrite the persisted failure detail');
  assert.ok(!String(attemptRowA.error_detail).includes(`externalRunId=${backendRunIdA}`), 'failed path must not splice backend run ID into error_detail');
  assert.equal(attemptRowA.external_run_id, null, 'fail() writes error_detail only, not external_run_id column');
  assert.equal(Number(attemptRowA.heartbeat_seq), 2, 'two heartbeats: pre-submit and pre-poll');

  const jobRowA = (await pool.query('select state from jobs where id=$1', [scenarioA.jobId])).rows[0];
  assert.ok(jobRowA, 'job row must exist');
  assert.equal(jobRowA.state, 'failed', 'job must stay failed — unknown report rejected with 409, no overwrite');

  // Результат через API: attempt_state failed, manifest/assets пусты.
  const resultResponseA = await app.inject({ method: 'GET', url: `/v1/jobs/${scenarioA.jobId}/result` });
  assert.equal(resultResponseA.statusCode, 200, resultResponseA.body);
  const resultViewA = resultResponseA.json();
  assert.equal(resultViewA.attempt_state, 'failed', 'result view must show failed attempt');
  assert.equal(resultViewA.manifest, null, 'failed attempt has no manifest');
  assert.deepEqual(resultViewA.assets, [], 'failed attempt has no assets');

  console.log('VARIANT_A_RESULT', JSON.stringify({
    runTag: `${runTag}-A`,
    ids: { projectId: scenarioA.projectId, jobId: scenarioA.jobId, attemptId: scenarioA.attempt.id },
    backendRunId: backendRunIdA,
    jobState: jobRowA.state,
    attemptState: attemptRowA.state,
    errorDetail: String(attemptRowA.error_detail),
    externalRunIdColumn: attemptRowA.external_run_id,
    heartbeatSeq: Number(attemptRowA.heartbeat_seq),
    submitCount, pollCount, cancelInjectCount, unknownInjectCount,
    failureName: failureA?.name,
    failureCode: failureA?.code,
  }));

  // === Вариант B: transport throw ДО app.inject — БД не видела отчёта ===

  const scenarioB = await seedScenario(`${runTag}-B`);
  const backendRunIdB = `backend-run-b-${randomUUID()}`;
  assert.notEqual(backendRunIdB, scenarioB.attempt.id, 'backend ID must differ from attempt ID');
  const ctxB = { jobId: scenarioB.jobId, attemptId: scenarioB.attempt.id, fencingToken: Number(scenarioB.attempt.fencingToken), planHash: scenarioB.planHash };
  const hooksB = new HttpExecutionHooks('http://api.inject.local');

  let cancelTransportThrowBeforeInject = false;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.inject.local') {
      const pathname = url.pathname;
      if (pathname.endsWith('/cancel')) {
        cancelInjectCount++;
        if (!cancelTransportThrowBeforeInject) {
          // Transport throw ДО app.inject: API запрос не получал, БД не видела отчёта.
          cancelTransportThrowBeforeInject = true;
          throw new TypeError('simulated transport failure before cancel reached the API');
        }
        const result = await app.inject({
          method: init?.method ?? 'POST',
          url: pathname + url.search,
          payload: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return { ok: result.statusCode >= 200 && result.statusCode < 300, status: result.statusCode, json: async () => result.json(), text: async () => result.body };
      }
      if (pathname.endsWith('/unknown')) {
        unknownInjectCount++;
        const result = await app.inject({
          method: init?.method ?? 'POST',
          url: pathname + url.search,
          payload: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return { ok: result.statusCode >= 200 && result.statusCode < 300, status: result.statusCode, json: async () => result.json(), text: async () => result.body };
      }
      if (pathname.endsWith('/heartbeat')) {
        const result = await app.inject({
          method: init?.method ?? 'POST',
          url: pathname + url.search,
          payload: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return { ok: result.statusCode >= 200 && result.statusCode < 300, status: result.statusCode, json: async () => result.json(), text: async () => result.body };
      }
      throw new Error(`UNEXPECTED_API_ROUTE:${pathname}`);
    }
    throw new Error(`UNEXPECTED_HOST:${url.hostname}`);
  };

  // execute бросает ExternalRunUnknownError(FAILURE_REPORT_UNREACHABLE) — cancel не доставлен.
  let failureB;
  await assert.rejects(execute(ctxB, makeAdapter(backendRunIdB), hooksB), (error) => {
    failureB = error;
    assert.ok(error instanceof ExternalRunUnknownError, `failure must be ExternalRunUnknownError (got ${error?.name}: ${error?.message})`);
    assert.equal(error.code, 'EXTERNAL_SUBMIT_UNKNOWN');
    assert.match(String(error.message), /FAILURE_REPORT_UNREACHABLE/, 'transport throw before cancel must route to unreachable failure report');
    return true;
  });

  // Ровно один submit, один poll (адаптер), один cancel и один unknown через app.inject на вариант B (счётчики накопительные).
  assert.equal(submitCount, 2, 'exactly one adapter.submit call per scenario — no resubmit across both variants');
  assert.equal(pollCount, 2, 'exactly one adapter.poll call per scenario');
  assert.equal(cancelInjectCount, 2, 'exactly one POST /cancel attempt via app.inject per scenario');
  assert.equal(unknownInjectCount, 2, 'exactly one POST /unknown via app.inject per scenario');

  // БД: attempt unknown, job reconciling; backend ID в error_detail.
  const attemptRowB = (await pool.query('select state,error_detail,error_at,external_run_id,heartbeat_seq from attempts where id=$1', [scenarioB.attempt.id])).rows[0];
  assert.ok(attemptRowB, 'attempt row must exist');
  assert.equal(attemptRowB.state, 'unknown', 'undelivered failure report must leave attempt unknown');
  const detailB = String(attemptRowB.error_detail);
  assert.match(detailB, /FAILURE_REPORT_UNREACHABLE/, 'error_detail must carry the unreachable failure report marker');
  assert.ok(detailB.includes(`externalRunId=${backendRunIdB}`), `error_detail must persist backend run ID (got: ${detailB})`);
  assert.ok(!detailB.includes(scenarioB.attempt.id), 'error_detail must not confuse attempt ID with backend ID');
  assert.equal(attemptRowB.external_run_id, backendRunIdB, 'markUnknown persists the exact backend ID byte-for-byte in external_run_id');
  assert.equal(Number(attemptRowB.heartbeat_seq), 2, 'two heartbeats: pre-submit and pre-poll');

  const jobRowB = (await pool.query('select state from jobs where id=$1', [scenarioB.jobId])).rows[0];
  assert.ok(jobRowB, 'job row must exist');
  assert.equal(jobRowB.state, 'reconciling', 'undelivered failure report must leave job reconciling');

  // Результат через API: attempt_state unknown, manifest/assets пусты.
  const resultResponseB = await app.inject({ method: 'GET', url: `/v1/jobs/${scenarioB.jobId}/result` });
  assert.equal(resultResponseB.statusCode, 200, resultResponseB.body);
  const resultViewB = resultResponseB.json();
  assert.equal(resultViewB.attempt_state, 'unknown', 'result view must show unknown attempt');
  assert.equal(resultViewB.manifest, null, 'unknown attempt has no manifest');
  assert.deepEqual(resultViewB.assets, [], 'unknown attempt has no assets');

  console.log('VARIANT_B_RESULT', JSON.stringify({
    runTag: `${runTag}-B`,
    ids: { projectId: scenarioB.projectId, jobId: scenarioB.jobId, attemptId: scenarioB.attempt.id },
    backendRunId: backendRunIdB,
    jobState: jobRowB.state,
    attemptState: attemptRowB.state,
    errorDetail: detailB,
    externalRunIdColumn: attemptRowB.external_run_id,
    heartbeatSeq: Number(attemptRowB.heartbeat_seq),
    submitCount, pollCount, cancelInjectCount, unknownInjectCount,
    failureName: failureB?.name,
    failureCode: failureB?.code,
  }));

  console.log('OK: lost failure-report ack after persisted cancel → failed/failed with single cancel+unknown and no overwrite; transport throw before cancel → unknown/reconciling with backend run ID in error_detail; no resubmit, fencing respected');
} finally {
  globalThis.fetch = originalFetch;
  await pool.end();
  await app.close();
  console.log(`assetRoot (preserved for audit): ${assetRoot}`);
  // Тестовые записи НЕ удаляются — остаются в изолированной базе для аудита координатора.
}