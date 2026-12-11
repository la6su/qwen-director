/**
 * smoke_receipt_double_delivery_loss.mjs — сквозной диагностический тест:
 * двойная потеря доставки при receipt-потоке (404 на receipt + 503 на unknown).
 *
 * Основа: scripts/smoke_receipt_e2e_mixed_api.mjs. Настоящий Fastify API +
 * отдельная PostgreSQL + настоящий worker main.ts + mock ComfyUI + loopback
 * HTTP proxy между worker и API.
 *
 * Отличия от mixed_api:
 *   - POST /receipt: proxy отвечает 404 БЕЗ записи в БД (старый API не поддерживает
 *     receipt) — как в mixed_api;
 *   - POST /unknown: proxy отвечает 503 и НЕ пересылает запросу настоящему API —
 *     unknown-отчёт физически не достигает координатора. Claim и heartbeat
 *     проксируются прозрачно.
 *
 * Ожидаемая цепочка реального worker'а (apps/worker/src/executor.ts + http-hooks.ts):
 *   submit → backend-issued prompt_id ≠ attemptId;
 *   saveReceipt → POST /receipt → 404 → ExternalRunUnknownError('RECEIPT_REJECTED_404', id);
 *   execute() catch: code === 'EXTERNAL_SUBMIT_UNKNOWN' → hooks.unknown(ctx, failure, {id});
 *   POST /unknown → proxy 503 → UNKNOWN_SUBMIT_RECORD_FAILED_503 → ошибка НЕ сохраняется
 *   (executor логирует "could not persist unknown submit state"), attempt остаётся leased/running.
 *
 * Затем тест искусственно истекает lease ТОЛЬКО своей синтетической attempt через SQL
 * (атомарно, только если attempt ещё активна) и вызывает настоящий административный
 * endpoint POST /v1/admin/reconcile → PgAttemptRepository.reconcileExpired().
 *
 * Фиксируемые условия:
 *   - ровно один POST /prompt на mock ComfyUI (один submit);
 *   - ровно один POST /receipt через proxy, получен 404, не повторён;
 *   - ровно один POST /unknown через proxy, получен 503, не достиг API (0 событий API);
 *   - ноль GET /history (worker не дошёл до poll после 404 receipt);
 *   - attempt state='unknown', job state='reconciling' после reconcileExpired;
 *   - external_run_id IS NULL и error_detail IS NULL: backend-issued ID недоступен
 *     после процесса — это ожидаемая граница нынешнего протокола, а не исправление;
 *   - ноль манифестов для attempt.
 *
 * Guard ./lib/test-database.mjs требует QWEN_TEST_DATABASE_URL c loopback-хостом
 * и именем БД *_test. Встроенный строгий fail-fast: тест отказывается до создания
 * фикстур и запуска worker'а, если в БД есть ХОТЯ БЫ ОДИН job или ХОТЯ БЫ ОДИН attempt
 * (любого состояния). Причина: настоящий POST /v1/admin/reconcile обновляет ВСЕ истёкшие
 * активные attempts (PgAttemptRepository.reconcileExpired), а не только attempt этого
 * теста, поэтому проверка одной очереди jobs не защищает чужие записи. Никаких очисток
 * и изменений чужих данных: при непустой БД — exit 1 до любых записей.
 * Тестовые записи НЕ удаляются — остаются в изолированной базе для аудита.
 * Mock ComfyUI, proxy и API только loopback (порт 0). Явный общий дедлайн на все
 * ожидания и жёсткий таймаут процесса. Никаких миграций/создания БД: схема должна
 * быть уже применена в переданной *_test базе.
 *
 * Запуск: QWEN_TEST_DATABASE_URL=postgresql://.../<db>_test node --import tsx scripts/smoke_receipt_double_delivery_loss.mjs
 */

import './lib/test-database.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { once } from 'node:events';
import pg from 'pg';

// ─── Явный общий дедлайн и жёсткий таймаут процесса ──────────────────────────────

const HARD_TIMEOUT_MS = 120_000;
const hardTimeout = setTimeout(() => {
  console.error(`FAIL: жёсткий таймаут ${HARD_TIMEOUT_MS} мс — процесс принудительно остановлен.`);
  process.exit(2);
}, HARD_TIMEOUT_MS);
hardTimeout.unref();

process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';
const TEST_TOKEN = `receipt-double-delivery-loss-smoke-${randomUUID()}`;
process.env.QWEN_API_TOKEN = TEST_TOKEN;

const { app } = await import('../apps/api/src/index.ts');

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const authHeaders = { authorization: `Bearer ${TEST_TOKEN}` };

// ─── Пред-проверка: БД обязана быть ПОЛНОСТЬЮ пустой (fail-fast ДО фикстур) ──────
//
// Нужна ВЫДЕЛЕННАЯ test БД без конкурентных producers. Строгая проверка: в БД не должно
// быть НИ ОДНОГО job и НИ ОДНОГО attempt ЛЮБОГО состояния. Это нужно, потому что настоящий
// POST /v1/admin/reconcile (PgAttemptRepository.reconcileExpired) обновляет ВСЕ истёкшие
// активные attempts в БД (state in ('leased','running') and lease_expires_at < now()), а не
// только attempt этого теста: чужая просроченная active attempt была бы переведена в unknown,
// а её job — в reconciling. Проверка пустой очереди jobs (только state='queued') такой
// защиты не даёт. Она НЕ защищает от параллельного writer'а, который запишет данные ПОСЛЕ
// этой проверки. Никаких обновлений/удалений чужих записей: при любом job или attempt тест
// отказывается (exit 1) до создания своих фикстур и до запуска worker'а; существующие записи
// остаются нетронутыми, очисток БД скрипт не делает.

{
  const { rows } = await pool.query(
    "select (select count(*) from jobs) as jobs_count, (select count(*) from attempts) as attempts_count",
  );
  const { jobs_count, attempts_count } = rows[0];
  if (Number(jobs_count) > 0 || Number(attempts_count) > 0) {
    console.error(
      'FAIL: выделенная test БД обязана быть полностью пустой — тест отказывается до создания фикстур и запуска worker.\n' +
      `  Найдено записей: jobs=${jobs_count}, attempts=${attempts_count} (любое состояние).\n` +
      '  Причина строгости: настоящий POST /v1/admin/reconcile обновляет ВСЕ истёкшие активные\n' +
      '  attempts в БД, а не только attempt этого теста — чужие записи были бы изменены.\n' +
      '  Требуется полностью пустая выделенная test БД (миграции применены) без конкурентных\n' +
      '  producers. Проверка пустоты НЕ защищает от параллельного writer после этой проверки.\n' +
      '  Чужие записи НЕ обновляются, НЕ удаляются; очисток скрипт не выполняет.',
    );
    await pool.end();
    clearTimeout(hardTimeout);
    process.exit(1);
  }
}

// ─── Фикстуры (сохраняются в изолированной БД для аудита) ──────────────────────

const runTag = `smoke-receipt-double-delivery-loss-${randomUUID()}`;
const nodeId = randomUUID(); // уникальный node id этого прогона
const instanceId = `receipt-double-delivery-loss-${randomUUID()}`;
const promptId = `smoke-receipt-double-delivery-loss-${randomUUID()}`; // backend-issued ID, отличается от attemptId

// Валидный минимальный H3 ref2va граф (тот же, что в smoke_receipt_e2e_mixed_api.mjs):
// h → sampler(latent_image=h) → decode → save.
const plan = {
  prompt: 'receipt double delivery loss smoke',
  width: 512, height: 512, length: 56, seed: 42,
  workflowProfile: {
    id: 'smoke-receipt-double-delivery-loss', name: 'Receipt Double Delivery Loss',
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
// Двойная потеря доставки:
//   POST /receipt → proxy отвечает 404 без пересылки настоящему API (старый API
//     не поддерживает receipt; записи в БД нет);
//   POST /unknown → proxy отвечает 503 и НЕ пересылает запросу настоящему API
//     (unknown-отчёт не достигает координатора).
// Claim, heartbeat и прочие запросы — обычное прозрачное перенаправление.

let receiptPostCount = 0;
const receiptBodies = []; // тела POST /receipt как их получил proxy от worker'а
let receiptResponded404 = false;
let unknownPostCount = 0;
const unknownBodies = []; // тела POST /unknown, зафиксированные proxy (НЕ пересланы API)
let unknownResponded503 = false;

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

    const isUnknownPost = req.method === 'POST' && /\/v1\/attempts\/[^/]+\/unknown$/.test(req.url);
    if (isUnknownPost) {
      unknownPostCount++;
      try { unknownBodies.push(JSON.parse(raw)); } catch { unknownBodies.push(null); }
      // Потеря доставки: 503 без пересылки настоящему API — координатор не видит отчёт.
      unknownResponded503 = true;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'SERVICE_UNAVAILABLE', message: 'unknown report not delivered (proxy drop)' }));
      return;
    }

    // Обычное прозрачное перенаправление настоящему API (claim, heartbeat, register).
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

{
  const cat = await seedCatalog(`${runTag}-catalog`);
  planHash = randomUUID().replaceAll('-', '');
  const requestHash = randomUUID().replaceAll('-', '');
  // Низкий уровень (как в smoke_receipt_e2e_mixed_api.mjs): сервер сам проставляет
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
    payload: { planHash, actor: 'smoke-receipt-double-delivery-loss', retryBudget: 0 },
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

const WAIT_DEADLINE_MS = 60_000;
const phaseDeadline = Date.now() + WAIT_DEADLINE_MS;

async function waitFor(predicate, message, timeoutMs = Math.max(1_000, phaseDeadline - Date.now())) {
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
    'select id,node_id,state,fencing_token,external_run_id,error_detail,error_at,lease_expires_at from attempts where job_id=$1', [jobId],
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

console.log('smoke_receipt_double_delivery_loss: real Fastify API + PostgreSQL + real worker main.ts through lossy proxy (receipt→404, unknown→503) against mock ComfyUI');
console.log('(no real ComfyUI, no production DB, no generation; test fixtures preserved)\n');

let attemptId;
let fencingToken;

try {
  // Worker должен зарегистрировать ноду и claim'нуть job до первого submit.
  // Весь поток (claim → submit → receipt 404 → unknown 503) завершается быстро,
  // поэтому ждём любого состояния после claim: leased/running/reconciling/unknown.
  await waitFor(async () => {
    const row = (await pool.query('select state from jobs where id=$1', [jobId])).rows[0];
    return row && ['leased', 'running', 'reconciling', 'unknown'].includes(row.state) ? true : undefined;
  }, 'worker did not claim the job within deadline');

  // Ровно один POST /prompt на mock ComfyUI.
  await waitFor(() => promptPosts >= 1 ? true : undefined, 'no POST /prompt within deadline');

  // Proxy должен ответить 404 на POST /receipt (один раз, без повтора).
  await waitFor(() => receiptResponded404 ? true : undefined, 'proxy did not respond 404 to POST /receipt within deadline');

  // Worker должен отправить POST /unknown; proxy отвечает 503 и не пересылает API.
  // Запись unknown НЕ состоится: attempt остаётся leased/running с живым lease.
  await waitFor(() => unknownResponded503 ? true : undefined, 'proxy did not respond 503 to POST /unknown within deadline');

  // Фиксируем синтетическую попытку до истечения lease: она должна быть активной
  // (leased/running) — это состояние "worker пытается записать unknown, но отчёт
  // не доставлен". Expectation: attempt ещё НЕ unknown (запись не прошла).
  const liveAttempt = await readAttempt();
  assert.ok(liveAttempt, `attempt row must exist for job ${jobId}`);
  attemptId = liveAttempt.id;
  fencingToken = Number(liveAttempt.fencing_token);
  assert.equal(liveAttempt.node_id, nodeId, 'attempt must be bound to the unique worker node id');
  assert.ok(['leased', 'running'].includes(liveAttempt.state),
    `attempt must still be leased/running after undelivered unknown (got ${liveAttempt.state})`);

  // Дадим worker'у немного времени на завершение попытки исполнения (он остановится
  // после неудачной записи unknown). Lease-heartbeat worker'а идёт каждые 15 с, а
  // попытка уходит в неизвестность сразу после submit+receipt(404)+unknown(503),
  // заведомо до первого lease-heartbeat — окно истеченияlease безопасно.
  await new Promise((resolve) => setTimeout(resolve, 500));

  // ─── Искусственное истечение lease ТОЛЬКО своей синтетической attempt ────────
  //
  // Атомарно: обновляем только эту attempt и только пока она активна. Чужие записи
  // не затрагиваются. После истечения lease worker больше не может heartbeat'ить
  // эту попытку (fencing/lease условия в API отклоняют).
  const expired = await pool.query(
    "update attempts set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1 and state in ('leased','running') returning id",
    [attemptId],
  );
  assert.equal(expired.rowCount, 1, `lease expiry must apply to exactly the synthetic attempt ${attemptId} (got ${expired.rowCount})`);

  // ─── Настоящий административный endpoint: POST /v1/admin/reconcile ──────────
  //
  // Вызывает PgAttemptRepository.reconcileExpired(): просроченные активные попытки
  // → unknown, их jobs → reconciling. error_detail/external_run_id не заполняются.
  const reconcileRes = await app.inject({ method: 'POST', url: '/v1/admin/reconcile', headers: authHeaders });
  assert.equal(reconcileRes.statusCode, 200, `admin reconcile must return 200 (got ${reconcileRes.statusCode}: ${reconcileRes.body})`);
  const reconcileBody = reconcileRes.json();
  assert.ok(Array.isArray(reconcileBody.attempts) && reconcileBody.attempts.includes(attemptId),
    `reconcileExpired must reconcile the synthetic attempt ${attemptId} (got ${JSON.stringify(reconcileBody)})`);

  // Финальные состояния из PostgreSQL.
  const finalAttempt = await readAttempt();
  const jobRow = (await pool.query('select state,required_capabilities from jobs where id=$1', [jobId])).rows[0];
  const manifestCount = (await pool.query('select count(*)::int as count from attempt_manifests where attempt_id=$1', [attemptId])).rows[0].count;

  // ─── Проверки из наблюдаемых событий ────────────────────────────────────────

  await test('exactly one submit (one POST /prompt)', () => {
    assert.equal(promptPosts, 1, `expected exactly 1 POST /prompt, got ${promptPosts}`);
  });

  await test('exactly one POST /receipt, responded 404 by proxy, not retried', () => {
    assert.ok(receiptResponded404, 'proxy did not respond 404 to POST /receipt');
    assert.equal(receiptPostCount, 1, `expected exactly 1 receipt POST (404 must not trigger retry), got ${receiptPostCount}`);
  });

  await test('exactly one POST /unknown, responded 503 by proxy, never reached the API', () => {
    assert.ok(unknownResponded503, 'proxy did not respond 503 to POST /unknown');
    assert.equal(unknownPostCount, 1, `expected exactly 1 unknown POST through the proxy, got ${unknownPostCount}`);
    // Unknown-отчёт не должен достигнуть настоящего API: ни одного события API.
    const apiUnknowns = events.filter((e) => e.source === 'api' && e.method === 'POST' && /\/v1\/attempts\/[^/]+\/unknown$/.test(e.url));
    assert.equal(apiUnknowns.length, 0, `unknown POST must not reach the real API, got ${apiUnknowns.length} API events`);
    // Тело unknown-запроса зафиксировано proxy: несёт точный backend ID и fencing.
    assert.ok(unknownBodies[0], 'unknown body missing at the proxy');
    assert.equal(unknownBodies[0].fencingToken, fencingToken,
      `unknown fencingToken must match the claim (${fencingToken}), got ${unknownBodies[0].fencingToken}`);
    assert.equal(unknownBodies[0].externalRunId, promptId,
      `unknown externalRunId must be the backend-issued ID (${promptId}), got ${unknownBodies[0].externalRunId}`);
  });

  await test('no GET /history (worker did not proceed to poll after 404 receipt)', () => {
    assert.equal(historyGets, 0, `expected 0 GET /history, got ${historyGets}`);
  });

  await test('receipt body carries correct fencingToken and externalRunId', () => {
    assert.ok(receiptBodies[0], 'receipt body missing');
    assert.equal(receiptBodies[0].fencingToken, fencingToken,
      `receipt fencingToken must match the claim (${fencingToken}), got ${receiptBodies[0].fencingToken}`);
    assert.equal(receiptBodies[0].externalRunId, promptId,
      `receipt externalRunId must be the backend-issued ID (${promptId}), got ${receiptBodies[0].externalRunId}`);
  });

  await test('PostgreSQL attempt state is unknown after reconcileExpired', () => {
    assert.equal(finalAttempt.state, 'unknown', `attempt must be unknown (got ${finalAttempt.state})`);
  });

  await test('PostgreSQL job state is reconciling after reconcileExpired', () => {
    assert.equal(jobRow.state, 'reconciling', `job must be reconciling (got ${jobRow.state})`);
  });

  await test('external_run_id is null: backend-issued ID unavailable after the process', () => {
    // Ожидаемая граница нынешнего протокола: receipt не записан (404), unknown не
    // доставлен (503) — ID существует только во внешней системе и в памяти worker'а,
    // который завершился. reconcileExpired не восстанавливает ID. Это НЕ утверждение,
    // что ошибка исправлена: фиксируется фактическая граница протокола.
    assert.equal(finalAttempt.external_run_id, null,
      `external_run_id must stay null (ID lost with the process), got ${JSON.stringify(finalAttempt.external_run_id)}`);
  });

  await test('error_detail is null: reconcileExpired leaves no diagnostic trace', () => {
    assert.equal(finalAttempt.error_detail, null,
      `error_detail must stay null after reconcileExpired, got ${JSON.stringify(finalAttempt.error_detail)}`);
    assert.equal(finalAttempt.error_at, null,
      `error_at must stay null after reconcileExpired, got ${JSON.stringify(finalAttempt.error_at)}`);
  });

  await test('no manifest recorded for the attempt', () => {
    assert.equal(manifestCount, 0, `expected 0 manifests for the attempt, got ${manifestCount}`);
  });

  await test('job required_capabilities still has receiptPersistenceVersion=1', () => {
    assert.equal(jobRow.required_capabilities.receiptPersistenceVersion, 1,
      `expected receiptPersistenceVersion=1, got ${jobRow.required_capabilities.receiptPersistenceVersion}`);
  });

} catch (err) {
  failed++;
  failures.push(`setup/wait/reconcile: ${err.message}`);
  console.error(`FAIL: setup, wait or reconcile phase\n        ${err.message}`);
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
  clearTimeout(hardTimeout);
  // Тестовые записи НЕ удаляются — остаются в изолированной базе для аудита.
  console.log(`\nrunTag (preserved for audit): ${runTag}`);
  console.log(`jobId: ${jobId ?? 'n/a'}, attemptId: ${attemptId ?? 'n/a'}, nodeId: ${nodeId}, instanceId: ${instanceId}`);
}

console.log(`\nResults: ${passed} passed, ${failed} failed out of ${passed + failed}`);
if (failures.length) {
  console.error('\nUnmet conditions:');
  for (const line of failures) console.error(`  - ${line}`);
}
process.exit(failed > 0 ? 1 : 0);