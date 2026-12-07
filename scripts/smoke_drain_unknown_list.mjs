// smoke_drain_unknown_list.mjs — лабораторный интеграционный тест read-only HTTP-поверхности
// GET /v1/jobs (ограничение выдачи) и нового GET /v1/admin/unknown-attempts НАСТОЯЩЕГО
// Fastify-приложения (apps/api/src/index.ts) через app.inject против настоящей loopback
// *_test PostgreSQL (process.env.DATABASE_URL).
//
// ЦЕЛЬ:
//   1) доказать, что GET /v1/jobs БЕЗ фильтра ограничивает выдачу (limit 100 по
//      created_at desc): при 101 succeeded job старый job с unknown attempt НЕ попадает
//      в ответ;
//   2) зафиксировать контракт нового GET /v1/admin/unknown-attempts?limit=1: оба токена
//      -> 200, attempts содержит {attemptId, jobId, hasExternalRunId:false} для старого
//      job; scope database_pages_not_snapshot; no-store; без errorDetail/externalRunId.
//      Маршрут ещё НЕ реализован — до реализации тест обязан упасть на 404 (fail-loud).
//
// Это НЕ production-прогон и НЕ проверка production:
//   - реальный app импортируется из production-кода apps/api/src/index.ts
//     (QWEN_STORAGE=postgres, QWEN_API_AUTOSTART=false — без слушателей); repository не
//     подменяется, search_path не трогается;
//   - gate-таблицы и triggers созданы ТОЛЬКО миграциями 027/029 (координатор применяет их
//     до запуска); тест сам ничего не создаёт в public-схеме;
//   - фикстуры СОЗДАЮТСЯ и СОХРАНЯЮТСЯ после прогона: никаких DELETE / TRUNCATE / DROP;
//   - синтетические токены никогда не печатаются и не попадают в вывод.
//
// Preconditions (fail-fast до любых изменений):
//   - только выделенная test PostgreSQL *_test на loopback (guard ./lib/test-database.mjs);
//     подключение ТОЛЬКО из QWEN_TEST_DATABASE_URL; docker inspect / поиск БД URL не
//     используются; DATABASE_URL задаётся координатором (= QWEN_TEST_DATABASE_URL);
//   - public.jobs, public.attempts, public.projects пусты; singleton-строки
//     public.director_claim_gate и public.director_intake_gate существуют и paused=false.
//
// Запуск (координатором, на новой отдельной test DB, без .env):
//   QWEN_TEST_DATABASE_URL=<loopback *_test> node --import tsx scripts/smoke_drain_unknown_list.mjs
import './lib/test-database.mjs'; // guard: только loopback *_test; DATABASE_URL не должен конфликтовать
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

// Синтетические значения секретов — до import app (app читает env при импорте).
process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';
const API_TOKEN = `drain-unknown-list-${randomUUID()}`;
const GATE_TOKEN = `drain-unknown-list-admin-${randomUUID()}`;
process.env.QWEN_API_TOKEN = API_TOKEN;
process.env.QWEN_CLAIM_GATE_TOKEN = GATE_TOKEN;
// Подавляем Fastify request-логи, чтобы вывод теста оставался читаемым.
process.env.QWEN_LOG_LEVEL = 'silent';

const { app } = await import('../apps/api/src/index.ts');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const runTag = `smoke-drain-unknown-list-${randomUUID()}`;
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

  // === Фикстуры: project/scene/shot + старый succeeded job с unknown attempt (external_run_id NULL)
  //      + 101 более новый succeeded job. Искусственные timestamps: старый job создан РАНЬШЕ,
  //      поэтому при order by created_at desc limit 100 он НЕ попадает в выдачу GET /v1/jobs. ===
  // attempts по миграции 001: node_id NULL допустим (references nodes(id), nullable);
  // fencing_token bigint NOT NULL; unique(job_id, fencing_token); state='unknown' разрешён;
  // unique index one_active_attempt_per_job — не более одного unknown/leased/running attempt
  // на job (у старого job ровно один unknown attempt).
  const [projectId, sceneId, shotId, oldJobId] = Array.from({ length: 4 }, randomUUID);
  await pool.query('insert into public.projects(id,name) values($1,$2)', [projectId, `${runTag}-project`]);
  await pool.query('insert into public.scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId, projectId, 'drain-unknown-list']);
  await pool.query('insert into public.shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotId, sceneId, 'shot']);

  // Старый succeeded job: искусственный timestamp в прошлом (раньше всех новых jobs).
  await pool.query(
    "insert into public.jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,created_at) values($1,$2,'succeeded','p',$3,$4, now() - interval '2 days')",
    [oldJobId, shotId, randomUUID(), randomUUID()],
  );

  // Unknown attempt на старом succeeded job: node_id NULL, external_run_id NULL.
  await pool.query(
    "insert into public.attempts(id,job_id,node_id,fencing_token,attempt_key,external_run_id,state) values($1,$2,NULL,1,$3,NULL,'unknown')",
    [randomUUID(), oldJobId, `${runTag}-att-old`],
  );

  // 101 более новый succeeded job (искусственные timestamps: каждый позже предыдущего и
  // позже старого job; все created_at >= now() - interval '1 day' > старый job).
  const newJobIds = [];
  for (let i = 0; i < 101; i += 1) {
    const jobId = randomUUID();
    newJobIds.push(jobId);
    await pool.query(
      "insert into public.jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,created_at) values($1,$2,'succeeded','p',$3,$4, now() - ($5::int * interval '1 minute'))",
      [jobId, shotId, randomUUID(), randomUUID(), 101 - i],
    );
  }

  console.log(`FIXTURES_OK: project/scene/shot, старый succeeded job (unknown attempt, external_run_id NULL) + 101 новых succeeded job — всё сохраняется после прогона`);

  // === Сценарий 1: GET /v1/jobs без фильтра ограничен и НЕ содержит старый job ===
  const jobsList = await app.inject({ method: 'GET', url: '/v1/jobs', headers: authHeaders });
  assert.equal(jobsList.statusCode, 200, `GET /v1/jobs must return 200 (got ${jobsList.statusCode}: ${jobsList.body})`);
  assertNoSecrets(jobsList, 'scenario1 GET /v1/jobs');
  const jobsBody = jobsList.json();
  assert.ok(Array.isArray(jobsBody.jobs), `GET /v1/jobs must return { jobs: [...] } (got ${typeof jobsBody.jobs})`);
  const listedIds = new Set(jobsBody.jobs.map((j) => j.id));
  // Cap 100 при 101 новых jobs: в выдачу попадают ровно 100 из них (старый job исключён,
  // один новый job тоже вытеснен). Проверяем, что ровно 100 новых IDs в списке и старого нет.
  const newIdsListed = newJobIds.filter((id) => listedIds.has(id)).length;
  record('1: GET /v1/jobs unfiltered is capped and excludes the old job',
    jobsBody.jobs.length === 100 && !listedIds.has(oldJobId) && newIdsListed === 100,
    `jobs returned=${jobsBody.jobs.length} (cap=100), old job present=${listedIds.has(oldJobId)}, new jobs listed=${newIdsListed}/101`);
  assert.equal(jobsBody.jobs.length, 100, `GET /v1/jobs must cap at 100 rows (got ${jobsBody.jobs.length})`);
  assert.ok(!listedIds.has(oldJobId), 'old job with unknown attempt must NOT appear in unfiltered GET /v1/jobs');
  assert.equal(newIdsListed, 100, `exactly 100 of the 101 newer jobs must be within the capped window (got ${newIdsListed})`);

  // === Сценарий 2: GET /v1/admin/drain-snapshot с обоими токенами показывает unknown=1 ===
  const snapshot = await app.inject({ method: 'GET', url: '/v1/admin/drain-snapshot', headers: { ...authHeaders, ...gateHeaders } });
  assert.equal(snapshot.statusCode, 200, `GET /v1/admin/drain-snapshot must return 200 (got ${snapshot.statusCode}: ${snapshot.body})`);
  assertNoSecrets(snapshot, 'scenario2 GET /v1/admin/drain-snapshot');
  const snapshotBody = snapshot.json();
  record('2: drain-snapshot shows unknown=1 (old job attempt counted independently of job state)',
    snapshotBody.attemptStates?.unknown === 1 && snapshotBody.unknownWithoutExternalId === 1 && snapshotBody.unknownWithExternalId === 0,
    `attemptStates=${JSON.stringify(snapshotBody.attemptStates)}, unknownWithoutExternalId=${snapshotBody.unknownWithoutExternalId}, unknownWithExternalId=${snapshotBody.unknownWithExternalId}`);
  assert.equal(snapshotBody.attemptStates?.unknown, 1, `drain-snapshot attemptStates.unknown must be 1 (got ${JSON.stringify(snapshotBody.attemptStates)})`);
  assert.equal(snapshotBody.unknownWithoutExternalId, 1, `drain-snapshot unknownWithoutExternalId must be 1 (got ${snapshotBody.unknownWithoutExternalId})`);
  assert.equal(snapshotBody.unknownWithExternalId, 0, `drain-snapshot unknownWithExternalId must be 0 (got ${snapshotBody.unknownWithExternalId})`);

  // === Сценарий 3: новый GET /v1/admin/unknown-attempts?limit=1 с обоими токенами -> 200.
  // Маршрут ещё НЕ реализован — до реализации ответ обязан быть 404 (fail-loud, не тихий pass). ===
  const unknownList = await app.inject({ method: 'GET', url: '/v1/admin/unknown-attempts?limit=1', headers: { ...authHeaders, ...gateHeaders } });
  assert.equal(unknownList.statusCode, 200, `GET /v1/admin/unknown-attempts?limit=1 must return 200 once implemented (got ${unknownList.statusCode}: route not implemented yet — expected 404 before implementation)`);
  assertNoSecrets(unknownList, 'scenario3 GET /v1/admin/unknown-attempts');
  assert.equal(unknownList.headers['cache-control'], 'no-store', `Cache-Control must be no-store (got ${JSON.stringify(unknownList.headers['cache-control'])})`);
  const unknownBody = unknownList.json();

  // scope: только страницы БД, без snapshot-вердиктов.
  assert.equal(unknownBody.scope, 'database_pages_not_snapshot', `scope must be database_pages_not_snapshot (got ${JSON.stringify(unknownBody.scope)})`);
  assert.ok(!('ready' in unknownBody), 'response must NOT contain field "ready"');
  assert.ok(!('safeToStop' in unknownBody), 'response must NOT contain field "safeToStop"');

  // attempts: массив содержит запись старого job с hasExternalRunId=false.
  assert.ok(Array.isArray(unknownBody.attempts), `response must contain attempts array (got ${typeof unknownBody.attempts})`);
  assert.equal(unknownBody.attempts.length, 1, `limit=1 must return exactly 1 attempt (got ${unknownBody.attempts.length})`);
  const entry = unknownBody.attempts[0];
  assert.equal(entry.jobId, oldJobId, `attempt entry must reference the old job (got jobId=${JSON.stringify(entry.jobId)}, expected ${oldJobId})`);
  assert.equal(typeof entry.attemptId, 'string', `attempt entry must contain attemptId string (got ${JSON.stringify(entry.attemptId)})`);
  assert.equal(entry.hasExternalRunId, false, `hasExternalRunId must be false for the old job attempt (got ${JSON.stringify(entry.hasExternalRunId)})`);

  // Отказ от любых errorDetail/externalRunId в ответе (ни в записи, ни в теле).
  assert.ok(!('errorDetail' in entry), 'attempt entry must NOT contain errorDetail');
  assert.ok(!('externalRunId' in entry), 'attempt entry must NOT contain externalRunId');
  const bodyText = unknownList.body ?? '';
  assert.ok(!bodyText.includes('errorDetail'), 'response body must NOT contain errorDetail');
  assert.ok(!bodyText.includes('externalRunId'), 'response body must NOT contain externalRunId');

  record('3: GET /v1/admin/unknown-attempts?limit=1 -> 200 no-store, scope database_pages_not_snapshot, attempts[{attemptId,jobId,hasExternalRunId:false}], no errorDetail/externalRunId',
    unknownBody.scope === 'database_pages_not_snapshot' && unknownBody.attempts.length === 1 &&
    entry.jobId === oldJobId && typeof entry.attemptId === 'string' && entry.hasExternalRunId === false &&
    !('errorDetail' in entry) && !('externalRunId' in entry),
    `scope=${unknownBody.scope}, attempts=${JSON.stringify(unknownBody.attempts.map((a) => ({ attemptId: a.attemptId, jobId: a.jobId, hasExternalRunId: a.hasExternalRunId })))}`);

  // === Сценарий 4: авторизация нового маршрута — без bearer -> 401; без gate токена -> 403 ===
  const noBearer = await app.inject({ method: 'GET', url: '/v1/admin/unknown-attempts?limit=1', headers: gateHeaders });
  assert.equal(noBearer.statusCode, 401, `GET /v1/admin/unknown-attempts without bearer must be 401 (got ${noBearer.statusCode})`);
  assertNoSecrets(noBearer, 'scenario4 GET unknown-attempts no-bearer');

  const noGateToken = await app.inject({ method: 'GET', url: '/v1/admin/unknown-attempts?limit=1', headers: authHeaders });
  assert.equal(noGateToken.statusCode, 403, `GET /v1/admin/unknown-attempts without gate token must be 403 (got ${noGateToken.statusCode})`);
  assertNoSecrets(noGateToken, 'scenario4 GET unknown-attempts no-gate-token');

  record('4: unknown-attempts auth refusals — no bearer -> 401, no gate token -> 403',
    noBearer.statusCode === 401 && noGateToken.statusCode === 403,
    `no-bearer=${noBearer.statusCode}, no-gate-token=${noGateToken.statusCode}`);

  // === Сценарий 5: чтение не мутирует БД (counts прежние после всех HTTP-вызовов) ===
  const afterCounts = await readCounts();
  record('5: reads do not mutate counts (fixtures preserved, no DELETE/TRUNCATE/DROP)',
    afterCounts.jobs === 102 && afterCounts.attempts === 1 && afterCounts.projects === 1,
    `jobs=${afterCounts.jobs} (1 old + 101 new), attempts=${afterCounts.attempts}, projects=${afterCounts.projects}`);
  assert.equal(afterCounts.jobs, 102, `jobs count must be 102 after fixtures (got ${afterCounts.jobs})`);
  assert.equal(afterCounts.attempts, 1, `attempts count must be 1 after fixtures (got ${afterCounts.attempts})`);
  assert.equal(afterCounts.projects, 1, `projects count must be 1 after fixtures (got ${afterCounts.projects})`);

  } // if (!preconditionsOk) else — фикстуры и HTTP-сценарии выполняются только при готовой БД
} catch (error) {
  // Любая ошибка (в т.ч. 404 на нереализованный маршрут / assertion) -> exit != 0.
  console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await pool.end();
  await app.close(); // onClose hook закрывает внутренний пул приложения (attempts.close())
  // Тестовые записи НЕ удаляются — остаются в изолированной *_test БД для аудита.
  const failed = results.filter((r) => !r.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} scenarios passed`);
  console.log('NOTE: gate-таблицы и triggers созданы только миграциями 027/029; production-код не изменён;');
  console.log('      GET /v1/jobs без фильтра ограничен (cap 100) и НЕ содержит старый job с unknown attempt;');
  console.log('      drain-snapshot показывает unknown=1; новый unknown-attempts маршрут до реализации -> 404 (fail-loud);');
  console.log('      все synthetic записи сохранены (без DELETE/TRUNCATE/DROP).');
  console.log(`runTag (preserved for audit): ${runTag}`);
  if (failed.length > 0) {
    console.error(`FAILED_SCENARIOS: ${failed.map((f) => f.scenario).join('; ')}`);
    process.exitCode = 1;
  } else if (process.exitCode !== 1) {
    console.log('EXIT_CODE=0');
  }
}