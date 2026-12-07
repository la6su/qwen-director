/**
 * smoke_receipt_worker_order.mjs — реальный apps/worker/src/main.ts против двух mock HTTP-серверов.
 *
 * Сценарий: claim несёт adapterId comfyui, requiredCapabilities.receiptPersistenceVersion === 1
 * и receiptPersistenceVersion === 1 (маркер capabilities есть). Реальный worker обязан пройти
 * pre-submit guard и выполнить одну рабочую ветку ComfyUI: submit → сохранение receipt → poll.
 *
 * Mock API отдаёт один claim, успешные heartbeat/receipt; commit/cancel/unknown фиксируются,
 * но не ожидаются до первого history. Mock ComfyUI (/object_info, /system_stats) отдаёт
 * синтетический inventory и runtime evidence; POST /prompt возвращает prompt_id;
 * GET /history/<id> отдаёт валидный synthetic результат (status success, outputs).
 *
 * Один общий массив событий обоих серверов; строгий порядок:
 *   POST /prompt → POST /receipt → первый GET /history, ровно один submit, точный внешний ID.
 * Доводить до commit не обязательно — тест завершается после первого history.
 *
 * Без реальной БД, без реального ComfyUI, без внешних сервисов; данные не удаляются.
 * Запуск: node --import tsx scripts/smoke_receipt_worker_order.mjs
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
const promptId = `smoke-order-${randomUUID()}`; // backend-issued ID, отличается от attemptId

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
    // Claim с маркером receipt persistence: guard должен пройти, submit разрешён.
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      jobId, attemptId, fencingToken, planHash,
      adapterId: 'comfyui',
      requiredCapabilities: { receiptPersistenceVersion: 1 },
      receiptPersistenceVersion: 1,
      plan: {
        prompt: 'smoke order test',
        width: 512, height: 512, length: 56, seed: 42,
        // Синтетический H3-граф (r2v, без VEDA): h → sampler → decode → save.
        // validateH3OutputPath требует: sampler upstream от s, sampler upstream от h,
        // sampler upstream от n. Связываем через VAEDecode → SaveVideo.
        workflowProfile: {
          id: 'smoke-order', name: 'Smoke Order',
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
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ attemptId, state: 'running' }));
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

  if (req.method === 'GET' && req.url.startsWith('/history/')) {
    // Валидный synthetic результат: poll увидит success и outputs.
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      [promptId]: {
        status: { status_str: 'success', completed: true },
        outputs: {},
      },
    }));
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
      QWEN_COMFY_POLL_MS: '10',
      QWEN_NODE_ID: randomUUID(),
      QWEN_INSTANCE_ID: 'smoke-order',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);
worker.stdout.on('data', (c) => { workerLogs = (workerLogs + c.toString()).slice(-5000); });
worker.stderr.on('data', (c) => { workerLogs = (workerLogs + c.toString()).slice(-5000); });

// ─── Wait for first GET /history with the expected prompt id ──────────────────

async function waitForFirstHistory(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const idx = events.findIndex((e) => e.server === 'comfy' && e.method === 'GET' && e.url.startsWith('/history/'));
    if (idx >= 0) return idx;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no GET /history within ${timeoutMs}ms\nworker logs:\n${workerLogs}`);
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

console.log('smoke_receipt_worker_order: real main.ts against mock API + mock ComfyUI');
console.log('(no real DB, no real ComfyUI, no external services)\n');

try {
  const historyIdx = await waitForFirstHistory();

  // Строгий порядок по общему массиву событий обоих серверов.
  await test('order: POST /prompt before POST /receipt', () => {
    const promptIdx = events.findIndex((e) => e.server === 'comfy' && e.method === 'POST' && e.url === '/prompt');
    const receiptIdx = events.findIndex((e) => e.server === 'api' && e.method === 'POST' && /\/receipt$/.test(e.url));
    assert.ok(promptIdx >= 0, `POST /prompt missing from events (got ${events.length} events)`);
    assert.ok(receiptIdx >= 0, `POST /receipt missing from events`);
    assert.ok(promptIdx < receiptIdx, `expected POST /prompt (${promptIdx}) before POST /receipt (${receiptIdx})`);
  });

  await test('order: POST /receipt before first GET /history', () => {
    const receiptIdx = events.findIndex((e) => e.server === 'api' && e.method === 'POST' && /\/receipt$/.test(e.url));
    assert.ok(receiptIdx >= 0, `POST /receipt missing from events`);
    assert.ok(receiptIdx < historyIdx, `expected POST /receipt (${receiptIdx}) before first GET /history (${historyIdx})`);
  });

  await test('order: first GET /history after both submit and receipt', () => {
    const promptIdx = events.findIndex((e) => e.server === 'comfy' && e.method === 'POST' && e.url === '/prompt');
    const receiptIdx = events.findIndex((e) => e.server === 'api' && e.method === 'POST' && /\/receipt$/.test(e.url));
    assert.ok(promptIdx < historyIdx, `expected POST /prompt (${promptIdx}) before first GET /history (${historyIdx})`);
    assert.ok(receiptIdx < historyIdx, `expected POST /receipt (${receiptIdx}) before first GET /history (${historyIdx})`);
  });

  await test('exactly one submit (one POST /prompt)', () => {
    assert.equal(promptPosts, 1, `expected exactly 1 POST /prompt, got ${promptPosts}`);
  });

  await test('receipt body carries the exact backend-issued prompt_id', () => {
    assert.equal(receiptBodies.length, 1, `expected exactly 1 receipt POST, got ${receiptBodies.length}`);
    assert.equal(receiptBodies[0].externalRunId, promptId, `expected externalRunId=${promptId}, got ${receiptBodies[0].externalRunId}`);
    assert.equal(receiptBodies[0].fencingToken, fencingToken, 'receipt must carry the claim fencing token');
  });

  await test('submitted workflow prompt_id is client-issued attempt id (distinct from backend id)', () => {
    assert.equal(submittedPromptId, attemptId, `POST /prompt body prompt_id must be the attempt id, got ${submittedPromptId}`);
    assert.notEqual(promptId, attemptId, 'backend-issued prompt_id must differ from attempt id');
  });

  await test('no cancel/unknown reported before first history', () => {
    // Cancel мог прийти после первого history (например, при остановке worker);
    // важно, что до первого history не было ни cancel, ни unknown.
    const firstHistoryIdx = events.findIndex((e) => e.server === 'comfy' && e.method === 'GET' && e.url.startsWith('/history/'));
    const cancelBeforeHistory = events.slice(0, firstHistoryIdx).some((e) => e.server === 'api' && /\/cancel$/.test(e.url));
    const unknownBeforeHistory = events.slice(0, firstHistoryIdx).some((e) => e.server === 'api' && /\/unknown$/.test(e.url));
    assert.ok(!cancelBeforeHistory, `unexpected cancel POST before first GET /history`);
    assert.ok(!unknownBeforeHistory, `unexpected unknown POST before first GET /history`);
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