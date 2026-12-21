// smoke_gate_roles_setup_guards.mjs — гарды scripts/gate-roles-setup.mjs.
//
// Проверяют (без БД, субпроцесс-запуски setup-скрипта):
//   G1. не-loopback хост в QWEN_GATE_SETUP_ADMIN_DATABASE_URL отклоняется
//       (ADMIN_URL_MUST_BE_LOOPBACK) ДО подключения: прогон к чёрной дыре
//       192.0.2.1 (TEST-NET-1) обязан завершиться отказом быстро, а не
//       таймаутом соединения;
//   G2. query/hash-параметры URL запрещены (скрытая подмена хоста/опций —
//       ADMIN_URL_QUERY_PARAMS_FORBIDDEN);
//   G3. имя БД не *_test отклоняется (TARGET_DB_MUST_END_WITH_TEST);
//   G4. отсутствие имён ролей отклоняется (ROLE_NAMES_REQUIRED);
//   G5. положительный контроль: loopback-хост НЕ блокируется гардом
//       (закрытый порт — ошибка подключения, а не код гарда);
//   G6. (нужна подготовленная фикстура *_test) ГОТОВЫЕ роли не изменяются:
//       повторный запуск setup с другими паролями не трогает ни пароли,
//       ни флаги готовых ролей (пароль задаётся только при создании).
//       Пароль ЯВНО проверяется только когда админ — SUPERUSER
//       (pg_authid.rolpassword недоступен не-суперпользователю); иначе G6
//       явно SKIP-ится: «молчаливый PASS» без проверки паролей недопустим.
//
// G6 запускается только при полностью заданных DB-переменных (те же имена,
// что у gate-roles-setup.mjs) и SUPERUSER-админе; иначе — явный SKIP.
// Пароли гарда синтетические и не логируются; URL/пароли целевой БД в
// вывод не печатаются.
//
// SUMMARY: SKIP НЕ считается PASS (в отчёте разделены passed и skipped;
// exit 1 — только при явных FAIL).
//
// Запуск:
//   node scripts/smoke_gate_roles_setup_guards.mjs
//   # с G6: QWEN_GATE_SETUP_ADMIN_DATABASE_URL=... QWEN_GATE_SETUP_DATABASE=*_test \
//   #      QWEN_GATE_RUNTIME_ROLE=... QWEN_GATE_OPERATOR_ROLE=... [QWEN_GATE_OWNER_ROLE=...]

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import pg from 'pg';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SETUP_SCRIPT = join(REPO_ROOT, 'scripts', 'gate-roles-setup.mjs');
const BLACKHOLE_HOST = '192.0.2.1'; // TEST-NET-1: если соединение попытается — прогон зависнет
const SUBPROCESS_TIMEOUT_MS = 15000;

const results = [];
function record(label, ok, detail = '') {
  results.push({ label, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${label}]${detail ? ` ${detail}` : ''}`);
}
// SKIP не считается PASS: отдельный статус, SUMMARY разделёт passed/skipped.
function skip(label, detail = '') {
  results.push({ label, ok: null, skipped: true });
  console.log(`SKIP [${label}]${detail ? ` ${detail}` : ''}`);
}

function runSetup(overrides, { timeout = SUBPROCESS_TIMEOUT_MS } = {}) {
  const env = { ...process.env };
  // Полностью перекрываем переменные, которые читает setup-скрипт.
  for (const key of [
    'QWEN_GATE_SETUP_ADMIN_DATABASE_URL', 'QWEN_GATE_SETUP_DATABASE',
    'QWEN_GATE_OWNER_ROLE', 'QWEN_GATE_RUNTIME_ROLE', 'QWEN_GATE_OPERATOR_ROLE',
    'QWEN_GATE_RUNTIME_ROLE_PASSWORD', 'QWEN_GATE_OPERATOR_ROLE_PASSWORD',
  ]) delete env[key];
  Object.assign(env, overrides);
  const res = spawnSync('node', [SETUP_SCRIPT], {
    cwd: REPO_ROOT, env, encoding: 'utf8', timeout,
  });
  return {
    status: res.status,
    signal: res.signal,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

function baseEnv(adminUrl, dbName = 'qdrguard_test') {
  return {
    QWEN_GATE_SETUP_ADMIN_DATABASE_URL: adminUrl,
    QWEN_GATE_SETUP_DATABASE: dbName,
    QWEN_GATE_OWNER_ROLE: 'qdrguard_owner',
    QWEN_GATE_RUNTIME_ROLE: 'qdrguard_runtime',
    QWEN_GATE_OPERATOR_ROLE: 'qdrguard_operator',
  };
}

// ── G1: не-loopback хост отклоняется до подключения ──────────────────────────
{
  const adminUrl = `postgres://guard_admin@${BLACKHOLE_HOST}:55432/qdrguard_test`;
  const res = runSetup(baseEnv(adminUrl));
  const ok = res.status === 1
    && res.stderr.includes('ADMIN_URL_MUST_BE_LOOPBACK')
    && !res.stdout.includes('PASS')
    && res.signal === null; // не убит таймаутом => не пытался подключаться
  record('G1-non-loopback-host-rejected', ok,
    ok ? 'отказ до подключения, код ADMIN_URL_MUST_BE_LOOPBACK'
      : `status=${res.status} signal=${res.signal} stdout=${JSON.stringify(res.stdout.slice(0, 120))} stderr=${JSON.stringify(res.stderr.slice(0, 160))}`);
}

// ── G2: query/hash-параметры запрещены ───────────────────────────────────────
{
  const adminUrl = `postgres://guard_admin@127.0.0.1:55432/qdrguard_test?host=${BLACKHOLE_HOST}`;
  const res = runSetup(baseEnv(adminUrl));
  const ok = res.status === 1
    && res.stderr.includes('ADMIN_URL_QUERY_PARAMS_FORBIDDEN')
    && !res.stdout.includes('PASS');
  record('G2-loopback-query-params-forbidden', ok,
    ok ? 'query-параметр отклонён' : `status=${res.status} stderr=${JSON.stringify(res.stderr.slice(0, 160))}`);
}

// ── G3: имя БД обязано оканчиваться на _test ─────────────────────────────────
{
  const adminUrl = 'postgres://guard_admin@127.0.0.1:55432/qdrguard_prod';
  const res = runSetup(baseEnv(adminUrl, 'qdrguard_prod'));
  const ok = res.status === 1 && res.stderr.includes('TARGET_DB_MUST_END_WITH_TEST') && !res.stdout.includes('PASS');
  record('G3-db-name-suffix-guard', ok,
    ok ? 'имя БД без _test отклонено' : `status=${res.status} stderr=${JSON.stringify(res.stderr.slice(0, 160))}`);
}

// ── G4: имена ролей обязательны ──────────────────────────────────────────────
{
  const env = baseEnv('postgres://guard_admin@127.0.0.1:55432/qdrguard_test');
  delete env.QWEN_GATE_RUNTIME_ROLE;
  delete env.QWEN_GATE_OPERATOR_ROLE;
  const res = runSetup(env);
  const ok = res.status === 1 && res.stderr.includes('ROLE_NAMES_REQUIRED') && !res.stdout.includes('PASS');
  record('G4-role-names-required', ok,
    ok ? 'отказ без имён ролей' : `status=${res.status} stderr=${JSON.stringify(res.stderr.slice(0, 160))}`);
}

// ── G5: положительный контроль — loopback-хост гардом НЕ блокируется ──────────
{
  // Закрытый порт на loopback: соединение обязано упасть ошибкой подключения,
  // а НЕ кодом гарда — значит хост-гард пропустил loopback-URL.
  const adminUrl = 'postgres://guard_admin@127.0.0.1:1/qdrguard_test';
  const res = runSetup(baseEnv(adminUrl));
  const ok = res.status === 1
    && !res.stderr.includes('ADMIN_URL_MUST_BE_LOOPBACK')
    && !res.stderr.includes('ADMIN_URL_QUERY_PARAMS_FORBIDDEN')
    && !res.stdout.includes('PASS');
  record('G5-loopback-host-not-blocked', ok,
    ok ? 'loopback-хост пропущен гардом (упало на подключении)' : `status=${res.status} stderr=${JSON.stringify(res.stderr.slice(0, 160))}`);
}

// ── G6: готовые роли не изменяются (нужна подготовленная фикстура *_test) ────
{
  const adminUrl = process.env.QWEN_GATE_SETUP_ADMIN_DATABASE_URL;
  const dbName = process.env.QWEN_GATE_SETUP_DATABASE;
  const runtimeRole = process.env.QWEN_GATE_RUNTIME_ROLE;
  const operatorRole = process.env.QWEN_GATE_OPERATOR_ROLE;
  const ownerRole = process.env.QWEN_GATE_OWNER_ROLE;
  const dbEnvPresent = Boolean(adminUrl && dbName && runtimeRole && operatorRole);

  if (!dbEnvPresent) {
    skip('G6-existing-users-unchanged', 'DB-переменные не заданы (QWEN_GATE_SETUP_* + имена ролей)');
  } else {
    const client = new pg.Client({ connectionString: adminUrl });
    try {
      await client.connect();
      // G6 явно проверяет пароль только при SUPERUSER: pg_authid.rolpassword
      // недоступен не-суперпользователю, и без него проверка паролей
      // невыполнима — в этом случае явный SKIP (не «молчаливый PASS»).
      const isSuper = (await client.query(
        'select rolsuper from pg_roles where rolname = current_user',
      )).rows[0].rolsuper;
      if (!isSuper) {
        skip('G6-existing-users-unchanged',
          'админ не SUPERUSER: pg_authid.rolpassword недоступен — проверка паролей невыполнима (явный SKIP)');
      } else {
        // Фикстура должна быть подготовлена (миграции + первый прогон setup).
        const existing = await client.query(
          'select rolname from pg_roles where rolname = any($1::text[])',
          [[runtimeRole, operatorRole]],
        );
        if (existing.rowCount !== 2) {
          record('G6-existing-users-unchanged', false,
            'фикстура не подготовлена: роли runtime/operator должны существовать (миграции + gate-roles-setup)');
        } else {
          const attrQuery = `select rolname,
                   rolcanlogin, rolsuper, rolcreatedb, rolcreaterole,
                   rolreplication, rolbypassrls, rolvaliduntil::text,
                   rolconfig::text
                 from pg_roles where rolname = any($1::text[]) order by rolname`;
          const before = (await client.query(attrQuery, [[runtimeRole, operatorRole]])).rows;
          // SUPERUSER гарантирован: хэши паролей читаются ЯВНО (без fallback
          // «парольная часть пропущена» — не-суперпользователь отсеялся выше).
          const passwordsBefore = (await client.query(
            "select rolname, md5(coalesce(rolpassword, '')) as pw from pg_authid where rolname = any($1::text[]) order by rolname",
            [[runtimeRole, operatorRole]],
          )).rows;
          await client.end().catch(() => {});

          // Повторный запуск setup с ДРУГИМИ синтетическими паролями.
          const res = runSetup({
            ...baseEnv(adminUrl, dbName),
            ...(ownerRole ? { QWEN_GATE_OWNER_ROLE: ownerRole } : {}),
            QWEN_GATE_RUNTIME_ROLE: runtimeRole,
            QWEN_GATE_OPERATOR_ROLE: operatorRole,
            QWEN_GATE_RUNTIME_ROLE_PASSWORD: 'guard-pw-synthetic-a',
            QWEN_GATE_OPERATOR_ROLE_PASSWORD: 'guard-pw-synthetic-b',
          });
          const setupOk = res.status === 0;
          const rolesUntouched = setupOk
            && res.stdout.includes('role-exists:runtime')
            && res.stdout.includes('role-exists:operator')
            && !res.stdout.includes('role-created:');
          let attrsOk = false;
          let pwOk = true;
          if (setupOk) {
            const client2 = new pg.Client({ connectionString: adminUrl });
            await client2.connect();
            const after = (await client2.query(attrQuery, [[runtimeRole, operatorRole]])).rows;
            attrsOk = JSON.stringify(after) === JSON.stringify(before);
            // SUPERUSER гарантирован: хэши паролей сравниваются явно.
            const pwAfter = (await client2.query(
              "select rolname, md5(coalesce(rolpassword, '')) as pw from pg_authid where rolname = any($1::text[]) order by rolname",
              [[runtimeRole, operatorRole]],
            )).rows;
            pwOk = JSON.stringify(pwAfter) === JSON.stringify(passwordsBefore);
            await client2.end().catch(() => {});
          }
          const detailParts = [];
          if (!rolesUntouched) detailParts.push('setup не отчитался role-exists или создал роли');
          if (!attrsOk) detailParts.push('атрибуты готовых ролей изменились');
          if (!pwOk) detailParts.push('хэши паролей готовых ролей изменились');
          record('G6-existing-users-unchanged',
            setupOk && rolesUntouched && attrsOk && pwOk,
            detailParts.length ? detailParts.join('; ') : 'пароли/флаги готовых ролей не изменились (проверено явно при SUPERUSER)');
        }
      }
    } catch (err) {
      record('G6-existing-users-unchanged', false, `ошибка проверки: ${err?.code ?? err?.message ?? 'неизвестно'}`);
    } finally {
      await client.end().catch(() => {});
    }
  }
}

// SUMMARY: SKIP НЕ считается PASS — passed/skipped разделены; exit 1
// только при явных FAIL.
const failed = results.filter((r) => r.ok === false);
const skipped = results.filter((r) => r.skipped === true);
const passed = results.filter((r) => r.ok === true);
console.log(`\nSUMMARY: ${passed.length}/${results.length} guards passed`
  + (skipped.length ? `, ${skipped.length} skipped (не считаются PASS): ${skipped.map((s) => s.label).join(', ')}` : ''));
if (failed.length) {
  console.error(`FAILED_GUARDS: ${failed.map((f) => f.label).join('; ')}`);
  console.log('EXIT_CODE=1');
  process.exit(1);
}
console.log('EXIT_CODE=0');