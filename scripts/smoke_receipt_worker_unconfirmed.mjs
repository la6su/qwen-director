/**
 * smoke_receipt_worker_unconfirmed.mjs — реальный apps/worker/src/main.ts против двух mock HTTP-серверов.
 *
 * Сценарий: claim требует receipt persistence (requiredCapabilities.receiptPersistenceVersion === 1)
 * и сам claim несёт receiptPersistenceVersion === 1, поэтому pre-submit guard проходит и worker
 * выполняет одну рабочую ветку ComfyUI. Но mock API на POST /receipt отвечает 501 — старый endpoint
 * не поддерживается. Реальный worker обязан: один submit → один POST /receipt (без retry на 501)
 * → route to unknown с реальным backend-issued ID (POST /unknown).
 *
 * Mock API отдаёт один claim, успешные heartbeat; receipt отвечает 501; unknown записывает payload
 * и отвечает 200. Mock ComfyUI (/object_info, /system_stats) отдаёт синтетический inventory и
 * runtime evidence; POST /prompt возвращает backend-issued prompt_id (отличается от client_id).
 * GET /history/<id> НЕ обслуживается — поллинг не должен начаться после unconfirmed receipt.
 *
 * Один общий массив событий обоих серверов; строгий порядок:
 *   POST /prompt → POST /receipt (501) → POST /unknown с реальным backend ID.
 * Доводить до commit/cancel не должно — процесс завершается после unknown, как в order-тесте.
 *
 * Без реальной БД, без реального ComfyUI, без внешних сервисов; данные не удаляются.
 * Запуск: node --import tsx scripts/smoke_receipt_worker_unconfirmed.mjs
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
const promptId = `smoke-unconfirmed-${randomUUID()}`; // backend-issued ID, отличается от attemptId

// ─── Общий массив событий обоих серверов ──────────────────────────────────────

const events = [];
function record(server, method, url) {
  events.push({ server, method, url });
}

// ─── Mock API server ──────────────────────────────────────────────────────────

let claimServed = false;
const receiptBodies = [];
const cancelBodies = [];
const commitBodies = [];
const unknownBodies = [];

const apiServer = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  const body = raw ? JSON.parse(raw) : {};
  record('api', req.method, req.url);

  if (req.method === 'POST' && req.url === '/v1/worker/claim') {
    if (claimServed) { res.writeHead(204); res.end(); return; }
    claimServed = true;
    // Claim с маркером receipt persistence: guard проходит, submit разрешён.
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      jobId, attemptId, fencingToken, planHash,
      adapterId: 'comfyui',
      requiredCapabilities: { receiptPersistenceVersion: 1 },
      receiptPersistenceVersion: 1,
      plan: {
        prompt: 'smoke unconfirmed test',
        width: 512, height: 512, length: 56, seed: 42,
        // Синтетический H3-граф (r2v, без VEDA): h → sampler → decode → save.
        // validateH3OutputPath требует: sampler upstream от s, sampler upstream от h,
        // sampler upstream от n. Связываем через VAEDecode → SaveVideo.
        workflowProfile: {
          id: 'smoke-unconfirmed', name: 'Smoke Unconfirmed',
          boundary: { h3NodeId: 'h', noiseNodeId: 'n', saveNodeId: 's' },
          graph: {
            h: { class_type: 'MiniMaxH3ReferenceToVideo', inputs: { prompt: 'template', width: 512, height: 512, length: 56 } },
            n: { class_type: 'RandomNoise', inputs: { noise_seed: 42 } },
            sampler: { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['n', 0], latent_image: ['h', 1] } },
            decode: { class_type: 'VAEDecode', inputs: { samples: ['sampler', 0] } },
            s: { class_type: 'SaveVideo', inputs: { video: ['decode', 0], filename_prefix: 'qwendirector/smoke' } },
          },
        },
      },
    }));
    return;
  }

  if (req.method === 'POST' && /^\/v1\/attempts\/[^/]+\/heartbeat$/.test(req.url)) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ attemptId, state: 'running', sequence: body.sequence }));
    return;
  }

  if (req.method === 'POST' && /^\/v1\/attempts\/[^/]+\/receipt$/.test(req.url)) {
    receiptBodies.push(body);
    // Старый endpoint не поддерживается — явный unsupported, worker обязан НЕ ретраить.
    res.writeHead(501, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'RECEIPT_ENDPOINT_UNSUPPORTED' }));
    return;
  }

  if (req.method === 'POST' && /^\/v1\/attempts\/[^/]+\/commit$/.test(req.url)) {
    commitBodies.push(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ attemptId, state: 'succeeded', manifest: body.manifest ?? {} }));
    return;
  }

  if (req.method === 'POST' && /^\/v1\/attempts\/[^/]+\/cancel$/.test(req.url)) {
    cancelBodies.push(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ attemptId, state: 'failed' }));
    return;
  }

  if (req.method === 'POST' && /^\/v1\/attempts\/[^/]+\/unknown$/.test(req.url)) {
    unknownBodies.push(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ attemptId, state: 'unknown' }));
    return;
  }

  // Регистрация/heartbeat узла — допустимый фоновый шум, не часть порядка.
  if (req.method === 'POST' && /^\/v1\/nodes\//.test(req.url)) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  res.writeHead(404); res.end();
});

await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
const apiUrl = `http://127.0.0.1:${apiServer.address().port}`;

// ─── Mock ComfyUI server ──────────────────────────────────────────────────────

let promptPosts = 0;
let submittedPromptId = null; // prompt_id из тела POST /prompt (client-issued)

const comfyServer = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  record('comfy', req.method, req.url);

  if (req.method === 'GET' && req.url === '/object_info') {
    // Синтетический inventory для probeComfyInventory и preflight: классы графа,
    // required-входы и типы выходов согласованы с синтетическим workflowProfile.graph.
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      MiniMaxH3ReferenceToVideo: { input: { required: { prompt: ['STRING', {}], width: ['INT', {}], height: ['INT', {}], length: ['INT', {}] } }, output: ['CONDITIONING', 'LATENT'] },
      RandomNoise: { input: { required: { noise_seed: ['INT', {}] } }, output: ['NOISE'] },
      SamplerCustomAdvanced: { input: { required: { noise: ['NOISE', {}], latent_image: ['LATENT', {}] } }, output: ['LATENT'] },
      VAEDecode: { input: { required: { samples: ['LATENT', {}] } }, output: ['IMAGE'] },
      SaveVideo: { input: { required: { video: ['IMAGE', {}], filename_prefix: ['STRING', {}] } }, output: [] },
    }));
    return;
  }

  if (req.method === 'GET' && req.url === '/system_stats') {
    // Runtime evidence для captureExecutionEvidence.
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ system: { comfyui_version: 'mock' }, devices: [] }));
    return;
  }

  if (req.method === 'POST' && req.url === '/prompt') {
    promptPosts++;
    try { submittedPromptId = JSON.parse(raw)?.prompt_id ?? null; } catch { submittedPromptId = null; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ prompt_id: promptId }));
    return;
  }

  // GET /history/<id> не обслуживается: после unconfirmed receipt поллинг не должен начаться.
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
      QWEN_COMFY_POLL_MS: '10',
      QWEN_NODE_ID: randomUUID(),
      QWEN_INSTANCE_ID: 'smoke-unconfirmed',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);
worker.stdout.on('data', (c) => { workerLogs = (workerLogs + c.toString()).slice(-5000); });
worker.stderr.on('data', (c) => { workerLogs = (workerLogs + c.toString()).slice(-5000); });

// ─── Wait for first POST /unknown with the expected backend ID ────────────────

async function waitForUnknown(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (unknownBodies.length > 0) return unknownBodies[0];
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no POST /unknown within ${timeoutMs}ms\nworker logs:\n${workerLogs}`);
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

console.log('smoke_receipt_worker_unconfirmed: real main.ts against mock API + mock ComfyUI');
console.log('(no real DB, no real ComfyUI, no external services)\n');

try {
  const unknown = await waitForUnknown();

  // Строгий порядок по общему массиву событий обоих серверов.
  await test('order: POST /prompt before POST /receipt', () => {
    const promptIdx = events.findIndex((e) => e.server === 'comfy' && e.method === 'POST' && e.url === '/prompt');
    const receiptIdx = events.findIndex((e) => e.server === 'api' && e.method === 'POST' && /\/receipt$/.test(e.url));
    assert.ok(promptIdx >= 0, `POST /prompt missing from events (got ${events.length} events)`);
    assert.ok(receiptIdx >= 0, `POST /receipt missing from events`);
    assert.ok(promptIdx < receiptIdx, `expected POST /prompt (${promptIdx}) before POST /receipt (${receiptIdx})`);
  });

  await test('order: POST /receipt before POST /unknown', () => {
    const receiptIdx = events.findIndex((e) => e.server === 'api' && e.method === 'POST' && /\/receipt$/.test(e.url));
    const unknownIdx = events.findIndex((e) => e.server === 'api' && e.method === 'POST' && /\/unknown$/.test(e.url));
    assert.ok(receiptIdx >= 0, `POST /receipt missing from events`);
    assert.ok(unknownIdx >= 0, `POST /unknown missing from events`);
    assert.ok(receiptIdx < unknownIdx, `expected POST /receipt (${receiptIdx}) before POST /unknown (${unknownIdx})`);
  });

  await test('exactly one submit (one POST /prompt)', () => {
    assert.equal(promptPosts, 1, `expected exactly 1 POST /prompt, got ${promptPosts}`);
  });

  await test('exactly one POST /receipt, no retry on 501', () => {
    assert.equal(receiptBodies.length, 1, `expected exactly 1 receipt POST (no retry on 501), got ${receiptBodies.length}`);
    assert.equal(receiptBodies[0].externalRunId, promptId, `expected externalRunId=${promptId}, got ${receiptBodies[0].externalRunId}`);
    assert.equal(receiptBodies[0].fencingToken, fencingToken, 'receipt must carry the claim fencing token');
  });

  await test('exactly one POST /unknown carrying the real backend-issued ID', () => {
    assert.equal(unknownBodies.length, 1, `expected exactly 1 unknown POST, got ${unknownBodies.length}`);
    assert.equal(unknownBodies[0].externalRunId, promptId, `expected externalRunId=${promptId}, got ${unknownBodies[0].externalRunId}`);
    assert.equal(unknownBodies[0].fencingToken, fencingToken, 'unknown must carry the claim fencing token');
    const errStr = String(unknownBodies[0].error ?? '');
    assert.ok(errStr.includes('RECEIPT_UNSUPPORTED_501'), `expected RECEIPT_UNSUPPORTED_501 in unknown error, got: ${errStr.slice(0, 300)}`);
  });

  await test('submitted workflow prompt_id is client-issued attempt id (distinct from backend id)', () => {
    assert.equal(submittedPromptId, attemptId, `POST /prompt body prompt_id must be the attempt id, got ${submittedPromptId}`);
    assert.notEqual(promptId, attemptId, 'backend-issued prompt_id must differ from attempt id');
  });

  await test('zero GET /history after unconfirmed receipt', () => {
    const historyCalls = events.filter((e) => e.server === 'comfy' && e.method === 'GET' && e.url.startsWith('/history/'));
    assert.equal(historyCalls.length, 0, `expected zero GET /history calls, got ${historyCalls.length}`);
  });

  await test('zero POST /cancel and zero POST /commit', () => {
    assert.equal(cancelBodies.length, 0, `expected zero cancel POSTs, got ${cancelBodies.length}`);
    assert.equal(commitBodies.length, 0, `expected zero commit POSTs, got ${commitBodies.length}`);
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