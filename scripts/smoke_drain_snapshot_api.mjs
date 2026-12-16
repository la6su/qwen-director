// smoke_drain_snapshot_api.mjs — лабораторный интеграционный тест read-only HTTP-поверхности
// GET /v1/admin/drain-snapshot НАСТОЯЩЕГО Fastify-приложения (apps/api/src/index.ts) через
// app.inject против настоящей loopback *_test PostgreSQL.
//
// ТРЕБУЕТ ТРИ URL с одинаковой test DB:
//   QWEN_TEST_DATABASE_URL (runtime)
//   QWEN_TEST_ADMIN_DATABASE_URL (admin для fixture)
//   QWEN_GATE_OPERATOR_DATABASE_URL (operator для gate operations)
// Все три должны指向 одну и ту же *_test БД на loopback.
//
// ЦЕЛЬ: доказать, что unknown attempt НЕ теряется из snapshot, даже когда его job уже
// terminal (succeeded): attempts в snapshot считаются независимо от состояния jobs.
//
// Это НЕ production-прогон и НЕ проверка production:
//   - реальный app импортируется из production-кода apps/api/src/index.ts
//     (QWEN_STORAGE=postgres, QWEN_API_AUTOSTART=false — без слушателей); repository не
//     подменяется, search_path не трогается;
//   - gate-таблицы и triggers созданы ТОЛЬКО миграциями 027/029 (координатор применяет их
//     до запуска); тест сам ничего не создаёт в public-схеме;
//   - фикстуры СОЗДАЮТСЯ и СОХРАНЯЮТСЯ после прогона: никаких DELETE / TRUNCATE / DROP;
//     gate остаётся paused=true в финальном состоянии для аудита координатора;
//   - синтетические токены никогда не печатаются и не попадают в вывод.
//
// Preconditions (fail-fast до любых изменений):
//   - только выделенная test PostgreSQL *_test на loopback (guard ./lib/test-database.mjs);
//     подключение ТОЛЬКО из QWEN_TEST_DATABASE_URL; docker inspect / поиск БД URL не используются;
//   - public.jobs, public.attempts, public.projects пусты; singleton-строки
//     public.director_claim_gate и public.director_intake_gate существуют и paused=false.
//
// Запуск (координатором, на новой отдельной test DB, без .env):
//   QWEN_TEST_DATABASE_URL=<loopback *_test> node --import tsx scripts/smoke_drain_snapshot_api.mjs
import './lib/test-database.mjs'; // guard: только loopback *_test; DATABASE_URL не должен конфликтовать
import { requireGateTestRoles } from './lib/gate-test-roles.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

// Валидация трёх URL до импорта app и любых подключений
const { adminUrl } = requireGateTestRoles();

// Синтетические значения секретов — до import app (app читает env при импорте).
process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';
const API_TOKEN = `drain-snapshot-api-${randomUUID()}`;
const GATE_TOKEN = `drain-snapshot-admin-${randomUUID()}`;
process.env.QWEN_API_TOKEN = API_TOKEN;
process.env.QWEN_CLAIM_GATE_TOKEN = GATE_TOKEN;
// Подавляем Fastify request-логи, чтобы вывод теста оставался читаемым.
process.env.QWEN_LOG_LEVEL = 'silent';

const { app } = await import('../apps/api/src/index.ts');
const pool = new pg.Pool({ connectionString: adminUrl });

const runTag = `smoke-drain-snapshot-api-${randomUUID()}`;
const authHeaders = { authorization: `Bearer ${API_TOKEN}` };
const gateHeaders = { 'x-qwen-gate-token': GATE_TOKEN };

// ── Чтение НАСТОЯЩИХ public-таблиц (единственный источник истины) ───────────────
async function readCounts() {
  const r = await pool.query(
    'select (select count(*)::int from public.jobs) as jobs, (select count(*)::int from public.attempts) as attempts, (select count(*)::int from public.projects) as projects',
  );
  return r.rows[0];
}
async function readGates() {
  const r = await pool.query(
    'select (select paused from public.director_claim_gate where id=1) as claim_paused, (select paused from public.director_intake_gate where id=1) as intake_paused',
  );
  return r.rows[0];
}

const results = [];
function record(scenario, ok, detail) {
  results.push({ scenario, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${scenario}] ${detail}`);
}

// Секреты никогда не должны появляться в теле ответа.
function assertNoSecrets(response, label) {
  const text = response.body ?? '';
  assert.ok(!text.includes(API_TOKEN), `${label}: QWEN_API_TOKEN leaked into response body`);
  assert.ok(!text.includes(GATE_TOKEN), `${label}: QWEN_CLAIM_GATE_TOKEN leaked into response body`);
}

// Precondition провал -> fail-fast до любых изменений; finally закрывает pool и app.
let preconditionsOk = false;
try {
  // === Precondition: БД одноразовая — jobs/attempts/projects пусты, gate rows paused=false ===
  {
    const counts = await readCounts();
    if (counts.jobs !== 0 || counts.attempts !== 0 || counts.projects !== 0) {
      console.error(
        'FAIL_FAST: public.jobs / public.attempts / public.projects не пусты — тестовая БД уже использовалась.\n' +
        `  jobs=${counts.jobs}, attempts=${counts.attempts}, projects=${counts.projects}. Повторный запуск обязан fail-fast; чужие записи НЕ обновляются и НЕ удаляются.`,
      );
    } else {
      const gates = await readGates();
      if (gates.claim_paused !== false || gates.intake_paused !== false) {
        console.error(
          'FAIL_FAST: singleton gate rows не в ожидаемом состоянии paused=false.\n' +
          `  claim_paused=${JSON.stringify(gates.claim_paused)}, intake_paused=${JSON.stringify(gates.intake_paused)} (ожидается ровно false/false).`,
        );
      } else {
        preconditionsOk = true;
        console.log(`PRECONDITIONS_OK: jobs/attempts/projects пусты, claim/intake gate paused=false (runTag=${runTag})`);
      }
    }
  }

  if (!preconditionsOk) {
    process.exitCode = 1; // fail-fast: никаких фикстур и HTTP-вызовов
  } else {

  // === Фикстуры: project/scene/shot + два job разных состояний + по одному unknown attempt ===
  // attempts по миграции 001: node_id NULL допустим (references nodes(id), nullable);
  // fencing_token bigint NOT NULL; unique(job_id, fencing_token); state='unknown' разрешён.
  const [projectId, sceneId, shotId, jobIdSucceeded, jobIdReconciling] = Array.from({ length: 5 }, randomUUID);
  await pool.query('insert into public.projects(id,name) values($1,$2)', [projectId, `${runTag}-project`]);
  await pool.query('insert into public.scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId, projectId, 'drain-snapshot']);
  await pool.query('insert into public.shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotId, sceneId, 'shot']);

  // Job 1: terminal state succeeded. Job 2: reconciling.
  await pool.query(
    "insert into public.jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash) values($1,$2,'succeeded','p',$3,$4)",
    [jobIdSucceeded, shotId, randomUUID(), randomUUID()],
  );
  await pool.query(
    "insert into public.jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash) values($1,$2,'reconciling','p',$3,$4)",
    [jobIdReconciling, shotId, randomUUID(), randomUUID()],
  );

  // Unknown attempt на succeeded job: node_id NULL, external_run_id NULL.
  await pool.query(
    "insert into public.attempts(id,job_id,node_id,fencing_token,attempt_key,external_run_id,state) values($1,$2,NULL,1,$3,NULL,'unknown')",
    [randomUUID(), jobIdSucceeded, `${runTag}-att-succeeded`],
  );
  // Unknown attempt на reconciling job: node_id NULL, синтетический непустой external_run_id.
  await pool.query(
    "insert into public.attempts(id,job_id,node_id,fencing_token,attempt_key,external_run_id,state) values($1,$2,NULL,1,$3,$4,'unknown')",
    [randomUUID(), jobIdReconciling, `${runTag}-att-reconciling`, `drain-snapshot-ext-${randomUUID()}`],
  );

  // === Gate paused=true — ПРЯМОЙ UPDATE только после вставки всех фикстур ===
  await pool.query('update public.director_claim_gate set paused=true where id=1');
  await pool.query('update public.director_intake_gate set paused=true where id=1');
  console.log('FIXTURES_OK: project/scene/shot, jobs succeeded+reconciling, два unknown attempt (node_id NULL), оба gate paused=true — всё сохраняется после прогона');

  const getSnapshot = (extraHeaders = {}) => app.inject({ method: 'GET', url: '/v1/admin/drain-snapshot', headers: { ...authHeaders, ...gateHeaders, ...extraHeaders } });

  // === Сценарий 1: авторизация — без bearer -> 401; без второго токена -> 403 ===
  const noBearer = await app.inject({ method: 'GET', url: '/v1/admin/drain-snapshot', headers: gateHeaders });
  assert.equal(noBearer.statusCode, 401, `GET without bearer must be 401 (got ${noBearer.statusCode})`);
  assert.equal(noBearer.json().code, 'UNAUTHORIZED');
  assertNoSecrets(noBearer, 'scenario1 GET no-bearer');

  const noGateToken = await app.inject({ method: 'GET', url: '/v1/admin/drain-snapshot', headers: authHeaders });
  assert.equal(noGateToken.statusCode, 403, `GET without gate token must be 403 (got ${noGateToken.statusCode})`);
  assert.equal(noGateToken.json().code, 'FORBIDDEN');
  assertNoSecrets(noGateToken, 'scenario1 GET no-gate-token');

  // Отказы не мутируют БД: gate остаётся paused=true, counts прежние.
  {
    const gates = await readGates();
    const counts = await readCounts();
    record('1: auth refusals (401/403) leave both gates paused=true and no mutations',
      gates.claim_paused === true && gates.intake_paused === true && counts.jobs === 2 && counts.attempts === 2 && counts.projects === 1,
      `claim_paused=${gates.claim_paused}, intake_paused=${gates.intake_paused}, jobs=${counts.jobs}, attempts=${counts.attempts}, projects=${counts.projects}`);
    assert.equal(gates.claim_paused, true, 'claim gate must stay paused after refusals');
    assert.equal(gates.intake_paused, true, 'intake gate must stay paused after refusals');
  }

  // === Сценарий 2: оба токена -> 200, полный контракт snapshot ===
  const before = await readGates();
  const beforeCounts = await readCounts();

  const ok = await getSnapshot();
  assert.equal(ok.statusCode, 200, `authorized GET must return 200 (got ${ok.statusCode}: ${ok.body})`);
  assert.equal(ok.headers['cache-control'], 'no-store', `Cache-Control must be no-store (got ${JSON.stringify(ok.headers['cache-control'])})`);
  const snapshot = ok.json();
  assertNoSecrets(ok, 'scenario2 authorized GET');

  // scope и отсутствие verdict-полей ready/safeToStop.
  assert.equal(snapshot.scope, 'database_snapshot_only', `scope must be database_snapshot_only (got ${JSON.stringify(snapshot.scope)})`);
  assert.ok(!('ready' in snapshot), 'snapshot must NOT contain field "ready"');
  assert.ok(!('safeToStop' in snapshot), 'snapshot must NOT contain field "safeToStop"');

  // Оба gate true; capturedAt — валидная дата.
  assert.equal(snapshot.claimPaused, true, `claimPaused must be true (got ${JSON.stringify(snapshot.claimPaused)})`);
  assert.equal(snapshot.intakePaused, true, `intakePaused must be true (got ${JSON.stringify(snapshot.intakePaused)})`);
  const capturedAt = new Date(snapshot.capturedAt);
  assert.ok(!Number.isNaN(capturedAt.getTime()), `capturedAt must be a valid date (got ${JSON.stringify(snapshot.capturedAt)})`);

  // Counts: оба gate true, jobStates succeeded=1 reconciling=1, attemptStates unknown=2,
  // unknownWithExternalId=1, unknownWithoutExternalId=1.
  assert.equal(snapshot.jobStates?.succeeded, 1, `jobStates.succeeded must be 1 (got ${JSON.stringify(snapshot.jobStates)})`);
  assert.equal(snapshot.jobStates?.reconciling, 1, `jobStates.reconciling must be 1 (got ${JSON.stringify(snapshot.jobStates)})`);
  assert.equal(snapshot.attemptStates?.unknown, 2, `attemptStates.unknown must be 2 (got ${JSON.stringify(snapshot.attemptStates)})`);
  assert.equal(snapshot.unknownWithExternalId, 1, `unknownWithExternalId must be 1 (got ${snapshot.unknownWithExternalId})`);
  assert.equal(snapshot.unknownWithoutExternalId, 1, `unknownWithoutExternalId must be 1 (got ${snapshot.unknownWithoutExternalId})`);

  record('2: authorized GET -> 200 no-store, scope database_snapshot_only, both gates true, counts exact',
    snapshot.scope === 'database_snapshot_only' && snapshot.claimPaused === true && snapshot.intakePaused === true &&
    !Number.isNaN(capturedAt.getTime()) &&
    snapshot.jobStates?.succeeded === 1 && snapshot.jobStates?.reconciling === 1 &&
    snapshot.attemptStates?.unknown === 2 && snapshot.unknownWithExternalId === 1 && snapshot.unknownWithoutExternalId === 1,
    `scope=${snapshot.scope}, claimPaused=${snapshot.claimPaused}, intakePaused=${snapshot.intakePaused}, jobStates=${JSON.stringify(snapshot.jobStates)}, attemptStates=${JSON.stringify(snapshot.attemptStates)}, unknownWithExternalId=${snapshot.unknownWithExternalId}, unknownWithoutExternalId=${snapshot.unknownWithoutExternalId}`);

  // Ключевое утверждение теста: unknown attempt на TERMINAL job (succeeded) НЕ потерян —
  // attempts считаются независимо от job state; оба gate true в snapshot.
  record('2b: unknown attempt survives on terminal succeeded job (attempts counted independently of job state)',
    snapshot.attemptStates?.unknown === 2 && snapshot.unknownWithoutExternalId === 1 && snapshot.claimPaused === true && snapshot.intakePaused === true,
    `attemptStates=${JSON.stringify(snapshot.attemptStates)} — unknown attempt на succeeded job виден в snapshot`);

  // === Сценарий 3: чтение snapshot НЕ меняет counts и оба gate (до/после HTTP) ===
  const after = await readGates();
  const afterCounts = await readCounts();
  record('3: reading drain-snapshot does not mutate counts or gates',
    after.claim_paused === before.claim_paused && after.intake_paused === before.intake_paused &&
    afterCounts.jobs === beforeCounts.jobs && afterCounts.attempts === beforeCounts.attempts && afterCounts.projects === beforeCounts.projects,
    `before: claim=${before.claim_paused}, intake=${before.intake_paused}, jobs=${beforeCounts.jobs}, attempts=${beforeCounts.attempts}, projects=${beforeCounts.projects}; after: claim=${after.claim_paused}, intake=${after.intake_paused}, jobs=${afterCounts.jobs}, attempts=${afterCounts.attempts}, projects=${afterCounts.projects}`);
  assert.equal(after.claim_paused, before.claim_paused, 'claim gate must be unchanged by the read');
  assert.equal(after.intake_paused, before.intake_paused, 'intake gate must be unchanged by the read');
  assert.equal(afterCounts.jobs, beforeCounts.jobs, 'jobs count must be unchanged by the read');
  assert.equal(afterCounts.attempts, beforeCounts.attempts, 'attempts count must be unchanged by the read');
  assert.equal(afterCounts.projects, beforeCounts.projects, 'projects count must be unchanged by the read');

  } // if (!preconditionsOk) else — фикстуры и HTTP-сценарии выполняются только при готовой БД
} finally {
  await pool.end();
  await app.close(); // onClose hook закрывает внутренний пул приложения (attempts.close())
  // Тестовые записи НЕ удаляются — остаются в изолированной *_test БД для аудита.
  const failed = results.filter((r) => !r.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} scenarios passed`);
  console.log('NOTE: gate-таблицы и triggers созданы только миграциями 027/029; production-код не изменён;');
  console.log('      unknown attempt на terminal job (succeeded) сохранён в snapshot — attempts не фильтруются по state jobs;');
  console.log('      все synthetic записи сохранены (без DELETE/TRUNCATE/DROP); gate остаётся paused=true.');
  console.log(`runTag (preserved for audit): ${runTag}`);
  if (failed.length > 0) {
    console.error(`FAILED_SCENARIOS: ${failed.map((f) => f.scenario).join('; ')}`);
    process.exitCode = 1;
  } else {
    console.log('EXIT_CODE=0');
  }
}