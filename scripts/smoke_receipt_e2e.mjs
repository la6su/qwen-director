/**
 * smoke_receipt_e2e.mjs — сквозной receipt-тест: настоящий Fastify API + PostgreSQL,
 * настоящий процесс apps/worker/src/main.ts и синтетический HTTP mock ComfyUI на 127.0.0.1:0.
 *
 * Поток (строгий порядок из scripts/smoke_receipt_worker_order.mjs):
 *   seed каталога → create() comfyui job (низкий уровень, как в smoke_receipt_jobs_capabilities.mjs)
 *   → approve → настоящий worker claim'ит job (реальный /v1/worker/claim + director_route_status)
 *   → ровно один POST /prompt на mock ComfyUI → POST /receipt на настоящий API
 *   → attempts.external_run_id зафиксирован в PostgreSQL → первый GET /history.
 *
 * Mock ComfyUI (/object_info, /system_stats) отдаёт синтетический inventory и runtime evidence;
 * POST /prompt возвращает backend-issued prompt_id (отличается от client-issued attempt id);
 * GET /history/<id> всегда отвечает running (entry без completed), поэтому реальный output
 * не требуется и worker остаётся в poll-цикле до остановки теста.
 *
 * Guard ./lib/test-database.mjs требует QWEN_TEST_DATABASE_URL c loopback-хостом
 * и именем БД *_test. Тестовые записи НЕ удаляются — остаются в изолированной базе.
 * Ожидание ограничено дедлайном (поллинг 50 мс), без больших sleep и автозачистки.
 * Запуск: QWEN_TEST_DATABASE_URL=postgresql://.../<db>_test node --import tsx scripts/smoke_receipt_e2e.mjs
 */

import './lib/test-database.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import pg from 'pg';

process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';
const TEST_TOKEN = `receipt-e2e-smoke-${randomUUID()}`;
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

const runTag = `smoke-receipt-e2e-${randomUUID()}`;
const nodeId = randomUUID(); // уникальный node id этого прогона
const instanceId = `receipt-e2e-${randomUUID()}`;
const promptId = `smoke-receipt-e2e-${randomUUID()}`; // backend-issued ID, отличается от attemptId

// Валидный минимальный H3 ref2va граф (классы и wiring согласованы с
// smoke_receipt_worker_order.mjs): h → sampler(latent_image=h) → decode → save.
const plan = {
  prompt: 'receipt e2e smoke',
  width: 512, height: 512, length: 56, seed: 42,
  workflowProfile: {
    id: 'smoke-receipt-e2e', name: 'Receipt E2E',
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

// ─── Mock ComfyUI server (синтетический, loopback, порт 0) ─────────────────────

const events = []; // общий массив событий обоих серверов для строгого порядка
function record(server, method, url) { events.push({ server, method, url }); }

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
    // Синтетический inventory для probeComfyInventory и preflight: классы графа,
    // required-входы и типы выходов согласованы с workflowProfile.graph.
    return json(200, {
      MiniMaxH3ReferenceToVideo: { input: { required: { prompt: ['STRING', {}], width: ['INT', {}], height: ['INT', {}], length: ['INT', {}] } }, output: ['CONDITIONING', 'LATENT'] },
      RandomNoise: { input: { required: { noise_seed: ['INT', {}] } }, output: ['NOISE'] },
      SamplerCustomAdvanced: { input: { required: { noise: ['NOISE', {}], latent_image: ['LATENT', {}] } }, output: ['LATENT'] },
      VAEDecode: { input: { required: { samples: ['LATENT', {}] } }, output: ['IMAGE'] },
      SaveVideo: { input: { required: { video: ['IMAGE', {}], filename_prefix: ['STRING', {}] } }, output: [] },
    });
  }

  if (req.method === 'GET' && req.url === '/system_stats') {
    // Runtime evidence для captureExecutionEvidence.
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
const comfyUrl = `http://127.0.0.1:${comfyServer.address().port}`;

// ─── Настоящее API на loopback ──────────────────────────────────────────────────

// Перехват всех HTTP-вызовов к настоящему API для строгого порядка событий
// (claim/receipt/heartbeat). app.inject не проходит через listen-сервер, поэтому
// хук ставится до запуска и покрывает только реальные запросы worker'а.
app.addHook('onResponse', async (request) => { record('api', request.method, request.url); });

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
  // Низкий уровень (как в smoke_receipt_jobs_capabilities.mjs): сервер сам проставляет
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
    payload: { planHash, actor: 'smoke-receipt-e2e', retryBudget: 0 },
    headers: authHeaders,
  });
  assert.equal(approval.statusCode, 200, `approve must return 200 (got ${approval.statusCode}: ${approval.body})`);
  assert.equal(approval.json().state, 'queued', 'approved job must be queued');
}

// ─── Настоящий worker: минимальный явный env без наследования пользовательского ──

let workerLogs = '';
const worker = spawn(
  process.execPath,
  ['--import', 'tsx', 'apps/worker/src/main.ts'],
  {
    cwd: process.cwd(),
    // Явный список переменных (как в smoke_receipt_worker_order.mjs): только адреса
    // mock ComfyUI и настоящего test API на loopback; никаких пользовательских
    // QWEN/COMFY/секретов из родительского окружения.
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      QWEN_API_BASE_URL: apiUrl,
      QWEN_API_TOKEN: TEST_TOKEN,
      COMFYUI_URL: comfyUrl,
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

// ─── Ожидание с ограничением (поллинг 50 мс, без больших sleep) ────────────────

async function waitFor(predicate, message, timeoutMs = 30000) {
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

console.log('smoke_receipt_e2e: real Fastify API + PostgreSQL + real worker main.ts against mock ComfyUI');
console.log('(no real ComfyUI, no production DB, no generation; test fixtures preserved)\n');

try {
  // Worker должен зарегистрировать ноду и claim'нуть job до первого submit.
  await waitFor(async () => {
    const row = (await pool.query('select state from jobs where id=$1', [jobId])).rows[0];
    return row && ['leased', 'running'].includes(row.state) ? true : undefined;
  }, 'worker did not claim the job within deadline');

  // Ровно один POST /prompt на mock ComfyUI.
  await waitFor(() => promptPosts >= 1 ? true : undefined, 'no POST /prompt within deadline');

  // Зафиксированный PostgreSQL attempts.external_run_id (после receipt, до первого history).
  const attemptRow = await waitFor(readAttempt, 'attempt row missing within deadline');
  attemptId = attemptRow.id;
  fencingToken = Number(attemptRow.fencing_token);
  assert.equal(attemptRow.node_id, nodeId, 'attempt must be bound to the unique worker node id');
  await waitFor(async () => {
    const row = await readAttempt();
    return row && typeof row.external_run_id === 'string' && row.external_run_id.length > 0 ? row : undefined;
  }, 'attempts.external_run_id was not persisted within deadline');

  // Первый GET /history на mock ComfyUI.
  await waitFor(() => historyGets >= 1 ? true : undefined, 'no GET /history within deadline');

  const finalAttempt = await readAttempt();
  const nodeRow = (await pool.query('select capabilities from nodes where id=$1', [nodeId])).rows[0];
  const jobRow = (await pool.query('select state,required_capabilities from jobs where id=$1', [jobId])).rows[0];

  await test('exactly one submit (one POST /prompt)', () => {
    assert.equal(promptPosts, 1, `expected exactly 1 POST /prompt, got ${promptPosts}`);
  });

  await test('order: POST /prompt before POST /receipt', () => {
    const promptIdx = events.findIndex((e) => e.server === 'comfy' && e.method === 'POST' && e.url === '/prompt');
    const receiptIdx = events.findIndex((e) => e.server === 'api' && e.method === 'POST' && /\/receipt$/.test(e.url));
    assert.ok(promptIdx >= 0, `POST /prompt missing from events (got ${events.length} events)`);
    assert.ok(receiptIdx >= 0, 'POST /receipt missing from events');
    assert.ok(promptIdx < receiptIdx, `expected POST /prompt (${promptIdx}) before POST /receipt (${receiptIdx})`);
  });

  await test('order: POST /receipt before first GET /history', () => {
    const receiptIdx = events.findIndex((e) => e.server === 'api' && e.method === 'POST' && /\/receipt$/.test(e.url));
    const historyIdx = events.findIndex((e) => e.server === 'comfy' && e.method === 'GET' && e.url.startsWith('/history/'));
    assert.ok(receiptIdx >= 0, 'POST /receipt missing from events');
    assert.ok(historyIdx >= 0, 'GET /history missing from events');
    assert.ok(receiptIdx < historyIdx, `expected POST /receipt (${receiptIdx}) before first GET /history (${historyIdx})`);
  });

  await test('order: first GET /history after submit and receipt', () => {
    const promptIdx = events.findIndex((e) => e.server === 'comfy' && e.method === 'POST' && e.url === '/prompt');
    const receiptIdx = events.findIndex((e) => e.server === 'api' && e.method === 'POST' && /\/receipt$/.test(e.url));
    const historyIdx = events.findIndex((e) => e.server === 'comfy' && e.method === 'GET' && e.url.startsWith('/history/'));
    assert.ok(promptIdx < historyIdx, `expected POST /prompt (${promptIdx}) before first GET /history (${historyIdx})`);
    assert.ok(receiptIdx < historyIdx, `expected POST /receipt (${receiptIdx}) before first GET /history (${historyIdx})`);
  });

  await test('submitted workflow prompt_id is client-issued attempt id (distinct from backend id)', () => {
    assert.equal(submittedPromptId, attemptId, `POST /prompt body prompt_id must be the attempt id, got ${submittedPromptId}`);
    assert.notEqual(promptId, attemptId, 'backend-issued prompt_id must differ from attempt id');
  });

  await test('PostgreSQL attempts.external_run_id equals the exact backend-issued ID', () => {
    assert.equal(finalAttempt.external_run_id, promptId, `expected external_run_id=${promptId}, got ${finalAttempt.external_run_id}`);
    // pg возвращает bigint как строку; сравниваем после явного приведения.
    assert.equal(Number(finalAttempt.fencing_token), fencingToken, 'attempt fencing token must match the claim');
  });

  await test('node registered with exact backend inventory (backendId = sha256(comfyUrl))', () => {
    assert.ok(nodeRow, `node row must exist for ${nodeId}`);
    const inv = nodeRow.capabilities.comfyInventory;
    assert.ok(inv, 'node capabilities must carry comfyInventory');
    const expectedBackendId = createHash('sha256').update(comfyUrl).digest('hex');
    assert.equal(inv.backendId, expectedBackendId, `backendId must equal sha256(${comfyUrl}), got ${inv.backendId}`);
    assert.equal(inv.version, 1, 'comfyInventory version must be 1');
    assert.ok(Array.isArray(inv.classes) && inv.classes.length > 0, 'comfyInventory classes must be a non-empty array');
    assert.ok(typeof inv.probeId === 'string' && inv.probeId.length > 0, 'comfyInventory probeId must be present');
  });

  await test('job required_capabilities.receiptPersistenceVersion=1 persisted in PostgreSQL', () => {
    assert.equal(jobRow.required_capabilities.receiptPersistenceVersion, 1,
      `expected receiptPersistenceVersion=1, got ${jobRow.required_capabilities.receiptPersistenceVersion}`);
    // Heartbeat обновляет только attempts.state; jobs.state остаётся leased,
    // пока worker не дойдёт до commit (а mock отвечает running и не завершает run).
    assert.ok(['leased', 'running'].includes(jobRow.state),
      `job must be leased or running while the worker polls (got ${jobRow.state})`);
    assert.equal(finalAttempt.state, 'running', `attempt must be running after heartbeat (got ${finalAttempt.state})`);
  });

  await test('no cancel/unknown reported before first history', () => {
    const firstHistoryIdx = events.findIndex((e) => e.server === 'comfy' && e.method === 'GET' && e.url.startsWith('/history/'));
    const cancelBeforeHistory = events.slice(0, firstHistoryIdx).some((e) => /\/cancel$/.test(e.url));
    const unknownBeforeHistory = events.slice(0, firstHistoryIdx).some((e) => /\/unknown$/.test(e.url));
    assert.ok(!cancelBeforeHistory, 'unexpected cancel POST before first GET /history');
    assert.ok(!unknownBeforeHistory, 'unexpected unknown POST before first GET /history');
  });

} catch (err) {
  failed++;
  failures.push(`setup/wait: ${err.message}`);
  console.error(`FAIL: setup or wait phase\n        ${err.message}`);
} finally {
  await stopWorker();
  comfyServer.closeAllConnections();
  await new Promise((resolve) => comfyServer.close(resolve));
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