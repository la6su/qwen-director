#!/usr/bin/env node
// smoke_gate_owner_schema_usage.mjs — регрессия дефекта, обнаруженного ревью
// PR #34 (проверено на изолированной PostgreSQL 18.6): владелец DEFINER-
// функции, владеющий таблицей в схеме, БЕЗ USAGE на схему получает 42501
// (permission denied for schema public) на каждой вставке — утверждение
// миграции 031 «владельцу USAGE не нужен» НЕВЕРНО; существующие тесты
// проходили только благодаря дефолтному USAGE PUBLIC на schema public.
//
// Тест закрывает схему (REVOKE USAGE ON SCHEMA public FROM PUBLIC) и
// проверяет, что тестовая настройка ролей (scripts/gate-roles-setup.mjs)
// выдаёт всем ролям НЕОБХОДИМЫЙ USAGE — включая владельца gate-объектов —
// и что настоящие e2e-сценарии проходят на закрытой схеме.
//
// Три фазы; для каждой — ОТДЕЛЬНАЯ новая чистая *_test БД того же
// тестового контейнера (loopback), порядок внутри фазы:
//   1. CREATE DATABASE (админ-соединение, служебная БД postgres);
//   2. миграции 001..031 (scripts/apply_migrations.mjs, админ-роль);
//   3. REVOKE USAGE ON SCHEMA public FROM PUBLIC — ДО запуска тестового
//      setup; закрытие схемы подтверждается по pg_namespace.nspacl
//      (отсутствует aclitem для PUBLIC) до любых грантов;
//   4. scripts/gate-roles-setup.mjs (должен выдать ролям необходимый
//      USAGE, включая владельца);
//   фазовые проверки:
//   A. setup-проверка: setup проходит; owner/runtime/operator имеют USAGE
//      на схему; у владельца USAGE выдан ЯВНО (acl-запись); негативный
//      контроль — отзыв USAGE у владельца даёт 42501 на вставке рантайма,
//      восстановление гранта — вставка проходит (доказывает, что схема
//      действительно закрыта, а грант setup'а реально работает);
//   B. настоящий smoke:receipt-drain (scripts/smoke_receipt_e2e.mjs
//      --drain) на этой БД;
//   C. настоящий smoke:gate-role-separation
//      (scripts/smoke_gate_role_separation.mjs) на этой БД.
//
// БД и роли после прогона НЕ удаляются (конвенция репозитория: без
// DELETE/TRUNCATE/DROP); имена созданных БД/ролей печатаются. Имена ролей
// уникальны на прогон (суффикс), поэтому роли создаются заново и пароли
// не «застревают» между прогонами.
//
// Окружение:
//   QWEN_GATE_SETUP_ADMIN_DATABASE_URL — URL администратора тестового
//     контейнера (суперпользователь; CREATE DATABASE/CREATE ROLE/ALTER
//     OWNER). Loopback-хост обязателен, query/hash-параметры запрещены
//     (гард согласован с scripts/gate-roles-setup.mjs).
//   QWEN_GATE_OWNER_ROLE / QWEN_GATE_RUNTIME_ROLE / QWEN_GATE_OPERATOR_ROLE —
//     базовые имена ролей (дефолты: qdgosu_owner / qdgosu_runtime /
//     qdgosu_operator); к каждому имени добавляется суффикс прогона.
//
// Запуск:
//   QWEN_GATE_SETUP_ADMIN_DATABASE_URL=postgres://gate_admin@127.0.0.1:55432/postgres \
//   node scripts/smoke_gate_owner_schema_usage.mjs

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import pg from 'pg';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SETUP_SCRIPT = join(REPO_ROOT, 'scripts', 'gate-roles-setup.mjs');
const MIGRATE_SCRIPT = join(REPO_ROOT, 'scripts', 'apply_migrations.mjs');
const DRAIN_SCRIPT = join(REPO_ROOT, 'scripts', 'smoke_receipt_e2e.mjs');
const SEPARATION_SCRIPT = join(REPO_ROOT, 'scripts', 'smoke_gate_role_separation.mjs');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const ROLE_NAME_REGEX = /^[a-z0-9_]+$/;
const MIGRATION_TIMEOUT_MS = 180_000;
const SETUP_TIMEOUT_MS = 120_000;
const DRAIN_TIMEOUT_MS = 900_000;
const SEPARATION_TIMEOUT_MS = 600_000;

// ── Валидация окружения (значения не логируются) ─────────────────────────────
const ADMIN_URL = process.env.QWEN_GATE_SETUP_ADMIN_DATABASE_URL;
if (!ADMIN_URL) {
  console.error('[gate-owner-schema-usage] ERROR: QWEN_GATE_SETUP_ADMIN_DATABASE_URL_REQUIRED');
  process.exit(1);
}
let adminParsed;
try {
  adminParsed = new URL(ADMIN_URL);
  if (!['postgres:', 'postgresql:'].includes(adminParsed.protocol)) throw new Error('bad protocol');
} catch {
  console.error('[gate-owner-schema-usage] ERROR: ADMIN_URL_INVALID');
  process.exit(1);
}
if (!LOOPBACK_HOSTS.has(adminParsed.hostname)) {
  console.error('[gate-owner-schema-usage] ERROR: ADMIN_URL_MUST_BE_LOOPBACK');
  process.exit(1);
}
if (adminParsed.search || adminParsed.hash) {
  console.error('[gate-owner-schema-usage] ERROR: ADMIN_URL_QUERY_PARAMS_FORBIDDEN');
  process.exit(1);
}

// ── Уникальные на прогон имена (БД, роли, пароли) ────────────────────────────
const SUFFIX = randomBytes(4).toString('hex');
const OWNER_BASE = process.env.QWEN_GATE_OWNER_ROLE || 'qdgosu_owner';
const RUNTIME_BASE = process.env.QWEN_GATE_RUNTIME_ROLE || 'qdgosu_runtime';
const OPERATOR_BASE = process.env.QWEN_GATE_OPERATOR_ROLE || 'qdgosu_operator';
const OWNER_ROLE = `${OWNER_BASE}_${SUFFIX}`;
const RUNTIME_ROLE = `${RUNTIME_BASE}_${SUFFIX}`;
const OPERATOR_ROLE = `${OPERATOR_BASE}_${SUFFIX}`;
for (const name of [OWNER_ROLE, RUNTIME_ROLE, OPERATOR_ROLE]) {
  if (!ROLE_NAME_REGEX.test(name)) {
    console.error('[gate-owner-schema-usage] ERROR: ROLE_NAME_FORMAT_INVALID');
    process.exit(1);
  }
}
if (OWNER_ROLE === RUNTIME_ROLE || OWNER_ROLE === OPERATOR_ROLE || RUNTIME_ROLE === OPERATOR_ROLE) {
  console.error('[gate-owner-schema-usage] ERROR: ROLES_MUST_DIFFER');
  process.exit(1);
}
// Синтетические пароли (создаются при создании ролей; в trust-контейнере
// игнорируются, в password-контейнере используются в URL ролей).
const RUNTIME_PASSWORD = `qdosurt${SUFFIX}`;
const OPERATOR_PASSWORD = `qdosuop${SUFFIX}`;

// URL для новой БД (та же origin/пользователь, что у админа).
function urlForDb(dbName, role = null, password = null) {
  const u = new URL(ADMIN_URL);
  u.pathname = `/${dbName}`;
  if (role) {
    u.username = role;
    u.password = password ?? '';
  }
  return u.toString();
}

const results = [];
function record(label, ok, detail = '') {
  results.push({ label, ok: Boolean(ok), skipped: false });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${label}]${detail ? ` ${detail}` : ''}`);
}
function skip(label, detail = '') {
  results.push({ label, ok: null, skipped: true });
  console.log(`SKIP [${label}]${detail ? ` ${detail}` : ''}`);
}

// ── Подготовленные фазы ───────────────────────────────────────────────────────
// Каждая фаза: новая БД → миграции → REVOKE USAGE FROM PUBLIC → проверка
// закрытия → gate-roles-setup → фазовые проверки.
async function prepareClosedDatabase(dbName) {
  // 1) CREATE DATABASE из служебной БД.
  const maintenance = new pg.Client({ connectionString: urlForDb('postgres') });
  await maintenance.connect();
  try {
    await maintenance.query(`create database ${pg.escapeIdentifier(dbName)}`);
  } finally {
    await maintenance.end().catch(() => {});
  }
  // 2) Миграции 001..031 (админ-роль; как при обновлении: владелец до
  //    подготовки ролей — роль-мигрант).
  const mig = spawnSync(process.execPath, [MIGRATE_SCRIPT], {
    cwd: REPO_ROOT,
    env: { ...process.env, DATABASE_URL: urlForDb(dbName) },
    stdio: 'inherit',
    timeout: MIGRATION_TIMEOUT_MS,
  });
  if (mig.status !== 0) {
    throw new Error(`MIGRATIONS_FAILED (status=${mig.status} signal=${mig.signal ?? 'null'})`);
  }
  // 3) Закрытая схема — ДО запуска тестового setup.
  const admin = new pg.Client({ connectionString: urlForDb(dbName) });
  await admin.connect();
  await admin.query('revoke usage on schema public from public');
  // 4) Подтверждение закрытия по ACL (до любых грантов setup'а).
  const { rows } = await admin.query(
    `select nspacl::text[] as acl from pg_namespace where nspname='public'`,
  );
  const acl = rows[0]?.acl ?? null;
  const closed = Array.isArray(acl) && !acl.some((item) => item.startsWith('='));
  if (!closed) {
    throw new Error(`SCHEMA_NOT_CLOSED: PUBLIC USAGE не отозван (nspacl=${JSON.stringify(acl)})`);
  }
  return { admin, acl };
}

// Запуск gate-roles-setup.mjs на подготовленной закрытой БД.
function runRolesSetup(dbName) {
  const env = {
    ...process.env,
    QWEN_GATE_SETUP_ADMIN_DATABASE_URL: urlForDb(dbName),
    QWEN_GATE_SETUP_DATABASE: dbName,
    QWEN_GATE_OWNER_ROLE: OWNER_ROLE,
    QWEN_GATE_RUNTIME_ROLE: RUNTIME_ROLE,
    QWEN_GATE_OPERATOR_ROLE: OPERATOR_ROLE,
    QWEN_GATE_RUNTIME_ROLE_PASSWORD: RUNTIME_PASSWORD,
    QWEN_GATE_OPERATOR_ROLE_PASSWORD: OPERATOR_PASSWORD,
  };
  const res = spawnSync(process.execPath, [SETUP_SCRIPT], {
    cwd: REPO_ROOT, env, stdio: 'inherit', timeout: SETUP_TIMEOUT_MS,
  });
  if (res.status !== 0) {
    throw new Error(`GATE_ROLES_SETUP_FAILED (status=${res.status} signal=${res.signal ?? 'null'})`);
  }
}

// USAGE всех трёх ролей на схему public (после setup'а).
async function checkUsage(admin, label) {
  const row = await admin.query(
    `select has_schema_privilege($1, 'public', 'USAGE')::text as owner_usage,
            has_schema_privilege($2, 'public', 'USAGE')::text as runtime_usage,
            has_schema_privilege($3, 'public', 'USAGE')::text as operator_usage`,
    [OWNER_ROLE, RUNTIME_ROLE, OPERATOR_ROLE],
  ).then((r) => r.rows[0]);
  record(label,
    row.owner_usage === 'true' && row.runtime_usage === 'true' && row.operator_usage === 'true',
    `(owner=${row.owner_usage}, runtime=${row.runtime_usage}, operator=${row.operator_usage})`);
}

// ── Фаза A: setup-проверка + негативный контроль на закрытой схеме ───────────
async function phaseSetup(dbName) {
  const { admin } = await prepareClosedDatabase(dbName);
  try {
    runRolesSetup(dbName);
    record('A-setup-passed', true, `закрытая схема, setup exit 0 (${dbName})`);
    await checkUsage(admin, 'A-usage-granted-to-all-roles');
    // Явная ACL-запись владельца: USAGE выдан setup'ом, а не унаследован
    // (до setup в nspacl записи для владельца не было — схема была закрыта).
    const { rows } = await admin.query(
      `select nspacl::text[] as acl from pg_namespace where nspname='public'`,
    );
    const ownerExplicit = rows[0].acl.some((item) => item.startsWith(`${OWNER_ROLE}=`));
    record('A-owner-usage-explicit', ownerExplicit,
      `(явная acl-запись ${OWNER_ROLE}=... в nspacl после setup)`);
    // Негативный контроль: без USAGE владельца вставка рантайма обязана
    // получать 42501 (схема закрыта, дефолтного PUBLIC-гранта нет);
    // после восстановления гранта — вставка проходит.
    await admin.query(`insert into public.projects(id,name) values('a1000000-0000-4000-8000-000000000001','qdgosu')`);
    await admin.query(`insert into public.scenes(id,project_id,title,position) values('a2000000-0000-4000-8000-000000000002','a1000000-0000-4000-8000-000000000001','s',1)`);
    await admin.query(`insert into public.shots(id,scene_id,title,position) values('a3000000-0000-4000-8000-000000000003','a2000000-0000-4000-8000-000000000002','sh',1)`);
    const runtime = new pg.Client({ connectionString: urlForDb(dbName, RUNTIME_ROLE, RUNTIME_PASSWORD) });
    await runtime.connect();
    try {
      const insertJob = (id) => runtime.query(
        `insert into public.jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,required_capabilities,adapter_id,plan_json)
         values($1,'a3000000-0000-4000-8000-000000000003','queued',$2,$3,$4,'{}'::jsonb,'llama.cpp','{}'::jsonb)`,
        [id, `ph-${id}`, `idem-${id}`, `req-${id}`],
      );
      await admin.query(`revoke usage on schema public from ${pg.escapeIdentifier(OWNER_ROLE)}`);
      const err = await insertJob('b1000000-0000-4000-8000-000000000001').then(() => null, (e) => e);
      record('A-negative-control-42501', err?.code === '42501',
        err?.code === '42501' ? 'без USAGE владельца вставка рантайма → 42501'
          : `ожидался 42501, получен ${err?.code ?? 'успех'}`);
      await admin.query(`grant usage on schema public to ${pg.escapeIdentifier(OWNER_ROLE)}`);
      const restoreErr = await insertJob('b2000000-0000-4000-8000-000000000002').then(() => null, (e) => e);
      record('A-restore-insert-ok', restoreErr === null,
        restoreErr === null ? 'после восстановления USAGE вставка проходит'
          : `ожидался успех, получен ${restoreErr?.code ?? 'unknown'}: ${String(restoreErr?.message).split('\n')[0]}`);
    } finally {
      await runtime.end().catch(() => {});
    }
  } finally {
    await admin.end().catch(() => {});
  }
}

// ── Фазы B/C: настоящие e2e-сценарии на закрытой схеме ────────────────────────
async function runE2ePhase(dbName, label, scriptRel, args, extraEnv, timeoutMs) {
  const { admin } = await prepareClosedDatabase(dbName);
  try {
    runRolesSetup(dbName);
    record(`${label}-setup-passed`, true, `закрытая схема, setup exit 0 (${dbName})`);
    await checkUsage(admin, `${label}-usage-granted-to-all-roles`);
  } finally {
    await admin.end().catch(() => {});
  }
  const env = {
    ...process.env,
    QWEN_TEST_DATABASE_URL: urlForDb(dbName, RUNTIME_ROLE, RUNTIME_PASSWORD),
    QWEN_TEST_ADMIN_DATABASE_URL: urlForDb(dbName),
    QWEN_GATE_OPERATOR_DATABASE_URL: urlForDb(dbName, OPERATOR_ROLE, OPERATOR_PASSWORD),
    ...extraEnv,
  };
  // DATABASE_URL наследуется только через QWEN_TEST_DATABASE_URL (гард
  // scripts/lib/test-database.mjs сам выставит DATABASE_URL из него).
  delete env.DATABASE_URL;
  const res = spawnSync(process.execPath, ['--import', 'tsx', scriptRel, ...args], {
    cwd: REPO_ROOT, env, stdio: 'inherit', timeout: timeoutMs,
  });
  record(`${label}-e2e-passed`, res.status === 0,
    res.status === 0 ? `${scriptRel} exit 0 на закрытой схеме`
      : `status=${res.status} signal=${res.signal ?? 'null'}`);
}

// ── Прогон фаз ─────────────────────────────────────────────────────────────────
console.log(`[gate-owner-schema-usage] прогон ${SUFFIX}: БД/роли уникальны, схема закрывается до setup`);
const phases = [
  ['A-setup-verification', async () => {
    await phaseSetup(`qdgosu_setup_${SUFFIX}_test`);
  }],
  ['B-receipt-drain', async () => {
    await runE2ePhase(
      `qdgosu_drain_${SUFFIX}_test`, 'B-receipt-drain',
      DRAIN_SCRIPT, ['--drain'], {}, DRAIN_TIMEOUT_MS,
    );
  }],
  ['C-gate-role-separation', async () => {
    await runE2ePhase(
      `qdgosu_gaterole_${SUFFIX}_test`, 'C-gate-role-separation',
      SEPARATION_SCRIPT, [], { QWEN_GATE_OWNER_ROLE: OWNER_ROLE }, SEPARATION_TIMEOUT_MS,
    );
  }],
];
for (const [name, fn] of phases) {
  try {
    await fn();
  } catch (err) {
    record(name, false, `${err?.message ?? 'неизвестная ошибка'}`);
  }
}

const failed = results.filter((r) => r.ok === false);
const skipped = results.filter((r) => r.skipped);
const passed = results.filter((r) => r.ok === true);
console.log(`\nSUMMARY: ${passed.length}/${results.length} checks passed${skipped.length ? `, ${skipped.length} skipped (не считаются PASS)` : ''}`);
console.log(`NOTE: созданные БД НЕ удалены (конвенция без DROP): qdgosu_setup_${SUFFIX}_test, qdgosu_drain_${SUFFIX}_test, qdgosu_gaterole_${SUFFIX}_test`);
console.log(`NOTE: созданные роли: ${OWNER_ROLE}, ${RUNTIME_ROLE}, ${OPERATOR_ROLE}`);
if (failed.length) {
  console.error(`FAILED_CHECKS: ${failed.map((f) => f.label).join('; ')}`);
  console.log('EXIT_CODE=1');
  process.exit(1);
}
console.log('EXIT_CODE=0');