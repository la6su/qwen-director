// smoke_claim_gate_api.mjs — интеграционный тест HTTP-поверхности claim gate
// (GET/POST /v1/admin/claim-gate + POST /v1/worker/claim) НАСТОЯЩЕГО Fastify app
// через app.inject против настоящей loopback *_test PostgreSQL с миграциями
// 027_claim_gate.sql и 028_claim_gate_events.sql.
//
// ТРЕБУЕТ ТРИ URL с одинаковой test DB:
//   QWEN_TEST_DATABASE_URL (runtime)
//   QWEN_TEST_ADMIN_DATABASE_URL (admin для fixture)
//   QWEN_GATE_OPERATOR_DATABASE_URL (operator для gate operations)
// Все три должны指向 одну и ту же *_test БД на loopback.
//
// НЕ production-прогон и НЕ проверка production:
//   - таблицы director_claim_gate / director_claim_gate_events и BEFORE INSERT
//     trigger на public.attempts создаются ТОЛЬКО миграциями 027/028 (координатор
//     применяет их до запуска); тест сам ничего не создаёт в public-схеме;
//   - реальный app импортируется из production-кода apps/api/src/index.ts
//     (QWEN_STORAGE=postgres, QWEN_API_AUTOSTART=false — без слушателей и без
//     внешних сервисов); repository/trigger не подменяются, search_path не трогается;
//   - НЕ проверяется суперпользовательский bypass (DISABLE TRIGGER / NOCOUNTVERIFY /
//     прямые DDL) и поведение реального worker'а за пределами HTTP-контракта claim;
//   - все созданные записи СОХРАНЯЮТСЯ после прогона: никаких DELETE / TRUNCATE /
//     DROP; gate, журнал событий, synthetic job/node/attempt остаются в финальном
//     состоянии для аудита координатора.
//
// Preconditions (fail-fast до любых фикстур):
//   - только выделенная test PostgreSQL *_test на loopback (guard ./lib/test-database.mjs);
//     подключение ТОЛЬКО из QWEN_TEST_DATABASE_URL; docker inspect не используется;
//   - миграции 027/028 применены (schema_migrations), singleton public.director_claim_gate
//     id=1 paused=false, public.jobs и public.attempts пусты,
//     public.director_claim_gate_events пуст.
//
// Запуск (координатором, на новой отдельной test DB, без .env):
//   QWEN_TEST_DATABASE_URL=<loopback *_test> node --import tsx scripts/smoke_claim_gate_api.mjs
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
const API_TOKEN = `claim-gate-api-smoke-${randomUUID()}`;
const GATE_TOKEN = `claim-gate-admin-smoke-${randomUUID()}`;
process.env.QWEN_API_TOKEN = API_TOKEN;
process.env.QWEN_CLAIM_GATE_TOKEN = GATE_TOKEN;

const { app } = await import('../apps/api/src/index.ts');
const pool = new pg.Pool({ connectionString: adminUrl });

const runTag = `smoke-claim-gate-api-${randomUUID()}`;
const authHeaders = { authorization: `Bearer ${API_TOKEN}` };
const gateHeaders = { 'x-qwen-gate-token': GATE_TOKEN };

// Синтетические UUID переключений (воспроизводимые литералы).
const REQ_PAUSE = '11111111-1111-4111-8111-111111111101'; // pause=true
const REQ_UNPAUSE = '22222222-2222-4222-8222-222222222202'; // unpause=false (НОВЫЙ UUID)

// ── Чтение НАСТОЯЩИХ public-таблиц (единственный источник истины) ───────────────
async function readGate() {
  return (await pool.query('select id, paused from public.director_claim_gate order by id')).rows;
}
async function readEvents() {
  return (await pool.query(
    'select id, paused, actor from public.director_claim_gate_events order by created_at, id',
  )).rows;
}
async function readCounts() {
  const r = await pool.query(
    'select (select count(*)::int from public.jobs) as jobs, (select count(*)::int from public.attempts) as attempts',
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

// ── Precondition 1: миграции 027/028 применены ──────────────────────────────────
for (const version of ['027_claim_gate.sql', '028_claim_gate_events.sql']) {
  const applied = await pool.query('select 1 from schema_migrations where version=$1', [version]);
  if (!applied.rowCount) {
    console.error(
      `FAIL_FAST: миграция ${version} не применена к test DB.\n` +
      '  Координатор должен применить миграции до запуска этого скрипта.',
    );
    await pool.end();
    process.exit(1);
  }
}

// ── Precondition 2: gate singleton paused=false, jobs/attempts/events пусты ─────
{
  const gate = await readGate();
  if (gate.length !== 1 || gate[0].id !== 1 || gate[0].paused !== false) {
    console.error(
      'FAIL_FAST: director_claim_gate не в ожидаемом singleton-состоянии.\n' +
      `  rows=${JSON.stringify(gate)} (ожидается ровно одна строка id=1 paused=false).`,
    );
    await pool.end();
    process.exit(1);
  }
  const counts = await readCounts();
  if (counts.jobs !== 0 || counts.attempts !== 0) {
    console.error(
      'FAIL_FAST: public.jobs или public.attempts не пусты — тестовая БД уже использовалась.\n' +
      `  jobs=${counts.jobs}, attempts=${counts.attempts}. Повторный запуск обязан fail-fast; чужие записи НЕ обновляются и НЕ удаляются.`,
    );
    await pool.end();
    process.exit(1);
  }
  const events = await readEvents();
  if (events.length !== 0) {
    console.error(
      'FAIL_FAST: public.director_claim_gate_events не пуст — тестовая БД уже использовалась.\n' +
      `  events=${events.length}. Повторный запуск обязан fail-fast; чужие записи НЕ обновляются и НЕ удаляются.`,
    );
    await pool.end();
    process.exit(1);
  }
}

console.log(`PRECONDITIONS_OK: миграции 027/028 применены, gate singleton paused=false, jobs/attempts/events пусты (runTag=${runTag})`);

const getGate = () => app.inject({ method: 'GET', url: '/v1/admin/claim-gate', headers: { ...authHeaders, ...gateHeaders } });
const postGate = (payload, extraHeaders = {}) =>
  app.inject({ method: 'POST', url: '/v1/admin/claim-gate', payload, headers: { ...authHeaders, ...extraHeaders } });

try {
  // === Сценарий 1: авторизация GET/POST /v1/admin/claim-gate; отказ без мутаций ===
  // Без общего bearer -> 401 (и с валидным gate-заголовком — bearer проверяется первым).
  const noBearerGet = await app.inject({ method: 'GET', url: '/v1/admin/claim-gate', headers: gateHeaders });
  assert.equal(noBearerGet.statusCode, 401, `GET without bearer must be 401 (got ${noBearerGet.statusCode})`);
  assert.equal(noBearerGet.json().code, 'UNAUTHORIZED');
  assertNoSecrets(noBearerGet, 'scenario1 GET no-bearer');

  const noBearerPost = await app.inject({ method: 'POST', url: '/v1/admin/claim-gate', payload: { paused: true, actor: 'smoke-operator', requestId: REQ_PAUSE }, headers: gateHeaders });
  // Bearer проверяется первым preHandler — даже с валидным gate-заголовком запрос без bearer -> 401.
  assert.equal(noBearerPost.statusCode, 401, `POST without bearer must be 401 (got ${noBearerPost.statusCode})`);
  assertNoSecrets(noBearerPost, 'scenario1 POST no-bearer');

  // С bearer, но без отдельного gate-токена -> 403 (GET и POST).
  const noGateTokenGet = await app.inject({ method: 'GET', url: '/v1/admin/claim-gate', headers: authHeaders });
  assert.equal(noGateTokenGet.statusCode, 403, `GET without gate token must be 403 (got ${noGateTokenGet.statusCode})`);
  assert.equal(noGateTokenGet.json().code, 'FORBIDDEN');
  assertNoSecrets(noGateTokenGet, 'scenario1 GET no-gate-token');

  const noGateTokenPost = await postGate({ paused: true, actor: 'smoke-operator', requestId: REQ_PAUSE });
  assert.equal(noGateTokenPost.statusCode, 403, `POST without gate token must be 403 (got ${noGateTokenPost.statusCode})`);
  assert.equal(noGateTokenPost.json().code, 'FORBIDDEN');
  assertNoSecrets(noGateTokenPost, 'scenario1 POST no-gate-token');

  // С bearer и неверным gate-токеном -> 403 (GET и POST).
  const wrongGateGet = await app.inject({ method: 'GET', url: '/v1/admin/claim-gate', headers: { ...authHeaders, 'x-qwen-gate-token': `wrong-${randomUUID()}` } });
  assert.equal(wrongGateGet.statusCode, 403, `GET with wrong gate token must be 403 (got ${wrongGateGet.statusCode})`);
  assertNoSecrets(wrongGateGet, 'scenario1 GET wrong-gate-token');

  const wrongGatePost = await postGate({ paused: true, actor: 'smoke-operator', requestId: REQ_PAUSE }, { 'x-qwen-gate-token': `wrong-${randomUUID()}` });
  assert.equal(wrongGatePost.statusCode, 403, `POST with wrong gate token must be 403 (got ${wrongGatePost.statusCode})`);
  assertNoSecrets(wrongGatePost, 'scenario1 POST wrong-gate-token');

  // При неустановленном QWEN_CLAIM_GATE_TOKEN -> 503 CLAIM_GATE_ADMIN_UNCONFIGURED
  // (bearer валиден; проверка конфигурации выполняется до чтения БД).
  const savedGateToken = process.env.QWEN_CLAIM_GATE_TOKEN;
  delete process.env.QWEN_CLAIM_GATE_TOKEN;
  try {
    const unconfiguredGet = await getGate();
    assert.equal(unconfiguredGet.statusCode, 503, `GET with unset gate token must be 503 (got ${unconfiguredGet.statusCode})`);
    assert.equal(unconfiguredGet.json().code, 'CLAIM_GATE_ADMIN_UNCONFIGURED');
    assertNoSecrets(unconfiguredGet, 'scenario1 GET unconfigured');

    const unconfiguredPost = await postGate({ paused: true, actor: 'smoke-operator', requestId: REQ_PAUSE });
    assert.equal(unconfiguredPost.statusCode, 503, `POST with unset gate token must be 503 (got ${unconfiguredPost.statusCode})`);
    assert.equal(unconfiguredPost.json().code, 'CLAIM_GATE_ADMIN_UNCONFIGURED');
    assertNoSecrets(unconfiguredPost, 'scenario1 POST unconfigured');
  } finally {
    process.env.QWEN_CLAIM_GATE_TOKEN = savedGateToken; // восстановление значения
  }

  // После всех отказов: gate=false, events=0, никаких мутаций jobs/attempts.
  {
    const gateRows = await readGate();
    const events = await readEvents();
    const counts = await readCounts();
    record('1: auth refusals (401/403/503) leave gate=false, events=0, no mutations',
      gateRows.length === 1 && gateRows[0].paused === false && events.length === 0 && counts.jobs === 0 && counts.attempts === 0,
      `gate paused=${gateRows[0]?.paused}, events=${events.length}, jobs=${counts.jobs}, attempts=${counts.attempts}`);
    assert.equal(gateRows[0]?.paused, false, 'gate must stay false after refusals');
    assert.equal(events.length, 0, 'no events may be created by refused requests');
  }

  // Восстановленное значение работает: GET -> paused=false.
  const gateRead = await getGate();
  assert.equal(gateRead.statusCode, 200, `authorized GET must return 200 (got ${gateRead.statusCode}: ${gateRead.body})`);
  assert.deepEqual(gateRead.json(), { paused: false });
  assertNoSecrets(gateRead, 'scenario1 authorized GET');

  // === Сценарий 2: корректный pause POST -> 200, gate=true, одно событие; GET paused=true ===
  const pause = await postGate({ paused: true, actor: 'smoke-operator', requestId: REQ_PAUSE }, gateHeaders);
  assert.equal(pause.statusCode, 200, `pause POST must return 200 (got ${pause.statusCode}: ${pause.body})`);
  assert.deepEqual(pause.json(), { paused: true, replayed: false, requestId: REQ_PAUSE });
  assertNoSecrets(pause, 'scenario2 pause');

  const afterPause = await readGate();
  const eventsAfterPause = await readEvents();
  record('2: authorized pause -> 200, gate=true in DB, exactly one event',
    afterPause.length === 1 && afterPause[0].paused === true &&
    eventsAfterPause.length === 1 && eventsAfterPause[0].id === REQ_PAUSE &&
    eventsAfterPause[0].paused === true && eventsAfterPause[0].actor === 'smoke-operator',
    `gate paused=${afterPause[0]?.paused}, events=[${eventsAfterPause.map((e) => `${e.id.slice(0, 8)}:paused=${e.paused}:actor=${e.actor}`).join(', ')}]`);

  const gateReadPaused = await getGate();
  assert.equal(gateReadPaused.statusCode, 200, `GET after pause must return 200 (got ${gateReadPaused.statusCode})`);
  assert.deepEqual(gateReadPaused.json(), { paused: true });
  assertNoSecrets(gateReadPaused, 'scenario2 GET paused');

  // === Сценарий 3: replay того же requestId; конфликт payload; invalid body ===
  const replay = await postGate({ paused: true, actor: 'smoke-operator', requestId: REQ_PAUSE }, gateHeaders);
  assert.equal(replay.statusCode, 200, `replay POST must return 200 (got ${replay.statusCode}: ${replay.body})`);
  assert.deepEqual(replay.json(), { paused: true, replayed: true, requestId: REQ_PAUSE });
  assertNoSecrets(replay, 'scenario3 replay');

  const eventsAfterReplay = await readEvents();
  record('3a: replay of same requestId -> replayed=true, still exactly one event',
    eventsAfterReplay.length === 1 && eventsAfterReplay[0].id === REQ_PAUSE,
    `events count=${eventsAfterReplay.length} (unchanged)`);

  // Другой payload с тем же requestId -> 409 IDEMPOTENCY_CONFLICT без изменений.
  const conflict = await postGate({ paused: false, actor: 'smoke-operator', requestId: REQ_PAUSE }, gateHeaders);
  assert.equal(conflict.statusCode, 409, `conflicting payload must return 409 (got ${conflict.statusCode}: ${conflict.body})`);
  assert.equal(conflict.json().code, 'IDEMPOTENCY_CONFLICT');
  assertNoSecrets(conflict, 'scenario3 conflict');

  // Invalid body -> 400 INVALID_CLAIM_GATE_REQUEST без изменений.
  const invalidBody = await postGate({ paused: 'true', actor: 'smoke-operator', requestId: randomUUID() }, gateHeaders);
  assert.equal(invalidBody.statusCode, 400, `invalid body must return 400 (got ${invalidBody.statusCode}: ${invalidBody.body})`);
  assert.equal(invalidBody.json().code, 'INVALID_CLAIM_GATE_REQUEST');
  assertNoSecrets(invalidBody, 'scenario3 invalid-body');

  {
    const gateRows = await readGate();
    const events = await readEvents();
    record('3b: conflict and invalid body leave gate=true and events unchanged',
      gateRows.length === 1 && gateRows[0].paused === true && events.length === 1,
      `gate paused=${gateRows[0]?.paused}, events count=${events.length}`);
    assert.equal(gateRows[0]?.paused, true, 'gate must remain paused after rejected requests');
    assert.equal(events.length, 1, 'no new events from rejected requests');
  }

  // === Сценарий 4: synthetic queued llama.cpp job + online node; claim во время pause ===
  const [projectId, sceneId, shotId, jobId, nodeId] = Array.from({ length: 5 }, randomUUID);
  await pool.query('insert into projects(id,name) values($1,$2)', [projectId, `${runTag}-job`]);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId, projectId, 'claim-gate']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotId, sceneId, 'shot']);
  // online node с пустыми capabilities ('{}' @> '{}' -> compatible для req '{}').
  await pool.query("insert into nodes(id,instance_id,capabilities,status,heartbeat_at) values($1,$2,'{}','online',now())", [nodeId, `${runTag}-node`]);
  // Синтетический queued llama.cpp job (не comfyui -> без comfy-inventory проверок).
  await pool.query(
    "insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,required_capabilities,adapter_id,plan_json) values($1,$2,'queued','p',$3,$4,'{}'::jsonb,'llama.cpp','{}'::jsonb)",
    [jobId, shotId, randomUUID(), randomUUID()],
  );

  // Во время pause: POST /v1/worker/claim с bearer -> 204 без тела, attempts=0, job queued.
  const claimDuringPause = await app.inject({ method: 'POST', url: '/v1/worker/claim', payload: { nodeId }, headers: authHeaders });
  assert.equal(claimDuringPause.statusCode, 204, `claim during pause must return 204 (got ${claimDuringPause.statusCode}: ${claimDuringPause.body})`);
  assert.equal(claimDuringPause.body, '', 'claim during pause must have an empty body');
  assertNoSecrets(claimDuringPause, 'scenario4 claim-during-pause');

  {
    const jobState = (await pool.query('select state from jobs where id=$1', [jobId])).rows[0]?.state;
    const attemptsForJob = (await pool.query('select count(*)::int n from attempts where job_id=$1', [jobId])).rows[0].n;
    record('4a: claim during pause -> 204 empty body, attempts=0, job stays queued',
      jobState === 'queued' && attemptsForJob === 0,
      `job.state=${jobState}, attempts_for_job=${attemptsForJob}`);
    assert.equal(jobState, 'queued', 'job must remain queued while gate is paused');
    assert.equal(attemptsForJob, 0, 'no attempt may be inserted while gate is paused');
  }

  // Авторизованный unpause (НОВЫЙ UUID) -> 200 и одна leased attempt.
  const unpause = await postGate({ paused: false, actor: 'smoke-operator-2', requestId: REQ_UNPAUSE }, gateHeaders);
  assert.equal(unpause.statusCode, 200, `unpause POST must return 200 (got ${unpause.statusCode}: ${unpause.body})`);
  assert.deepEqual(unpause.json(), { paused: false, replayed: false, requestId: REQ_UNPAUSE });
  assertNoSecrets(unpause, 'scenario4 unpause');

  const claimAfterUnpause = await app.inject({ method: 'POST', url: '/v1/worker/claim', payload: { nodeId }, headers: authHeaders });
  assert.equal(claimAfterUnpause.statusCode, 200, `claim after unpause must return 200 (got ${claimAfterUnpause.statusCode}: ${claimAfterUnpause.body})`);
  const claimBody = claimAfterUnpause.json();
  assert.equal(claimBody.jobId, jobId);
  assertNoSecrets(claimAfterUnpause, 'scenario4 claim-after-unpause');

  {
    const jobState = (await pool.query('select state from jobs where id=$1', [jobId])).rows[0]?.state;
    const attemptsForJob = (await pool.query('select id,state,node_id,fencing_token from attempts where job_id=$1 order by created_at', [jobId])).rows;
    record('4b: after authorized unpause claim leases exactly one attempt, job leased',
      jobState === 'leased' && attemptsForJob.length === 1 &&
      attemptsForJob[0].state === 'leased' && attemptsForJob[0].node_id === nodeId &&
      attemptsForJob[0].id === claimBody.attemptId,
      `job.state=${jobState}, attempts_for_job=[${attemptsForJob.map((a) => `${a.id.slice(0, 8)}:${a.state}`).join(', ')}]`);
    assert.equal(jobState, 'leased', 'job must be leased after claim');
    assert.equal(attemptsForJob.length, 1, 'exactly one attempt must exist for the job');
  }

  // Поздний replay старого pause НЕ должен снова включить gate.
  const lateReplay = await postGate({ paused: true, actor: 'smoke-operator', requestId: REQ_PAUSE }, gateHeaders);
  assert.equal(lateReplay.statusCode, 200, `late replay POST must return 200 (got ${lateReplay.statusCode}: ${lateReplay.body})`);
  assert.deepEqual(lateReplay.json(), { paused: false, replayed: true, requestId: REQ_PAUSE });
  assertNoSecrets(lateReplay, 'scenario4 late-replay');

  {
    const gateRows = await readGate();
    const events = await readEvents();
    record('4c: late replay of pause request does NOT flip gate back to true',
      gateRows.length === 1 && gateRows[0].paused === false && events.length === 2,
      `gate paused=${gateRows[0]?.paused} (current state), events count=${events.length}`);
    assert.equal(gateRows[0]?.paused, false, 'late replay must not re-enable the gate');
    assert.equal(events.length, 2, 'late replay must not append a new event');
  }

  // === Сценарий 5: QD002 CLAIM_GATE_MISSING — безопасно смоделирован БЕЗ удаления
  // строки public.director_claim_gate и без изменения production-кода.
  // Временная подмена только в память процесса: PgAttemptRepository.prototype.getClaimGate /
  // setClaimGate бросают 'CLAIM_GATE_MISSING' (тот же контракт, что repository при
  // отсутствующей строке), public-таблицы не трогаются. После восстановления
  // прототипа реальный путь снова работает на настоящих данных.
  {
    const { PgAttemptRepository } = await import('../apps/api/src/pg-repository.ts');
    const proto = PgAttemptRepository.prototype;
    const originalGet = proto.getClaimGate;
    const originalSet = proto.setClaimGate;
    try {
      proto.getClaimGate = async () => { throw new Error('CLAIM_GATE_MISSING'); };
      proto.setClaimGate = async () => { throw new Error('CLAIM_GATE_MISSING'); };

      const missingGet = await getGate();
      assert.equal(missingGet.statusCode, 503, `GET with missing gate must be 503 (got ${missingGet.statusCode}: ${missingGet.body})`);
      assert.equal(missingGet.json().code, 'CLAIM_GATE_MISSING');
      assertNoSecrets(missingGet, 'scenario5 GET missing');

      const missingPost = await postGate({ paused: true, actor: 'smoke-operator', requestId: REQ_PAUSE }, gateHeaders);
      assert.equal(missingPost.statusCode, 503, `POST with missing gate must be 503 (got ${missingPost.statusCode}: ${missingPost.body})`);
      assert.equal(missingPost.json().code, 'CLAIM_GATE_MISSING');
      assertNoSecrets(missingPost, 'scenario5 POST missing');
    } finally {
      proto.getClaimGate = originalGet;
      proto.setClaimGate = originalSet;
    }

    // Реальный путь восстановлен: GET снова читает настоящую строку (paused=false).
    const restoredGet = await getGate();
    assert.equal(restoredGet.statusCode, 200, `restored GET must return 200 (got ${restoredGet.statusCode}: ${restoredGet.body})`);
    assert.deepEqual(restoredGet.json(), { paused: false });
    assertNoSecrets(restoredGet, 'scenario5 restored');

    const gateRows = await readGate();
    const events = await readEvents();
    record('5: QD002/CLAIM_GATE_MISSING -> 503 on GET and POST (prototype-level simulation, public gate untouched)',
      gateRows.length === 1 && gateRows[0].paused === false && events.length === 2,
      `gate paused=${gateRows[0]?.paused}, events count=${events.length} (unchanged); prototype restored`);
    assert.equal(gateRows[0]?.paused, false, 'public gate row must be untouched by the simulation');
    assert.equal(events.length, 2, 'simulation must not append events');
  }

} finally {
  await pool.end();
  await app.close();
  // Тестовые записи НЕ удаляются — остаются в изолированной *_test БД для аудита.
  const failed = results.filter((r) => !r.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} scenarios passed`);
  console.log('NOTE: gate и журнал событий созданы только миграциями 027/028; production-код не изменён;');
  console.log('      QD002 смоделирован на уровне prototype (без удаления строки gate и без правок кода);');
  console.log('      суперпользовательский bypass не проверяется; все synthetic записи сохранены.');
  console.log(`runTag (preserved for audit): ${runTag}`);
  if (failed.length > 0) {
    console.error(`FAILED_SCENARIOS: ${failed.map((f) => f.scenario).join('; ')}`);
    process.exitCode = 1;
  }
}