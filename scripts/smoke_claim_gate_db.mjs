// smoke_claim_gate_db.mjs — интеграционный тест миграции 027_claim_gate.sql
// (глобальная ПАУЗА ВЫДАЧИ attempt) против НАСТОЯЩЕГО PgAttemptRepository.claimNext
// в одноразовой loopback *_test БД.
//
// НЕ production-прогон и НЕ проверка production:
//   - гейт создаётся ТОЛЬКО миграцией 027 (файл применяется к test DB координатором);
//     тест сам ничего не создаёт/не меняет в public.attempts и director_claim_gate;
//   - реальный repository импортируется из production-кода, без shadow tables
//     и без search_path override;
//   - НЕ проверяет HTTP API / авторизацию / producers / активные задачи:
//     gate не блокирует insert jobs и не останавливает уже выданные попытки;
//   - суперпользовательский bypass (DISABLE TRIGGER, NOCOUNTVERIFY) не проверяется;
//   - все созданные записи СОХРАНЯЮТСЯ после прогона (никаких DELETE/TRUNCATE/DROP).
//
// Preconditions (fail-fast до любых фикстур):
//   - только выделенная test PostgreSQL *_test на loopback (guard ./lib/test-database.mjs);
//     подключение ТОЛЬКО из QWEN_TEST_DATABASE_URL; docker inspect не используется;
//   - public.jobs и public.attempts обязаны быть пустыми;
//   - миграция 027 должна быть применена (schema_migrations + таблица director_claim_gate
//     с singleton-строкой id=1 paused=false); повторный запуск на непустой БД fail-fast.
//
// Запуск (координатором, без .env):
//   QWEN_TEST_DATABASE_URL=<loopback *_test> node --import tsx scripts/smoke_claim_gate_db.mjs
import './lib/test-database.mjs'; // guard: только loopback *_test; DATABASE_URL не должен конфликтовать
import { randomUUID } from 'node:crypto';
import pg from 'pg';

// Реальный repository из production-кода (не копия claim, search_path не трогаем).
const { PgAttemptRepository } = await import('../apps/api/src/pg-repository.ts');

const STATEMENT_TIMEOUT_MS = 5000;
const SCENARIO_DEADLINE_MS = 30000;
const POLL_INTERVAL_MS = 100;
const MIGRATION_VERSION = '027_claim_gate.sql';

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
  const c = new pg.Client({ connectionString: process.env.QWEN_TEST_DATABASE_URL });
  c.label = label;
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
const admin = newClient('claim-gate-admin');
await admin.connect();
await admin.query(`SET statement_timeout = '${STATEMENT_TIMEOUT_MS}ms'`);

// ── Precondition 1: public.jobs и public.attempts пусты (до любых фикстур) ──────
{
  const { rows } = await admin.query(
    'select (select count(*)::int from public.jobs) as jobs, (select count(*)::int from public.attempts) as attempts',
  );
  const { jobs, attempts } = rows[0];
  if (jobs !== 0 || attempts !== 0) {
    console.error(
      'FAIL_FAST: precondition нарушена — в test DB уже есть записи.\n' +
      `  public.jobs=${jobs}, public.attempts=${attempts}. Тестовая БД должна быть пустой и одноразовой.\n` +
      '  Повторный запуск обязан fail-fast; чужие записи НЕ обновляются и НЕ удаляются.',
    );
    await admin.end();
    process.exit(1);
  }
}

// ── Precondition 2: миграция 027 применена (schema_migrations + gate singleton) ─
{
  const applied = await admin.query('select 1 from schema_migrations where version=$1', [MIGRATION_VERSION]);
  if (!applied.rowCount) {
    console.error(
      `FAIL_FAST: миграция ${MIGRATION_VERSION} не применена к test DB.\n` +
      '  Координатор должен применить миграции до запуска этого скрипта.',
    );
    await admin.end();
    process.exit(1);
  }
  const gate = await admin.query('select id, paused from public.director_claim_gate order by id');
  if (gate.rowCount !== 1 || gate.rows[0].id !== 1 || gate.rows[0].paused !== false) {
    console.error(
      'FAIL_FAST: director_claim_gate не в ожидаемом singleton-состоянии.\n' +
      `  rows=${JSON.stringify(gate.rows)} (ожидается ровно одна строка id=1 paused=false).`,
    );
    await admin.end();
    process.exit(1);
  }
}

console.log(`PRECONDITIONS_OK: public.jobs/attempts пусты, миграция ${MIGRATION_VERSION} применена, gate singleton paused=false`);

// ── Synthetic fixtures в НАСТОЯЩИХ public-таблицах (уникальные UUID) ───────────
// Два РАЗНЫХ synthetic job и ДВЕ РАЗНЫЕ online node (одна scene/shot, разные
// idempotency keys). claimNext выбирает только queued jobs; повторный захват через
// repo.fail запрещён — job2 создаётся отдельной строкой после первого claim.
const [projectId, sceneId, shotId] = Array.from({ length: 3 }, randomUUID);
const [job1Id, job2Id, node1Id, node2Id] = Array.from({ length: 4 }, randomUUID);
await admin.query('insert into public.projects(id,name) values($1,$2)', [projectId, 'claim-gate-smoke']);
await admin.query('insert into public.scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId, projectId, 'scene']);
await admin.query('insert into public.shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotId, sceneId, 'shot']);
// online node с пустыми capabilities ('{}' → compatible для req '{}', как в существующих smoke).
await admin.query("insert into public.nodes(id,instance_id,capabilities,status,heartbeat_at) values($1,$2,'{}','online',now())", [node1Id, 'claim-gate-node-1']);
// Один synthetic текстовый job: adapter llama.cpp (не comfyui → без comfy-inventory проверок), queued.
await admin.query(
  "insert into public.jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,required_capabilities,adapter_id,plan_json) values($1,$2,'queued','p',$3,$4,'{}'::jsonb,'llama.cpp','{}'::jsonb)",
  [job1Id, shotId, randomUUID(), randomUUID()],
);

// ── Реальный repository на собственном пуле; search_path НЕ переопределяется ───
const repoPool = new pg.Pool({
  connectionString: process.env.QWEN_TEST_DATABASE_URL,
  options: '-c application_name=claim-gate-claim',
});
const repo = new PgAttemptRepository(repoPool);

// ── Сценарий 1: paused=false по умолчанию — claim разрешён (job1/node1) ────────
{
  let granted = null;
  let err = null;
  try { granted = await repo.claimNext(node1Id); } catch (e) { err = e; }
  const jobState = (await admin.query('select state from public.jobs where id=$1', [job1Id])).rows[0]?.state;
  const attempts = (await admin.query('select id,state,node_id,fencing_token from public.attempts where job_id=$1', [job1Id])).rows;
  record('1: default paused=false — real claimNext(node1) leases exactly one attempt, job1 leased',
    granted !== null && err === null && jobState === 'leased' && attempts.length === 1 && attempts[0].state === 'leased' && attempts[0].node_id === node1Id,
    granted
      ? `attempt id=${granted.id}, fencingToken=${granted.fencingToken}, job1.state=${jobState}, public.attempts(job1)=[${attempts.map((a) => `${a.id.slice(0, 8)}:${a.state}`).join(', ')}]`
      : `claim failed: ${err?.message.split('\n')[0]}, job1.state=${jobState}, attempts=${attempts.length}`,
  );
}

// ── Сценарий 2: uncommitted UPDATE paused=true блокирует параллельный claim; ──
//    после COMMIT новые insert attempts отвергаются QD001 CLAIM_GATE_PAUSED. ────
//    Job2 создаётся НОВЫМ synthetic job (queued) и НЕ занят другим worker'ом:
//    node2 свободна, attempt по job2 отсутствует — claimNext доходит до trigger.
{
  // Job2 — отдельная строка queued с уникальным idempotency key; job1 остаётся leased.
  await admin.query(
    "insert into public.jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,required_capabilities,adapter_id,plan_json) values($1,$2,'queued','p',$3,$4,'{}'::jsonb,'llama.cpp','{}'::jsonb)",
    [job2Id, shotId, randomUUID(), randomUUID()],
  );
  await admin.query("insert into public.nodes(id,instance_id,capabilities,status,heartbeat_at) values($1,$2,'{}','online',now())", [node2Id, 'claim-gate-node-2']);

  const clientB = newClient('pause-B'); // короткая транзакция переключения gate
  await connectClient(clientB);
  await clientB.query('BEGIN');
  const updResult = await Promise.race([
    clientB.query('UPDATE public.director_claim_gate SET paused = true WHERE id = 1').then(() => ({ done: true }), (err) => ({ done: false, err })),
    new Promise((resolve) => setTimeout(() => resolve({ done: false, err: new Error('PAUSE_UPDATE_TIMEOUT') }), SCENARIO_DEADLINE_MS)),
  ]);
  if (!updResult.done) {
    record('2a: pause UPDATE executed (precondition)', false, String(updResult.err));
    await clientB.query('ROLLBACK').catch(() => {});
    await clientB.end();
    await repoPool.end();
    await admin.end();
    finish();
    process.exit(1);
  }
  record('2a: pause UPDATE paused=true executed, tx NOT committed', true,
    `UPDATE done; pause pid=${clientB.processID} still in transaction (no COMMIT yet)`);

  // Параллельно запускаем НАСТОЯЩИЙ repo.claimNext(node2Id): insert attempt по job2
  // пойдёт через BEFORE INSERT trigger миграции 027 и заблокируется на RowShareLock
  // строки gate. Job2 queued, node2 свободна — claim доходит именно до вставки attempts.
  const claimStart = Date.now();
  const claimPromise = repo.claimNext(node2Id).then(
    (res) => ({ done: true, res }),
    (err) => ({ done: false, err }),
  );

  // Доказательство блокировки через pg_stat_activity/pg_blocking_pids (не sleep):
  // claim-бэкенд заблокирован именно pause B в trigger.
  let waitedMs = 0;
  let blockedEvidence = null;
  try {
    await pollUntil(async () => {
      const { rows } = await admin.query(
        `SELECT pid, state, wait_event_type, wait_event, pg_blocking_pids(pid) AS blockers
         FROM pg_stat_activity WHERE application_name = 'claim-gate-claim' AND pid <> pg_backend_pid()`,
      );
      for (const ev of rows) {
        if (ev.wait_event_type === 'Lock' && (ev.blockers?.length ?? 0) > 0 && ev.blockers.includes(clientB.processID)) {
          blockedEvidence = ev;
          return true;
        }
      }
      return false;
    }, makeDeadline(SCENARIO_DEADLINE_MS));
    waitedMs = Date.now() - claimStart;
  } catch (e) { /* deadline — зафиксируем как FAIL ниже */ }

  record('2b: real claimNext(node2) blocked on uncommitted pause UPDATE in trigger (pg evidence)',
    blockedEvidence !== null && blockedEvidence.blockers.includes(clientB.processID),
    blockedEvidence
      ? `waited=${waitedMs}ms, state='${blockedEvidence.state}', wait=${blockedEvidence.wait_event_type}:${blockedEvidence.wait_event}, blockers=[${blockedEvidence.blockers}] (pause pid=${clientB.processID})`
      : 'NO_LOCK_EVIDENCE (claim not blocked on pause B or deadline exceeded)');

  // COMMIT pause → lock снимается → claim разблокируется и получает отказ QD001.
  await clientB.query('COMMIT');
  const claimResult = await Promise.race([
    claimPromise,
    new Promise((resolve) => setTimeout(() => resolve({ done: false, err: new Error('CLAIM_TIMEOUT') }), SCENARIO_DEADLINE_MS)),
  ]);

  // Ожидается SQLSTATE QD001 CLAIM_GATE_PAUSED и откат claim-транзакции: job2 остаётся
  // queued (update jobs set state='leased' не выполнен), attempts по job2 = 0.
  const job2State = (await admin.query('select state from public.jobs where id=$1', [job2Id])).rows[0]?.state;
  const job2Attempts = (await admin.query('select count(*)::int n from public.attempts where job_id=$1', [job2Id])).rows[0].n;
  record('2c: after pause COMMIT claimNext(node2) rejected SQLSTATE QD001 CLAIM_GATE_PAUSED, rollback intact',
    !claimResult.done && claimResult.err?.code === 'QD001' && /CLAIM_GATE_PAUSED/.test(claimResult.err?.message ?? '') && job2State === 'queued' && job2Attempts === 0,
    claimResult.done
      ? `UNEXPECTED SUCCESS: ${JSON.stringify(claimResult.res)}`
      : `error="${claimResult.err?.message.split('\n')[0]}" sqlstate=${claimResult.err?.code}, job2.state=${job2State} (queued), attempts_for_job2=${job2Attempts} (no insert), claim waited ${Date.now() - claimStart}ms total`,
  );

  await clientB.end();
}

// ── Сценарий 3: повторный claim пока paused тоже отклонён QD001 ────────────────
{
  let rejected = null;
  try { await repo.claimNext(node2Id); } catch (err) { rejected = err; }
  const job2State = (await admin.query('select state from public.jobs where id=$1', [job2Id])).rows[0]?.state;
  const job2Attempts = (await admin.query('select count(*)::int n from public.attempts where job_id=$1', [job2Id])).rows[0].n;
  record('3: repeat claim while paused rejected QD001 CLAIM_GATE_PAUSED, no new insert',
    rejected !== null && rejected.code === 'QD001' && /CLAIM_GATE_PAUSED/.test(rejected.message) && job2State === 'queued' && job2Attempts === 0,
    rejected
      ? `error="${rejected.message.split('\n')[0]}" sqlstate=${rejected.code}, job2.state=${job2State} (queued), attempts_for_job2=${job2Attempts}`
      : 'NO_ERROR (unexpected — claim succeeded while paused)',
  );
}

// ── Сценарий 4: direct INSERT в public.attempts при pause тоже QD001 ───────────
//    (старый write path; данные сценариев 1–3 не удаляются). ────────────────────
{
  const attemptId = randomUUID();
  let rejected = null;
  try {
    await admin.query(
      `insert into public.attempts(id,job_id,node_id,fencing_token,attempt_key,state,lease_expires_at)
       values($1,$2,$3,99,$4,'leased',now() + interval '60 seconds')`,
      [attemptId, job2Id, node2Id, `${job2Id}:${attemptId}`],
    );
  } catch (err) { rejected = err; }
  const job2Attempts = (await admin.query('select count(*)::int n from public.attempts where job_id=$1', [job2Id])).rows[0].n;
  record('4: direct INSERT attempts while paused rejected QD001 CLAIM_GATE_PAUSED, no row created',
    rejected !== null && rejected.code === 'QD001' && /CLAIM_GATE_PAUSED/.test(rejected.message) && job2Attempts === 0,
    rejected
      ? `error="${rejected.message.split('\n')[0]}" sqlstate=${rejected.code}, attempts_for_job2=${job2Attempts} (created rows preserved)`
      : 'NO_ERROR (unexpected — direct insert succeeded while paused)',
  );
}

// ── Сценарий 5: unpause в короткой транзакции → тот же claimNext(node2) создаёт ──
//    одну leased attempt по job2, job2 снова leased. Attempt job1 не меняется. ───
{
  const clientC = newClient('unpause-C');
  await connectClient(clientC);
  await clientC.query('BEGIN');
  await clientC.query('UPDATE public.director_claim_gate SET paused = false WHERE id = 1');
  await clientC.query('COMMIT');
  await clientC.end();

  let granted = null;
  let err = null;
  try { granted = await repo.claimNext(node2Id); } catch (e) { err = e; }
  const job2State = (await admin.query('select state from public.jobs where id=$1', [job2Id])).rows[0]?.state;
  const job1State = (await admin.query('select state from public.jobs where id=$1', [job1Id])).rows[0]?.state;
  const attempts2 = (await admin.query('select id,state,node_id,fencing_token from public.attempts where job_id=$1 order by created_at', [job2Id])).rows;
  record('5: after unpause real claimNext(node2) leases exactly one NEW attempt for job2, job2 leased; job1 untouched',
    granted !== null && err === null && job2State === 'leased' && attempts2.length === 1 &&
      attempts2[0].state === 'leased' && attempts2[0].node_id === node2Id && attempts2[0].id === granted.id && job1State === 'leased',
    granted
      ? `new attempt id=${granted.id}, fencingToken=${granted.fencingToken}, job2.state=${job2State}, public.attempts(job2)=[${attempts2.map((a) => `${a.id.slice(0, 8)}:${a.state}`).join(', ')}], job1.state=${job1State} (unchanged)`
      : `claim failed: ${err?.message.split('\n')[0]}, job2.state=${job2State}, attempts_for_job2=${attempts2.length}`,
  );
}

// ── Сценарий 6: fail-closed при отсутствии gate строки — в ОТДЕЛЬНОЙ уникальной ─
//    синтетической схеме/таблицах; singleton gate в public НЕ меняется. ──────────
{
  const schema = `claim_gate_failclosed_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.query(`
    CREATE TABLE ${schema}.gate (
      id integer primary key default 1 check (id = 1),
      paused boolean not null default false
    )`);
  // Таблица-псевдоним attempts в схеме теста: структурно повторяет public.attempts,
  // но это НЕ public.attempts и НЕ shadow table для repository.
  await admin.query(`
    CREATE TABLE ${schema}.attempts (
      id uuid primary key,
      job_id uuid not null,
      node_id uuid,
      fencing_token bigint not null,
      attempt_key text not null unique,
      state text not null,
      lease_expires_at timestamptz
    )`);
  await admin.query(`
    CREATE FUNCTION ${schema}.claim_gate_check() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    DECLARE
      v_paused boolean;
    BEGIN
      SELECT paused INTO v_paused FROM ${schema}.gate WHERE id = 1 FOR SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'CLAIM_GATE_MISSING: claim gate row is missing; new attempt inserts are rejected (fail closed)'
          USING ERRCODE = 'QD002';
      END IF;
      IF v_paused IS DISTINCT FROM false THEN
        RAISE EXCEPTION 'CLAIM_GATE_PAUSED: claim gate row is paused; new attempt inserts are rejected (fail closed)'
          USING ERRCODE = 'QD001';
      END IF;
      RETURN NEW;
    END;
    $fn$`);
  await admin.query(`
    CREATE TRIGGER attempts_claim_gate_before_insert
    BEFORE INSERT ON ${schema}.attempts
    FOR EACH ROW EXECUTE FUNCTION ${schema}.claim_gate_check()`);

  // Case A: строка gate ОТСУТСТВУЕТ (fail-closed на missing row).
  const missingId = randomUUID();
  let missingRejected = null;
  try {
    await admin.query(`insert into ${schema}.attempts(id,job_id,node_id,fencing_token,attempt_key,state,lease_expires_at) values($1,$2,$3,1,$4,'leased',now())`, [missingId, job2Id, node2Id, `${job2Id}:${missingId}`]);
  } catch (err) { missingRejected = err; }

  // Case B: строка есть, paused=true.
  await admin.query(`INSERT INTO ${schema}.gate(id,paused) VALUES (1,true)`);
  const pausedId = randomUUID();
  let pausedRejected = null;
  try {
    await admin.query(`insert into ${schema}.attempts(id,job_id,node_id,fencing_token,attempt_key,state,lease_expires_at) values($1,$2,$3,1,$4,'leased',now())`, [pausedId, job2Id, node2Id, `${job2Id}:${pausedId}`]);
  } catch (err) { pausedRejected = err; }

  const publicGate = (await admin.query('select id,paused from public.director_claim_gate where id=1')).rows[0];
  const syntheticRows = (await admin.query(`select count(*)::int n from ${schema}.attempts`)).rows[0].n;
  record('6: fail-closed in separate synthetic schema — missing row QD002 CLAIM_GATE_MISSING, paused=true QD001 CLAIM_GATE_PAUSED; public gate untouched',
    missingRejected?.code === 'QD002' && /CLAIM_GATE_MISSING/.test(missingRejected?.message ?? '') &&
    pausedRejected?.code === 'QD001' && /CLAIM_GATE_PAUSED/.test(pausedRejected?.message ?? '') &&
    publicGate?.paused === false && syntheticRows === 0,
    `missing-row sqlstate=${missingRejected?.code}, paused-row sqlstate=${pausedRejected?.code}, public gate paused=${publicGate?.paused} (unchanged), synthetic attempts rows=${syntheticRows} (schema ${schema} preserved)`);
}

// ── Итог: собственные соединения закрыты; данные и gate НЕ очищаются ─────────
await repoPool.end();
await admin.end();
finish();

function finish() {
  const failed = results.filter((r) => !r.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} scenarios passed`);
  console.log('NOTE: gate — миграция 027 (public.director_claim_gate + BEFORE INSERT trigger на public.attempts);');
  console.log('      НЕ блокирует producers (insert jobs) и НЕ останавливает активные задачи/старые API;');
  console.log('      нет API-авторизации и отдельного переключателя; суперпользовательский bypass не проверяется;');
  console.log('      миграция НЕ применена к production; все тестовые записи сохранены.');
  if (failed.length > 0) {
    console.error(`FAILED_SCENARIOS: ${failed.map((f) => f.scenario).join('; ')}`);
    process.exitCode = 1;
  } else {
    console.log('EXIT_CODE=0');
  }
}