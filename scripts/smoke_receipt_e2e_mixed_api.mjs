/**
 * smoke_receipt_e2e_mixed_api.mjs — сквозной receipt-тест со смешанным API:
 * настоящий Fastify API + отдельная PostgreSQL + настоящий worker main.ts +
 * mock ComfyUI + loopback HTTP proxy, моделирующий старый экземпляр API.
 *
 * Отличается от smoke_receipt_e2e_ack_loss.mjs тем, что proxy для POST /receipt
 * отвечает 404 без записи в БД (старый API не поддерживает receipt). Все остальные
 * запросы (claim, heartbeat, unknown) проксируются настоящему API прозрачно.
 *
 * Ожидаемое поведение реального worker'а (apps/worker/src/http-hooks.ts saveReceipt):
 *   POST /receipt → proxy отвечает 404 → ExternalRunUnknownError('RECEIPT_REJECTED_404', externalRunId)
 *   → execute() catch: code === 'EXTERNAL_SUBMIT_UNKNOWN' → hooks.unknown(ctx, failure, {externalRunId})
 *   → POST /unknown на настоящий API (через proxy) с fencingToken и externalRunId.
 *
 * Mock ComfyUI возвращает backend-issued prompt_id (отличается от attemptId).
 * GET /history/<id> всегда running — poll не доводит до commit.
 *
 * Проверяемые условия (из наблюдаемых событий и PostgreSQL):
 *   - ровно один POST /prompt на mock ComfyUI (один submit);
 *   - ровно один POST /receipt через proxy, получен 404, НЕ повторён;
 *   - ни одного GET /history (worker не перешёл к poll после 404 receipt);
 *   - ровно один POST /unknown на настоящий API с точным backend-issued ID;
 *   - в PostgreSQL: attempt state='unknown', job state='reconciling',
 *     error_detail содержит externalRunId=<backend-issued ID> (совместимость),
 *     external_run_id равен точному backend-issued ID (markUnknown пишет его
 *     побайтово, даже когда receipt endpoint старый API не принял).
 *
 * Guard ./lib/test-database.mjs требует QWEN_TEST_DATABASE_URL c loopback-хостом
 * и именем БД *_test. Тестовые записи НЕ удаляются — остаются в изолированной базе.
 * Mock ComfyUI и API только loopback. Явное ограничение времени на все ожидания.
 * Запуск: QWEN_TEST_DATABASE_URL=postgresql://.../<db>_test node --import tsx scripts/smoke_receipt_e2e_mixed_api.mjs
 */

import './lib/test-database.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { once } from 'node:events';
import pg from 'pg';

process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';
const TEST_TOKEN = `receipt-mixed-api-smoke-${randomUUID()}`;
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

const runTag = `smoke-receipt-mixed-api-${randomUUID()}`;
const nodeId = randomUUID(); // уникальный node id этого прогона
const instanceId = `receipt-mixed-api-${randomUUID()}`;
const promptId = `smoke-receipt-mixed-api-${randomUUID()}`; // backend-issued ID, отличается от attemptId

// Валидный минимальный H3 ref2va граф (тот же, что в smoke_receipt_e2e.mjs):
// h → sampler(latent_image=h) → decode → save.
const plan = {
  prompt: 'receipt mixed api smoke',
  width: 512, height: 512, length: 56, seed: 42,
  workflowProfile: {
    id: 'smoke-receipt-mixed-api', name: 'Receipt Mixed API',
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

// ─── Общий массив событий (proxy + comfy mock + API) для строгого порядка ──────

const events = [];
function record(source, method, url, extra) { events.push({ source, method, url, ...extra }); }

// ─── Mock ComfyUI server (синтетический, loopback, порт 0) ─────────────────────

let promptPosts = 0;
let submittedPromptId = null; // client-issued prompt_id из тела POST /prompt (attempt id)
let historyGets = 0;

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
    // Всегда running: poll не требует реального output и не доводит до commit.
    historyGets++;
    return json(200, { [promptId]: { status: { status_str: 'running', completed: false }, outputs: {} } });
  }

  return json(404, { error: 'not found' });
});

await new Promise((resolve) => comfyServer.listen(0, '127.0.0.1', resolve));
const comfyPort = comfyServer.address().port;
const comfyUrl = `http://127.0.0.1:${comfyPort}`;

// ─── Локальный HTTP proxy между worker и настоящим API (loopback, порт 0) ──────
//
// Для POST /receipt:proxy отвечает 404 без пересылки настоящему API (моделирует
// старый экземпляр API, не поддерживающий receipt). Все остальные запросы —
// обычное прозрачное перенаправление настоящему API.

let receiptPostCount = 0;
const receiptBodies = []; // тела POST /receipt как их получил proxy от worker'а
let receiptResponded404 = false;
const unknownBodies = []; // тела POST /unknown, перенаправленных proxy настоящему API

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
      // Старый API: 404 без записи в БД, без пересылки настоящему API.
      receiptResponded404 = true;
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'NOT_FOUND', message: 'receipt endpoint not available (old API instance)' }));
      return;
    }

    // Тело POST /unknown фиксируется до прозрачной пересылки настоящему API.
    const isUnknownPost = req.method === 'POST' && /\/v1\/attempts\/[^/]+\/unknown$/.test(req.url);
    if (isUnknownPost) {
      try { unknownBodies.push(JSON.parse(raw)); } catch { unknownBodies.push(null); }
    }

    // Обычное прозрачное перенаправление настоящему API.
    const upstream = httpRequest({
      host: '127.0.0.1',
      port: Number(new URL(apiUrl).port),
      method: req.method,
      path: req.url,
      headers: { ...req.headers, host: `127.0.0.1:${Number(new URL(apiUrl).port)}` },
    }, (ur) => {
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
    payload: { planHash, actor: 'smoke-receipt-mixed-api', retryBudget: 0 },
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
    'select id,node_id,state,fencing_token,external_run_id,error_detail from attempts where job_id=$1', [jobId],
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

console.log('smoke_receipt_e2e_mixed_api: real Fastify API + PostgreSQL + real worker main.ts through mixed-API proxy (receipt→404) against mock ComfyUI');
console.log('(no real ComfyUI, no production DB, no generation; test fixtures preserved)\n');

try {
  // Worker должен зарегистрировать ноду и claim'нуть job до первого submit.
  // Весь поток (claim → submit → receipt 404 → unknown) может завершиться быстро,
  // поэтому ждём любого состояния после claim: leased/running/reconciling/unknown.
  await waitFor(async () => {
    const row = (await pool.query('select state from jobs where id=$1', [jobId])).rows[0];
    return row && ['leased', 'running', 'reconciling', 'unknown'].includes(row.state) ? true : undefined;
  }, 'worker did not claim the job within deadline');

  // Ровно один POST /prompt на mock ComfyUI.
  await waitFor(() => promptPosts >= 1 ? true : undefined, 'no POST /prompt within deadline');

  // Proxy должен ответить 404 на POST /receipt (один раз, без повтора).
  await waitFor(() => receiptResponded404 ? true : undefined, 'proxy did not respond 404 to POST /receipt within deadline');

  // Worker должен отправить POST /unknown на настоящий API (через proxy).
  // Ждём появления attempt в состоянии unknown в БД.
  const attemptRow = await waitFor(async () => {
    const row = await readAttempt();
    return row && row.state === 'unknown' ? row : undefined;
  }, 'attempt did not reach unknown state within deadline');

  attemptId = attemptRow.id;
  fencingToken = Number(attemptRow.fencing_token);
  assert.equal(attemptRow.node_id, nodeId, 'attempt must be bound to the unique worker node id');

  // Дадим worker'у немного времени на завершение (он остановится после unknown).
  await new Promise((resolve) => setTimeout(resolve, 500));

  const finalAttempt = await readAttempt();
  const jobRow = (await pool.query('select state,required_capabilities from jobs where id=$1', [jobId])).rows[0];

  // ─── Проверки из наблюдаемых событий ────────────────────────────────────────

  await test('exactly one submit (one POST /prompt)', () => {
    assert.equal(promptPosts, 1, `expected exactly 1 POST /prompt, got ${promptPosts}`);
  });

  await test('exactly one POST /receipt, responded 404 by proxy, not retried', () => {
    assert.ok(receiptResponded404, 'proxy did not respond 404 to POST /receipt');
    assert.equal(receiptPostCount, 1, `expected exactly 1 receipt POST (404 must not trigger retry), got ${receiptPostCount}`);
  });

  await test('no GET /history (worker did not proceed to poll after 404 receipt)', () => {
    assert.equal(historyGets, 0, `expected 0 GET /history, got ${historyGets}`);
  });

  await test('exactly one POST /unknown with exact backend-issued ID', () => {
    // Ищем POST /unknown в событиях API (через proxy).
    const apiUnknowns = events.filter((e) => e.source === 'api' && e.method === 'POST' && /\/v1\/attempts\/[^/]+\/unknown$/.test(e.url));
    assert.equal(apiUnknowns.length, 1, `expected exactly 1 API unknown POST, got ${apiUnknowns.length}`);
    assert.equal(apiUnknowns[0].status, 200, `unknown POST must return 200, got ${apiUnknowns[0].status}`);
    // Тело unknown-запроса зафиксировано proxy до пересылки настоящему API.
    assert.ok(unknownBodies[0], 'unknown body missing');
    assert.equal(unknownBodies[0].fencingToken, fencingToken,
      `unknown fencingToken must match the claim (${fencingToken}), got ${unknownBodies[0].fencingToken}`);
    assert.equal(unknownBodies[0].externalRunId, promptId,
      `unknown externalRunId must be the backend-issued ID (${promptId}), got ${unknownBodies[0].externalRunId}`);
    // error_detail сохраняет совместимый формат с trimmed ID.
    assert.ok(finalAttempt.error_detail, 'error_detail must be non-null after unknown');
    assert.ok(finalAttempt.error_detail.includes(`externalRunId=${promptId}`),
      `error_detail must contain externalRunId=${promptId}, got: ${finalAttempt.error_detail}`);
  });

  await test('PostgreSQL attempt state is unknown', () => {
    assert.equal(finalAttempt.state, 'unknown', `attempt must be unknown (got ${finalAttempt.state})`);
  });

  await test('PostgreSQL job state is reconciling', () => {
    assert.equal(jobRow.state, 'reconciling', `job must be reconciling (got ${jobRow.state})`);
  });

  await test('external_run_id equals the exact backend-issued ID (markUnknown persists it)', () => {
    // markUnknown пишет точный backend ID побайтово в attempts.external_run_id,
    // даже когда старый API не принял receipt (404). Это новое ожидаемое поведение.
    assert.equal(finalAttempt.external_run_id, promptId,
      `external_run_id must equal the backend-issued ID (${promptId}), got ${finalAttempt.external_run_id}`);
  });

  await test('receipt body carries correct fencingToken and externalRunId', () => {
    assert.ok(receiptBodies[0], 'receipt body missing');
    assert.equal(receiptBodies[0].fencingToken, fencingToken,
      `receipt fencingToken must match the claim (${fencingToken}), got ${receiptBodies[0].fencingToken}`);
    assert.equal(receiptBodies[0].externalRunId, promptId,
      `receipt externalRunId must be the backend-issued ID (${promptId}), got ${receiptBodies[0].externalRunId}`);
  });

  await test('job required_capabilities still has receiptPersistenceVersion=1', () => {
    assert.equal(jobRow.required_capabilities.receiptPersistenceVersion, 1,
      `expected receiptPersistenceVersion=1, got ${jobRow.required_capabilities.receiptPersistenceVersion}`);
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
}

console.log(`\nResults: ${passed} passed, ${failed} failed out of ${passed + failed}`);
if (failures.length) {
  console.error('\nUnmet conditions:');
  for (const line of failures) console.error(`  - ${line}`);
}
process.exit(failed > 0 ? 1 : 0);