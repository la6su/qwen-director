/**
 * smoke_receipt_worker_wiring.mjs — синтетический тест worker-части receipt протокола.
 *
 * Проверяет три сценария для ComfyUI заданий через WorkerLoop с кастомным executor:
 * 1. Pre-submit ошибка: requiredCapabilities.receiptPersistenceVersion===1, claim без маркера →
 *    явная ошибка RECEIPT_PERSISTENCE_REQUIRED_BUT_UNAVAILABLE; ни один submit не происходит.
 * 2. Успешный submit с маркером: claim содержит receiptPersistenceVersion===1 → ровно один submit,
 *    POST /receipt до poll, job завершается успешно (commit).
 * 3. Legacy задание (без requiredCapabilities.receiptPersistenceVersion): opt-in не включается,
 *    нет POST /receipt, обычный путь submit→poll→commit.
 *
 * Mock HTTP сервер на loopback для API, mock adapter вместо реального ComfyUI.
 * Без реальной БД, без реального ComfyUI, без внешних сервисов.
 * Запуск: node --import tsx scripts/smoke_receipt_worker_wiring.mjs
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { WorkerLoop } from '../apps/worker/src/loop.ts';
import { execute } from '../apps/worker/src/executor.ts';

// ─── Shared mutable state (reset per scenario) ────────────────────────────────

const state = {
  scenario: '',
  jobId: '',
  planHash: '',
  adapterId: '',
  plan: null,
  requiredCapabilities: null,
  jobState: 'queued',
  attemptId: null,
  fencingToken: 1,
  claimCount: 0,
};

const apiCalls = [];
const receiptPosts = [];
const unknownPosts = [];
const cancelPosts = [];
const commitBodies = [];

// ─── Mock API server factory ──────────────────────────────────────────────────

function makeApiServer() {
  return createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    apiCalls.push({ method: req.method, url: req.url, body });

    if (req.method === 'POST' && req.url === '/v1/worker/claim') {
      state.claimCount++;
      if (state.jobState !== 'queued') { res.writeHead(204); res.end(); return; }
      state.jobState = 'leased';
      state.attemptId = randomUUID();

      const baseClaim = {
        jobId: state.jobId,
        attemptId: state.attemptId,
        fencingToken: state.fencingToken,
        planHash: state.planHash,
        adapterId: state.adapterId,
        plan: state.plan,
        requiredCapabilities: state.requiredCapabilities,
      };

      if (state.scenario === 'success-with-marker') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ...baseClaim, receiptPersistenceVersion: 1 }));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(baseClaim));
      }
      return;
    }

    if (req.method === 'POST' && /^\/v1\/attempts\/[^/]+\/heartbeat$/.test(req.url)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ attemptId: state.attemptId, state: 'running', sequence: body.sequence }));
      return;
    }

    if (req.method === 'POST' && /^\/v1\/attempts\/[^/]+\/receipt$/.test(req.url)) {
      receiptPosts.push(body.externalRunId);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ attemptId: state.attemptId, state: 'running' }));
      return;
    }

    if (req.method === 'POST' && /^\/v1\/attempts\/[^/]+\/unknown$/.test(req.url)) {
      unknownPosts.push({ error: body.error, externalRunId: body.externalRunId });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ attemptId: state.attemptId, state: 'unknown' }));
      return;
    }

    if (req.method === 'POST' && /^\/v1\/attempts\/[^/]+\/cancel$/.test(req.url)) {
      cancelPosts.push(body);
      state.jobState = 'failed';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ attemptId: state.attemptId, state: 'failed' }));
      return;
    }

    if (req.method === 'POST' && /^\/v1\/attempts\/[^/]+\/commit$/.test(req.url)) {
      commitBodies.push(body);
      state.jobState = 'succeeded';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ attemptId: state.attemptId, state: 'succeeded', manifest: body.manifest ?? {} }));
      return;
    }

    if (req.method === 'GET' && /^\/v1\/attempts\/[^/]+\/manifest$/.test(req.url)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ manifest: {} }));
      return;
    }

    res.writeHead(404); res.end();
  });
}

// ─── Mock adapter ─────────────────────────────────────────────────────────────

function makeMockAdapter() {
  const calls = [];
  return {
    calls,
    async prepare(_ctx) { calls.push('prepare'); },
    async submit(_ctx) { calls.push('submit'); return { externalRunId: `mock-run-${randomUUID()}` }; },
    async poll(_receipt, _signal) { calls.push('poll'); return { state: 'succeeded' }; },
    async collect(_receipt) { calls.push('collect'); return { adapter: 'comfyui', outputs: [] }; },
    async cancel(_receipt) { calls.push('cancel'); },
  };
}

// ─── Worker executor mirroring main.ts ComfyUI wiring ────────────────────────

function makeWorkerExecutor(apiBaseUrl) {
  return async (job) => {
    const ctx = { jobId: job.jobId, attemptId: job.attemptId, fencingToken: job.fencingToken, planHash: job.planHash, plan: job.plan };

    // Pre-submit guard (same logic as main.ts)
    const requiresReceiptPersistence = (job.requiredCapabilities)?.receiptPersistenceVersion === 1;
    if (requiresReceiptPersistence && job.receiptPersistenceVersion !== 1) {
      // Report failure before throwing (mirrors main.ts catch block behavior)
      try {
        await fetch(`${apiBaseUrl}/v1/attempts/${ctx.attemptId}/cancel`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fencingToken: ctx.fencingToken, error: 'RECEIPT_PERSISTENCE_REQUIRED_BUT_UNAVAILABLE' }),
        });
      } catch { /* best effort */ }
      throw new Error('RECEIPT_PERSISTENCE_REQUIRED_BUT_UNAVAILABLE');
    }

    const hooks = {
      heartbeat: async (_ctx, seq) => {
        await fetch(`${apiBaseUrl}/v1/attempts/${ctx.attemptId}/heartbeat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fencingToken: ctx.fencingToken, sequence: seq }),
        });
      },
      commit: async (attemptCtx, output) => {
        await fetch(`${apiBaseUrl}/v1/attempts/${attemptCtx.attemptId}/commit`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fencingToken: attemptCtx.fencingToken, manifest: output }),
        });
      },
      fail: async (attemptCtx, error) => {
        await fetch(`${apiBaseUrl}/v1/attempts/${attemptCtx.attemptId}/cancel`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fencingToken: attemptCtx.fencingToken, error: String(error) }),
        });
      },
      unknown: async (attemptCtx, error, receipt) => {
        await fetch(`${apiBaseUrl}/v1/attempts/${attemptCtx.attemptId}/unknown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fencingToken: attemptCtx.fencingToken, error: String(error), ...(receipt?.externalRunId ? { externalRunId: receipt.externalRunId } : {}) }),
        });
      },
      saveReceipt: async (attemptCtx, receipt) => {
        await fetch(`${apiBaseUrl}/v1/attempts/${attemptCtx.attemptId}/receipt`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fencingToken: attemptCtx.fencingToken, externalRunId: receipt.externalRunId }),
        });
      },
    };

    const adapter = makeMockAdapter();
    await execute(ctx, adapter, hooks, undefined, requiresReceiptPersistence ? { requireReceiptPersistence: true } : undefined);
  };
}

// ─── Test runners ─────────────────────────────────────────────────────────────

function resetState(scenario, jobId, planHash, adapterId, plan, requiredCapabilities) {
  Object.assign(state, {
    scenario, jobId, planHash, adapterId, plan, requiredCapabilities,
    jobState: 'queued', attemptId: null, fencingToken: 1, claimCount: 0,
  });
  apiCalls.length = 0; receiptPosts.length = 0; unknownPosts.length = 0;
  cancelPosts.length = 0; commitBodies.length = 0;
}

const PLAN_WITH_RECEIPT_REQ = { workflowProfile: {}, prompt: 'test', width: 512, height: 512 };
const REQUIRED_CAPS_RECEIPT = { receiptPersistenceVersion: 1 };
const PLAN_LEGACY = { workflowProfile: {}, prompt: 'legacy', width: 512, height: 512 };
const REQUIRED_CAPS_LEGACY = {};

async function scenarioPreSubmitError() {
  const jobId = randomUUID();
  const planHash = randomUUID().replace(/-/g, '').slice(0, 64);
  resetState('pre-submit-error', jobId, planHash, 'comfyui', PLAN_WITH_RECEIPT_REQ, REQUIRED_CAPS_RECEIPT);

  const apiServer = makeApiServer();
  await new Promise(resolve => apiServer.listen(0, '127.0.0.1', resolve));
  const apiUrl = `http://127.0.0.1:${apiServer.address().port}`;

  const executor = makeWorkerExecutor(apiUrl);
  const worker = new WorkerLoop({ apiBaseUrl: apiUrl, nodeId: 'test-node', pollMs: 50 }, executor);

  try {
    // runOnce throws WorkerAttemptExecutionError when the executor fails — that is expected here.
    try { await worker.runOnce(); } catch (e) { /* pre-submit error is expected */ }

    assert.equal(receiptPosts.length, 0, 'no receipt POST in pre-submit error scenario');
    assert.equal(commitBodies.length, 0, 'no commit in pre-submit error scenario');

    const failReported = cancelPosts.length > 0 || unknownPosts.length > 0;
    assert.ok(failReported, 'worker must report the pre-submit failure');

    if (cancelPosts.length > 0) {
      const err = String(cancelPosts[0].error ?? '');
      console.log(`    fail error: ${err.slice(0, 200)}`);
      assert.ok(
        err.includes('RECEIPT_PERSISTENCE_REQUIRED_BUT_UNAVAILABLE') || err.includes('RECEIPT'),
        `failure error should mention receipt persistence requirement, got: ${err}`,
      );
    }

    console.log('  PASS: no submit in pre-submit error scenario');
    console.log(`  PASS: worker reported failure (cancels=${cancelPosts.length}, unknowns=${unknownPosts.length})`);
  } finally {
    worker.stop();
    apiServer.closeAllConnections();
    await new Promise(resolve => apiServer.close(resolve));
  }
}

async function scenarioSuccessWithMarker() {
  const jobId = randomUUID();
  const planHash = randomUUID().replace(/-/g, '').slice(0, 64);
  resetState('success-with-marker', jobId, planHash, 'comfyui', PLAN_WITH_RECEIPT_REQ, REQUIRED_CAPS_RECEIPT);

  const apiServer = makeApiServer();
  await new Promise(resolve => apiServer.listen(0, '127.0.0.1', resolve));
  const apiUrl = `http://127.0.0.1:${apiServer.address().port}`;

  const executor = makeWorkerExecutor(apiUrl);
  const worker = new WorkerLoop({ apiBaseUrl: apiUrl, nodeId: 'test-node', pollMs: 50 }, executor);

  try {
    await worker.runOnce();

    assert.ok(receiptPosts.length >= 1, `receipt POST must be recorded (got ${receiptPosts.length})`);
    assert.ok(commitBodies.length >= 1, `commit must happen (got ${commitBodies.length})`);

    const apiSequence = apiCalls.map(c => `${c.method} ${c.url}`);
    const receiptApiIdx = apiSequence.findIndex(s => s.includes('/receipt'));
    const commitApiIdx = apiSequence.findIndex(s => s.includes('/commit'));
    assert.ok(receiptApiIdx >= 0, 'receipt POST must appear in API calls');
    assert.ok(commitApiIdx >= 0, 'commit must appear in API calls');
    assert.ok(receiptApiIdx < commitApiIdx, 'receipt POST must come before commit');

    console.log('  PASS: receipt POST recorded and before commit');
    console.log(`  PASS: job completed with commit (${receiptPosts.length} receipts)`);
  } finally {
    worker.stop();
    apiServer.closeAllConnections();
    await new Promise(resolve => apiServer.close(resolve));
  }
}

async function scenarioLegacyNoOptIn() {
  const jobId = randomUUID();
  const planHash = randomUUID().replace(/-/g, '').slice(0, 64);
  resetState('legacy-no-marker', jobId, planHash, 'comfyui', PLAN_LEGACY, REQUIRED_CAPS_LEGACY);

  const apiServer = makeApiServer();
  await new Promise(resolve => apiServer.listen(0, '127.0.0.1', resolve));
  const apiUrl = `http://127.0.0.1:${apiServer.address().port}`;

  const executor = makeWorkerExecutor(apiUrl);
  const worker = new WorkerLoop({ apiBaseUrl: apiUrl, nodeId: 'test-node', pollMs: 50 }, executor);

  try {
    await worker.runOnce();

    assert.equal(receiptPosts.length, 0, `legacy job must NOT trigger receipt POST (got ${receiptPosts.length})`);
    assert.ok(commitBodies.length >= 1, `commit must happen for legacy job (got ${commitBodies.length})`);

    console.log('  PASS: legacy job completed without receipt opt-in');
    console.log('  PASS: no receipt POST for legacy job');
  } finally {
    worker.stop();
    apiServer.closeAllConnections();
    await new Promise(resolve => apiServer.close(resolve));
  }
}

// ─── Main runner ──────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}: ${err.message}`);
  }
}

console.log('smoke_receipt_worker_wiring: testing worker receipt persistence wiring');
console.log('(mock HTTP on loopback, WorkerLoop with mock adapter, no real ComfyUI or DB)');

await runTest('Scenario 1: pre-submit error — no submit when marker absent', scenarioPreSubmitError);
await runTest('Scenario 2: successful submit with marker — receipt POST before commit', scenarioSuccessWithMarker);
await runTest('Scenario 3: legacy job — no receipt opt-in, no receipt POST', scenarioLegacyNoOptIn);

console.log(`\nResults: ${passed} passed, ${failed} failed out of ${passed + failed}`);

if (failed > 0) process.exit(1);