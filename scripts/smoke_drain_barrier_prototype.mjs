// smoke_drain_barrier_prototype.mjs — лабораторный прототип транзакционного барьера.
// НЕ production-реализация: synthetic-таблицы в выделенной схеме test DB, данные не удаляются.
// Каждый запуск создаёт НОВУЮ уникальную схему (drain_probe_<randomUUID без дефисов>):
//   никаких IF EXISTS/IF NOT EXISTS, DROP/TRUNCATE/DELETE, CREATE OR REPLACE, ON CONFLICT DO UPDATE;
//   прежние схемы и их записи в test DB остаются нетронутыми. Схема сохраняется после прогона.
// Запуск: QWEN_TEST_DATABASE_URL=<loopback *_test> node scripts/smoke_drain_barrier_prototype.mjs
import './lib/test-database.mjs'; // guard: только loopback *_test; DATABASE_URL должен совпадать
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const SCHEMA = `drain_probe_${randomUUID().replaceAll('-', '')}`;
const GATE_TABLE = `${SCHEMA}.gate`;
const ATTEMPTS_TABLE = `${SCHEMA}.synthetic_attempts`;
const TRIGGER_NAME = 'trg_gate_barrier'; // имена триггеров не schema-qualified; уникальность даёт новая схема
const FUNCTION_NAME = `${SCHEMA}.fn_gate_barrier_check`;

// Ограничение времени: statement_timeout на клиентах + общий дедлайн сценария.
const STATEMENT_TIMEOUT_MS = 5000;
const SCENARIO_DEADLINE_MS = 25000;
const POLL_INTERVAL_MS = 100;

function makeDeadline(ms) {
  const end = Date.now() + ms;
  return () => {
    if (Date.now() > end) throw new Error('SCENARIO_DEADLINE_EXCEEDED');
  };
}

async function pollUntil(check, label, dline) {
  const start = Date.now();
  while (true) {
    dline();
    if (await check()) return Date.now() - start;
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
}

const admin = new pg.Client({ connectionString: process.env.QWEN_TEST_DATABASE_URL });
await admin.connect();
await admin.query(`SET statement_timeout = '${STATEMENT_TIMEOUT_MS}ms'`);

// --- Новая уникальная схема и synthetic-данные (создаём, НЕ удаляем; без IF EXISTS) ---
await admin.query(`CREATE SCHEMA ${SCHEMA}`);
await admin.query(`
  CREATE TABLE ${GATE_TABLE} (
    id     text PRIMARY KEY,
    paused boolean NOT NULL DEFAULT false
  )`);
await admin.query(`
  CREATE TABLE ${ATTEMPTS_TABLE} (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    claimant   text NOT NULL,
    note       text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now()
  )`);

await admin.query(`
  CREATE FUNCTION ${FUNCTION_NAME}() RETURNS trigger
  LANGUAGE plpgsql AS $fn$
  DECLARE
    v_paused boolean;
  BEGIN
    -- Один SELECT ... INTO ... FOR SHARE на gate в той же транзакции: держит RowShareLock до COMMIT/ROLLBACK.
    -- Fail closed: строка gate отсутствует (NOT FOUND) или paused IS DISTINCT FROM false -> отказ.
    -- Прежняя дыра: PERFORM + отдельный SELECT давали NULL при отсутствии строки, IF(NULL)=false и INSERT проходил.
    SELECT paused INTO v_paused FROM ${GATE_TABLE} WHERE id = 'main' FOR SHARE;
    IF NOT FOUND OR v_paused IS DISTINCT FROM false THEN
      RAISE EXCEPTION 'DRAIN_BARRIER_ACTIVE: gate missing or paused, claim rejected (fail closed)'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END;
  $fn$`);

await admin.query(`
  CREATE TRIGGER ${TRIGGER_NAME}
  BEFORE INSERT ON ${ATTEMPTS_TABLE}
  FOR EACH ROW EXECUTE FUNCTION ${FUNCTION_NAME}()`);

console.log(`SCHEMA_READY: ${SCHEMA} (gate, synthetic_attempts, trigger ${TRIGGER_NAME}) — новая схема, сохранена после прогона`);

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

const dline = makeDeadline(SCENARIO_DEADLINE_MS);
const results = [];
function record(scenario, ok, detail) {
  results.push({ scenario, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${scenario}] ${detail}`);
}

// ============================================================
// Сценарий 0 (РЕГРЕССИЯ ДЫРЫ, до вставки gate-строки):
// прежняя функция делала PERFORM + IF (SELECT paused...) -> при отсутствии строки NULL и INSERT проходил.
// Исправленная функция fail closed: NOT FOUND -> отказ. Проверка выполняется ДО создания gate-строки;
// запись не удаляется и не маскируется — она остаётся в synthetic_attempts этой схемы.
// ============================================================
{
  const client0 = await connectClient(newClient('pre-gate-probe'));
  let rejected = null;
  try {
    await client0.query(
      `INSERT INTO ${ATTEMPTS_TABLE} (claimant, note) VALUES ('PRE_GATE_PROBE', 'no gate row yet: must be rejected fail-closed') RETURNING id`,
    );
  } catch (err) {
    rejected = err;
  }
  const countAfter = await admin.query(
    `SELECT count(*)::int AS n FROM ${ATTEMPTS_TABLE} WHERE claimant = 'PRE_GATE_PROBE'`,
  );
  record('0: pre-gate INSERT rejected fail-closed (hole regression), no insert',
    rejected !== null && /DRAIN_BARRIER_ACTIVE/.test(rejected.message) && countAfter.rows[0].n === 0,
    rejected
      ? `error="${rejected.message.split('\n')[0]}" sqlstate=${rejected.code}, rows_for_PRE_GATE_PROBE=${countAfter.rows[0].n}`
      : 'NO_ERROR (hole still present — unexpected)',
  );
  await client0.end();
}

// gate-строка: гарантированно существует в новой схеме, paused=false после регрессионной проверки.
await admin.query(`INSERT INTO ${GATE_TABLE} (id, paused) VALUES ('main', false)`);

// Доказательство блокировки через pg_stat_activity + pg_blocking_pids (не sleep).
async function waitEvidence(pid) {
  const { rows } = await admin.query(
    `SELECT pid, state, wait_event_type, wait_event, pg_blocking_pids(pid) AS blockers
     FROM pg_stat_activity WHERE pid = $1`,
    [pid],
  );
  return rows[0] ?? null;
}

// ============================================================
// Сценарий 1: claim A вставляет attempt и держит транзакцию;
// drain B начинает UPDATE и не может закончить, пока A не commit;
// после COMMIT A drain завершился.
// ============================================================
{
  const clientA = await connectClient(newClient('claim-A'));
  const clientB = await connectClient(newClient('drain-B'));

  await clientA.query('BEGIN');
  const insA = await clientA.query(
    `INSERT INTO ${ATTEMPTS_TABLE} (claimant, note) VALUES ('A', 'pre-drain attempt') RETURNING id`,
  );
  const attemptIdA = insA.rows[0].id;

  // A удерживает RowShareLock на строке gate в открытой транзакции (через триггер).
  const lockA = await admin.query(
    `SELECT mode FROM pg_locks WHERE pid = $1 AND relation = $2::regclass AND granted`,
    [clientA.processID, GATE_TABLE],
  );
  record('1a: A holds shared gate lock in open tx', lockA.rowCount > 0,
    `attempt id=${attemptIdA}, locks=[${lockA.rows.map((r) => r.mode).join(',')}]`);

  // Drain B в другом клиенте: UPDATE gate paused=true — блокируется строкой A.
  const drainStart = Date.now();
  const drainPromise = clientB
    .query(`UPDATE ${GATE_TABLE} SET paused = true WHERE id = 'main'`)
    .then(() => ({ done: true, at: Date.now() }), (err) => ({ done: false, err }));

  // Ждём появления lock-wait через pg_stat_activity/pg_blocking_pids (не произвольный sleep).
  const waitedMs = await pollUntil(
    async () => {
      const ev = await waitEvidence(clientB.processID);
      return ev?.wait_event_type === 'Lock' && (ev.blockers?.length ?? 0) > 0;
    },
    'drain blocked on gate row',
    dline,
  );

  const ev = await waitEvidence(clientB.processID);
  record('1b: drain B blocked while A tx open (pg_stat_activity evidence)',
    ev?.wait_event_type === 'Lock' && (ev.blockers?.length ?? 0) > 0 && ev.blockers.includes(clientA.processID),
    `waited=${waitedMs}ms, state=${ev?.state}, wait=${ev?.wait_event_type}:${ev?.wait_event}, blockers=[${ev?.blockers}] (A pid=${clientA.processID})`);

  // COMMIT A → RowShareLock снимается → drain B завершается.
  await clientA.query('COMMIT');
  const drainResult = await Promise.race([
    drainPromise,
    new Promise((resolve) => setTimeout(() => resolve({ done: false, err: new Error('DRAIN_TIMEOUT') }), SCENARIO_DEADLINE_MS)),
  ]);
  record('1c: drain B completed after A COMMIT',
    drainResult.done === true,
    drainResult.done
      ? `UPDATE finished ${Date.now() - drainStart}ms after start (was blocked ${waitedMs}ms)`
      : String(drainResult.err));

  await clientA.end();
  await clientB.end();
}

// ============================================================
// Сценарий 2: новый claim C после подтверждения drain отклонён, без вставки.
// ============================================================
{
  const clientC = await connectClient(newClient('claim-C'));
  let rejected = null;
  try {
    await clientC.query(
      `INSERT INTO ${ATTEMPTS_TABLE} (claimant, note) VALUES ('C', 'post-drain attempt') RETURNING id`,
    );
  } catch (err) {
    rejected = err;
  }
  const countAfter = await admin.query(
    `SELECT count(*)::int AS n FROM ${ATTEMPTS_TABLE} WHERE claimant = 'C'`,
  );
  record('2: post-drain claim C rejected, no insert',
    rejected !== null && /DRAIN_BARRIER_ACTIVE/.test(rejected.message) && countAfter.rows[0].n === 0,
    rejected ? `error="${rejected.message.split('\n')[0]}" sqlstate=${rejected.code}, rows_for_C=${countAfter.rows[0].n}` : 'NO_ERROR (unexpected)',
  );
  await clientC.end();
}

// ============================================================
// Сценарий 3: уже зафиксированная попытка до drain не удалена и не остановлена.
// ============================================================
{
  const check = await admin.query(
    `SELECT id, claimant, note FROM ${ATTEMPTS_TABLE} WHERE claimant = 'A'`,
  );
  record('3: pre-drain attempt A persisted and not stopped',
    check.rowCount === 1 && check.rows[0].claimant === 'A',
    `rows=${check.rowCount}, ids=[${check.rows.map((r) => r.id).join(',')}] — synthetic table has no stop/delete path; row survives drain`);
}

// ============================================================
// Сценарий 4: после явного снятия флага новый claim D проходит.
// ============================================================
{
  await admin.query(`UPDATE ${GATE_TABLE} SET paused = false WHERE id = 'main'`);
  const clientD = await connectClient(newClient('claim-D'));
  let insertedId = null;
  let err = null;
  try {
    const res = await clientD.query(
      `INSERT INTO ${ATTEMPTS_TABLE} (claimant, note) VALUES ('D', 'post-unpause attempt') RETURNING id`,
    );
    insertedId = res.rows[0].id;
  } catch (e) {
    err = e;
  }
  record('4: claim D succeeds after explicit unpause',
    insertedId !== null && err === null,
    insertedId ? `attempt id=${insertedId}` : String(err?.message));
  await clientD.end();
}

// ============================================================
// Сценарий 5 (НОВЫЙ): две независимые claim-транзакции одновременно держат
// SELECT ... FOR SHARE на gate (paused=false) и обе завершают INSERT, не дожидаясь
// COMMIT друг друга. Совместимость shared locks: RowShareLock не конфликтует сам с собой.
// Вторая INSERT-транзакция должна завершиться, пока первая ещё открыта; после COMMIT обеих
// строки сохраняются. Проверка совместимости lock-режима — НЕ утверждение о реальной нагрузке.
// ============================================================
{
  const clientE = await connectClient(newClient('claim-E')); // первая claim-транзакция
  const clientF = await connectClient(newClient('claim-F')); // вторая claim-транзакция

  // E: BEGIN + INSERT (триггер берёт FOR SHARE на gate) — транзакция остаётся открытой.
  await clientE.query('BEGIN');
  const insE = await clientE.query(
    `INSERT INTO ${ATTEMPTS_TABLE} (claimant, note) VALUES ('E', 'concurrent shared-lock probe 1') RETURNING id`,
  );
  const attemptIdE = insE.rows[0].id;

  // Доказательство: E держит granted RowShareLock на gate в открытой транзакции.
  const lockE = await admin.query(
    `SELECT mode, granted FROM pg_locks WHERE pid = $1 AND relation = $2::regclass`,
    [clientE.processID, GATE_TABLE],
  );
  record('5a: E holds shared gate lock in open tx (precondition for F)',
    lockE.rowCount > 0 && lockE.rows.every((r) => r.granted),
    `attempt id=${attemptIdE}, locks=[${lockE.rows.map((r) => r.mode + (r.granted ? '/granted' : '/waiting')).join(',')}]`);

  // F: BEGIN + INSERT в отдельной сессии. Если бы shared lock блокировал сам себя,
  // этот запрос завис бы до COMMIT E — здесь он должен завершиться сразу.
  const fStart = Date.now();
  let insF = null;
  let errF = null;
  try {
    const res = await clientF.query(
      `INSERT INTO ${ATTEMPTS_TABLE} (claimant, note) VALUES ('F', 'concurrent shared-lock probe 2') RETURNING id`,
    );
    insF = res.rows[0];
  } catch (e) {
    errF = e;
  }
  const fDoneMs = Date.now() - fStart;

  // Ключевая проверка: F завершилась, пока транзакция E ЕЩЁ открыта (не дождалась её COMMIT).
  const eStillOpen = await admin.query(
    `SELECT state FROM pg_stat_activity WHERE pid = $1`,
    [clientE.processID],
  );
  record('5b: F INSERT completed while E tx still open (shared locks compatible)',
    insF !== null && errF === null && eStillOpen.rows[0]?.state === 'idle in transaction',
    insF
      ? `F attempt id=${insF.id} finished in ${fDoneMs}ms; E state='${eStillOpen.rows[0]?.state}' (pid=${clientE.processID}, tx NOT committed yet)`
      : `F failed: ${errF?.message.split('\n')[0]}; E state='${eStillOpen.rows[0]?.state}'`);

  // COMMIT обеих транзакций; строки должны сохраниться.
  await clientE.query('COMMIT');
  await clientF.query('COMMIT');

  const persisted = await admin.query(
    `SELECT id, claimant FROM ${ATTEMPTS_TABLE} WHERE claimant IN ('E', 'F') ORDER BY claimant`,
  );
  const idsOk = persisted.rows.some((r) => String(r.id) === String(attemptIdE)) &&
                persisted.rows.some((r) => String(r.id) === String(insF?.id));
  record('5c: both E and F rows persisted after COMMITs',
    persisted.rowCount === 2 && idsOk,
    `rows=${persisted.rowCount}, [${persisted.rows.map((r) => `${r.claimant}#${r.id}`).join(', ')}] — expected E#${attemptIdE}, F#${insF?.id}`);

  await clientE.end();
  await clientF.end();
}

// ============================================================
// Сценарий 6 (НОВЫЙ): drain-транзакция уже выполнила UPDATE gate paused=true, но ещё НЕ COMMIT.
// Другая claim-транзакция начинает INSERT и блокируется на gate — доказательство через
// pg_stat_activity/pg_blocking_pids (не sleep). После COMMIT drain claim отклонён с
// DRAIN_BARRIER_ACTIVE и нулём вставленных её строк. Случай: запрос пришёл до подтверждения
// паузы, но lock пытается получить уже после drain-UPDATE.
// ============================================================
{
  const clientDrain = await connectClient(newClient('drain-E2')); // UPDATE без COMMIT
  const clientClaim = await connectClient(newClient('claim-G'));   // INSERT с блокировкой

  // Drain: BEGIN + UPDATE paused=true — транзакция остаётся открытой (lock удерживается).
  await clientDrain.query('BEGIN');
  const drainUpdatePromise = clientDrain
    .query(`UPDATE ${GATE_TABLE} SET paused = true WHERE id = 'main'`)
    .then(() => ({ done: true }), (err) => ({ done: false, err }));

  // Дождаться завершения UPDATE (но НЕ COMMIT) — строка уже помечена внутри транзакции.
  const updResult = await Promise.race([
    drainUpdatePromise,
    new Promise((resolve) => setTimeout(() => resolve({ done: false, err: new Error('DRAIN_UPDATE_TIMEOUT') }), SCENARIO_DEADLINE_MS)),
  ]);
  if (!updResult.done) {
    record('6a: drain UPDATE executed (precondition)', false, String(updResult.err));
    await clientDrain.query('ROLLBACK').catch(() => {});
    await clientDrain.end();
    await clientClaim.end();
  } else {
    record('6a: drain UPDATE paused=true executed, tx NOT committed',
      true, `UPDATE done; drain pid=${clientDrain.processID} still in transaction (no COMMIT yet)`);

    // Claim G: BEGIN + INSERT — должен заблокироваться на gate (drain держит RowExclusiveLock).
    await clientClaim.query('BEGIN');
    const claimStart = Date.now();
    const claimPromise = clientClaim
      .query(
        `INSERT INTO ${ATTEMPTS_TABLE} (claimant, note) VALUES ('G', 'blocked-by-uncommitted-drain') RETURNING id`,
      )
      .then((res) => ({ done: true, row: res.rows[0] }), (err) => ({ done: false, err }));

    // Дождаться lock-wait через pg_stat_activity/pg_blocking_pids (bounded poll, не sleep).
    let waitedMs = 0;
    let blockedEvidence = null;
    try {
      waitedMs = await pollUntil(
        async () => {
          const ev = await waitEvidence(clientClaim.processID);
          if (ev?.wait_event_type === 'Lock' && (ev.blockers?.length ?? 0) > 0) {
            blockedEvidence = ev;
            return true;
          }
          return false;
        },
        'claim G blocked on gate',
        dline,
      );
    } catch (e) {
      // deadline exceeded — зафиксируем как FAIL ниже
    }

    record('6b: claim G INSERT blocked on uncommitted drain UPDATE (pg evidence)',
      blockedEvidence !== null && blockedEvidence.blockers.includes(clientDrain.processID),
      blockedEvidence
        ? `waited=${waitedMs}ms, state='${blockedEvidence.state}', wait=${blockedEvidence.wait_event_type}:${blockedEvidence.wait_event}, blockers=[${blockedEvidence.blockers}] (drain pid=${clientDrain.processID})`
        : 'NO_LOCK_EVIDENCE (unexpected — claim not blocked or deadline exceeded)');

    // COMMIT drain → lock снимается → claim G разблокируется и получает отказ (paused=true).
    await clientDrain.query('COMMIT');
    const claimResult = await Promise.race([
      claimPromise,
      new Promise((resolve) => setTimeout(() => resolve({ done: false, err: new Error('CLAIM_TIMEOUT') }), SCENARIO_DEADLINE_MS)),
    ]);

    // Проверка: claim отклонён с DRAIN_BARRIER_ACTIVE, ноль вставленных строк.
    const countG = await admin.query(
      `SELECT count(*)::int AS n FROM ${ATTEMPTS_TABLE} WHERE claimant = 'G'`,
    );
    record('6c: after drain COMMIT claim G rejected DRAIN_BARRIER_ACTIVE, zero rows',
      !claimResult.done && /DRAIN_BARRIER_ACTIVE/.test(claimResult.err?.message ?? '') && countG.rows[0].n === 0,
      claimResult.done
        ? `UNEXPECTED SUCCESS: attempt id=${claimResult.row?.id}, rows_for_G=${countG.rows[0].n}`
        : `error="${claimResult.err?.message.split('\n')[0]}" sqlstate=${claimResult.err?.code}, rows_for_G=${countG.rows[0].n}, claim waited ${Date.now() - claimStart}ms total`);

    await clientDrain.end();
    await clientClaim.end();
  }
}

// --- Итог ---
await admin.end();
const failed = results.filter((r) => !r.ok);
console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} scenarios passed`);
console.log(`NOTE: это только synthetic-прототип на synthetic-таблицах в новой схеме ${SCHEMA} test DB; схема сохранена.`);
console.log('      НЕ интеграция в реальный API: не проверяет реальные producers/claim-путь.');
console.log('      Он НЕ защищает от прямого отключения trigger, старых транзакций до barrier,');
console.log('      обходных write-путей мимо этой таблицы; не останавливает активные задачи.');
console.log('      НЕ является production-барьером.');
if (failed.length > 0) {
  console.error(`FAILED_SCENARIOS: ${failed.map((f) => f.scenario).join('; ')}`);
  process.exitCode = 1;
} else {
  console.log('EXIT_CODE=0');
}