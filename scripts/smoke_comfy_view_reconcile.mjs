/**
 * smoke_comfy_view_reconcile.mjs — регрессионная проверка: успешный рендер + /view 503 → unknown/reconciling.
 *
 * Сценарий A (PostgreSQL): реальный PgAttemptRepository, worker execute, ComfyPromptExecutor,
 *   HttpExecutionHooks через app.inject (без сетевых слушателей). Mock fetch: /prompt → backend ID ≠ attempt ID;
 *   /history/<backendId> → completed с output на узле '9'; /system_stats → 200; /view → 503.
 *   Требует: один POST /prompt, HTTP 503 /view, backend ID отличный от attempt сохраняется в error_detail,
 *   attempt unknown, job reconciling, нет манифеста/asset, один /unknown и ноль /cancel.
 *
 * Сценарий B (без PostgreSQL): контролируемый fetch — разрыв body arrayBuffer в collect приводит к
 *   ComfyRunUnknownError с тем же externalRunId. Успешный collect и validation не дублируются
 *   (покрыты существующим smoke_comfy_collect).
 *
 * Миграции уже применены. Тестовые записи НЕ удаляются — остаются в изолированной базе для аудита.
 * Запуск: QWEN_TEST_DATABASE_URL=postgresql://.../<db>_test node --import tsx scripts/smoke_comfy_view_reconcile.mjs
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
import { ComfyPromptExecutor, ComfyRunUnknownError } from '../packages/workflow-adapters/src/executors.ts';

// Env до динамического импорта app: postgres-режим, без автозапуска, без TLS, без токена.
const assetRoot = await mkdtemp(join(tmpdir(), 'qwendirector-view-reconcile-'));
process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';
process.env.QWEN_LOG_LEVEL = 'error';
process.env.QWEN_ASSET_ROOT = assetRoot;
delete process.env.QWEN_API_TOKEN;
delete process.env.QWEN_TLS_CERT_FILE;
delete process.env.QWEN_TLS_KEY_FILE;

const { app } = await import('../apps/api/src/index.ts');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const runTag = `smoke-view-reconcile-${randomUUID()}`;
const [projectId, sceneId, shotId, jobId, nodeId] = Array.from({ length: 5 }, randomUUID);
const backendRunId = `backend-run-${randomUUID()}`;
const probeId = randomUUID();
const backendId = randomUUID();
const planHash = `plan-${randomUUID()}`;

// Граф image-generate: 4 обязательных класса, SaveImageAdvanced на узле '9' (совпадает с history outputs).
const graph = {
  '1': { class_type: 'TextEncodeQwenImage21', inputs: {} },
  '4': { class_type: 'EmptyLatentImage', inputs: {} },
  '7': { class_type: 'KSampler', inputs: {} },
  '9': { class_type: 'SaveImageAdvanced', inputs: {} },
};
const requiredClasses = Object.values(graph).map((n) => n.class_type).sort();

let attemptId;
let failure;
let submitCount = 0;
let viewCount = 0;
let cancelInjectCount = 0;
let unknownInjectCount = 0;

const originalFetch = globalThis.fetch;

try {
  // === Сценарий A: PostgreSQL + app.inject ===

  // Seed: project/scene/shot/node/job с уникальными ID и тегом для аудита.
  await pool.query('insert into projects(id,name) values($1,$2)', [projectId, runTag]);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId, projectId, 'view-reconcile']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotId, sceneId, 'shot']);
  await pool.query(
    "insert into nodes(id,instance_id,capabilities,status,heartbeat_at) values($1,$2,$3,'online',now())",
    [nodeId, runTag, { comfyInventory: { version: 1, probeId, backendId, checkedAt: new Date().toISOString(), classes: requiredClasses } }],
  );
  await pool.query(
    "insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,adapter_id,plan_json) values($1,$2,'awaiting_approval',$3,$4,$5,'comfyui',$6)",
    [jobId, shotId, planHash, randomUUID(), randomUUID(), { workflowProfile: { graph, boundary: { workbenchKind: 'image-generate' } } }],
  );

  const { PgAttemptRepository } = await import('../apps/api/src/pg-repository.ts');
  const repo = new PgAttemptRepository(pool);
  await repo.jobs.approve(jobId, planHash, 'smoke-view-reconcile');
  const attempt = await repo.claim(jobId, nodeId, 60, probeId);
  attemptId = attempt.id;
  assert.notEqual(backendRunId, attemptId, 'backend ID must differ from attempt ID');

  const ctx = { jobId, attemptId: attempt.id, fencingToken: Number(attempt.fencingToken), planHash };
  const hooks = new HttpExecutionHooks('http://api.inject.local');
  const adapter = new ComfyPromptExecutor('http://comfy.invalid', graph, 60_000, 1);
  adapter.prepare = async () => {};

  // Fetch-шим: comfy.invalid → mock ответы; api.inject.local → app.inject (без слушателей).
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.inject.local') {
      const pathname = url.pathname;
      if (pathname.endsWith('/cancel')) cancelInjectCount++;
      if (pathname.endsWith('/unknown')) unknownInjectCount++;
      const result = await app.inject({
        method: init?.method ?? 'GET',
        url: pathname + url.search,
        payload: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return {
        ok: result.statusCode >= 200 && result.statusCode < 300,
        status: result.statusCode,
        json: async () => result.json(),
        text: async () => result.body,
      };
    }
    if (url.hostname === 'comfy.invalid') {
      const { pathname } = url;
      if (pathname === '/prompt') { submitCount++; return Response.json({ prompt_id: backendRunId }); }
      if (pathname.startsWith('/history/')) {
        return Response.json({
          [backendRunId]: {
            status: { status_str: 'success', completed: true },
            outputs: { '9': { images: [{ filename: 'render.png', subfolder: '', type: 'output' }] } },
          },
        });
      }
      if (pathname === '/system_stats') return Response.json({});
      if (pathname.startsWith('/view')) { viewCount++; return Response.json({}, { status: 503 }); }
      throw new Error(`UNEXPECTED_COMFY_ROUTE:${pathname}`);
    }
    throw new Error(`UNEXPECTED_HOST:${url.hostname}`);
  };

  await assert.rejects(execute(ctx, adapter, hooks), (error) => {
    failure = error;
    assert.ok(
      error instanceof ExternalRunUnknownError || error.code === 'EXTERNAL_SUBMIT_UNKNOWN',
      `failure must be ExternalRunUnknownError/ComfyRunUnknownError (got ${error?.name}: ${error?.message})`,
    );
    assert.match(String(error.message), /COMFY_OUTPUT_503/, 'failure message must carry COMFY_OUTPUT_503');
    return true;
  });

  // Точные счётчики: один submit, один view, один unknown, ноль cancel.
  assert.equal(submitCount, 1, 'exactly one POST /prompt — no resubmit');
  assert.equal(viewCount, 1, 'exactly one /view download attempt');
  assert.equal(unknownInjectCount, 1, 'exactly one POST /unknown via hooks');
  assert.equal(cancelInjectCount, 0, 'zero POST /cancel — uncertain outcome must not be recorded as failure');

  // Состояния в БД: attempt unknown, job reconciling.
  const attemptRow = (await pool.query('select state,error_detail,heartbeat_seq,external_run_id from attempts where id=$1', [attemptId])).rows[0];
  assert.ok(attemptRow, 'attempt row must exist');
  assert.equal(attemptRow.state, 'unknown', 'attempt must be unknown');
  assert.equal(Number(attemptRow.heartbeat_seq), 2, 'two heartbeats: pre-submit and pre-poll');
  assert.equal(attemptRow.external_run_id, backendRunId, 'markUnknown persists the exact backend ID byte-for-byte in external_run_id');

  const jobRow = (await pool.query('select state from jobs where id=$1', [jobId])).rows[0];
  assert.ok(jobRow, 'job row must exist');
  assert.equal(jobRow.state, 'reconciling', 'job must be reconciling');

  // error_detail: COMFY_OUTPUT_503 + externalRunId=<backendRunId>, backend ID ≠ attempt ID.
  const detail = String(attemptRow.error_detail);
  assert.match(detail, /COMFY_OUTPUT_503/, 'error_detail must carry COMFY_OUTPUT_503');
  assert.ok(detail.includes(`externalRunId=${backendRunId}`), `error_detail must persist backend run ID (got: ${detail})`);
  assert.ok(!detail.includes(attemptId), 'error_detail must not confuse attempt ID with backend ID');

  // Нет манифеста и нет asset для uncertain attempt.
  const manifestCount = (await pool.query('select count(*)::int as count from attempt_manifests where attempt_id=$1', [attemptId])).rows[0].count;
  const assetCount = (await pool.query('select count(*)::int as count from attempt_assets where attempt_id=$1', [attemptId])).rows[0].count;
  assert.equal(manifestCount, 0, 'no manifest for uncertain attempt');
  assert.equal(assetCount, 0, 'no assets for uncertain attempt');

  // Result view через API: attempt_state unknown, manifest null, assets empty.
  const resultResponse = await app.inject({ method: 'GET', url: `/v1/jobs/${jobId}/result` });
  assert.equal(resultResponse.statusCode, 200, resultResponse.body);
  const resultView = resultResponse.json();
  assert.equal(resultView.attempt_state, 'unknown', 'result view must show unknown attempt');
  assert.equal(resultView.manifest, null, 'result view must have no manifest');
  assert.deepEqual(resultView.assets, [], 'result view must have no assets');

  console.log('REPRO_FIXED_RESULT', JSON.stringify({
    runTag,
    ids: { projectId, sceneId, shotId, jobId, nodeId, attemptId },
    backendRunId,
    jobState: jobRow.state,
    attemptState: attemptRow.state,
    errorDetail: detail,
    externalRunIdColumn: attemptRow.external_run_id,
    manifestCount,
    assetCount,
    submitCount,
    viewCount,
    cancelInjectCount,
    unknownInjectCount,
    heartbeatSeq: Number(attemptRow.heartbeat_seq),
    failureName: failure?.name,
    failureCode: failure?.code,
  }));

  // === Сценарий B: без PostgreSQL — разрыв body arrayBuffer в collect ===

  const backendRunId2 = `backend-run-abort-${randomUUID()}`;
  const ctx2 = { jobId: randomUUID(), attemptId: randomUUID(), fencingToken: 1, planHash: 'plan' };
  const adapter2 = new ComfyPromptExecutor('http://comfy.invalid', graph, 60_000, 1);
  adapter2.prepare = async () => {};
  let unknownPayload;
  let failure2;

  globalThis.fetch = async (input) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/prompt') return Response.json({ prompt_id: backendRunId2 });
    if (pathname.startsWith('/history/')) {
      return Response.json({
        [backendRunId2]: {
          status: { status_str: 'success', completed: true },
          outputs: { '9': { images: [{ filename: 'render.png', subfolder: '', type: 'output' }] } },
        },
      });
    }
    if (pathname === '/system_stats') return Response.json({});
    if (pathname.startsWith('/view')) {
      // 200 OK, но тело обрывается при чтении — имитация truncated/aborted body stream.
      return { ok: true, status: 200, arrayBuffer: async () => { throw new TypeError('terminated'); } };
    }
    throw new Error(`UNEXPECTED_COMFY_ROUTE:${pathname}`);
  };

  await assert.rejects(execute(ctx2, adapter2, {
    async heartbeat() {},
    async commit() { throw new Error('must not commit on broken body'); },
    async fail() { throw new Error('must not record plain failure on broken body'); },
    async unknown(_ctx, _error, receipt) { unknownPayload = receipt; },
  }), (error) => {
    failure2 = error;
    assert.ok(error instanceof ComfyRunUnknownError, `failure must be ComfyRunUnknownError (got ${error?.name})`);
    assert.equal(error.externalRunId, backendRunId2, 'ComfyRunUnknownError must carry the same externalRunId');
    assert.match(String(error.message), /COMFY_VIEW_DOWNLOAD_FAILED/, 'failure message must carry COMFY_VIEW_DOWNLOAD_FAILED');
    return true;
  });

  assert.ok(unknownPayload, 'broken body must route to the unknown hook');
  assert.equal(unknownPayload.externalRunId, backendRunId2, 'unknown hook must receive the backend run ID');

  console.log('ARRAYBUFFER_BREAK_RESULT', JSON.stringify({
    externalRunId: backendRunId2,
    failureName: failure2?.name,
    failureCode: failure2?.code,
    message: String(failure2?.message).slice(0, 200),
  }));

  console.log('OK: successful render + /view 503 → ComfyRunUnknownError, attempt unknown, job reconciling, backend run ID in error_detail, single submit/view/unknown, zero cancel; broken arrayBuffer body → ComfyRunUnknownError with same externalRunId');
} finally {
  globalThis.fetch = originalFetch;
  await pool.end();
  await app.close();
  console.log(`assetRoot (preserved for audit): ${assetRoot}`);
  // Тестовые записи НЕ удаляются — остаются в изолированной базе для аудита координатора.
}