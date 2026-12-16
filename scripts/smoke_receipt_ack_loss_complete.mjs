/**
 * smoke_receipt_ack_loss_complete.mjs — сквозной receipt-тест с потерей подтверждения первого POST /receipt
 * и полным циклом до commit (attempt/job terminal state 'succeeded').
 *
 * Отличается от scripts/smoke_receipt_e2e_ack_loss.mjs тем, что mock ComfyUI отвечает completed=true
 * с outputs под node id 's' (SaveVideo), worker получает artifact через /view, вычисляет SHA-256,
 * загружает asset через POST /v1/attempts/:id/assets и commitит через POST /commit.
 *
 * Критические требования:
 *   - QWEN_ASSET_ROOT должен быть установлен ДО импорта приложения (иначе app пишет в .data/assets);
 *   - mock ComfyUI history возвращает completed=true с outputs под saver node 's';
 *   - GET /view отдаёт фиксированные синтетические байты;
 *   - CAS blob на диске под изолированным QWEN_ASSET_ROOT имеет уникальное имя и совпадающий SHA-256;
 *   - ровно один POST /v1/attempts/:id/assets и один POST /commit через события API;
 *   - attempt/job terminal state 'succeeded';
 *   - все базовые ack-loss проверки сохранены (proxy cut, retry, identical fencing/externalRunId).
 *
 * Guard ./lib/test-database.mjs требует QWEN_TEST_DATABASE_URL c loopback-хостом и именем БД *_test.
 * Тестовые записи НЕ удаляются — остаются в изолированной базе. Mock ComfyUI и API только loopback.
 * Явное ограничение времени на все ожидания (дедлайн + поллинг 50 мс).
 * Запуск: QWEN_TEST_DATABASE_URL=postgresql://.../<db>_test node --import tsx scripts/smoke_receipt_ack_loss_complete.mjs
 */

import './lib/test-database.mjs';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';

process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';

// ─── Изолированный asset root ДО импорта приложения ─────────────────────────────
//
// Критично: QWEN_ASSET_ROOT должен быть установлен до импорта apps/api/src/index.ts,
// иначе createAssetStorage() прочитает process.env.QWEN_ASSET_ROOT и запишет blob в .data/assets.

const assetRoot = await mkdtemp(join(process.cwd(), '.data', 'test-assets-'));
process.env.QWEN_ASSET_ROOT = assetRoot;

const TEST_TOKEN = `receipt-ack-loss-complete-smoke-${randomUUID()}`;
process.env.QWEN_API_TOKEN = TEST_TOKEN;

const { app } = await import('../apps/api/src/index.ts');

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const authHeaders = { authorization: `Bearer ${TEST_TOKEN}` };

// ─── Пред-проверка: очередь jobs обязана быть пустой (fail-fast ДО фикстур) ─────
//
// Нужна ВЫДЕЛЕННАЯ test БД без конкурентных producers. Проверка пустоты очереди —
// только fail-fast от чужих synthetic queued jobs, которые настоящий worker claim'нул бы
// раньше job этого теста (claimNext выбирает oldest queued compatible job: order by
// created_at). Она НЕ защищает от параллельной записи, которая произойдёт ПОСЛЕ проверки.
// Никаких обновлений/удалений чужих записей: при наличии queued jobs тест отказывается
// до создания своих фикстур и до запуска worker'а; существующие записи остаются нетронутыми.

{
  const { rows } = await pool.query(
    "select id, created_at from jobs where state='queued' order by created_at limit 5",
  );
  if (rows.length > 0) {
    console.error(
      'FAIL: очередь jobs содержит существующие queued jobs — тест отказывается до создания фикстур и запуска worker.\n' +
      `  Найдено queued jobs (до 5): ${rows.map((r) => r.id).join(', ')}\n` +
      '  Требуется выделенная test БД без конкурентных producers: проверка пустоты не защищает\n' +
      '  от другой параллельной записи после этой проверки. Чужие записи НЕ обновляются и НЕ удаляются.',
    );
    await pool.end();
    process.exit(1);
  }
}

// ─── Фикстуры (сохраняются в изолированной БД для аудита) ──────────────────────

const runTag = `smoke-receipt-ack-loss-complete-${randomUUID()}`;
const nodeId = randomUUID(); // уникальный node id этого прогона
const instanceId = `receipt-ack-loss-complete-${randomUUID()}`;
const promptId = `smoke-receipt-ack-loss-complete-${randomUUID()}`; // backend-issued ID, отличается от attemptId

// Валидный минимальный H3 ref2va граф (тот же, что в smoke_receipt_e2e.mjs):
// h → sampler(latent_image=h) → decode → save.
const plan = {
  prompt: 'receipt ack loss complete smoke',
  width: 512, height: 512, length: 56, seed: 42,
  workflowProfile: {
    id: 'smoke-receipt-ack-loss-complete', name: 'Receipt Ack Loss Complete',
    boundary: { h3NodeId: 'h', noiseNodeId: 'n', saveNodeId: 's' },
    graph: {
      h: { class_type: 'MiniMaxH3ReferenceToVideo', inputs: { prompt: 'template', width: 512, height: 512, length: 56 } },
      n: { class_type: 'RandomNoise', inputs: { noise_seed: 42 } },
      sampler: { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['n', 0], latent_image: ['h', 1] } },
      decode: { class_type: 'VAEDecode', inputs: { samples: ['sampler', 0] } },
      s: { class_type: 'SaveVideo', inputs: { video: ['decode', 0], filename_prefix: 'qwendirector/smoke' } },
    },
  },
};

// ─── Общий массив событий (proxy + comfy mock) для строгого порядка ────────────

const events = [];
function record(source, method, url, extra) { events.push({ source, method, url, ...extra }); }

// ─── Mock ComfyUI server (синтетический, loopback, порт 0) ─────────────────────
//
// Отвечает completed=true с outputs под node 's' (SaveVideo), GET /view отдаёт фиксированные байты.

let promptPosts = 0;
let submittedPromptId = null; // client-issued prompt_id из тела POST /prompt (attempt id)
let historyGets = 0;

// Фиксированные синтетические байты для /view (имитация video artifact).
const SYNTHETIC_VIDEO_BYTES = Buffer.from('synthetic-video-content-for-test', 'utf8');
const SYNTHETIC_SHA256 = createHash('sha256').update(SYNTHETIC_VIDEO_BYTES).digest('hex');

const comfyServer = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  record('comfy', req.method, req.url);
  const json = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };

  if (req.method === 'GET' && req.url === '/object_info') {
    return json(200, {
      MiniMaxH3ReferenceToVideo: { input: { required: { prompt: ['STRING', {}], width: ['INT', {}], height: ['INT', {}], length: ['INT', {}] } }, output: ['CONDITIONING', 'LATENT'] },
      RandomNoise: { input: { required: { noise_seed: ['INT', {}] } }, output: ['NOISE'] },
      SamplerCustomAdvanced: { input: { required: { noise: ['NOISE', {}], latent_image: ['LATENT', {}] } }, output: ['LATENT'] },
      VAEDecode: { input: { required: { samples: ['LATENT', {}] } }, output: ['IMAGE'] },
      SaveVideo: { input: { required: { video: ['IMAGE', {}], filename_prefix: ['STRING', {}] } }, output: [] },
    });
  }

  if (req.method === 'GET' && req.url === '/system_stats') {
    return json(200, { system: { comfyui_version: 'mock' }, devices: [] });
  }

  if (req.method === 'POST' && req.url === '/prompt') {
    promptPosts++;
    try { submittedPromptId = JSON.parse(raw)?.prompt_id ?? null; } catch { submittedPromptId = null; }
    return json(200, { prompt_id: promptId });
  }

  if (req.method === 'GET' && req.url.startsWith('/history/')) {
    historyGets++;
    // Отвечаем completed=true с outputs под node 's' (SaveVideo).
    return json(200, {
      [promptId]: {
        status: { status_str: 'success', completed: true },
        outputs: {
          s: { videos: [{ filename: 'synthetic.mp4', subfolder: '', type: 'output' }] },
        },
      },
    });
  }

  if (req.method === 'GET' && req.url.startsWith('/view')) {
    // Отдаём фиксированные синтетические байты.
    res.writeHead(200, { 'content-type': 'video/mp4' });
    return res.end(SYNTHETIC_VIDEO_BYTES);
  }

  return json(404, { error: 'not found' });
});

await new Promise((resolve) => comfyServer.listen(0, '127.0.0.1', resolve));
const comfyPort = comfyServer.address().port;
const comfyUrl = `http://127.0.0.1:${comfyPort}`;

// ─── Локальный HTTP proxy между worker и настоящим API (loopback, порт 0) ──────
//
// Для ПЕРВОГО POST /receipt: переслать запрос API, дождаться 200, затем обрезать
// сокет worker'а без ответа (ack loss). Второй POST /receipt и все прочие запросы —
// обычное прозрачное перенаправление.

let receiptPostCount = 0;
const receiptBodies = []; // тела обоих POST /receipt как их получил proxy от worker'а
let firstReceiptCutDone = false;

const proxyServer = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    record('proxy', req.method, req.url);

    const isReceiptPost = req.method === 'POST' && /\/v1\/attempts\/[^/]+\/receipt$/.test(req.url);
    if (isReceiptPost) {
      receiptPostCount++;
      try { receiptBodies.push(JSON.parse(raw)); } catch { receiptBodies.push(null); }
    }

    const cutThisAck = isReceiptPost && receiptPostCount === 1;

    const upstream = httpRequest({
      host: '127.0.0.1',
      port: Number(new URL(apiUrl).port),
      method: req.method,
      path: req.url,
      headers: { ...req.headers, host: `127.0.0.1:${Number(new URL(apiUrl).port)}` },
    }, (ur) => {
      if (cutThisAck) {
        // Дождались подтверждения 200 от настоящего API — обрезаем сокет worker'а без ответа.
        ur.resume(); // полностьюconsumим ответ upstream, чтобы API завершился чисто
        ur.on('end', () => {
          firstReceiptCutDone = true;
          res.destroy(); // обрываем worker-side сокет без записи ответа
        });
        return;
      }
      // Обычное прозрачное перенаправление.
      res.writeHead(ur.statusCode, ur.headers);
      ur.pipe(res);
    });

    upstream.on('error', (err) => {
      console.error(`[proxy] upstream error: ${err.message}`);
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'PROXY_UPSTREAM_ERROR' }));
    });

    if (raw.length > 0) upstream.write(raw);
    upstream.end();
  });
});

await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
const proxyPort = proxyServer.address().port;
const proxyUrl = `http://127.0.0.1:${proxyPort}`;

// ─── Настоящее API на loopback ──────────────────────────────────────────────────

// Перехват всех HTTP-вызовов к настоящему API для наблюдения (onResponse).
app.addHook('onResponse', async (request, reply) => { record('api', request.method, request.url, { status: reply.statusCode }); });

const apiUrl = await app.listen({ host: '127.0.0.1', port: 0 });

// ─── Seed каталога и создание/approve одного synthetic comfyui job ─────────────

async function seedCatalog(tag) {
  const [projectId, sceneId, shotId] = Array.from({ length: 3 }, randomUUID);
  await pool.query('insert into projects(id,name) values($1,$2)', [projectId, tag]);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId, projectId, 'scene']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotId, sceneId, 'shot']);
  return { projectId, sceneId, shotId };
}

let jobId;
let planHash;
let attemptId;
let fencingToken;

{
  const cat = await seedCatalog(`${runTag}-catalog`);
  planHash = randomUUID().replaceAll('-', '');
  const requestHash = randomUUID().replaceAll('-', '');
  // Низкий уровень (как в smoke_receipt_e2e.mjs): сервер сам проставляет
  // receiptPersistenceVersion=1 и trigger штампит comfyInventory из графа.
  const res = await app.inject({
    method: 'POST', url: '/v1/jobs',
    payload: { shotId: cat.shotId, planHash, requestHash, idempotencyKey: randomUUID(), adapterId: 'comfyui', plan },
    headers: authHeaders,
  });
  assert.equal(res.statusCode, 201, `job create must return 201 (got ${res.statusCode}: ${res.body})`);
  jobId = res.json().jobId;
  const capsRow = (await pool.query('select required_capabilities,adapter_id,state from jobs where id=$1', [jobId])).rows[0];
  assert.ok(capsRow, `job row must exist for ${jobId}`);
  assert.equal(capsRow.adapter_id, 'comfyui', 'job must use comfyui adapter');
  assert.equal(capsRow.required_capabilities.receiptPersistenceVersion, 1,
    `job must require receiptPersistenceVersion=1 (got ${capsRow.required_capabilities.receiptPersistenceVersion})`);
  assert.equal(capsRow.required_capabilities.comfyInventory?.version, 1,
    'trigger must stamp comfyInventory version=1 for the valid graph');
  const approval = await app.inject({
    method: 'POST', url: `/v1/jobs/${jobId}/approve`,
    payload: { planHash, actor: 'smoke-receipt-ack-loss-complete', retryBudget: 0 },
    headers: authHeaders,
  });
  assert.equal(approval.statusCode, 200, `approve must return 200 (got ${approval.statusCode}: ${approval.body})`);
  assert.equal(approval.json().state, 'queued', 'approved job must be queued');
}

// ─── Настоящий worker: минимальный явный env + proxy routing ────────────────────
//
// --use-env-proxy заставляет fetch worker'а использовать HTTP_PROXY. NO_PROXY исключает
// порт mock ComfyUI, поэтому трафик к API идёт через proxy, а к comfy — напрямую.

let workerLogs = '';
const worker = spawn(
  process.execPath,
  ['--use-env-proxy', '--import', 'tsx', 'apps/worker/src/main.ts'],
  {
    cwd: process.cwd(),
    // Явный список переменных: только адреса mock ComfyUI, proxy и настоящего test API
    // на loopback; никаких пользовательских QWEN/COMFY/секретов из родительского окружения.
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      QWEN_API_BASE_URL: proxyUrl, // worker ходит к API через proxy
      QWEN_API_TOKEN: TEST_TOKEN,
      COMFYUI_URL: comfyUrl,       // comfy — напрямую (исключено из proxy через NO_PROXY)
      HTTP_PROXY: proxyUrl,
      NO_PROXY: `127.0.0.1:${comfyPort}`,
      QWEN_WORKER_POLL_MS: '50',
      QWEN_COMFY_POLL_MS: '10',
      QWEN_NODE_ID: nodeId,
      QWEN_INSTANCE_ID: instanceId,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);
worker.stdout.on('data', (c) => { workerLogs = (workerLogs + c.toString()).slice(-5000); });
worker.stderr.on('data', (c) => { workerLogs = (workerLogs + c.toString()).slice(-5000); });

// ─── Ожидание с явным ограничением времени (поллинг 50 мс) ─────────────────────

const WAIT_DEADLINE_MS = 30_000;

async function waitFor(predicate, message, timeoutMs = WAIT_DEADLINE_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`${message}${workerLogs ? `\nworker logs:\n${workerLogs.slice(-3000)}` : ''}`);
}

async function readAttempt() {
  const row = (await pool.query(
    'select id,node_id,state,fencing_token,external_run_id from attempts where job_id=$1', [jobId],
  )).rows[0];
  return row ?? null;
}

// ─── Надёжная остановка worker'а ───────────────────────────────────────────────

async function stopWorker() {
  if (worker.exitCode === null && worker.signalCode === null) {
    worker.kill('SIGINT');
    const exited = once(worker, 'exit');
    const forceStop = setTimeout(() => worker.kill('SIGKILL'), 3000);
    try { await exited; } finally { clearTimeout(forceStop); }
  }
}

// ─── Тест ──────────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  try { await fn(); passed++; console.log(`  PASS: ${name}`); }
  catch (err) { failed++; failures.push(`${name}: ${err.message}`); console.error(`  FAIL: ${name}\n        ${err.message}`); }
}

console.log('smoke_receipt_ack_loss_complete: real Fastify API + PostgreSQL + real worker main.ts through ack-loss proxy to completion');
console.log('(no real ComfyUI, no production DB, no generation; test fixtures preserved)\n');

try {
  // Worker должен зарегистрировать ноду и claim'нуть job до первого submit.
  await waitFor(async () => {
    const row = (await pool.query('select state from jobs where id=$1', [jobId])).rows[0];
    return row && ['leased', 'running'].includes(row.state) ? true : undefined;
  }, 'worker did not claim the job within deadline');

  // Ровно один POST /prompt на mock ComfyUI.
  await waitFor(() => promptPosts >= 1 ? true : undefined, 'no POST /prompt within deadline');

  // Оба POST /receipt должны состояться (первый — с обрывом ack, второй — обычный).
  await waitFor(() => receiptPostCount >= 2 ? true : undefined, 'fewer than 2 POST /receipt within deadline');

  // Первый receipt: API записал ID (проверяем из БД после первого запроса).
  // Поскольку второй receipt уже прошёл, external_run_id точно установлен.
  const attemptRow = await waitFor(readAttempt, 'attempt row missing within deadline');
  attemptId = attemptRow.id;
  fencingToken = Number(attemptRow.fencing_token);
  assert.equal(attemptRow.node_id, nodeId, 'attempt must be bound to the unique worker node id');

  // Дождёмся первого GET /history (worker перешёл к poll после подтверждённого receipt).
  await waitFor(() => historyGets >= 1 ? true : undefined, 'no GET /history within deadline');

  // Дождёмся terminal state 'succeeded' для attempt и job.
  const finalAttempt = await waitFor(async () => {
    const row = await readAttempt();
    return row && row.state === 'succeeded' ? row : undefined;
  }, 'attempt did not reach succeeded state within deadline');

  const finalJob = await waitFor(async () => {
    const row = (await pool.query('select state,required_capabilities from jobs where id=$1', [jobId])).rows[0];
    return row && row.state === 'succeeded' ? row : undefined;
  }, 'job did not reach succeeded state within deadline');

  // ─── Проверки из наблюдаемых событий ────────────────────────────────────────

  await test('ack loss occurred: first receipt POST socket was cut after 200', () => {
    assert.ok(firstReceiptCutDone, 'proxy did not cut the first receipt ack');
    assert.equal(receiptPostCount, 2, `expected exactly 2 receipt POSTs (first cut + retry), got ${receiptPostCount}`);
  });

  await test('both receipt POSTs carry identical fencingToken and externalRunId', () => {
    assert.ok(receiptBodies[0], 'first receipt body missing');
    assert.ok(receiptBodies[1], 'second receipt body missing');
    assert.equal(receiptBodies[0].fencingToken, receiptBodies[1].fencingToken,
      `fencingToken mismatch: first=${receiptBodies[0].fencingToken}, second=${receiptBodies[1].fencingToken}`);
    assert.equal(receiptBodies[0].externalRunId, receiptBodies[1].externalRunId,
      `externalRunId mismatch: first=${receiptBodies[0].externalRunId}, second=${receiptBodies[1].externalRunId}`);
    // Токен и ID должны совпадать с claim и backend-issued ID.
    assert.equal(receiptBodies[0].fencingToken, fencingToken, 'receipt fencingToken must match the claim');
    assert.equal(receiptBodies[0].externalRunId, promptId, `receipt externalRunId must be the backend-issued ID (${promptId}), got ${receiptBodies[0].externalRunId}`);
  });

  await test('real API successfully recorded the ID on the first receipt request', () => {
    // external_run_id установлен в БД (проверяем после обоих запросов; первый его записал).
    assert.equal(typeof finalAttempt.external_run_id, 'string', 'external_run_id must be a string');
    assert.ok(finalAttempt.external_run_id.length > 0, 'external_run_id must be non-empty');
    // API-хук подтвердил, что настоящий API обработал оба receipt с 200.
    const apiReceipts = events.filter((e) => e.source === 'api' && e.method === 'POST' && /\/receipt$/.test(e.url));
    assert.ok(apiReceipts.length >= 2, `expected >=2 API receipt events, got ${apiReceipts.length}`);
    assert.ok(apiReceipts.every((e) => e.status === 200), `all API receipt responses must be 200, got ${apiReceipts.map((e) => e.status).join(',')}`);
  });

  await test('exactly one submit (one POST /prompt)', () => {
    assert.equal(promptPosts, 1, `expected exactly 1 POST /prompt, got ${promptPosts}`);
  });

  await test('repeat receipt confirmed: worker proceeded to poll after second 200', () => {
    // Worker перешёл к poll-циклу (есть GET /history), значит второй receipt получил 200.
    assert.ok(historyGets >= 1, 'no GET /history: worker did not proceed to poll after repeat receipt');
  });

  await test('ownership re-confirmed after repeat receipt: second 200 → new heartbeat 200 → first GET /history', () => {
    // Ищем ВТОРОЙ успешный ответ реального API на POST /receipt (повторно подтверждённый receipt).
    const apiReceipts = events.filter((e) => e.source === 'api' && e.method === 'POST' && /\/receipt$/.test(e.url));
    assert.ok(apiReceipts.length >= 2, `expected >=2 API receipt responses, got ${apiReceipts.length}`);
    const secondReceiptIdx = events.indexOf(apiReceipts[1]);
    assert.equal(apiReceipts[1].status, 200, `second API receipt response must be 200, got ${apiReceipts[1].status}`);
    // Затем НОВЫЙ POST /v1/attempts/.../heartbeat (не начальный heartbeat до submit)
    // и его ответ 200 от настоящего API.
    const heartbeatIdx = events.findIndex((e, i) => i > secondReceiptIdx && e.source === 'api' && e.method === 'POST' && /\/v1\/attempts\/[^/]+\/heartbeat$/.test(e.url));
    assert.ok(heartbeatIdx >= 0, 'no attempt heartbeat after the confirmed repeat receipt');
    assert.equal(events[heartbeatIdx].status, 200, `heartbeat response must be 200, got ${events[heartbeatIdx].status}`);
    // Затем ПЕРВЫЙ GET /history — poll-цикл после подтверждённого владения.
    // Ищем глобально самое первое GET /history во всём events (не только после heartbeat),
    // проверяем его существование и что индекс строго больше heartbeatIdx.
    const firstHistoryIdx = events.findIndex((e) => e.source === 'comfy' && e.method === 'GET' && e.url.startsWith('/history/'));
    assert.ok(firstHistoryIdx >= 0, 'no GET /history at all in recorded events');
    assert.ok(firstHistoryIdx > heartbeatIdx, `first GET /history (index ${firstHistoryIdx}) must come strictly after the post-receipt heartbeat (index ${heartbeatIdx})`);
  });

  await test('PostgreSQL external_run_id exactly equals the backend-issued ID', () => {
    assert.equal(finalAttempt.external_run_id, promptId, `expected external_run_id=${promptId}, got ${finalAttempt.external_run_id}`);
    // pg возвращает bigint как строку; сравниваем после явного приведения.
    assert.equal(Number(finalAttempt.fencing_token), fencingToken, 'attempt fencing token must match the claim');
  });

  await test('terminal state: attempt and job both succeeded', () => {
    assert.equal(finalAttempt.state, 'succeeded', `attempt must be succeeded (got ${finalAttempt.state})`);
    assert.equal(finalJob.state, 'succeeded', `job must be succeeded (got ${finalJob.state})`);
  });

  // ─── НОВЫЕ проверки: asset upload и commit ──────────────────────────────────

  await test('exactly one POST /v1/attempts/:id/assets and one POST /commit', () => {
    const assetPosts = events.filter((e) => e.source === 'api' && e.method === 'POST' && /\/v1\/attempts\/[^/]+\/assets$/.test(e.url));
    assert.equal(assetPosts.length, 1, `expected exactly 1 POST /assets, got ${assetPosts.length}`);
    assert.equal(assetPosts[0].status, 201, `POST /assets must return 201, got ${assetPosts[0].status}`);

    const commitPosts = events.filter((e) => e.source === 'api' && e.method === 'POST' && /\/v1\/attempts\/[^/]+\/commit$/.test(e.url));
    assert.equal(commitPosts.length, 1, `expected exactly 1 POST /commit, got ${commitPosts.length}`);
    assert.equal(commitPosts[0].status, 200, `POST /commit must return 200, got ${commitPosts[0].status}`);
  });

  await test('CAS blob exists on disk under isolated QWEN_ASSET_ROOT with matching SHA-256', async () => {
    // CAS структура: cas/<sha256[:2]>/<sha256>.
    const casDir = join(assetRoot, 'cas', SYNTHETIC_SHA256.slice(0, 2));
    const casFile = join(casDir, SYNTHETIC_SHA256);

    // Проверяем существование файла.
    let content;
    try {
      content = await readFile(casFile);
    } catch (error) {
      throw new Error(`CAS blob not found at ${casFile}: ${error.message}`);
    }

    // Проверяем SHA-256 содержимого.
    const actualSha256 = createHash('sha256').update(content).digest('hex');
    assert.equal(actualSha256, SYNTHETIC_SHA256, `CAS blob SHA-256 mismatch: expected ${SYNTHETIC_SHA256}, got ${actualSha256}`);

    // Проверяем содержимое (должно совпадать с синтетическими байтами).
    assert.ok(Buffer.compare(content, SYNTHETIC_VIDEO_BYTES) === 0, 'CAS blob content does not match synthetic video bytes');
  });

  await test('real manifest and outputs recorded in PostgreSQL', async () => {
    // Проверяем attempt_manifests для этого attempt.
    const manifestRow = (await pool.query(
      'select manifest_hash,manifest from attempt_manifests where attempt_id=$1', [attemptId],
    )).rows[0];
    assert.ok(manifestRow, `attempt_manifests row must exist for ${attemptId}`);
    assert.equal(typeof manifestRow.manifest_hash, 'string', 'manifest_hash must be a string');
    assert.ok(manifestRow.manifest_hash.length > 0, 'manifest_hash must be non-empty');

    // Проверяем outputs в manifest (должен быть массив с assetVersionId).
    const outputs = manifestRow.manifest.outputs;
    assert.ok(Array.isArray(outputs), 'manifest.outputs must be an array');
    assert.ok(outputs.length >= 1, `manifest.outputs must have at least 1 entry, got ${outputs.length}`);

    // Проверяем attempt_assets (asset_version_id должен быть привязан к attempt).
    const assetRow = (await pool.query(
      'select asset_version_id,logical_name from attempt_assets where attempt_id=$1', [attemptId],
    )).rows[0];
    assert.ok(assetRow, `attempt_assets row must exist for ${attemptId}`);
    assert.equal(typeof assetRow.asset_version_id, 'string', 'asset_version_id must be a string');
    assert.ok(assetRow.logical_name.startsWith('comfy-s-'), `logical_name must start with comfy-s-, got ${assetRow.logical_name}`);
  });

} catch (err) {
  failed++;
  failures.push(`setup/wait: ${err.message}`);
  console.error(`FAIL: setup or wait phase\n        ${err.message}`);
} finally {
  await stopWorker();
  proxyServer.closeAllConnections();
  comfyServer.closeAllConnections();
  await Promise.all([
    new Promise((resolve) => proxyServer.close(resolve)),
    new Promise((resolve) => comfyServer.close(resolve)),
  ]);
  await app.close();
  await pool.end();
  // Тестовые записи НЕ удаляются — остаются в изолированной базе для аудита.
  console.log(`\nrunTag (preserved for audit): ${runTag}`);
  console.log(`jobId: ${jobId ?? 'n/a'}, nodeId: ${nodeId}, instanceId: ${instanceId}`);
  console.log(`assetRoot (preserved for audit): ${assetRoot}`);
}

console.log(`\nResults: ${passed} passed, ${failed} failed out of ${passed + failed}`);
if (failures.length) {
  console.error('\nUnmet conditions:');
  for (const line of failures) console.error(`  - ${line}`);
}
process.exit(failed > 0 ? 1 : 0);