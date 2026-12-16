// smoke_intake_gate_api.mjs — интеграционный тест HTTP-поверхности intake gate
// (GET/POST /v1/admin/intake-gate + POST /v1/jobs + POST /v1/jobs/:id/approve)
// НАСТОЯЩЕГО Fastify app через app.inject против настоящей loopback *_test
// PostgreSQL с миграцией 029_intake_gate.sql.
//
// ТРЕБУЕТ ТРИ URL с одинаковой test DB:
//   QWEN_TEST_DATABASE_URL (runtime)
//   QWEN_TEST_ADMIN_DATABASE_URL (admin для fixture)
//   QWEN_GATE_OPERATOR_DATABASE_URL (operator для gate operations)
// Все три должны指向 одну и ту же *_test БД на loopback.
//
// НЕ production-прогон и НЕ проверка production:
//   - таблицы public.director_intake_gate / public.director_intake_gate_events и
//     BEFORE INSERT/UPDATE triggers на public.jobs / public.approvals создаются
//     ТОЛЬКО миграцией 029 (координатор применяет её до запуска); тест сам ничего
//     не создаёт в public-схеме;
//   - реальный app импортируется из production-кода apps/api/src/index.ts
//     (QWEN_STORAGE=postgres, QWEN_API_AUTOSTART=false — без слушателей и без
//     внешних сервисов); repository/trigger не подменяются, search_path не трогается;
//   - НЕ проверяется суперпользовательский bypass (DISABLE TRIGGER / NOCOUNTVERIFY /
//     прямые DDL) и поведение реального worker'а за пределами HTTP-контракта intake;
//   - все созданные записи СОХРАНЯЮТСЯ после прогона: никаких DELETE / TRUNCATE /
//     DROP; gate, журнал событий, synthetic project/scene/shot/jobs/approvals остаются
//     в финальном состоянии для аудита координатора.
//
// Preconditions (fail-fast до любых фикстур):
//   - только выделенная test PostgreSQL *_test на loopback (guard ./lib/test-database.mjs);
//     подключение ТОЛЬКО из QWEN_TEST_DATABASE_URL; docker inspect не используется;
//   - миграция 029 применена (schema_migrations), singleton public.director_intake_gate
//     id=1 paused=false, public.jobs и public.approvals пусты,
//     public.director_intake_gate_events пуст.
//
// Запуск (координатором, на новой отдельной test DB, без .env):
//   QWEN_TEST_DATABASE_URL=<loopback *_test> node --import tsx scripts/smoke_intake_gate_api.mjs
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
const API_TOKEN = `intake-gate-api-smoke-${randomUUID()}`;
const GATE_TOKEN = `intake-gate-admin-smoke-${randomUUID()}`;
process.env.QWEN_API_TOKEN = API_TOKEN;
// Intake gate использует ТОТ ЖЕ отдельный секрет QWEN_CLAIM_GATE_TOKEN
// (x-qwen-gate-token), как claim gate — см. apps/api/src/index.ts claimGateAuthorized.
process.env.QWEN_CLAIM_GATE_TOKEN = GATE_TOKEN;

const { app } = await import('../apps/api/src/index.ts');
const pool = new pg.Pool({ connectionString: adminUrl });

const runTag = `smoke-intake-gate-api-${randomUUID()}`;
const authHeaders = { authorization: `Bearer ${API_TOKEN}` };
const gateHeaders = { 'x-qwen-gate-token': GATE_TOKEN };

// Синтетические UUID переключений (воспроизводимые литералы).
const REQ_PAUSE = '11111111-1111-4111-8111-111111111101'; // pause=true
const REQ_UNPAUSE = '22222222-2222-4222-8222-222222222202'; // unpause=false (НОВЫЙ UUID)

// ── Чтение НАСТОЯЩИХ public-таблиц (единственный источник истины) ───────────────
async function readGate() {
  return (await pool.query('select id, paused from public.director_intake_gate order by id')).rows;
}
async function readEvents() {
  return (await pool.query(
    'select id, paused, actor from public.director_intake_gate_events order by created_at, id',
  )).rows;
}
async function readCounts() {
  const r = await pool.query(
    'select (select count(*)::int from public.jobs) as jobs, (select count(*)::int from public.approvals) as approvals',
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

// ── Precondition 1: миграция 029 применена ───────────────────────────────────────
{
  const applied = await pool.query('select 1 from schema_migrations where version=$1', ['029_intake_gate.sql']);
  if (!applied.rowCount) {
    console.error(
      'FAIL_FAST: миграция 029_intake_gate.sql не применена к test DB.\n' +
      '  Координатор должен применить миграцию до запуска этого скрипта.',
    );
    await pool.end();
    process.exit(1);
  }
}

// ── Precondition 2: gate singleton paused=false, jobs/approvals/events пусты ────
{
  const gate = await readGate();
  if (gate.length !== 1 || gate[0].id !== 1 || gate[0].paused !== false) {
    console.error(
      'FAIL_FAST: director_intake_gate не в ожидаемом singleton-состоянии.\n' +
      `  rows=${JSON.stringify(gate)} (ожидается ровно одна строка id=1 paused=false).`,
    );
    await pool.end();
    process.exit(1);
  }
  const counts = await readCounts();
  if (counts.jobs !== 0 || counts.approvals !== 0) {
    console.error(
      'FAIL_FAST: public.jobs или public.approvals не пусты — тестовая БД уже использовалась.\n' +
      `  jobs=${counts.jobs}, approvals=${counts.approvals}. Повторный запуск обязан fail-fast; чужие записи НЕ обновляются и НЕ удаляются.`,
    );
    await pool.end();
    process.exit(1);
  }
  const events = await readEvents();
  if (events.length !== 0) {
    console.error(
      'FAIL_FAST: public.director_intake_gate_events не пуст — тестовая БД уже использовалась.\n' +
      `  events=${events.length}. Повторный запуск обязан fail-fast; чужие записи НЕ обновляются и НЕ удаляются.`,
    );
    await pool.end();
    process.exit(1);
  }
}

console.log(`PRECONDITIONS_OK: миграция 029 применена, gate singleton paused=false, jobs/approvals/events пусты (runTag=${runTag})`);

const getGate = () => app.inject({ method: 'GET', url: '/v1/admin/intake-gate', headers: { ...authHeaders, ...gateHeaders } });
const postGate = (payload, extraHeaders = {}) =>
  app.inject({ method: 'POST', url: '/v1/admin/intake-gate', payload, headers: { ...authHeaders, ...extraHeaders } });

try {
  // === Сценарий 1: авторизация GET/POST /v1/admin/intake-gate; отказ без мутаций ===
  // Без общего bearer -> 401 (и с валидным gate-заголовком — bearer проверяется первым).
  const noBearerGet = await app.inject({ method: 'GET', url: '/v1/admin/intake-gate', headers: gateHeaders });
  assert.equal(noBearerGet.statusCode, 401, `GET without bearer must be 401 (got ${noBearerGet.statusCode})`);
  assert.equal(noBearerGet.json().code, 'UNAUTHORIZED');
  assertNoSecrets(noBearerGet, 'scenario1 GET no-bearer');

  const noBearerPost = await app.inject({ method: 'POST', url: '/v1/admin/intake-gate', payload: { paused: true, actor: 'smoke-operator', requestId: REQ_PAUSE }, headers: gateHeaders });
  // Bearer проверяется первым preHandler — даже с валидным gate-заголовком запрос без bearer -> 401.
  assert.equal(noBearerPost.statusCode, 401, `POST without bearer must be 401 (got ${noBearerPost.statusCode})`);
  assertNoSecrets(noBearerPost, 'scenario1 POST no-bearer');

  // С bearer, но без отдельного gate-токена -> 403 (GET и POST).
  const noGateTokenGet = await app.inject({ method: 'GET', url: '/v1/admin/intake-gate', headers: authHeaders });
  assert.equal(noGateTokenGet.statusCode, 403, `GET without gate token must be 403 (got ${noGateTokenGet.statusCode})`);
  assert.equal(noGateTokenGet.json().code, 'FORBIDDEN');
  assertNoSecrets(noGateTokenGet, 'scenario1 GET no-gate-token');

  const noGateTokenPost = await postGate({ paused: true, actor: 'smoke-operator', requestId: REQ_PAUSE });
  assert.equal(noGateTokenPost.statusCode, 403, `POST without gate token must be 403 (got ${noGateTokenPost.statusCode})`);
  assert.equal(noGateTokenPost.json().code, 'FORBIDDEN');
  assertNoSecrets(noGateTokenPost, 'scenario1 POST no-gate-token');

  // С bearer и неверным gate-токеном -> 403 (GET и POST).
  const wrongGateGet = await app.inject({ method: 'GET', url: '/v1/admin/intake-gate', headers: { ...authHeaders, 'x-qwen-gate-token': `wrong-${randomUUID()}` } });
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

  // После всех отказов: gate=false, events=0, никаких мутаций jobs/approvals.
  {
    const gateRows = await readGate();
    const events = await readEvents();
    const counts = await readCounts();
    record('1: auth refusals (401/403/503) leave gate=false, events=0, no mutations',
      gateRows.length === 1 && gateRows[0].paused === false && events.length === 0 && counts.jobs === 0 && counts.approvals === 0,
      `gate paused=${gateRows[0]?.paused}, events=${events.length}, jobs=${counts.jobs}, approvals=${counts.approvals}`);
    assert.equal(gateRows[0]?.paused, false, 'gate must stay false after refusals');
    assert.equal(events.length, 0, 'no events may be created by refused requests');
  }

  // Восстановленное значение работает: GET -> paused=false.
  const gateRead = await getGate();
  assert.equal(gateRead.statusCode, 200, `authorized GET must return 200 (got ${gateRead.statusCode}: ${gateRead.body})`);
  assert.deepEqual(gateRead.json(), { paused: false });
  assertNoSecrets(gateRead, 'scenario1 authorized GET');

  // === Сценарий 2: фикстуры project/scene/shot + job awaiting_approval plan_hash='p' ===
  const [projectId, sceneId, shotId, jobId] = Array.from({ length: 4 }, randomUUID);
  await pool.query('insert into projects(id,name) values($1,$2)', [projectId, `${runTag}-intake`]);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId, projectId, 'intake-gate']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotId, sceneId, 'shot']);
  // Синтетический awaiting_approval job (не comfyui -> без comfy-inventory проверок).
  await pool.query(
    "insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,required_capabilities,adapter_id,plan_json) values($1,$2,'awaiting_approval','p',$3,$4,'{}'::jsonb,'llama.cpp','{}'::jsonb)",
    [jobId, shotId, randomUUID(), randomUUID()],
  );
  {
    const counts = await readCounts();
    assert.equal(counts.jobs, 1, 'exactly one job must exist after fixture insert');
    assert.equal(counts.approvals, 0, 'no approvals must exist after fixture insert');
    console.log('FIXTURES_OK: project/scene/shot + job awaiting_approval plan_hash=p созданы; jobs=1, approvals=0');
  }

  // === Сценарий 3: корректный pause POST -> 200, gate=true, одно событие; GET paused=true ===
  const pause = await postGate({ paused: true, actor: 'smoke-operator', requestId: REQ_PAUSE }, gateHeaders);
  assert.equal(pause.statusCode, 200, `pause POST must return 200 (got ${pause.statusCode}: ${pause.body})`);
  assert.deepEqual(pause.json(), { paused: true, replayed: false, requestId: REQ_PAUSE });
  assertNoSecrets(pause, 'scenario3 pause');

  const afterPause = await readGate();
  const eventsAfterPause = await readEvents();
  record('3: authorized pause -> 200, gate=true in DB, exactly one event',
    afterPause.length === 1 && afterPause[0].paused === true &&
    eventsAfterPause.length === 1 && eventsAfterPause[0].id === REQ_PAUSE &&
    eventsAfterPause[0].paused === true && eventsAfterPause[0].actor === 'smoke-operator',
    `gate paused=${afterPause[0]?.paused}, events=[${eventsAfterPause.map((e) => `${e.id.slice(0, 8)}:paused=${e.paused}:actor=${e.actor}`).join(', ')}]`);

  const gateReadPaused = await getGate();
  assert.equal(gateReadPaused.statusCode, 200, `GET after pause must return 200 (got ${gateReadPaused.statusCode})`);
  assert.deepEqual(gateReadPaused.json(), { paused: true });
  assertNoSecrets(gateReadPaused, 'scenario3 GET paused');

  // === Сценарий 4: при pause POST /v1/jobs и approve -> 503 INTAKE_GATE_PAUSED ===
  // Валидная low-level body (shotId/planHash/idempotencyKey/requestHash) — insert в
  // public.jobs отклоняется trigger'ом QD003 до записи.
  const createDuringPause = await app.inject({
    method: 'POST', url: '/v1/jobs', headers: authHeaders,
    payload: { shotId, planHash: 'p', idempotencyKey: randomUUID(), requestHash: randomUUID(), adapterId: 'llama.cpp' },
  });
  assert.equal(createDuringPause.statusCode, 503, `POST /v1/jobs during pause must be 503 (got ${createDuringPause.statusCode}: ${createDuringPause.body})`);
  assert.equal(createDuringPause.json().code, 'INTAKE_GATE_PAUSED');
  assertNoSecrets(createDuringPause, 'scenario4 create-during-pause');

  // approve существующего job plan_hash='p' — insert в public.approvals отклоняется QD003.
  const approveDuringPause = await app.inject({
    method: 'POST', url: `/v1/jobs/${jobId}/approve`, headers: authHeaders,
    payload: { planHash: 'p', actor: 'smoke-operator' },
  });
  assert.equal(approveDuringPause.statusCode, 503, `approve during pause must be 503 (got ${approveDuringPause.statusCode}: ${approveDuringPause.body})`);
  assert.equal(approveDuringPause.json().code, 'INTAKE_GATE_PAUSED');
  assertNoSecrets(approveDuringPause, 'scenario4 approve-during-pause');

  // После отказов: jobs=1, approvals=0, job остаётся awaiting_approval.
  {
    const counts = await readCounts();
    const jobState = (await pool.query('select state from jobs where id=$1', [jobId])).rows[0]?.state;
    record('4a: create+approve during pause -> 503, jobs=1, approvals=0, job stays awaiting_approval',
      counts.jobs === 1 && counts.approvals === 0 && jobState === 'awaiting_approval',
      `jobs=${counts.jobs}, approvals=${counts.approvals}, job.state=${jobState}`);
    assert.equal(counts.jobs, 1, 'rejected create must not insert a job');
    assert.equal(counts.approvals, 0, 'rejected approve must not insert an approval');
    assert.equal(jobState, 'awaiting_approval', 'job must remain awaiting_approval while gate is paused');
  }

  // === Сценарий 5: прямой UPDATE state='queued' при pause -> SQLSTATE QD003 ===
  // Отдельная проверка триггера BEFORE UPDATE OF state (не HTTP-путь approve).
  {
    let sqlState = null;
    try {
      await pool.query("update jobs set state='queued' where id=$1", [jobId]);
    } catch (e) {
      sqlState = e.code;
    }
    assert.equal(sqlState, 'QD003', `direct UPDATE to queued while paused must raise QD003 (got ${sqlState})`);
    const jobState = (await pool.query('select state from jobs where id=$1', [jobId])).rows[0]?.state;
    record('5: direct UPDATE job state=queued during pause -> QD003, job unchanged',
      jobState === 'awaiting_approval',
      `job.state=${jobState} (unchanged)`);
    assert.equal(jobState, 'awaiting_approval', 'failed update must not change the job state');
  }

  // === Сценарий 6: снятие pause НОВЫМ requestId -> approve -> 200, одна approval, job queued ===
  const unpause = await postGate({ paused: false, actor: 'smoke-operator-2', requestId: REQ_UNPAUSE }, gateHeaders);
  assert.equal(unpause.statusCode, 200, `unpause POST must return 200 (got ${unpause.statusCode}: ${unpause.body})`);
  assert.deepEqual(unpause.json(), { paused: false, replayed: false, requestId: REQ_UNPAUSE });
  assertNoSecrets(unpause, 'scenario6 unpause');

  const approveAfterUnpause = await app.inject({
    method: 'POST', url: `/v1/jobs/${jobId}/approve`, headers: authHeaders,
    payload: { planHash: 'p', actor: 'smoke-operator' },
  });
  assert.equal(approveAfterUnpause.statusCode, 200, `approve after unpause must return 200 (got ${approveAfterUnpause.statusCode}: ${approveAfterUnpause.body})`);
  const approveBody = approveAfterUnpause.json();
  assert.equal(approveBody.jobId, jobId);
  assert.equal(approveBody.state, 'queued');
  assertNoSecrets(approveAfterUnpause, 'scenario6 approve-after-unpause');

  {
    const counts = await readCounts();
    const jobState = (await pool.query('select state from jobs where id=$1', [jobId])).rows[0]?.state;
    const approvalsForJob = (await pool.query('select id, plan_hash, approved_by from approvals where job_id=$1 order by approved_at', [jobId])).rows;
    record('6a: approve after unpause -> 200, exactly one approval, job queued',
      counts.jobs === 1 && counts.approvals === 1 && jobState === 'queued' &&
      approvalsForJob.length === 1 && approvalsForJob[0].plan_hash === 'p' && approvalsForJob[0].approved_by === 'smoke-operator',
      `jobs=${counts.jobs}, approvals=${counts.approvals}, job.state=${jobState}, approval=[${approvalsForJob.map((a) => `${a.id.slice(0, 8)}:${a.plan_hash}:${a.approved_by}`).join(', ')}]`);
    assert.equal(counts.jobs, 1, 'approve must not insert a new job');
    assert.equal(counts.approvals, 1, 'exactly one approval must exist after approve');
    assert.equal(jobState, 'queued', 'job must be queued after approve');
    assert.equal(approvalsForJob.length, 1, 'exactly one approval row for the job');
  }

  // === Сценарий 7: POST /v1/jobs с НОВЫМ idempotencyKey после unpause -> 201 ===
  const createAfterUnpause = await app.inject({
    method: 'POST', url: '/v1/jobs', headers: authHeaders,
    payload: { shotId, planHash: 'p', idempotencyKey: randomUUID(), requestHash: randomUUID(), adapterId: 'llama.cpp' },
  });
  assert.equal(createAfterUnpause.statusCode, 201, `POST /v1/jobs after unpause must be 201 (got ${createAfterUnpause.statusCode}: ${createAfterUnpause.body})`);
  const createBody = createAfterUnpause.json();
  assert.equal(createBody.replayed, false);
  assert.equal(createBody.state, 'awaiting_approval');
  assertNoSecrets(createAfterUnpause, 'scenario7 create-after-unpause');

  {
    const counts = await readCounts();
    record('7: POST /v1/jobs with new key after unpause -> 201, jobs=2, approvals=1',
      counts.jobs === 2 && counts.approvals === 1,
      `jobs=${counts.jobs}, approvals=${counts.approvals}`);
    assert.equal(counts.jobs, 2, 'new job must be inserted after unpause');
    assert.equal(counts.approvals, 1, 'approvals count must stay unchanged');
  }

  // === Сценарий 8: GET admin отражает текущее состояние (paused=false) ===
  const gateReadFinal = await getGate();
  assert.equal(gateReadFinal.statusCode, 200, `final GET must return 200 (got ${gateReadFinal.statusCode}: ${gateReadFinal.body})`);
  assert.deepEqual(gateReadFinal.json(), { paused: false });
  assertNoSecrets(gateReadFinal, 'scenario8 final GET');

  {
    const gateRows = await readGate();
    const events = await readEvents();
    record('8: GET admin reflects current state; gate=false, exactly two events',
      gateRows.length === 1 && gateRows[0].paused === false && events.length === 2 &&
      events[0].id === REQ_PAUSE && events[1].id === REQ_UNPAUSE,
      `gate paused=${gateRows[0]?.paused}, events=[${events.map((e) => `${e.id.slice(0, 8)}:paused=${e.paused}:actor=${e.actor}`).join(', ')}]`);
    assert.equal(gateRows[0]?.paused, false, 'final gate state must be paused=false');
    assert.equal(events.length, 2, 'exactly two events (pause + unpause) must exist');
  }

} finally {
  await pool.end();
  await app.close();
  // Тестовые записи НЕ удаляются — остаются в изолированной *_test БД для аудита.
  const failed = results.filter((r) => !r.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} scenarios passed`);
  console.log('NOTE: gate и журнал событий созданы только миграцией 029; production-код не изменён;');
  console.log('      суперпользовательский bypass не проверяется; все synthetic записи сохранены.');
  console.log(`runTag (preserved for audit): ${runTag}`);
  if (failed.length > 0) {
    console.error(`FAILED_SCENARIOS: ${failed.map((f) => f.scenario).join('; ')}`);
    process.exitCode = 1;
  }
}