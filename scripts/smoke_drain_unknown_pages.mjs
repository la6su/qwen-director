// smoke_drain_unknown_pages.mjs — лабораторный интеграционный тест read-only HTTP-поверхности
// GET /v1/admin/unknown-attempts НАСТОЯЩЕГО Fastify-приложения (apps/api/src/index.ts) через
// app.inject против настоящей loopback *_test PostgreSQL (process.env.DATABASE_URL).
//
// ЦЕЛЬ: зафиксировать пагинационный контракт маршрута GET /v1/admin/unknown-attempts:
//   - строгая валидация limit/cursor до обращения к репозиторию;
//   - cursor-based выдача по возрастанию UUID id attempts (order by id asc);
//   - nextCursor == id последней строки страницы только когда есть следующая строка;
//   - отсутствие errorDetail / externalRunId в теле ответа;
//   - авторизация: без bearer -> 401, без gate-токена -> 403; Cache-Control no-store.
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
//   - public.jobs, public.attempts, public.projects пусты.
//
// Запуск (координатором, на новой отдельной test DB, без .env):
//   QWEN_TEST_DATABASE_URL=<loopback *_test> node --import tsx scripts/smoke_drain_unknown_pages.mjs
import './lib/test-database.mjs'; // guard: только loopback *_test; DATABASE_URL не должен конфликтовать
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

// Синтетические значения секретов — до import app (app читает env при импорте).
process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';
const API_TOKEN = `drain-unknown-pages-${randomUUID()}`;
const GATE_TOKEN = `drain-unknown-pages-admin-${randomUUID()}`;
process.env.QWEN_API_TOKEN = API_TOKEN;
process.env.QWEN_CLAIM_GATE_TOKEN = GATE_TOKEN;
// Подавляем Fastify request-логи, чтобы вывод теста оставался читаемым.
process.env.QWEN_LOG_LEVEL = 'silent';

const { app } = await import('../apps/api/src/index.ts');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const runTag = `smoke-drain-unknown-pages-${randomUUID()}`;
const authHeaders = { authorization: `Bearer ${API_TOKEN}` };
const gateHeaders = { 'x-qwen-gate-token': GATE_TOKEN };

// Синтетические UUID attempt id — упорядоченные литералы (order by id asc):
//   A1 < A2 < A3; у среднего external_run_id='SYNTHETIC-PRIVATE-RUN-ID'.
const ATTEMPT_1 = '10000000-0000-4000-8000-000000000001';
const ATTEMPT_2 = '20000000-0000-4000-8000-000000000002';
const ATTEMPT_3 = '30000000-0000-4000-8000-000000000003';
const PRIVATE_RUN_ID = 'SYNTHETIC-PRIVATE-RUN-ID';

// ── Чтение НАСТОЯЩИХ public-таблиц (единственный источник истины) ───────────────
async function readCounts() {
  const r = await pool.query(
    'select (select count(*)::int from public.jobs) as jobs, (select count(*)::int from public.attempts) as attempts, (select count(*)::int from public.projects) as projects',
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

// Приватный external_run_id не должен появляться ни в теле, ни в записях.
function assertNoPrivateRunId(response, label) {
  const text = response.body ?? '';
  assert.ok(!text.includes(PRIVATE_RUN_ID), `${label}: private external_run_id leaked into response body`);
}

// Precondition провал -> fail-fast до любых изменений; finally закрывает pool и app.
let preconditionsOk = false;
try {
  // === Precondition: БД одноразовая — jobs/attempts/projects пусты ===
  {
    const counts = await readCounts();
    if (counts.jobs !== 0 || counts.attempts !== 0 || counts.projects !== 0) {
      console.error(
        'FAIL_FAST: public.jobs / public.attempts / public.projects не пусты — тестовая БД уже использовалась.\n' +
        `  jobs=${counts.jobs}, attempts=${counts.attempts}, projects=${counts.projects}. Повторный запуск обязан fail-fast; чужие записи НЕ обновляются и НЕ удаляются.`,
      );
    } else {
      preconditionsOk = true;
      console.log(`PRECONDITIONS_OK: jobs/attempts/projects пусты (runTag=${runTag})`);
    }
  }

  if (!preconditionsOk) {
    process.exitCode = 1; // fail-fast: никаких фикстур и HTTP-вызовов
  } else {

  // === Фикстуры: project/scene/shot + 3 job, у каждого один unknown attempt ===
  // attempts по миграции 001: node_id NULL допустим (references nodes(id), nullable);
  // fencing_token bigint NOT NULL; unique(job_id, fencing_token); state='unknown' разрешён;
  // unique index one_active_attempt_per_job — не более одного unknown/leased/running attempt
  // на job (у каждого job ровно один unknown attempt).
  const [projectId, sceneId, shotId] = Array.from({ length: 3 }, randomUUID);
  await pool.query('insert into public.projects(id,name) values($1,$2)', [projectId, `${runTag}-project`]);
  await pool.query('insert into public.scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId, projectId, 'drain-unknown-pages']);
  await pool.query('insert into public.shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotId, sceneId, 'shot']);

  const jobIds = Array.from({ length: 3 }, randomUUID);
  for (const jobId of jobIds) {
    await pool.query(
      "insert into public.jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash) values($1,$2,'succeeded','p',$3,$4)",
      [jobId, shotId, randomUUID(), randomUUID()],
    );
  }

  // Unknown attempts: id — упорядоченные литералы A1<A2<A3; у среднего external_run_id
  // синтетический приватный значение, у остальных NULL.
  await pool.query(
    "insert into public.attempts(id,job_id,node_id,fencing_token,attempt_key,external_run_id,state) values($1,$2,NULL,1,$3,NULL,'unknown')",
    [ATTEMPT_1, jobIds[0], `${runTag}-att-1`],
  );
  await pool.query(
    "insert into public.attempts(id,job_id,node_id,fencing_token,attempt_key,external_run_id,state) values($1,$2,NULL,1,$3,$4,'unknown')",
    [ATTEMPT_2, jobIds[1], `${runTag}-att-2`, PRIVATE_RUN_ID],
  );
  await pool.query(
    "insert into public.attempts(id,job_id,node_id,fencing_token,attempt_key,external_run_id,state) values($1,$2,NULL,1,$3,NULL,'unknown')",
    [ATTEMPT_3, jobIds[2], `${runTag}-att-3`],
  );

  console.log('FIXTURES_OK: project/scene/shot, 3 job, 3 unknown attempt (A1,A2,A3; у A2 external_run_id синтетический) — всё сохраняется после прогона');

  const getUnknown = (query, extraHeaders = {}) => app.inject({
    method: 'GET',
    url: `/v1/admin/unknown-attempts${query}`,
    headers: { ...authHeaders, ...gateHeaders, ...extraHeaders },
  });

  // === Сценарий 1: limit=2 — первые два UUID по порядку, nextCursor == id второго ===
  const page1 = await getUnknown('?limit=2');
  assert.equal(page1.statusCode, 200, `GET ?limit=2 must return 200 (got ${page1.statusCode}: ${page1.body})`);
  assertNoSecrets(page1, 'scenario1 GET ?limit=2');
  assertNoPrivateRunId(page1, 'scenario1 GET ?limit=2');
  assert.equal(page1.headers['cache-control'], 'no-store', `Cache-Control must be no-store (got ${JSON.stringify(page1.headers['cache-control'])})`);
  const page1Body = page1.json();
  assert.ok(Array.isArray(page1Body.attempts), `response must contain attempts array (got ${typeof page1Body.attempts})`);
  assert.equal(page1Body.attempts.length, 2, `limit=2 must return exactly 2 attempts (got ${page1Body.attempts.length})`);
  assert.equal(page1Body.attempts[0].attemptId, ATTEMPT_1, `first attempt must be A1 (got ${JSON.stringify(page1Body.attempts[0]?.attemptId)})`);
  assert.equal(page1Body.attempts[1].attemptId, ATTEMPT_2, `second attempt must be A2 (got ${JSON.stringify(page1Body.attempts[1]?.attemptId)})`);
  assert.equal(page1Body.attempts[0].hasExternalRunId, false, `A1 hasExternalRunId must be false (got ${JSON.stringify(page1Body.attempts[0]?.hasExternalRunId)})`);
  assert.equal(page1Body.attempts[1].hasExternalRunId, true, `A2 hasExternalRunId must be true (got ${JSON.stringify(page1Body.attempts[1]?.hasExternalRunId)})`);
  assert.equal(page1Body.nextCursor, ATTEMPT_2, `nextCursor must equal id of the second row A2 (got ${JSON.stringify(page1Body.nextCursor)})`);
  for (const entry of page1Body.attempts) {
    assert.ok(!('errorDetail' in entry), 'attempt entry must NOT contain errorDetail');
    assert.ok(!('externalRunId' in entry), 'attempt entry must NOT contain externalRunId');
  }
  record('1: ?limit=2 -> first two UUIDs ordered, flags false/true, nextCursor == A2',
    page1Body.attempts[0].attemptId === ATTEMPT_1 && page1Body.attempts[1].attemptId === ATTEMPT_2 &&
    page1Body.attempts[0].hasExternalRunId === false && page1Body.attempts[1].hasExternalRunId === true &&
    page1Body.nextCursor === ATTEMPT_2,
    `attempts=${JSON.stringify(page1Body.attempts.map((a) => ({ attemptId: a.attemptId, hasExternalRunId: a.hasExternalRunId })))}, nextCursor=${JSON.stringify(page1Body.nextCursor)}`);

  // === Сценарий 2: cursor=A2 -> ровно третий, nextCursor null ===
  const page2 = await getUnknown(`?limit=2&cursor=${ATTEMPT_2}`);
  assert.equal(page2.statusCode, 200, `GET ?limit=2&cursor=A2 must return 200 (got ${page2.statusCode}: ${page2.body})`);
  assertNoSecrets(page2, 'scenario2 GET cursor=A2');
  assertNoPrivateRunId(page2, 'scenario2 GET cursor=A2');
  assert.equal(page2.headers['cache-control'], 'no-store', `Cache-Control must be no-store (got ${JSON.stringify(page2.headers['cache-control'])})`);
  const page2Body = page2.json();
  assert.ok(Array.isArray(page2Body.attempts), `response must contain attempts array (got ${typeof page2Body.attempts})`);
  assert.equal(page2Body.attempts.length, 1, `cursor=A2 must return exactly the third attempt (got ${page2Body.attempts.length})`);
  assert.equal(page2Body.attempts[0].attemptId, ATTEMPT_3, `third attempt must be A3 (got ${JSON.stringify(page2Body.attempts[0]?.attemptId)})`);
  assert.equal(page2Body.attempts[0].hasExternalRunId, false, `A3 hasExternalRunId must be false (got ${JSON.stringify(page2Body.attempts[0]?.hasExternalRunId)})`);
  assert.equal(page2Body.nextCursor, null, `nextCursor must be null after the last row (got ${JSON.stringify(page2Body.nextCursor)})`);
  for (const entry of page2Body.attempts) {
    assert.ok(!('errorDetail' in entry), 'attempt entry must NOT contain errorDetail');
    assert.ok(!('externalRunId' in entry), 'attempt entry must NOT contain externalRunId');
  }
  record('2: cursor=A2 -> exactly A3, nextCursor null',
    page2Body.attempts.length === 1 && page2Body.attempts[0].attemptId === ATTEMPT_3 &&
    page2Body.attempts[0].hasExternalRunId === false && page2Body.nextCursor === null,
    `attempts=${JSON.stringify(page2Body.attempts.map((a) => ({ attemptId: a.attemptId, hasExternalRunId: a.hasExternalRunId })))}, nextCursor=${JSON.stringify(page2Body.nextCursor)}`);

  // === Сценарий 3: cursor=A3 -> пустой массив, nextCursor null ===
  const page3 = await getUnknown(`?limit=2&cursor=${ATTEMPT_3}`);
  assert.equal(page3.statusCode, 200, `GET ?limit=2&cursor=A3 must return 200 (got ${page3.statusCode}: ${page3.body})`);
  assertNoSecrets(page3, 'scenario3 GET cursor=A3');
  assertNoPrivateRunId(page3, 'scenario3 GET cursor=A3');
  assert.equal(page3.headers['cache-control'], 'no-store', `Cache-Control must be no-store (got ${JSON.stringify(page3.headers['cache-control'])})`);
  const page3Body = page3.json();
  assert.ok(Array.isArray(page3Body.attempts), `response must contain attempts array (got ${typeof page3Body.attempts})`);
  assert.equal(page3Body.attempts.length, 0, `cursor=A3 must return an empty array (got ${page3Body.attempts.length})`);
  assert.equal(page3Body.nextCursor, null, `nextCursor must be null for an empty page (got ${JSON.stringify(page3Body.nextCursor)})`);
  record('3: cursor=A3 -> empty attempts array, nextCursor null',
    page3Body.attempts.length === 0 && page3Body.nextCursor === null,
    `attempts=${JSON.stringify(page3Body.attempts)}, nextCursor=${JSON.stringify(page3Body.nextCursor)}`);

  // === Сценарий 4: строгая валидация limit -> 400 INVALID_LIMIT ===
  const invalidLimits = ['0', '101', '-1', '1.5', '', 'limit=2&limit=3'];
  let allInvalidLimitOk = true;
  const invalidLimitDetails = [];
  for (const raw of invalidLimits) {
    const query = raw.includes('=') ? `?${raw}` : `?limit=${raw}`;
    const res = await getUnknown(query);
    const ok = res.statusCode === 400 && res.json().code === 'INVALID_LIMIT';
    invalidLimitDetails.push(`${JSON.stringify(raw)} -> ${res.statusCode} ${res.json().code ?? '(no code)'}`);
    if (!ok) allInvalidLimitOk = false;
    assertNoSecrets(res, `scenario4 invalid limit ${JSON.stringify(raw)}`);
  }
  record('4: invalid limit values (0,101,-1,1.5,empty,duplicate) -> 400 INVALID_LIMIT',
    allInvalidLimitOk,
    invalidLimitDetails.join('; '));

  // === Сценарий 5: строгая валидация cursor -> 400 INVALID_CURSOR ===
  const invalidCursors = ['not-a-uuid', '', 'cursor=' + ATTEMPT_1 + '&cursor=' + ATTEMPT_2];
  let allInvalidCursorOk = true;
  const invalidCursorDetails = [];
  for (const raw of invalidCursors) {
    const query = raw.includes('=') ? `?${raw}` : `?cursor=${raw}`;
    const res = await getUnknown(query);
    const ok = res.statusCode === 400 && res.json().code === 'INVALID_CURSOR';
    invalidCursorDetails.push(`${JSON.stringify(raw)} -> ${res.statusCode} ${res.json().code ?? '(no code)'}`);
    if (!ok) allInvalidCursorOk = false;
    assertNoSecrets(res, `scenario5 invalid cursor ${JSON.stringify(raw)}`);
  }
  record('5: invalid cursor values (bad,empty,duplicate) -> 400 INVALID_CURSOR',
    allInvalidCursorOk,
    invalidCursorDetails.join('; '));

  // === Сценарий 6: авторизация — без bearer -> 401; без gate-токена -> 403 ===
  const noBearer = await app.inject({ method: 'GET', url: '/v1/admin/unknown-attempts?limit=2', headers: gateHeaders });
  assert.equal(noBearer.statusCode, 401, `GET without bearer must be 401 (got ${noBearer.statusCode})`);
  assertNoSecrets(noBearer, 'scenario6 GET no-bearer');

  const noGateToken = await app.inject({ method: 'GET', url: '/v1/admin/unknown-attempts?limit=2', headers: authHeaders });
  assert.equal(noGateToken.statusCode, 403, `GET without gate token must be 403 (got ${noGateToken.statusCode})`);
  assertNoSecrets(noGateToken, 'scenario6 GET no-gate-token');

  record('6: auth refusals — no bearer -> 401, no gate token -> 403',
    noBearer.statusCode === 401 && noGateToken.statusCode === 403,
    `no-bearer=${noBearer.statusCode}, no-gate-token=${noGateToken.statusCode}`);

  // === Сценарий 7: чтение не мутирует БД (counts прежние после всех HTTP-вызовов) ===
  const afterCounts = await readCounts();
  record('7: reads do not mutate counts (fixtures preserved, no DELETE/TRUNCATE/DROP)',
    afterCounts.jobs === 3 && afterCounts.attempts === 3 && afterCounts.projects === 1,
    `jobs=${afterCounts.jobs}, attempts=${afterCounts.attempts}, projects=${afterCounts.projects}`);
  assert.equal(afterCounts.jobs, 3, `jobs count must be 3 after fixtures (got ${afterCounts.jobs})`);
  assert.equal(afterCounts.attempts, 3, `attempts count must be 3 after fixtures (got ${afterCounts.attempts})`);
  assert.equal(afterCounts.projects, 1, `projects count must be 1 after fixtures (got ${afterCounts.projects})`);

  } // if (!preconditionsOk) else — фикстуры и HTTP-сценарии выполняются только при готовой БД
} catch (error) {
  // Любая ошибка (в т.ч. assertion / репозиторная ошибка) -> exit != 0.
  console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await pool.end();
  await app.close(); // onClose hook закрывает внутренний пул приложения (attempts.close())
  // Тестовые записи НЕ удаляются — остаются в изолированной *_test БД для аудита.
  const failed = results.filter((r) => !r.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} scenarios passed`);
  console.log('NOTE: gate-таблицы и triggers созданы только миграциями 027/029; production-код не изменён;');
  console.log('      пагинация unknown-attempts детерминирована по UUID id (order by id asc),');
  console.log('      nextCursor == id последней строки страницы, строгая валидация limit/cursor,');
  console.log('      приватный external_run_id и errorDetail/externalRunId не покидают БД;');
  console.log('      все synthetic записи сохранены (без DELETE/TRUNCATE/DROP).');
  console.log(`runTag (preserved for audit): ${runTag}`);
  if (failed.length > 0) {
    console.error(`FAILED_SCENARIOS: ${failed.map((f) => f.scenario).join('; ')}`);
    process.exitCode = 1;
  } else if (process.exitCode !== 1) {
    console.log('EXIT_CODE=0');
  }
}