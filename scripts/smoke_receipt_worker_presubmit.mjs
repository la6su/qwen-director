/**
 * smoke_receipt_worker_presubmit.mjs — реальный apps/worker/src/main.ts против двух mock HTTP-серверов.
 *
 * Сценарий: claim требует receipt persistence (requiredCapabilities.receiptPersistenceVersion === 1),
 * но сам claim НЕ несёт поле receiptPersistenceVersion. Реальный worker обязан выдать pre-submit
 * ошибку RECEIPT_PERSISTENCE_REQUIRED_BUT_UNAVAILABLE и не обращаться к ComfyUI /prompt
 * (GET /object_info для inventory допустим).
 *
 * Mock API отдаёт один claim, успешный heartbeat, cancel фиксирует тело.
 * Без реальной БД, без реального ComfyUI, без внешних сервисов.
 * Запуск: node --import tsx scripts/smoke_receipt_worker_presubmit.mjs
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';

const jobId = randomUUID();
const attemptId = randomUUID();
const fencingToken = 7;
const planHash = randomUUID().replaceAll('-', '');

// ─── Mock API server ──────────────────────────────────────────────────────────

let claimServed = false;
const apiCalls = [];
const cancelBodies = [];

const apiServer = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  const body = raw ? JSON.parse(raw) : {};
  apiCalls.push({ method: req.method, url: req.url, body });

  if (req.method === 'POST' && req.url === '/v1/worker/claim') {
    if (claimServed) { res.writeHead(204); res.end(); return; }
    claimServed = true;
    // Claim требует receipt persistence, но НЕ несёт маркер receiptPersistenceVersion.
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      jobId, attemptId, fencingToken, planHash,
      adapterId: 'comfyui',
      requiredCapabilities: { receiptPersistenceVersion: 1 },
      // receiptPersistenceVersion отсутствует намеренно
    }));
    return;
  }

  if (req.method === 'POST' && /^\/v1\/attempts\/[^/]+\/heartbeat$/.test(req.url)) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ attemptId, state: 'running', sequence: body.sequence }));
    return;
  }

  if (req.method === 'POST' && /^\/v1\/attempts\/[^/]+\/cancel$/.test(req.url)) {
    cancelBodies.push(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ attemptId, state: 'failed' }));
    return;
  }

  // Любые другие POST (commit, receipt, unknown) — не должны случиться в этом сценарии.
  if (req.method === 'POST') {
    res.writeHead(500); res.end(JSON.stringify({ error: `unexpected ${req.url}` }));
    return;
  }

  res.writeHead(404); res.end();
});

await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
const apiUrl = `http://127.0.0.1:${apiServer.address().port}`;

// ─── Mock ComfyUI server ──────────────────────────────────────────────────────

let promptPosts = 0;

const comfyServer = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  Buffer.concat(chunks); // consume body

  if (req.method === 'GET' && req.url === '/object_info') {
    // Минимальный inventory для probeComfyInventory — допустимо по заданию.
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ EmptyLatentImage: { input: {}, output: [] } }));
    return;
  }

  if (req.method === 'POST' && req.url === '/prompt') {
    promptPosts++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ prompt_id: 'should-not-happen' }));
    return;
  }

  res.writeHead(404); res.end();
});

await new Promise((resolve) => comfyServer.listen(0, '127.0.0.1', resolve));
const comfyUrl = `http://127.0.0.1:${comfyServer.address().port}`;

// ─── Spawn real worker ────────────────────────────────────────────────────────

let workerLogs = '';
const worker = spawn(
  process.execPath,
  ['--import', 'tsx', 'apps/worker/src/main.ts'],
  {
    cwd: process.cwd(),
    // Минимальный явный env без наследования ...process.env: worker не должен получить
    // реальные QWEN_COMFY_INPUT_ROOT/QWEN_API_TOKEN и прочие секреты/адреса из родительского окружения.
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      QWEN_API_BASE_URL: apiUrl,
      COMFYUI_URL: comfyUrl,
      QWEN_WORKER_POLL_MS: '50',
      QWEN_NODE_ID: randomUUID(),
      QWEN_INSTANCE_ID: 'smoke-presubmit',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);
worker.stdout.on('data', (c) => { workerLogs = (workerLogs + c.toString()).slice(-5000); });
worker.stderr.on('data', (c) => { workerLogs = (workerLogs + c.toString()).slice(-5000); });

// ─── Wait for cancel with the expected error ──────────────────────────────────

async function waitForCancel(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cancelBodies.length > 0) return cancelBodies[0];
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no cancel POST within ${timeoutMs}ms\nworker logs:\n${workerLogs}`);
}

// ─── Cleanup helper: kill worker only if still alive, with timeout ────────────

async function stopWorker() {
  if (worker.exitCode === null && worker.signalCode === null) {
    worker.kill('SIGINT');
    await Promise.race([once(worker, 'exit'), new Promise((r) => setTimeout(r, 3000))]);
  }
}

// ─── Run test ─────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try { await fn(); passed++; console.log(`  PASS: ${name}`); }
  catch (err) { failed++; console.error(`  FAIL: ${name}\n        ${err.message}`); }
}

console.log('smoke_receipt_worker_presubmit: real main.ts against mock API + mock ComfyUI');
console.log('(no real DB, no real ComfyUI, no external services)\n');

try {
  const cancel = await waitForCancel();

  await test('cancel body contains RECEIPT_PERSISTENCE_REQUIRED_BUT_UNAVAILABLE', () => {
    const errStr = String(cancel.error ?? '');
    assert.ok(
      errStr.includes('RECEIPT_PERSISTENCE_REQUIRED_BUT_UNAVAILABLE'),
      `expected error code in cancel body, got: ${errStr.slice(0, 300)}`,
    );
  });

  await test('no POST /prompt to ComfyUI', () => {
    assert.equal(promptPosts, 0, `ComfyUI received ${promptPosts} POST /prompt calls`);
  });

  await test('worker heartbeat succeeded (cancel arrived after heartbeat)', () => {
    const heartbeats = apiCalls.filter((c) => c.method === 'POST' && /\/heartbeat$/.test(c.url));
    assert.ok(heartbeats.length >= 1, `expected at least one heartbeat, got ${heartbeats.length}`);
  });

  await test('no commit POST to API', () => {
    const commits = apiCalls.filter((c) => c.method === 'POST' && /\/commit$/.test(c.url));
    assert.equal(commits.length, 0, `unexpected commit POSTs: ${commits.length}`);
  });

  await test('no receipt POST to API', () => {
    const receipts = apiCalls.filter((c) => c.method === 'POST' && /\/receipt$/.test(c.url));
    assert.equal(receipts.length, 0, `unexpected receipt POSTs: ${receipts.length}`);
  });

} finally {
  await stopWorker();
  apiServer.closeAllConnections();
  comfyServer.closeAllConnections();
  await Promise.all([
    new Promise((r) => apiServer.close(r)),
    new Promise((r) => comfyServer.close(r)),
  ]);
}

console.log(`\nResults: ${passed} passed, ${failed} failed out of ${passed + failed}`);
if (failed > 0) process.exit(1);