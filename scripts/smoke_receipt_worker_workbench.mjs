/**
 * smoke_receipt_worker_workbench.mjs — реальный apps/worker/src/main.ts против двух mock HTTP-серверов.
 *
 * Сценарий: claim несёт adapterId comfyui, requiredCapabilities.receiptPersistenceVersion === 1
 * и receiptPersistenceVersion === 1 (маркер capabilities есть). Реальный worker обязан пройти
 * pre-submit guard и выполнить одну рабочую ветку ComfyUI через вторую ветвь executor-а —
 * ComfyWorkbenchExecutor с валидным workbenchKind = 'image-generate'.
 *
 * Synthetic job plan: workflowProfile.boundary.workbenchKind === 'image-generate' и graph/schema
 * для существующего worker (текст-в-изображение: UNETLoader → CLIPLoader → VAELoader →
 * EmptyLatentImage → QwenImage21Cache → TextEncodeQwenImage21 → KSampler → VAEDecode →
 * SaveImageAdvanced). Без imageExecution, без references — граф не грузит изображений.
 *
 * Mock API отдаёт один claim с маркером receipt persistence; успешные heartbeat/receipt;
 * commit/cancel/unknown фиксируются, но не ожидаются до первого history. Mock ComfyUI
 * (/object_info, /system_stats) отдаёт синтетический inventory и runtime evidence;
 * POST /prompt возвращает backend-issued prompt_id; GET /history/<id> отдаёт валидный
 * synthetic результат (status success, outputs).
 *
 * Один общий массив событий обоих серверов; строгий порядок:
 *   ровно один POST /prompt → ровно один POST /receipt с точным backend ID → первый GET /history.
 * Доводить до commit не обязательно — тест завершается после первого history.
 *
 * Без реальной БД, без реального ComfyUI, без внешних сервисов; данные не удаляются.
 * Запуск: node --import tsx scripts/smoke_receipt_worker_workbench.mjs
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
const promptId = `smoke-workbench-${randomUUID()}`; // backend-issued ID, отличается от attemptId

// ─── Synthetic image-generate graph (валидный для ComfyWorkbenchExecutor) ─────
// Структура повторяет workflows/qwen_image_2.1_text_to_image.api.json:
// ровно один TextEncodeQwenImage21 и один KSampler, positive/negative от энкодера,
// latent_image от EmptyLatentImage, saver — SaveImageAdvanced (slot 'image').

const graph = {
  '1': { class_type: 'UNETLoader', inputs: { unet_name: 'qwen_image_2.1_int8_convrot.safetensors', weight_dtype: 'default' } },
  '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3vl_8b_int8_convrot.safetensors', type: 'qwen_image', device: 'default' } },
  '3': { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_2.1_vae_bf16.safetensors' } },
  '4': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
  '5': { class_type: 'QwenImage21Cache', inputs: { model: ['1', 0], device: 'auto', dtype: 'default' } },
  '6': { class_type: 'TextEncodeQwenImage21', inputs: { clip: ['2', 0], vae: ['3', 0], prompt: '', negative_prompt: 'readable text, logo, watermark', resolution: 512 } },
  '7': { class_type: 'KSampler', inputs: { model: ['5', 0], positive: ['6', 0], negative: ['6', 1], latent_image: ['4', 0], seed: 42, steps: 20, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1 } },
  '8': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
  '9': { class_type: 'SaveImageAdvanced', inputs: { images: ['8', 0], filename_prefix: 'template', format: 'png', 'format.bit_depth': '8-bit', 'format.input_color_space': 'sRGB' } },
};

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
        prompt: 'smoke workbench order test',
        width: 512, height: 512, seed: 42,
        // Валидный workbenchKind image-generate: worker обязан выбрать ветвь
        // ComfyWorkbenchExecutor (не ComfyPromptExecutor/H3).
        workflowProfile: {
          id: 'smoke-workbench', name: 'Smoke Workbench',
          boundary: { workbenchKind: 'image-generate' },
          graph,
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
    // Синтетический inventory для probeComfyInventory и validateWorkbenchRuntimeSchema:
    // классы графа image-generate, required-входы и типы выходов согласованы с graph.
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      UNETLoader: { input: { required: { unet_name: ['STRING', {}], weight_dtype: ['STRING', {}] } }, output: ['MODEL'] },
      CLIPLoader: { input: { required: { clip_name: ['STRING', {}], type: ['STRING', {}] }, optional: { device: ['STRING', {}] } }, output: ['CLIP'] },
      VAELoader: { input: { required: { vae_name: ['STRING', {}] } }, output: ['VAE'] },
      EmptyLatentImage: { input: { required: { width: ['INT', {}], height: ['INT', {}], batch_size: ['INT', {}] } }, output: ['LATENT'] },
      QwenImage21Cache: { input: { required: { model: ['MODEL', {}], device: ['STRING', {}], dtype: ['STRING', {}] } }, output: ['MODEL'] },
      TextEncodeQwenImage21: { input: { required: { clip: ['CLIP', {}], prompt: ['STRING', {}], negative_prompt: ['STRING', {}], resolution: ['INT', {}] }, optional: { vae: ['VAE', {}] } }, output: ['CONDITIONING', 'CONDITIONING', 'LATENT'] },
      KSampler: { input: { required: { model: ['MODEL', {}], seed: ['INT', {}], steps: ['INT', {}], cfg: ['FLOAT', {}], sampler_name: ['STRING', {}], scheduler: ['STRING', {}], positive: ['CONDITIONING', {}], negative: ['CONDITIONING', {}], latent_image: ['LATENT', {}], denoise: ['FLOAT', {}] } }, output: ['LATENT'] },
      VAEDecode: { input: { required: { samples: ['LATENT', {}], vae: ['VAE', {}] } }, output: ['IMAGE'] },
      SaveImageAdvanced: { input: { required: { images: ['IMAGE', {}], filename_prefix: ['STRING', {}], format: ['COMBO', {}], 'format.bit_depth': ['COMBO', {}], 'format.input_color_space': ['COMBO', {}] } }, output: ['IMAGE'] },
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
      QWEN_INSTANCE_ID: 'smoke-workbench-order',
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

console.log('smoke_receipt_worker_workbench: real main.ts against mock API + mock ComfyUI');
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