// smoke_gate_role_separation.mjs — регрессия разделения ролей gate после миграции
// 031_gate_security_definer.sql (SECURITY DEFINER + 'search_path=pg_catalog, pg_temp'
// + закрытый прямой вызов) и настройки ролей (NOLOGIN-владелец gate-объектов;
// имя — QWEN_GATE_OWNER_ROLE, default director_gate_owner).
//
// Проверяет на изолированной *_test БД (три логина: runtime/operator/admin):
//   1. аттестация (assertTriggerShape, assertRoleSeparation, assertRuntimeCannotBypass,
//      assertOperatorPrivileges) проходит;
//   2. runtime создаёт job/approval и забирает claim через НАСТОЯЩИЙ
//      PgAttemptRepository (до миграции 031 вставка получала 42501 на gate-таблице);
//   3. operator переключает оба гейта через полный контракт с аттестацией
//      (withCheckedGate), пауза блокирует claim/приём, повтор по requestId идемпотентен;
//   4. runtime НЕ может напрямую менять gate-таблицы, журналы, schema_migrations,
//      создавать объекты в public, SET ROLE оператора или вызывать gate-функции;
//   5. operator не может изменять строки журналов, jobs и столбцы gate кроме paused;
//   6. таймауты: незакоммиченное переключение gate блокирует claim/вставку,
//      statement_timeout прерывает ожидание (57014 QUERY_CANCELED), после
//      COMMIT — QD001/QD003; блокировка подтверждается pg_blocking_pids.
//
// Preconditions (fail-fast до любых фикстур): миграции применены (включая 031),
// jobs/attempts пусты, гейты singleton paused=false, журналы пусты.
// Тестовые записи НЕ удаляются (конвенция репозитория): гейты восстанавливаются
// в paused=false, журналы сохраняют события.
//
// Требуется настроенная fixture (scripts/gate-roles-setup.mjs): NOLOGIN-владелец
// gate-объектов (QWEN_GATE_OWNER_ROLE) с transferred владением, роли runtime/operator
// и гранты по матрице аттестации; миграции, включая 031.
//
// Запуск:
//   QWEN_TEST_DATABASE_URL=<runtime> QWEN_TEST_ADMIN_DATABASE_URL=<admin> \
//   QWEN_GATE_OPERATOR_DATABASE_URL=<operator> \
//   node --import tsx scripts/smoke_gate_role_separation.mjs

import './lib/test-database.mjs'; // guard: только loopback *_test
import { requireGateTestRoles } from './lib/gate-test-roles.mjs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { PgAttemptRepository } from '../apps/api/src/pg-repository.ts';
import { assertTriggerShape } from '../apps/api/src/gate-security-objects.ts';
import { assertOperatorPrivileges } from '../apps/api/src/gate-security-objects.ts';
import { assertRoleSeparation, assertRuntimeCannotBypass } from '../apps/api/src/gate-security-roles.ts';

const { adminUrl, operatorUrl } = requireGateTestRoles();
const runtimeUrl = process.env.QWEN_TEST_DATABASE_URL;
const roleOf = (url) => decodeURIComponent(new URL(url).username);
const runtimeRole = roleOf(runtimeUrl);
const operatorRole = roleOf(operatorUrl);
const ownerRole = process.env.QWEN_GATE_OWNER_ROLE || 'director_gate_owner';
if (!/^[a-z0-9_]+$/.test(runtimeRole) || !/^[a-z0-9_]+$/.test(operatorRole)
  || !/^[a-z0-9_]+$/.test(ownerRole)) {
  console.error('FAIL_FAST: имена ролей из URL не соответствуют ^[a-z0-9_]+$');
  process.exit(1);
}

const STATEMENT_TIMEOUT_MS = 5000;   // для сценариев ожидания блокировки (как в smoke_claim_gate_db)
const SCENARIO_DEADLINE_MS = 30000;
const POLL_INTERVAL_MS = 100;
const MIGRATION_031 = '031_gate_security_definer.sql';

// Синтетические идентификаторы фикстур (воспроизводимые литералы).
const PROJECT_ID = 'a1000000-0000-4000-8000-000000000001';
const SCENE_ID   = 'a2000000-0000-4000-8000-000000000002';
const SHOT_ID    = 'a3000000-0000-4000-8000-000000000003';
const NODE_ID    = 'a4000000-0000-4000-8000-000000000004';
// Отдельные узлы для каждого claim-этапа: claim выдаёт не более одной активной
// попытки на узел (not exists leased/running/unknown), поэтому фазы не делят узел.
const NODE2_ID   = 'a5000000-0000-4000-8000-000000000005';
const NODE3_ID   = 'a6000000-0000-4000-8000-000000000006';
const J1 = 'b1000000-0000-4000-8000-000000000001';
const J2 = 'b2000000-0000-4000-8000-000000000002';
const J4 = 'b4000000-0000-4000-8000-000000000004';
const APPROVAL_J1 = 'c1000000-0000-4000-8000-000000000001';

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

const results = [];
function record(scenario, ok, detail) {
  results.push({ scenario, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${scenario}] ${detail}`);
}

// Ожидание ошибки с конкретным SQLSTATE.
async function expectSqlState(promise, sqlstate, label) {
  try {
    await promise;
    record(label, false, `ожидался ${sqlstate}, но запрос прошёл успешно`);
    return false;
  } catch (err) {
    const ok = err?.code === sqlstate;
    record(label, ok, ok ? `получен ${sqlstate}` : `ожидался ${sqlstate}, получен ${err?.code ?? 'unknown'}: ${String(err?.message).split('\n')[0]}`);
    return ok;
  }
}

// ── Подключения ──────────────────────────────────────────────────────────────
const admin = new pg.Client({ connectionString: adminUrl });
const runtime = new pg.Client({ connectionString: runtimeUrl });
const operator = new pg.Client({ connectionString: operatorUrl });
const runtimePool = new pg.Pool({ connectionString: runtimeUrl, max: 3 });
const operatorPool = new pg.Pool({ connectionString: operatorUrl, max: 2 });
// Пул рантайма с жёстким statement_timeout для сценариев блокировки.
// application_name — для точного опознания заблокированного бэкенда
// в pg_stat_activity при проверке pg_blocking_pids.
const runtimeTimedPool = new pg.Pool({
  connectionString: runtimeUrl,
  max: 1,
  options: `-c statement_timeout=${STATEMENT_TIMEOUT_MS} -c application_name=gate-smoke-claim-timed`,
});
const runtimeTimedClient = new pg.Client({
  connectionString: runtimeUrl,
  options: `-c statement_timeout=${STATEMENT_TIMEOUT_MS} -c application_name=gate-smoke-intake-timed`,
});

let finishStarted = false;
async function finish() {
  if (finishStarted) return;
  finishStarted = true;
  for (const c of [admin, runtime, operator, runtimeTimedClient]) {
    try { await c.end(); } catch { /* уже закрыт */ }
  }
  try { await runtimePool.end(); } catch {}
  try { await operatorPool.end(); } catch {}
  try { await runtimeTimedPool.end(); } catch {}
  const failed = results.filter((r) => !r.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} scenarios passed`);
  console.log('NOTE: тестовые записи сохранены (конвенция: без DELETE/TRUNCATE/DROP);');
  console.log('      гейты восстановлены в paused=false; журналы append-only.');
  if (failed.length > 0) {
    console.error(`FAILED_SCENARIOS: ${failed.map((f) => f.scenario).join('; ')}`);
    process.exitCode = 1;
  } else {
    console.log('EXIT_CODE=0');
  }
}

async function main() {
  await admin.connect();
  await runtime.connect();
  await operator.connect();
  await runtimeTimedClient.connect();

  // ── S0. Preconditions ──────────────────────────────────────────────────────
  {
    const mig = await admin.query('select 1 from schema_migrations where version=$1', [MIGRATION_031]);
    if (!mig.rowCount) throw new Error(`FAIL_FAST: миграция ${MIGRATION_031} не применена — выполните npm run db:migrate`);
    const counts = (await admin.query(
      'select (select count(*)::int from public.jobs) as jobs, (select count(*)::int from public.attempts) as attempts',
    )).rows[0];
    if (counts.jobs !== 0 || counts.attempts !== 0) {
      throw new Error(`FAIL_FAST: jobs=${counts.jobs}, attempts=${counts.attempts} — нужна пустая одноразовая *_test БД`);
    }
    const gates = (await admin.query(
      `select (select count(*)::int from public.director_claim_gate where id=1 and paused=false) as claim,
              (select count(*)::int from public.director_intake_gate where id=1 and paused=false) as intake,
              (select count(*)::int from public.director_claim_gate_events) as claim_events,
              (select count(*)::int from public.director_intake_gate_events) as intake_events`,
    )).rows[0];
    if (gates.claim !== 1 || gates.intake !== 1 || gates.claim_events !== 0 || gates.intake_events !== 0) {
      throw new Error(`FAIL_FAST: гейты/журналы не в исходном состоянии: ${JSON.stringify(gates)}`);
    }
    // Атрибуты миграции 031 (прямая SQL-проверка до аттестации).
    const attrs = (await admin.query(
      `select p.proname, p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) as owner
         from pg_proc p join pg_namespace n on n.oid=p.pronamespace
        where n.nspname='public' and p.proname like 'director%gate_check%'`,
    )).rows;
    const attrsOk = attrs.length === 2 && attrs.every((r) =>
      r.prosecdef === true
      && Array.isArray(r.proconfig) && r.proconfig.length === 1
      && r.proconfig[0] === 'search_path=pg_catalog, pg_temp'
      && r.owner === ownerRole);
    if (!attrsOk) throw new Error(`FAIL_FAST: атрибуты/владелец gate-функций не соответствуют миграции 031 и настройке ролей (ожидался владелец ${ownerRole})`);
    // Точечные гранты из scripts/gate-roles-setup.mjs (проверка до фикстур).
    const privs = (await admin.query(
      `select has_table_privilege($1, 'public.jobs', 'INSERT')::text as rt_jobs_insert,
              has_table_privilege($1, 'public.director_claim_gate', 'SELECT')::text as rt_gate_select,
              has_table_privilege($2, 'public.director_claim_gate', 'SELECT')::text as op_gate_select,
              has_column_privilege($2, 'public.director_claim_gate', 'paused', 'UPDATE')::text as op_paused_update`,
      [runtimeRole, operatorRole],
    )).rows[0];
    if (privs.rt_jobs_insert !== 'true' || privs.rt_gate_select !== 'false'
      || privs.op_gate_select !== 'true' || privs.op_paused_update !== 'true') {
      throw new Error(`FAIL_FAST: гранты не настроены (запустите scripts/gate-roles-setup.mjs): ${JSON.stringify(privs)}`);
    }
    record('S0-preconditions', true, 'миграции, пустые таблицы, singleton-гейты, атрибуты 031, гранты настройки ролей');
  }

  // ── S1. Аттестация ─────────────────────────────────────────────────────────
  {
    await admin.query('BEGIN');
    await runtime.query('BEGIN');
    await operator.query('BEGIN');
    try {
      await assertTriggerShape(admin);
      await assertRoleSeparation(admin, runtimeRole, operatorRole);
      await assertRuntimeCannotBypass(runtime, runtimeRole);
      await assertOperatorPrivileges(operator, operatorRole);
      await admin.query('ROLLBACK');
      await runtime.query('ROLLBACK');
      await operator.query('ROLLBACK');
      record('S1-attestation', true, 'все четыре проверки прошли на подготовленной fixture');
    } catch (err) {
      for (const c of [admin, runtime, operator]) { await c.query('ROLLBACK').catch(() => {}); }
      record('S1-attestation', false, `${err?.message ?? 'unknown'}`);
    }
  }

  const repo = new PgAttemptRepository(runtimePool, operatorPool);
  // $1 — uuid колонки, $2/$3 — текстовые производные: один параметр в двух
  // контекстах типов дал бы 42P08 inconsistent types deduced.
  const insertJob = (client, id) => client.query(
    `insert into public.jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,required_capabilities,adapter_id,plan_json)
     values($1,$2,'queued',$3,$4,$5,'{}'::jsonb,'llama.cpp','{}'::jsonb)`,
    [id, SHOT_ID, 'plan-hash', `idem-${id}`, `req-${id}`],
  );

  // ── S2. Runtime create: job + approval (до 031 давал 42501) ────────────────
  {
    // Фикстуры каталога — admin (у него полные права).
    await admin.query('insert into public.projects(id,name) values($1,$2)', [PROJECT_ID, 'gate-role-sep']);
    await admin.query('insert into public.scenes(id,project_id,title,position) values($1,$2,$3,1)', [SCENE_ID, PROJECT_ID, 'scene']);
    await admin.query('insert into public.shots(id,scene_id,title,position) values($1,$2,$3,1)', [SHOT_ID, SCENE_ID, 'shot']);
    await admin.query(
      `insert into public.nodes(id,instance_id,capabilities,status,heartbeat_at)
       values($1,'gate-role-sep-node','{}'::jsonb,'online',now())`,
      [NODE_ID],
    );
    await admin.query(
      `insert into public.nodes(id,instance_id,capabilities,status,heartbeat_at)
       values($1,'gate-role-sep-node-2','{}'::jsonb,'online',now())`,
      [NODE2_ID],
    );
    await admin.query(
      `insert into public.nodes(id,instance_id,capabilities,status,heartbeat_at)
       values($1,'gate-role-sep-node-3','{}'::jsonb,'online',now())`,
      [NODE3_ID],
    );
    try {
      await insertJob(runtime, J1);
      await runtime.query(
        `insert into public.approvals(id,job_id,plan_hash,approved_by,retry_budget)
         values($1,$2,'plan-hash','gate-role-sep',3)`,
        [APPROVAL_J1, J1],
      );
      record('S2-runtime-create', true, 'runtime вставил job и approval через intake gate (без 42501)');
    } catch (err) {
      record('S2-runtime-create', false, `${err?.code ?? 'unknown'}: ${String(err?.message).split('\n')[0]}`);
    }
  }

  // ── S3. Claim через настоящий репозиторий на пуле рантайма ──────────────────
  {
    try {
      const attempt = await new PgAttemptRepository(runtimePool).claimNext(NODE_ID);
      const state = (await admin.query(
        `select j.state as job_state, a.state as attempt_state
           from public.jobs j join public.attempts a on a.job_id=j.id where j.id=$1`, [J1],
      )).rows[0];
      const ok = attempt && attempt.jobId === J1 && state?.job_state === 'leased' && state?.attempt_state === 'leased';
      record('S3-runtime-claim', ok, ok ? `claim выдал попытку ${attempt.id}, job/attempts=leased` : JSON.stringify(state ?? attempt));
    } catch (err) {
      record('S3-runtime-claim', false, `${err?.code ?? 'unknown'}: ${String(err?.message).split('\n')[0]}`);
    }
  }

  // ── S4. Operator переключает гейты (полная аттестация + идемпотентность) ────
  {
    const reqPauseClaim = randomUUID();
    const reqUnpauseClaim = randomUUID();
    const reqPauseIntake = randomUUID();
    const reqUnpauseIntake = randomUUID();
    try {
      // 1) пауза claim gate.
      const paused = await repo.setClaimGate({ paused: true, actor: 'smoke-role-sep', requestId: reqPauseClaim });
      const replay = await repo.setClaimGate({ paused: true, actor: 'smoke-role-sep', requestId: reqPauseClaim });
      // 2) при паузе runtime создаёт queued-задачу и получает QD001 при claim
      //    (отдельный узел: на NODE_ID уже есть активная попытка J1 из S3).
      await insertJob(runtime, J2);
      const claimErr = await new PgAttemptRepository(runtimePool).claimNext(NODE2_ID).then(() => null, (e) => e);
      const claimBlocked = claimErr?.code === 'QD001';
      // 3) снятие паузы — claim снова работает.
      const resumed = await repo.setClaimGate({ paused: false, actor: 'smoke-role-sep', requestId: reqUnpauseClaim });
      const attempt = await new PgAttemptRepository(runtimePool).claimNext(NODE2_ID);
      const claimAfterResume = Boolean(attempt && attempt.jobId === J2);
      // 4) пауза intake gate: вставка job/runtime отклоняется QD003.
      await repo.setIntakeGate({ paused: true, actor: 'smoke-role-sep', requestId: reqPauseIntake });
      const intakeErr = await insertJob(runtime, 'b3000000-0000-4000-8000-000000000003').then(() => null, (e) => e);
      const intakeBlocked = intakeErr?.code === 'QD003';
      await repo.setIntakeGate({ paused: false, actor: 'smoke-role-sep', requestId: reqUnpauseIntake });
      // Jobs на этом моменте: J1 (S2) + J2 (S4); вставка при паузе intake отклонена и не создана.
      const jobsAfterRefusal = (await admin.query('select count(*)::int as n from public.jobs')).rows[0].n;

      const ok = paused.paused === true && replay.replayed === true && claimBlocked
        && resumed.paused === false && claimAfterResume
        && intakeBlocked && jobsAfterRefusal === 2;
      record('S4-operator-gates', ok,
        `pause/replay=${paused.paused}/${replay.replayed}, claim@pause=${claimErr?.code ?? 'ok'}, resume-claim=${claimAfterResume}, intake@pause=${intakeErr?.code ?? 'ok'}, jobs=${jobsAfterRefusal}`);
    } catch (err) {
      record('S4-operator-gates', false, `${err?.code ?? 'unknown'}: ${String(err?.message).split('\n')[0]}`);
    }
  }

  // ── S5. Runtime: прямые изменения gate/журналов/migrations запрещены ────────
  {
    const probes = [
      ['S5-runtime-update-claim-gate', () => runtime.query('update public.director_claim_gate set paused=true where id=1')],
      ['S5-runtime-update-intake-gate', () => runtime.query('update public.director_intake_gate set paused=true where id=1')],
      ['S5-runtime-insert-claim-events', () => runtime.query(`insert into public.director_claim_gate_events(id,paused,actor) values($1,true,'x')`, [randomUUID()])],
      ['S5-runtime-update-intake-events', () => runtime.query(`update public.director_intake_gate_events set paused=true where id=(select id from public.director_intake_gate_events limit 1)`)],
      ['S5-runtime-delete-claim-events', () => runtime.query(`delete from public.director_claim_gate_events where id=(select id from public.director_claim_gate_events limit 1)`)],
      ['S5-runtime-insert-schema-migrations', () => runtime.query(`insert into schema_migrations(version) values('smoke-031')`)],
      ['S5-runtime-create-table', () => runtime.query(`create table public.gate_smoke_should_not_exist(id int)`)],
      ['S5-runtime-set-role-operator', () => runtime.query(`set role ${pg.escapeIdentifier(operatorRole)}`)],
      ['S5-runtime-call-gate-function', () => runtime.query('select public.director_claim_gate_check()')],
    ];
    for (const [label, fn] of probes) {
      await expectSqlState(fn(), '42501', label);
    }
    // SET ROLE мог остаться установленным — гарантированно сбрасываем.
    await runtime.query('reset role').catch(() => {});
    // Убеждаемся, что ничего не изменилось.
    const gate = (await admin.query('select paused from public.director_claim_gate where id=1')).rows[0];
    record('S5-state-intact', gate?.paused === false, `claim gate paused=${gate?.paused}`);
  }

  // ── S6. Operator: append-only журналы и точечные столбцы ───────────────────
  {
    await expectSqlState(operator.query('update public.director_claim_gate_events set paused=not paused'), '42501', 'S6-operator-update-events');
    await expectSqlState(operator.query('delete from public.director_intake_gate_events'), '42501', 'S6-operator-delete-events');
    await expectSqlState(operator.query(`insert into public.jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,required_capabilities,adapter_id,plan_json) values($1,$2,'queued','p','k','h','{}'::jsonb,'llama.cpp','{}'::jsonb)`, ['b6000000-0000-4000-8000-000000000006', SHOT_ID]), '42501', 'S6-operator-insert-jobs');
    await expectSqlState(operator.query('update public.director_claim_gate set id=2 where id=1'), '42501', 'S6-operator-update-gate-id-column');
    // Точечный UPDATE(paused) разрешён — восстанавливаем через оператора напрямую.
    try {
      await operator.query('update public.director_claim_gate set paused=true where id=1');
      await operator.query('update public.director_claim_gate set paused=false where id=1');
      record('S6-operator-update-paused', true, 'UPDATE(paused) разрешён точечным грантом');
    } catch (err) {
      record('S6-operator-update-paused', false, `${err?.code ?? 'unknown'}`);
    }
  }

  // ── S7. Таймауты: незакоммиченное переключение блокирует, statement_timeout ──
  //    прерывает ожидание, после COMMIT — стабильный код гейта.
  {
    // G1: claim gate.
    try {
      await insertJob(runtime, J4); // queued-задача для сценария блокировки
      await operator.query('BEGIN');
      await operator.query('update public.director_claim_gate set paused=true where id=1');
      const operatorPid = (await operator.query('select pg_backend_pid() as pid')).rows[0].pid;

      // Claim с жёстким таймаутом: должен ждать блокировку и быть прерван 57014.
      // NODE3: на NODE_ID/NODE2 уже есть активные попытки из предыдущих этапов.
      const claimPromise = new PgAttemptRepository(runtimeTimedPool).claimNext(NODE3_ID);
      // Свидетельство блокировки: пока claim ждёт, его блокировщик — оператор.
      const dline = makeDeadline(SCENARIO_DEADLINE_MS);
      let sawBlocker = false;
      await pollUntil(async () => {
        const blockers = (await admin.query(
          `select pid, application_name, wait_event_type, pg_blocking_pids(pid) as blockers
             from pg_stat_activity
            where datname = current_database()
              and pid <> pg_backend_pid()
              and backend_type = 'client backend'`,
        )).rows;
        const claimBackend = blockers.find((r) => r.application_name === 'gate-smoke-claim-timed')
          ?? blockers.find((r) => r.wait_event_type === 'Lock');
        sawBlocker = Boolean(claimBackend?.blockers?.map(Number).includes(Number(operatorPid)));
        return sawBlocker;
      }, dline).catch(() => {});

      const claimErr = await claimPromise.then(() => null, (e) => e);
      const timedOut = claimErr?.code === '57014';

      // COMMIT: гейт остаётся paused=true — следующий claim получает QD001.
      await operator.query('COMMIT');
      const afterCommit = await new PgAttemptRepository(runtimePool).claimNext(NODE3_ID).then(() => null, (e) => e);
      const qd001 = afterCommit?.code === 'QD001';

      // Восстановление через оператора (полный контракт с аттестацией).
      const restored = await repo.setClaimGate({ paused: false, actor: 'smoke-role-sep', requestId: randomUUID() });
      const ok = timedOut && sawBlocker && qd001 && restored.paused === false;
      record('S7a-claim-gate-timeout', ok,
        `57014=${timedOut}, blocker-observed=${sawBlocker}, после-COMMIT=${afterCommit?.code ?? 'ok'}, восстановлен=${restored.paused === false}`);
    } catch (err) {
      await operator.query('ROLLBACK').catch(() => {});
      record('S7a-claim-gate-timeout', false, `${err?.code ?? 'unknown'}: ${String(err?.message).split('\n')[0]}`);
    }

    // G2: intake gate — вставка job блокируется незакоммиченным переключением.
    try {
      await operator.query('BEGIN');
      await operator.query('update public.director_intake_gate set paused=true where id=1');
      const insertErr = await runtimeTimedClient.query(
        `insert into public.jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,required_capabilities,adapter_id,plan_json)
         values('b5000000-0000-4000-8000-000000000005',$1,'queued','p','k5','h5','{}'::jsonb,'llama.cpp','{}'::jsonb)`,
        [SHOT_ID],
      ).then(() => null, (e) => e);
      const timedOut = insertErr?.code === '57014';
      await operator.query('COMMIT');
      const afterCommit = await runtime.query(
        `insert into public.jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,required_capabilities,adapter_id,plan_json)
         values('b5000000-0000-4000-8000-000000000005',$1,'queued','p','k5','h5','{}'::jsonb,'llama.cpp','{}'::jsonb)`,
        [SHOT_ID],
      ).then(() => null, (e) => e);
      const qd003 = afterCommit?.code === 'QD003';
      const restored = await repo.setIntakeGate({ paused: false, actor: 'smoke-role-sep', requestId: randomUUID() });
      const ok = timedOut && qd003 && restored.paused === false;
      record('S7b-intake-gate-timeout', ok, `57014=${timedOut}(факт: ${insertErr?.code ?? 'успех'}), после-COMMIT=${afterCommit?.code ?? 'ok'}, восстановлен=${restored.paused === false}`);
    } catch (err) {
      await operator.query('ROLLBACK').catch(() => {});
      record('S7b-intake-gate-timeout', false, `${err?.code ?? 'unknown'}: ${String(err?.message).split('\n')[0]}`);
    }
  }

  // ── S8. Итоговое состояние ─────────────────────────────────────────────────
  {
    const final = (await admin.query(
      `select (select paused from public.director_claim_gate where id=1) as claim_paused,
              (select paused from public.director_intake_gate where id=1) as intake_paused,
              (select count(*)::int from public.director_claim_gate_events) as claim_events,
              (select count(*)::int from public.director_intake_gate_events) as intake_events`,
    )).rows[0];
    // Ожидаемые события: claim — pause/unpause (S4) + unpause восстановления (S7a) = 3;
    // intake — pause/unpause (S4) + unpause восстановления (S7b) = 3.
    const ok = final.claim_paused === false && final.intake_paused === false
      && final.claim_events === 3 && final.intake_events === 3;
    record('S8-final-state', ok, JSON.stringify(final));
  }
}

main()
  .catch((err) => {
    console.error(`FAIL: ${err?.message ?? err}`);
    process.exitCode = 1;
  })
  .finally(() => finish());
