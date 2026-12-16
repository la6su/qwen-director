// smoke_intake_gate_race.mjs — интеграционный тест гонки транзакций вокруг
// intake gate (public.director_intake_gate, миграция 029) НА изолированной test БД.
//
// НЕ production-прогон и НЕ проверка production:
//   - таблица public.director_intake_gate и BEFORE INSERT triggers на public.jobs /
//     public.approvals создаются ТОЛЬКО миграцией 029 (координатор применяет её до
//     запуска); тест сам ничего не создаёт в public-схеме;
//   - контракт: singleton gate id=1 paused=false; при paused=true прямые INSERT в
//     jobs и approvals отвергаются SQLSTATE QD003; RowShareLock строки gate держится
//     до конца транзакции, поэтому операторский UPDATE дожидается идущих accept-транзакций;
//   - никаких DELETE / TRUNCATE / DROP: все фикстуры (project/scene/shot/jobs)
//     СОХРАНЯЮТСЯ после прогона для аудита координатора.
//
// Preconditions (fail-fast до любых фикстур):
//   - только выделенная test PostgreSQL *_test на loopback (guard ./lib/test-database.mjs);
//     подключение ТОЛЬКО из process.env.QWEN_TEST_DATABASE_URL; docker inspect не используется;
//   - миграция 029 применена, public.director_intake_gate содержит ровно id=1 paused=false,
//     public.jobs и public.approvals пусты.
//
// Запуск (координатором, на новой отдельной test DB, без .env):
//   QWEN_TEST_DATABASE_URL=<loopback *_test> node scripts/smoke_intake_gate_race.mjs
import './lib/test-database.mjs'; // guard: только loopback *_test; DATABASE_URL не должен конфликтовать
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const STATEMENT_TIMEOUT_MS = 5000;
const SCENARIO_DEADLINE_MS = 30000;
const POLL_INTERVAL_MS = 100;

function makeDeadline(ms) {
  const end = Date.now() + ms;
  return () => { if (Date.now() > end) throw new Error('SCENARIO_DEADLINE_EXCEEDED'); };
}

async function pollUntil(check, dline) {
  while (true) {
    dline();
    if (await check()) return;
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
}

function newClient(label) {
  // application_name — опция подключения, а не свойство объекта: pg_stat_activity
  // заполняет его только при connect(), иначе SQL-фильтры по application_name не найдут бэкенд.
  const c = new pg.Client({ connectionString: process.env.QWEN_TEST_DATABASE_URL, application_name: label });
  return c;
}
async function connectClient(c) {
  await c.connect();
  await c.query(`SET statement_timeout = '${STATEMENT_TIMEOUT_MS}ms'`);
  return c;
}

const results = [];
function record(scenario, ok, detail) {
  results.push({ scenario, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${scenario}] ${detail}`);
}

// ── admin client (единственный источник подключения — QWEN_TEST_DATABASE_URL) ──
const admin = newClient('intake-gate-race-admin');
await admin.connect();
await admin.query(`SET statement_timeout = '${STATEMENT_TIMEOUT_MS}ms'`);

// ── Precondition 1: public.jobs и public.approvals пусты (до любых фикстур) ──────
{
  const { rows } = await admin.query(
    'select (select count(*)::int from public.jobs) as jobs, (select count(*)::int from public.approvals) as approvals',
  );
  const { jobs, approvals } = rows[0];
  if (jobs !== 0 || approvals !== 0) {
    console.error(
      'FAIL_FAST: precondition нарушена — в test DB уже есть записи.\n' +
      `  public.jobs=${jobs}, public.approvals=${approvals}. Тестовая БД должна быть пустой и одноразовой.\n` +
      '  Повторный запуск обязан fail-fast; чужие записи НЕ обновляются и НЕ удаляются.',
    );
    await admin.end();
    process.exit(1);
  }
}

// ── Precondition 2: миграция 029 применена (schema_migrations + gate singleton) ─
{
  const applied = await admin.query("select 1 from schema_migrations where version like '029%'");
  if (!applied.rowCount) {
    console.error(
      'FAIL_FAST: миграция 029 (intake gate) не применена к test DB.\n' +
      '  Координатор должен применить миграцию до запуска этого скрипта.',
    );
    await admin.end();
    process.exit(1);
  }
  const gate = await admin.query('select id, paused from public.director_intake_gate order by id');
  if (gate.rowCount !== 1 || gate.rows[0].id !== 1 || gate.rows[0].paused !== false) {
    console.error(
      'FAIL_FAST: director_intake_gate не в ожидаемом singleton-состоянии.\n' +
      `  rows=${JSON.stringify(gate.rows)} (ожидается ровно одна строка id=1 paused=false).`,
    );
    await admin.end();
    process.exit(1);
  }
}

console.log('PRECONDITIONS_OK: public.jobs/approvals пусты, миграция 029 применена, gate singleton paused=false');

// ── Synthetic fixtures в НАСТОЯЩИХ public-таблицах (уникальные UUID) ───────────
const [projectId, sceneId, shotId] = Array.from({ length: 3 }, randomUUID);
await admin.query('insert into public.projects(id,name) values($1,$2)', [projectId, 'intake-gate-race-smoke']);
await admin.query('insert into public.scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId, projectId, 'scene']);
await admin.query('insert into public.shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotId, sceneId, 'shot']);

// ── Сценарий A: оператор BEGIN+UPDATE paused=true без COMMIT блокирует INSERT jobs;
//    после COMMIT insert отклоняется QD003. ────────────────────────────────────────
{
  const opClient = newClient('intake-gate-race-op-A');
  await connectClient(opClient);

  // Оператор начинает транзакцию и ставит paused=true, НЕ коммитит.
  await opClient.query('BEGIN');
  await opClient.query('UPDATE public.director_intake_gate SET paused = true WHERE id = 1');
  record('A1: operator BEGIN+UPDATE paused=true executed, tx NOT committed',
    true, `UPDATE done; op pid=${opClient.processID} still in transaction (no COMMIT yet)`);

  // Второй клиент начинает транзакцию и пытается вставить job.
  const insertClient = newClient('intake-gate-race-insert-A');
  await connectClient(insertClient);
  await insertClient.query('BEGIN');

  const jobIdA = randomUUID();
  const insertPromise = insertClient.query(
    "insert into public.jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,required_capabilities,adapter_id,plan_json) values($1,$2,'queued','p',$3,$4,'{}'::jsonb,'llama.cpp','{}'::jsonb)",
    [jobIdA, shotId, randomUUID(), randomUUID()],
  ).then(
    () => ({ done: true }),
    (err) => ({ done: false, err }),
  );

  // Доказательство блокировки через pg_blocking_pids (не sleep):
  // insert-бэкенд заблокирован именно оператором A в trigger.
  let blockedEvidence = null;
  try {
    await pollUntil(async () => {
      const { rows } = await admin.query(
        `SELECT pid, state, wait_event_type, wait_event, pg_blocking_pids(pid) AS blockers
         FROM pg_stat_activity WHERE application_name = 'intake-gate-race-insert-A' AND pid <> pg_backend_pid()`,
      );
      for (const ev of rows) {
        if (ev.wait_event_type === 'Lock' && (ev.blockers?.length ?? 0) > 0 && ev.blockers.includes(opClient.processID)) {
          blockedEvidence = ev;
          return true;
        }
      }
      return false;
    }, makeDeadline(SCENARIO_DEADLINE_MS));
  } catch (e) { /* deadline — зафиксируем как FAIL ниже */ }

  record('A2: insert jobs blocked on uncommitted operator UPDATE paused=true (pg evidence)',
    blockedEvidence !== null && blockedEvidence.blockers.includes(opClient.processID),
    blockedEvidence
      ? `state='${blockedEvidence.state}', wait=${blockedEvidence.wait_event_type}:${blockedEvidence.wait_event}, blockers=[${blockedEvidence.blockers}] (op pid=${opClient.processID})`
      : 'NO_LOCK_EVIDENCE (insert not blocked on operator A or deadline exceeded)');

  // Оператор коммитит → lock снимается → insert разблокируется и получает отказ QD003.
  await opClient.query('COMMIT');
  const insertResult = await Promise.race([
    insertPromise,
    new Promise((resolve) => setTimeout(() => resolve({ done: false, err: new Error('INSERT_TIMEOUT') }), SCENARIO_DEADLINE_MS)),
  ]);

  record('A3: after operator COMMIT insert jobs rejected SQLSTATE QD003 INTAKE_GATE_PAUSED',
    !insertResult.done && insertResult.err?.code === 'QD003' && /INTAKE_GATE_PAUSED/.test(insertResult.err?.message ?? ''),
    insertResult.done
      ? `UNEXPECTED SUCCESS (insert should have been rejected)`
      : `error="${insertResult.err?.message.split('\n')[0]}" sqlstate=${insertResult.err?.code}`,
  );

  // Откат клиента — никаких незавершённых операций.
  await insertClient.query('ROLLBACK').catch(() => {});
  await insertClient.end();
  await opClient.end();

  // SELECT count jobs=0 (фикстура project/scene/shot не создаёт job).
  const { rows } = await admin.query('select count(*)::int n from public.jobs');
  record('A4: after rejected insert, public.jobs count = 0',
    rows[0].n === 0,
    `jobs=${rows[0].n} (rejected insert left no row; fixtures preserved)`);
}

// ── Сценарий B: gate возвращён в false; второй клиент BEGIN+INSERT jobs без COMMIT;
//    первый клиент BEGIN+UPDATE paused=true дожидается вставки; после COMMIT вставки
//    UPDATE завершается и коммитится; созданный job существует. ───────────────────
{
  // Возвращаем gate в false (короткая транзакция, не блокируется — вставок нет).
  await admin.query('UPDATE public.director_intake_gate SET paused = false WHERE id = 1');

  // Второй клиент начинает транзакцию и вставляет job, НЕ коммитит.
  const insertClientB = newClient('intake-gate-race-insert-B');
  await connectClient(insertClientB);
  await insertClientB.query('BEGIN');

  const jobIdB = randomUUID();
  // INSERT должен завершиться УСПЕШНО до запуска операторского UPDATE — иначе порядок
  // гонки не гарантирован (UPDATE мог бы выполниться раньше вставки). Транзакция
  // insertClientB остаётся без COMMIT, так что RowShareLock держится и ждёт UPDATE.
  const insertResultB = await insertClientB.query(
    "insert into public.jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,required_capabilities,adapter_id,plan_json) values($1,$2,'queued','p',$3,$4,'{}'::jsonb,'llama.cpp','{}'::jsonb)",
    [jobIdB, shotId, randomUUID(), randomUUID()],
  );
  if (!insertResultB.rowCount) {
    throw new Error(`INSERT_B_FAILED: rowCount=${insertResultB.rowCount}, jobId=${jobIdB}`);
  }

  // Первый клиент начинает транзакцию и пытается UPDATE paused=true.
  const opClientB = newClient('intake-gate-race-op-B');
  await connectClient(opClientB);
  await opClientB.query('BEGIN');

  const updatePromiseB = opClientB.query(
    'UPDATE public.director_intake_gate SET paused = true WHERE id = 1',
  ).then(
    () => ({ done: true }),
    (err) => ({ done: false, err }),
  );

  // Доказательство блокировки через pg_blocking_pids (не sleep):
  // UPDATE-бэкенд заблокирован именно insert-клиентом B в trigger.
  let blockedEvidenceB = null;
  try {
    await pollUntil(async () => {
      const { rows } = await admin.query(
        `SELECT pid, state, wait_event_type, wait_event, pg_blocking_pids(pid) AS blockers
         FROM pg_stat_activity WHERE application_name = 'intake-gate-race-op-B' AND pid <> pg_backend_pid()`,
      );
      for (const ev of rows) {
        if (ev.wait_event_type === 'Lock' && (ev.blockers?.length ?? 0) > 0 && ev.blockers.includes(insertClientB.processID)) {
          blockedEvidenceB = ev;
          return true;
        }
      }
      return false;
    }, makeDeadline(SCENARIO_DEADLINE_MS));
  } catch (e) { /* deadline — зафиксируем как FAIL ниже */ }

  record('B1: operator UPDATE paused=true blocked on uncommitted insert jobs (pg evidence)',
    blockedEvidenceB !== null && blockedEvidenceB.blockers.includes(insertClientB.processID),
    blockedEvidenceB
      ? `state='${blockedEvidenceB.state}', wait=${blockedEvidenceB.wait_event_type}:${blockedEvidenceB.wait_event}, blockers=[${blockedEvidenceB.blockers}] (insert pid=${insertClientB.processID})`
      : 'NO_LOCK_EVIDENCE (UPDATE not blocked on insert B or deadline exceeded)');

  // Вставка коммитится → lock снимается → UPDATE разблокируется.
  await insertClientB.query('COMMIT');
  const updateResultB = await Promise.race([
    updatePromiseB,
    new Promise((resolve) => setTimeout(() => resolve({ done: false, err: new Error('UPDATE_TIMEOUT') }), SCENARIO_DEADLINE_MS)),
  ]);

  record('B2: after insert COMMIT, operator UPDATE paused=true completed',
    updateResultB.done,
    updateResultB.done
      ? 'UPDATE completed successfully'
      : `UPDATE failed: ${updateResultB.err?.message.split('\n')[0]} sqlstate=${updateResultB.err?.code}`,
  );

  // Оператор коммитит.
  if (updateResultB.done) {
    await opClientB.query('COMMIT');
  } else {
    await opClientB.query('ROLLBACK').catch(() => {});
  }
  await opClientB.end();
  await insertClientB.end();

  // Созданный job существует.
  const { rows } = await admin.query('select id, state from public.jobs where id = $1', [jobIdB]);
  record('B3: job created in scenario B exists after insert COMMIT',
    rows.length === 1 && rows[0].state === 'queued',
    rows.length === 1
      ? `job id=${rows[0].id}, state=${rows[0].state} (preserved for audit)`
      : `job not found (count=${rows.length})`);
}

// ── Итог: собственные соединения закрыты; данные НЕ очищаются ───────────────────
await admin.end();
finish();

function finish() {
  const failed = results.filter((r) => !r.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} scenarios passed`);
  console.log('NOTE: gate — миграция 029 (public.director_intake_gate + BEFORE INSERT triggers на public.jobs/approvals);');
  console.log('      RowShareLock строки gate держится до конца транзакции, поэтому операторский UPDATE дожидается идущих accept-транзакций;');
  console.log('      нет API-авторизации и отдельного переключателя; суперпользовательский bypass не проверяется;');
  console.log('      миграция НЕ применена к production; все тестовые записи сохранены.');
  if (failed.length > 0) {
    console.error(`FAILED_SCENARIOS: ${failed.map((f) => f.scenario).join('; ')}`);
    process.exitCode = 1;
  } else {
    console.log('EXIT_CODE=0');
  }
}