// smoke_drain_real_claim_probe.mjs — лабораторный интеграционный тест НАСТОЯЩЕГО
// PgAttemptRepository.claimNext (apps/api/src/pg-repository.ts) против test-only
// BEFORE INSERT trigger на РЕАЛЬНОЙ таблице public.attempts в одноразовой loopback *_test БД.
//
// Это НЕ production-реализация и НЕ production-механизм:
//   - gate + функция живут только в новой уникальной схеме этой тестовой БД;
//   - trigger создаётся на НАСТОЯЩУЮ public.attempts (никаких CREATE TABLE attempts,
//     никаких search_path override / подмены таблиц);
//   - НЕ проверяет настоящие HTTP API / старые версии API / producers / активные задачи;
//   - нет миграции/авторизации; данные и trigger СОХРАНЯЮТСЯ после прогона.
//
// Ограничения прогона (fail-fast, ничего не менять при повторе):
//   - только выделенная test PostgreSQL *_test на loopback (guard ./lib/test-database.mjs);
//     подключение ТОЛЬКО из QWEN_TEST_DATABASE_URL (координатор задаёт его сам),
//     сторонние контейнеры/docker inspect не используются;
//   - precondition ДО любых изменений: SELECT count(*) в public.jobs и public.attempts —
//     если ЛЮБОЙ счётчик не ноль, fail-fast; чужие записи не трогаются;
//   - precondition по trigger: если триггер с выбранным именем уже существует (в БД или на
//     public.attempts), fail-fast; никаких DROP / CREATE OR REPLACE / IF NOT EXISTS;
//   - каждая фикстура, схема и trigger СОЗДАЮТСЯ и СОХРАНЯЮТСЯ (без DROP/TRUNCATE/DELETE);
//     тестовая БД одноразовая — повторный запуск обязан fail-fast на precondition;
//   - statement_timeout на всех собственных клиентах; все собственные соединения закрыты.
//
// Запуск (координатором, без .env):
//   QWEN_TEST_DATABASE_URL=<loopback *_test> node --import tsx scripts/smoke_drain_real_claim_probe.mjs
import './lib/test-database.mjs'; // guard: только loopback *_test; DATABASE_URL не должен конфликтовать
import { randomUUID } from 'node:crypto';
import pg from 'pg';

// Реальный repository импортируется из production-кода (не копия claim, search_path не трогаем).
const { PgAttemptRepository } = await import('../apps/api/src/pg-repository.ts');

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
const admin = newClient('admin');
await admin.connect();
await admin.query(`SET statement_timeout = '${STATEMENT_TIMEOUT_MS}ms'`);

// ── Precondition 1: ПОЛНОЕ отсутствие записей в НАСТОЯЩИХ public.jobs/public.attempts ─
{
  const { rows } = await admin.query(
    'select (select count(*)::int from public.jobs) as jobs, (select count(*)::int from public.attempts) as attempts',
  );
  const { jobs, attempts } = rows[0];
  if (jobs !== 0 || attempts !== 0) {
    console.error(
      'FAIL_FAST: precondition нарушена — в test DB уже есть записи.\n' +
      `  public.jobs=${jobs}, public.attempts=${attempts}. Тестовая БД должна быть полностью пустой и одноразовой.\n` +
      '  Повторный запуск обязан fail-fast; чужие записи НЕ обновляются и НЕ удаляются.',
    );
    await admin.end();
    process.exit(1);
  }
}

// ── Precondition 2: отсутствие тестового триггера с выбранным именем (нигде в БД, ─
// ─ особенно на public.attempts). Если есть — fail-fast; никаких DROP/REPLACE. ──────
const SCHEMA = `drain_real_claim_probe_${randomUUID().replaceAll('-', '')}`;
const TRIGGER_NAME = 'trg_drain_gate_barrier';
{
  const { rows } = await admin.query(
    `select event_object_table, count(*)::int as n from information_schema.triggers
      where trigger_name = $1 group by event_object_table`,
    [TRIGGER_NAME],
  );
  if (rows.length > 0) {
    console.error(
      'FAIL_FAST: триггер с выбранным именем уже существует — тестовая БД не одноразовая.\n' +
      `  trigger='${TRIGGER_NAME}' найден на таблицах: ${rows.map((r) => `${r.event_object_table}(x${r.n})`).join(', ')}.\n` +
      '  Никаких DROP/CREATE OR REPLACE: повторный запуск обязан fail-fast.',
    );
    await admin.end();
    process.exit(1);
  }
}

// ── Новая уникальная схема: только gate + функция (никаких CREATE TABLE attempts) ──
const GATE_TABLE = `${SCHEMA}.gate`;
const FUNCTION_NAME = `${SCHEMA}.fn_drain_gate_barrier_check`;

await admin.query(`CREATE SCHEMA ${SCHEMA}`);
await admin.query(`
  CREATE TABLE ${GATE_TABLE} (
    id     text PRIMARY KEY,
    paused boolean NOT NULL DEFAULT false
  )`);

// Test-only BEFORE INSERT trigger-функция: один SELECT paused INTO variable FROM gate FOR SHARE;
// fail-closed при отсутствии строки ИЛИ paused != false. Живёт только в этой схеме test DB.
await admin.query(`
  CREATE FUNCTION ${FUNCTION_NAME}() RETURNS trigger
  LANGUAGE plpgsql AS $fn$
  DECLARE
    v_paused boolean;
  BEGIN
    SELECT paused INTO v_paused FROM ${GATE_TABLE} WHERE id = 'main' FOR SHARE;
    IF NOT FOUND OR v_paused IS DISTINCT FROM false THEN
      RAISE EXCEPTION 'DRAIN_BARRIER_ACTIVE: gate missing or paused, claim rejected (fail closed)'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END;
  $fn$`);

// Trigger — на НАСТОЯЩУЮ public.attempts (не CREATE TABLE attempts, не search_path override).
await admin.query(`
  CREATE TRIGGER ${TRIGGER_NAME}
  BEFORE INSERT ON public.attempts
  FOR EACH ROW EXECUTE FUNCTION ${FUNCTION_NAME}()`);

// gate-строка: существует, paused=false (claim разрешён до drain).
await admin.query(`INSERT INTO ${GATE_TABLE} (id, paused) VALUES ('main', false)`);

console.log(`SCHEMA_READY: ${SCHEMA} (gate + function), trigger '${TRIGGER_NAME}' на НАСТОЯЩЕЙ public.attempts — всё сохраняется после прогона`);

// ── Synthetic fixtures в НАСТОЯЩИХ public-таблицах (уникальные UUID) ─────────────
const [projectId, sceneId, shotId, jobId, nodeId] = Array.from({ length: 5 }, randomUUID);
await admin.query('insert into public.projects(id,name) values($1,$2)', [projectId, `drain-real-claim-${SCHEMA}`]);
await admin.query('insert into public.scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId, projectId, 'scene']);
await admin.query('insert into public.shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotId, sceneId, 'shot']);
// online node с ПУСТЫМИ capabilities (как в существующих smoke: '{}' → compatible для req '{}').
await admin.query("insert into public.nodes(id,instance_id,capabilities,status,heartbeat_at) values($1,$2,'{}','online',now())", [nodeId, `drain-node-${SCHEMA}`]);
// Один synthetic текстовый job: adapter llama.cpp (не comfyui → без comfy-inventory проверок), queued.
await admin.query(
  "insert into public.jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,required_capabilities,adapter_id,plan_json) values($1,$2,'queued','p',$3,$4,'{}'::jsonb,'llama.cpp','{}'::jsonb)",
  [jobId, shotId, randomUUID(), randomUUID()],
);

// ── Реальный repository на собственном пуле; search_path НЕ переопределяется ─────
const repoPool = new pg.Pool({
  connectionString: process.env.QWEN_TEST_DATABASE_URL,
  options: '-c application_name=drain-claim',
});
const repo = new PgAttemptRepository(repoPool);

// ── Сценарий 1: drain-транзакция UPDATE gate paused=true БЕЗ COMMIT; claimNext блокируется ─
{
  const clientB = await connectClient(newClient('drain-B')); // UPDATE без COMMIT
  await clientB.query('BEGIN');
  const updResult = await Promise.race([
    clientB.query(`UPDATE ${GATE_TABLE} SET paused = true WHERE id = 'main'`).then(() => ({ done: true }), (err) => ({ done: false, err })),
    new Promise((resolve) => setTimeout(() => resolve({ done: false, err: new Error('DRAIN_UPDATE_TIMEOUT') }), SCENARIO_DEADLINE_MS)),
  ]);
  if (!updResult.done) {
    record('1a: drain B UPDATE executed (precondition)', false, String(updResult.err));
    await clientB.query('ROLLBACK').catch(() => {});
    await clientB.end();
    await repoPool.end();
    await admin.end();
    finish();
    process.exit(1);
  } else {
    record('1a: drain B UPDATE paused=true executed, tx NOT committed', true,
      `UPDATE done; drain pid=${clientB.processID} still in transaction (no COMMIT yet)`);

    // Параллельно запускаем НАСТОЯЩИЙ repo.claimNext(nodeId) — вставка attempt пойдёт
    // через trigger на public.attempts и заблокируется на RowShareLock строки gate.
    const claimStart = Date.now();
    const claimPromise = repo.claimNext(nodeId).then(
      (res) => ({ done: true, res }),
      (err) => ({ done: false, err }),
    );

    // Доказательство блокировки через pg_stat_activity/pg_blocking_pids (не sleep):
    // claim-бэкенд заблокирован именно drain B в trigger.
    let waitedMs = 0;
    let blockedEvidence = null;
    try {
      await pollUntil(async () => {
        const { rows } = await admin.query(
          `SELECT pid, state, wait_event_type, wait_event, pg_blocking_pids(pid) AS blockers
           FROM pg_stat_activity WHERE application_name = 'drain-claim' AND pid <> pg_backend_pid()`,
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

    record('1b: real claimNext blocked on uncommitted drain B in trigger (pg evidence)',
      blockedEvidence !== null && blockedEvidence.blockers.includes(clientB.processID),
      blockedEvidence
        ? `waited=${waitedMs}ms, state='${blockedEvidence.state}', wait=${blockedEvidence.wait_event_type}:${blockedEvidence.wait_event}, blockers=[${blockedEvidence.blockers}] (drain pid=${clientB.processID})`
        : 'NO_LOCK_EVIDENCE (claim not blocked on drain B or deadline exceeded)');

    // COMMIT B → lock снимается → claim разблокируется и получает отказ DRAIN_BARRIER_ACTIVE.
    await clientB.query('COMMIT');
    const claimResult = await Promise.race([
      claimPromise,
      new Promise((resolve) => setTimeout(() => resolve({ done: false, err: new Error('CLAIM_TIMEOUT') }), SCENARIO_DEADLINE_MS)),
    ]);

    // Ожидается SQL-отказ DRAIN_BARRIER_ACTIVE и откат claim-транзакции: job по-прежнему queued, попыток нет.
    const jobState = (await admin.query('select state from public.jobs where id=$1', [jobId])).rows[0]?.state;
    const attemptCount = (await admin.query('select count(*)::int n from public.attempts where job_id=$1', [jobId])).rows[0].n;
    record('1c: after drain COMMIT claimNext rejected DRAIN_BARRIER_ACTIVE, rollback intact',
      !claimResult.done && /DRAIN_BARRIER_ACTIVE/.test(claimResult.err?.message ?? '') && jobState === 'queued' && attemptCount === 0,
      claimResult.done
        ? `UNEXPECTED SUCCESS: ${JSON.stringify(claimResult.res)}`
        : `error="${claimResult.err?.message.split('\n')[0]}" sqlstate=${claimResult.err?.code}, job.state=${jobState}, attempts_for_job=${attemptCount}, claim waited ${Date.now() - claimStart}ms total`);

    await clientB.end();
  }
}

// ── Сценарий 2: повторный claim пока paused тоже отклонён (без блокировки) ────────
{
  let rejected = null;
  try { await repo.claimNext(nodeId); } catch (err) { rejected = err; }
  const jobState = (await admin.query('select state from public.jobs where id=$1', [jobId])).rows[0]?.state;
  const attemptCount = (await admin.query('select count(*)::int n from public.attempts where job_id=$1', [jobId])).rows[0].n;
  record('2: repeat claim while paused rejected DRAIN_BARRIER_ACTIVE, no insert',
    rejected !== null && /DRAIN_BARRIER_ACTIVE/.test(rejected.message) && jobState === 'queued' && attemptCount === 0,
    rejected
      ? `error="${rejected.message.split('\n')[0]}" sqlstate=${rejected.code}, job.state=${jobState}, attempts_for_job=${attemptCount}`
      : 'NO_ERROR (unexpected — claim succeeded while paused)',
  );
}

// ── Сценарий 3: снять паузу в test gate → тот же настоящий claimNext succeeds ─────
{
  await admin.query(`UPDATE ${GATE_TABLE} SET paused = false WHERE id = 'main'`);
  let granted = null;
  let err = null;
  try { granted = await repo.claimNext(nodeId); } catch (e) { err = e; }
  const jobState = (await admin.query('select state from public.jobs where id=$1', [jobId])).rows[0]?.state;
  const attempts = (await admin.query('select id,state,node_id,fencing_token from public.attempts where job_id=$1', [jobId])).rows;
  record('3: after unpause real claimNext leases exactly one attempt in public.attempts, job leased',
    granted !== null && err === null && jobState === 'leased' && attempts.length === 1 && attempts[0].state === 'leased',
    granted
      ? `attempt id=${granted.id}, fencingToken=${granted.fencingToken}, job.state=${jobState}, public.attempts=[${attempts.map((a) => `${a.id.slice(0, 8)}:${a.state}`).join(', ')}]`
      : `claim failed: ${err?.message.split('\n')[0]}, job.state=${jobState}, attempts=${attempts.length}`,
  );
}

// ── Итог: собственные соединения закрыты; схемы/данные/trigger НЕ очищаются ─────
await repoPool.end();
await admin.end();
finish();

function finish() {
  const failed = results.filter((r) => !r.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} scenarios passed`);
  console.log(`NOTE: это test-only DB trigger на НАСТОЯЩЕЙ public.attempts (gate+функция в схеме ${SCHEMA} test DB); схема, данные и trigger сохранены.`);
  console.log('      НЕ production-механизм: не проверяет настоящие HTTP API/старые API и producers;');
  console.log('      НЕ останавливает активные задачи; нет миграции/авторизации.');
  if (failed.length > 0) {
    console.error(`FAILED_SCENARIOS: ${failed.map((f) => f.scenario).join('; ')}`);
    process.exitCode = 1;
  } else {
    console.log('EXIT_CODE=0');
  }
}