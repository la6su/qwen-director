#!/usr/bin/env node

/**
 * gate-roles-setup.mjs — НАСТРОЙКА ИЗОЛИРОВАННОЙ ТЕСТОВОЙ БД (*_test) для
 * разделения ролей gate. Это тестовый фикстур-инструмент, а не инструмент
 * установки в рабочую БД: он детерминированно пересобирает состояние ролей
 * (REVOKE ALL → GRANT) и поэтому применим ТОЛЬКО к изолированной тестовой БД,
 * где состояние ролей gate принадлежит этому прогону.
 *
 * Для рабочей/production-БД этот скрипт НЕЛЬЗЯ использовать: подготовка ролей
 * в production выполняется точной проверяемой процедурой без автоматических
 * REVOKE (docs/operations.md, раздел «Подготовка ролей БД для gate»).
 * Migration 031 не создаёт кластерных ролей и не меняет владельцев — и
 * подготовка ролей, и передача владения выполняются этим шагом.
 *
 * Назначение:
 *   миграция 031 фиксирует атрибуты gate-функций (SECURITY DEFINER,
 *   'search_path=pg_catalog, pg_temp', закрытый прямой вызов), но НЕ знает
 *   имён ролей развёртывания и не передаёт владение. Этот скрипт:
 *   1. создаёт/проверяет NOLOGIN-владельца gate-объектов (имя из env);
 *   2. передаёт ему владение 4 gate-таблицами и 2 функциями;
 *   3. выдаёт владельцу ТОЛЬКО USAGE на schema public (владение
 *      таблицами/функциями не даёт прав на схему; проверено на
 *      изолированной PostgreSQL 18.6: владелец DEFINER-функции без
 *      USAGE на схему получает 42501 на каждой вставке; дефолтный
 *      USAGE PUBLIC не используется как источник — в закрытых
 *      конфигурациях он отзывается);
 *   4. создаёт/проверяет login-роли runtime/operator (имена из env);
 *   5. выдаёт детерминированные гранты по матрице аттестации
 *      apps/api/src/gate-security-{objects,roles}.ts;
 *   6. проверяет итог SQL-запросами.
 *
 * Матрица грантов (полная версия — docs/operations.md):
 *   owner    — ТОЛЬКО USAGE на schema public (DEFINER-функции 031
 *              выполняются от имени владельца и квалифицируют объекты
 *              как public.*); CREATE владельцу НЕ выдаётся — смену
 *              владельца в фикстуре выполняет админ-суперпользователь;
 *              USAGE выдаётся явно, дефолтный USAGE PUBLIC не
 *              используется как источник;
 *   runtime  — рабочие таблицы API (SELECT/INSERT/UPDATE), НОЛЬ прав на
 *              gate-таблицы, журналы и schema_migrations;
 *   operator — SELECT на gate-таблицы + UPDATE(paused) точечно,
 *              SELECT/INSERT на журналы, SELECT на jobs/attempts;
 *              без прав на изменение строк журналов и рабочих таблиц.
 *
 * Требования окружения (секреты не логируются):
 *   QWEN_GATE_SETUP_ADMIN_DATABASE_URL   — подключение администратора БД
 *                                          (в тестовом контейнере —
 *                                          суперпользователь; для ALTER
 *                                          OWNER/CREATE ROLE нужны
 *                                          соответствующие права; хост
 *                                          ограничен loopback
 *                                          (127.0.0.1/localhost/[::1]),
 *                                          query/hash-параметры запрещены);
 *   QWEN_GATE_SETUP_DATABASE             — имя БД, обязано оканчиваться на
 *                                          _test (ограничение тестового
 *                                          фикстура; production — см. выше);
 *   QWEN_GATE_OWNER_ROLE                 — (опционально, default
 *                                          director_gate_owner) имя
 *                                          NOLOGIN-владельца gate-объектов
 *                                          (^[a-z0-9_]+$);
 *   QWEN_GATE_RUNTIME_ROLE               — имя login-роли рантайма (^[a-z0-9_]+$);
 *   QWEN_GATE_OPERATOR_ROLE              — имя login-роли оператора (^[a-z0-9_]+$);
 *   QWEN_GATE_RUNTIME_ROLE_PASSWORD      — (опционально) пароль роли рантайма;
 *   QWEN_GATE_OPERATOR_ROLE_PASSWORD     — (опционально) пароль роли оператора;
 *                                          пароль применяется только при
 *                                          СОЗДАНИИ роли.
 *
 * Гарды окружения/хоста проверяются тестом
 * `npm run smoke:gate-roles-setup-guards`.
 *
 * Поведение:
 *   * идемпотентен: роли создаются только при отсутствии; ГОТОВЫЕ роли не
 *     изменяются вовсе (включая пароль: пароль задаётся только при создании
 *     роли, его смена — отдельная явная операция, docs/operations.md);
 *     существующая роль с опасными флагами — fail-closed без изменения;
 *     гранты пересоставляются детерминированно (REVOKE ALL → GRANT) для
 *     ДВУХ фикстурных ролей; USAGE-грант владельца идемпотентен и
 *     аддитивен (повторный GRANT USAGE безопасен);
 *   * все соединения — только с loopback-хоста (ADMIN_URL валидируется до
 *     подключения; гард согласован с scripts/lib/test-database.mjs);
 *   * требует применения миграций (в том числе 031): без них падает
 *     fail-fast с инструкцией (npm run db:migrate);
 *   * все изменения — в одной транзакции; при ошибке ROLLBACK;
 *   * в конце выполняет SQL-проверки итога (атрибуты функций, владельцы,
 *     точечные права) и печатает PASS/FAIL без URL/паролей.
 *
 * Запуск:
 *   QWEN_GATE_SETUP_ADMIN_DATABASE_URL=... QWEN_GATE_SETUP_DATABASE=qdgate_test \
 *   QWEN_GATE_RUNTIME_ROLE=gate_runtime QWEN_GATE_OPERATOR_ROLE=gate_operator \
 *   node scripts/gate-roles-setup.mjs
 */

import pg from 'pg';

const ADMIN_URL = process.env.QWEN_GATE_SETUP_ADMIN_DATABASE_URL;
const TARGET_DB = process.env.QWEN_GATE_SETUP_DATABASE;
const OWNER_ROLE = process.env.QWEN_GATE_OWNER_ROLE || 'director_gate_owner';
const RUNTIME_ROLE = process.env.QWEN_GATE_RUNTIME_ROLE;
const OPERATOR_ROLE = process.env.QWEN_GATE_OPERATOR_ROLE;
const RUNTIME_PASSWORD = process.env.QWEN_GATE_RUNTIME_ROLE_PASSWORD;
const OPERATOR_PASSWORD = process.env.QWEN_GATE_OPERATOR_ROLE_PASSWORD;

const ROLE_NAME_REGEX = /^[a-z0-9_]+$/;

function fail(code) {
  console.error(`[gate-roles-setup] ERROR: ${code}`);
  process.exit(1);
}

// ── Валидация окружения (без логирования значений) ──────────────────────────
if (!ADMIN_URL) fail('QWEN_GATE_SETUP_ADMIN_DATABASE_URL_REQUIRED');
if (!TARGET_DB) fail('QWEN_GATE_SETUP_DATABASE_REQUIRED');
if (!RUNTIME_ROLE || !OPERATOR_ROLE) fail('ROLE_NAMES_REQUIRED');
if (!ROLE_NAME_REGEX.test(OWNER_ROLE)) fail('OWNER_ROLE_NAME_FORMAT_INVALID');
if (!ROLE_NAME_REGEX.test(RUNTIME_ROLE) || !ROLE_NAME_REGEX.test(OPERATOR_ROLE)) fail('ROLE_NAME_FORMAT_INVALID');
if (!/_test$/i.test(TARGET_DB)) fail('TARGET_DB_MUST_END_WITH_TEST');
if (RUNTIME_ROLE === OPERATOR_ROLE) fail('ROLES_MUST_DIFFER');
if (OWNER_ROLE === RUNTIME_ROLE || OWNER_ROLE === OPERATOR_ROLE) fail('OWNER_ROLE_MUST_DIFFER_FROM_LOGIN_ROLES');
try {
  const url = new URL(ADMIN_URL);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('bad protocol');
} catch {
  fail('ADMIN_URL_INVALID');
}

// Тестовый фикстур-гард (конвенция scripts/lib/test-database.mjs): все
// соединения скрипта — только к loopback-хосту. Query/hash-параметры
// запрещены (скрытая подмена хоста/опций — как в scripts/lib/gate-test-roles.mjs).
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const adminUrlParsed = new URL(ADMIN_URL);
if (!LOOPBACK_HOSTS.has(adminUrlParsed.hostname)) fail('ADMIN_URL_MUST_BE_LOOPBACK');
if (adminUrlParsed.search || adminUrlParsed.hash) fail('ADMIN_URL_QUERY_PARAMS_FORBIDDEN');

// Рабочие таблицы API для рантайма (без gate-объектов и schema_migrations).
// Least privilege по умолчанию; развёртывание может сужать набор, но не
// должно выдавать рантайму права на gate-объекты.
const RUNTIME_DATA_TABLES = [
  'approvals', 'asset_versions', 'attempt_assets', 'attempt_manifests',
  'attempts', 'director_agent_sessions', 'job_selected_outputs', 'jobs',
  'nodes', 'project_assets', 'projects', 'scenes',
  'shot_import_batches', 'shot_reference_assets', 'shots',
  'workflow_profile_revisions', 'workflow_profiles',
];
const GATE_TABLES = ['director_claim_gate', 'director_intake_gate'];
const JOURNAL_TABLES = ['director_claim_gate_events', 'director_intake_gate_events'];
const GATE_FUNCTIONS = ['director_claim_gate_check', 'director_intake_gate_check'];
const REQUIRED_MIGRATIONS = [
  '027_claim_gate.sql', '028_claim_gate_events.sql',
  '029_intake_gate.sql', '031_gate_security_definer.sql',
];

const results = [];
function record(ok, label, detail = '') {
  results.push({ ok, label });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${label}]${detail ? ` ${detail}` : ''}`);
}

const client = new pg.Client({ connectionString: ADMIN_URL });
await client.connect();

try {
  // ── 0. Предусловия: БД доступна, миграции применены ────────────────────────
  {
    const currentDb = (await client.query('select current_database() as db')).rows[0].db;
    if (currentDb !== TARGET_DB) fail('CONNECTED_DB_MISMATCH');
  }
  {
    const { rows } = await client.query(
      `select table_name::text as name from information_schema.tables
        where table_schema='public' and table_name='schema_migrations'`,
    );
    if (!rows.length) fail('SCHEMA_MIGRATIONS_MISSING');
    const applied = (await client.query('select version from schema_migrations')).rows.map((r) => r.version);
    const missing = REQUIRED_MIGRATIONS.filter((v) => !applied.includes(v));
    if (missing.length) {
      console.error(`[gate-roles-setup] ERROR: MIGRATIONS_MISSING: ${missing.join(', ')} — выполните npm run db:migrate перед настройкой ролей`);
      process.exit(1);
    }
    // 030 может отсутствовать в REQUIRED_MIGRATIONS, но последовательность
    // миграций должна быть полной: проверяем, что все файлы 001..031 есть.
    if (applied.length < 31) {
      console.error('[gate-roles-setup] ERROR: MIGRATIONS_INCOMPLETE — применено меньше 31 миграции; выполните npm run db:migrate');
      process.exit(1);
    }
  }

  await client.query('BEGIN');

  // ── 1. NOLOGIN-владелец gate-объектов ──────────────────────────────────────
  //    Миграция 031 роль не создаёт (кластерные роли — вне её зоны
  //    ответственности). Здесь роль создаётся только при отсутствии;
  //    существующая роль НЕ изменяется: опасные флаги — fail-closed.
  {
    const exists = await client.query('select 1 from pg_roles where rolname=$1', [OWNER_ROLE]);
    if (!exists.rowCount) {
      await client.query(
        `create role ${pg.escapeIdentifier(OWNER_ROLE)} with nologin nosuperuser nocreatedb
           nocreaterole noreplication nobypassrls noinherit`,
      );
      record(true, 'owner-role-created');
    } else {
      const { rows } = await client.query(
        `select (rolsuper or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls or rolcanlogin) as unsafe
           from pg_roles where rolname=$1`,
        [OWNER_ROLE],
      );
      if (rows[0].unsafe) fail(`EXISTING_OWNER_ROLE_UNSAFE:${OWNER_ROLE}`);
      record(true, 'owner-role-exists');
    }
  }

  // ── 2. Передача владения: 4 gate-таблицы + 2 функции — единый владелец ────
  //    Индексы таблиц переходят вместе с таблицами; триггеры ссылаются на
  //    функции по OID и не затрагиваются; внешних ключей на gate-таблицы нет.
  for (const t of [...GATE_TABLES, ...JOURNAL_TABLES]) {
    await client.query(
      `alter table public.${pg.escapeIdentifier(t)} owner to ${pg.escapeIdentifier(OWNER_ROLE)}`,
    );
  }
  for (const f of GATE_FUNCTIONS) {
    await client.query(
      `alter function public.${pg.escapeIdentifier(f)}() owner to ${pg.escapeIdentifier(OWNER_ROLE)}`,
    );
  }
  record(true, 'ownership-transferred', '(4 таблицы + 2 функции)');

  // ── 2b. USAGE на schema public для владельца (только USAGE, не CREATE) ────
  //    DEFINER-функции 031 выполняются от имени владельца и квалифицируют
  //    объекты как public.*; владение таблицами/функциями не даёт прав на
  //    схему. Проверено на изолированной PostgreSQL 18.6: владелец
  //    DEFINER-функции без USAGE на схему получает 42501 на каждой
  //    вставке. Дефолтный USAGE PUBLIC источником НЕ является — в
  //    закрытых/закалённых конфигурациях он отзывается (регрессия:
  //    scripts/smoke_gate_owner_schema_usage.mjs). CREATE владельцу не
  //    выдаётся: смену владельца в этом фикстуре выполняет
  //    администратор-суперпользователь.
  await client.query(`grant usage on schema public to ${pg.escapeIdentifier(OWNER_ROLE)}`);
  record(true, 'owner-schema-usage-granted', '(только USAGE, без CREATE)');

  // ── 3. Login-роли runtime/operator ─────────────────────────────────────────
  //    ГОТОВЫЕ роли не изменяются вовсе (включая пароль): пароль задаётся
  //    только при создании роли, его смена — отдельная явная операция
  //    (docs/operations.md).
  for (const [roleName, password] of [[RUNTIME_ROLE, RUNTIME_PASSWORD], [OPERATOR_ROLE, OPERATOR_PASSWORD]]) {
    const label = roleName === RUNTIME_ROLE ? 'runtime' : 'operator';
    const exists = await client.query('select 1 from pg_roles where rolname=$1', [roleName]);
    if (!exists.rowCount) {
      // PASSWORD принимает только литерал; экранируем, значение не логируем.
      const pwOption = password ? ` password ${pg.escapeLiteral(password)}` : '';
      await client.query(
        `create role ${pg.escapeIdentifier(roleName)} with login nosuperuser nocreatedb nocreaterole noreplication nobypassrls${pwOption}`,
      );
      record(true, `role-created:${label}`, password ? 'пароль задан при создании' : 'без пароля');
    } else {
      // Существующая роль допустима только без опасных флагов (fail-closed).
      const { rows } = await client.query(
        `select (rolsuper or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls) as unsafe
           from pg_roles where rolname=$1`,
        [roleName],
      );
      if (rows[0].unsafe) fail(`EXISTING_ROLE_UNSAFE:${label}`);
      record(true, `role-exists:${label}`);
      if (password) {
        console.log(`NOTE [role-exists:${label}] пароль готовой роли не изменяется — смена пароля отдельная явная операция`);
      }
    }
  }

  // ── 4. Детерминированные REVOKE (снимаем всё, что могло накопиться) ────────
  //    Допустимо только на изолированной *_test БД: REVOKE ALL затрагивает
  //    только две фикстурные роли. Для production-БД автоматические REVOKE
  //    запрещены (docs/operations.md).
  for (const t of [...GATE_TABLES, ...JOURNAL_TABLES, 'jobs', 'attempts', 'approvals', 'schema_migrations']) {
    await client.query(
      `revoke all on table public.${pg.escapeIdentifier(t)} from ${pg.escapeIdentifier(RUNTIME_ROLE)}, ${pg.escapeIdentifier(OPERATOR_ROLE)}`,
    );
  }
  for (const f of GATE_FUNCTIONS) {
    await client.query(
      `revoke all on function public.${pg.escapeIdentifier(f)}() from ${pg.escapeIdentifier(RUNTIME_ROLE)}, ${pg.escapeIdentifier(OPERATOR_ROLE)}`,
    );
  }

  // ── 5. Гранты рантайма: только рабочие таблицы API ─────────────────────────
  await client.query(`grant usage on schema public to ${pg.escapeIdentifier(RUNTIME_ROLE)}`);
  for (const t of RUNTIME_DATA_TABLES) {
    await client.query(
      `grant select, insert, update on table public.${pg.escapeIdentifier(t)} to ${pg.escapeIdentifier(RUNTIME_ROLE)}`,
    );
  }

  // ── 6. Гранты оператора: ровно контракт assertOperatorPrivileges ──────────
  await client.query(`grant usage on schema public to ${pg.escapeIdentifier(OPERATOR_ROLE)}`);
  await client.query(
    `grant select on table public.${GATE_TABLES.map(pg.escapeIdentifier).join(', ')} to ${pg.escapeIdentifier(OPERATOR_ROLE)}`,
  );
  await client.query(
    `grant update (paused) on table public.${GATE_TABLES.map(pg.escapeIdentifier).join(', ')} to ${pg.escapeIdentifier(OPERATOR_ROLE)}`,
  );
  await client.query(
    `grant select, insert on table public.${JOURNAL_TABLES.map(pg.escapeIdentifier).join(', ')} to ${pg.escapeIdentifier(OPERATOR_ROLE)}`,
  );
  await client.query(
    `grant select on table public.jobs, public.attempts to ${pg.escapeIdentifier(OPERATOR_ROLE)}`,
  );

  await client.query('COMMIT');
  record(true, 'grants-applied', '(runtime: рабочие таблицы; operator: контракт аттестации)');
} catch (err) {
  try { await client.query('ROLLBACK'); } catch { /* соединение могло закрыться */ }
  const code = /^[A-Z0-9_]+$/i.test(err?.message ?? '') ? err.message : 'SETUP_FAILED';
  console.error(`[gate-roles-setup] ERROR: ${code}`);
  process.exit(1);
}

// ── 7. Проверка итога (вне транзакции; только чтение) ────────────────────────
try {
  // 7.1 Атрибуты gate-функций: SECURITY DEFINER, точный search_path, владелец.
  {
    const { rows } = await client.query(
      `select p.proname, p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) as owner
         from pg_proc p join pg_namespace n on n.oid=p.pronamespace
        where n.nspname='public' and p.proname = any($1)`,
      [GATE_FUNCTIONS],
    );
    const ok = rows.length === 2 && rows.every((r) =>
      r.prosecdef === true
      && Array.isArray(r.proconfig) && r.proconfig.length === 1
      && r.proconfig[0] === 'search_path=pg_catalog, pg_temp'
      && r.owner === OWNER_ROLE);
    record(ok, 'functions-definer-searchpath-owner');
  }
  // 7.2 Владельцы: 4 gate-таблицы + 2 функции — один NOLOGIN-владелец.
  {
    const { rows } = await client.query(
      `select c.relname, pg_get_userbyid(c.relowner) as owner
         from pg_class c join pg_namespace n on n.oid=c.relnamespace
        where n.nspname='public' and c.relname = any($1)`,
      [[...GATE_TABLES, ...JOURNAL_TABLES]],
    );
    const ok = rows.length === 4 && rows.every((r) => r.owner === OWNER_ROLE);
    record(ok, 'tables-owner');
    const roleRow = (await client.query(
      `select rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
         from pg_roles where rolname=$1`, [OWNER_ROLE])).rows[0];
    const safeOwner = roleRow && roleRow.rolcanlogin === false && !roleRow.rolsuper
      && !roleRow.rolcreatedb && !roleRow.rolcreaterole && !roleRow.rolreplication
      && !roleRow.rolbypassrls;
    record(Boolean(safeOwner), 'owner-role-flags');
  }
  // 7.3 Точечные права: рантайм — ноль на gate; оператор — контракт.
  {
    const rt = await client.query(
      `select
         has_table_privilege($1, 'public.director_claim_gate', 'SELECT')::text as gate_select,
         has_table_privilege($1, 'public.director_intake_gate', 'SELECT')::text as intake_select,
         has_table_privilege($1, 'public.director_claim_gate_events', 'INSERT')::text as journal_insert,
         has_table_privilege($1, 'public.schema_migrations', 'INSERT')::text as mig_insert,
         has_schema_privilege($1, 'public', 'CREATE')::text as schema_create`,
      [RUNTIME_ROLE],
    ).then((r) => r.rows[0]);
    record(rt.gate_select === 'false' && rt.intake_select === 'false'
      && rt.journal_insert === 'false' && rt.mig_insert === 'false'
      && rt.schema_create === 'false', 'runtime-zero-gate-privileges');

    const op = await client.query(
      `select
         has_table_privilege($1, 'public.director_claim_gate', 'SELECT')::text as gate_select,
         has_column_privilege($1, 'public.director_claim_gate', 'paused', 'UPDATE')::text as paused_update,
         has_table_privilege($1, 'public.director_claim_gate_events', 'SELECT')::text as journal_select,
         has_table_privilege($1, 'public.director_claim_gate_events', 'INSERT')::text as journal_insert,
         has_table_privilege($1, 'public.director_claim_gate_events', 'UPDATE')::text as journal_update,
         has_table_privilege($1, 'public.jobs', 'INSERT')::text as jobs_insert`,
      [OPERATOR_ROLE],
    ).then((r) => r.rows[0]);
    record(op.gate_select === 'true' && op.paused_update === 'true'
      && op.journal_select === 'true' && op.journal_insert === 'true'
      && op.journal_update === 'false' && op.jobs_insert === 'false', 'operator-contract-privileges');
  }
  // 7.4 USAGE владельца на схему public: без него DEFINER-функции 031
  //     получают 42501 на каждой вставке (проверено на PostgreSQL 18.6).
  //     CREATE владельцу не выдавался — проверяем, что не появился.
  {
    const row = await client.query(
      `select has_schema_privilege($1, 'public', 'USAGE')::text as usage_priv,
              has_schema_privilege($1, 'public', 'CREATE')::text as create_priv`,
      [OWNER_ROLE],
    ).then((r) => r.rows[0]);
    record(row.usage_priv === 'true' && row.create_priv === 'false',
      'owner-schema-usage-verified', '(USAGE=true, CREATE=false)');
  }
} catch (err) {
  record(false, 'post-verification', 'ошибка проверок');
} finally {
  await client.end().catch(() => {});
}

const failed = results.filter((r) => !r.ok);
console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.error(`FAILED_CHECKS: ${failed.map((f) => f.label).join('; ')}`);
  process.exit(1);
}
console.log('NOTE: тестовая настройка применена (изолированная *_test БД).');
console.log('NOTE: миграция 031 не выдавала рантайму прав на gate-объекты и не создавала кластерных ролей.');
console.log('NOTE: владельцу gate-объектов выдан только USAGE на schema public (без CREATE).');
console.log('EXIT_CODE=0');