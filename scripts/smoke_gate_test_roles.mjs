/**
 * smoke_gate_test_roles.mjs — быстрый тест scripts/lib/gate-test-roles.mjs без подключений к БД.
 * 
 * Проверяет валидацию трёх env URL с разными сценариями:
 * - Корректный набор (одинаковые host/port/test db, разные usernames) → успех
 * - Mismatch DB, mismatch host, mismatch port → GATE_TEST_DATABASES_INVALID
 * - Нелокальный host, не _test, query options, fragment, пустой username → GATE_TEST_DATABASES_INVALID
 * - Отсутствующий URL → GATE_TEST_DATABASES_INVALID
 * 
 * Не печатает URL/пароли. Сохраняет и восстанавливает все три env в finally.
 */

import { requireGateTestRoles } from './lib/gate-test-roles.mjs';

const EXPECTED_ERROR = 'GATE_TEST_DATABASES_INVALID';

// Синтетические компоненты для тестов
const VALID_HOST = '127.0.0.1';
const VALID_PORT = 5432;
const VALID_DB = 'test_db_test';

function makeUrl(username, host = VALID_HOST, port = VALID_PORT, dbName = VALID_DB, query = '', hash = '') {
  const auth = `${username}:secret@`;
  const hostPort = port === VALID_PORT ? host : `${host}:${port}`;
  return `postgres://${auth}${hostPort}/${dbName}${query}${hash}`;
}

const results = [];
let exitCode = 0;

function record(scenario, ok, detail) {
  results.push({ scenario, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${scenario}] ${detail}`);
}

// Сохраняем оригинальные значения env
const originalRuntime = process.env.QWEN_TEST_DATABASE_URL;
const originalAdmin = process.env.QWEN_TEST_ADMIN_DATABASE_URL;
const originalOperator = process.env.QWEN_GATE_OPERATOR_DATABASE_URL;

try {
  // ── Тест 1: Корректный набор (успех) ───────────────────────────────────────
  process.env.QWEN_TEST_DATABASE_URL = makeUrl('runtime');
  process.env.QWEN_TEST_ADMIN_DATABASE_URL = makeUrl('admin');
  process.env.QWEN_GATE_OPERATOR_DATABASE_URL = makeUrl('operator');
  
  try {
    const result = requireGateTestRoles();
    record('valid-set', true, `requireGateTestRoles() succeeded with adminUrl and operatorUrl`);
  } catch (err) {
    record('valid-set', false, `Expected success but got: ${err.message}`);
    exitCode = 1;
  }

  // ── Тест 2: Mismatch DB ─────────────────────────────────────────────────────
  process.env.QWEN_TEST_DATABASE_URL = makeUrl('runtime');
  process.env.QWEN_TEST_ADMIN_DATABASE_URL = makeUrl('admin', VALID_HOST, VALID_PORT, 'different_db_test');
  process.env.QWEN_GATE_OPERATOR_DATABASE_URL = makeUrl('operator');
  
  try {
    requireGateTestRoles();
    record('mismatch-db', false, `Expected ${EXPECTED_ERROR} but got success`);
    exitCode = 1;
  } catch (err) {
    if (err.message === EXPECTED_ERROR) {
      record('mismatch-db', true, `Correctly threw ${EXPECTED_ERROR}`);
    } else {
      record('mismatch-db', false, `Expected ${EXPECTED_ERROR} but got: ${err.message}`);
      exitCode = 1;
    }
  }

  // ── Тест 3: Mismatch host ───────────────────────────────────────────────────
  process.env.QWEN_TEST_DATABASE_URL = makeUrl('runtime');
  process.env.QWEN_TEST_ADMIN_DATABASE_URL = makeUrl('admin', 'localhost'); // different hostname
  process.env.QWEN_GATE_OPERATOR_DATABASE_URL = makeUrl('operator');
  
  try {
    requireGateTestRoles();
    record('mismatch-host', false, `Expected ${EXPECTED_ERROR} but got success`);
    exitCode = 1;
  } catch (err) {
    if (err.message === EXPECTED_ERROR) {
      record('mismatch-host', true, `Correctly threw ${EXPECTED_ERROR}`);
    } else {
      record('mismatch-host', false, `Expected ${EXPECTED_ERROR} but got: ${err.message}`);
      exitCode = 1;
    }
  }

  // ── Тест 4: Mismatch port ───────────────────────────────────────────────────
  process.env.QWEN_TEST_DATABASE_URL = makeUrl('runtime');
  process.env.QWEN_TEST_ADMIN_DATABASE_URL = makeUrl('admin', VALID_HOST, 5433); // different port
  process.env.QWEN_GATE_OPERATOR_DATABASE_URL = makeUrl('operator');
  
  try {
    requireGateTestRoles();
    record('mismatch-port', false, `Expected ${EXPECTED_ERROR} but got success`);
    exitCode = 1;
  } catch (err) {
    if (err.message === EXPECTED_ERROR) {
      record('mismatch-port', true, `Correctly threw ${EXPECTED_ERROR}`);
    } else {
      record('mismatch-port', false, `Expected ${EXPECTED_ERROR} but got: ${err.message}`);
      exitCode = 1;
    }
  }

  // ── Тест 5: Нелокальный host ────────────────────────────────────────────────
  process.env.QWEN_TEST_DATABASE_URL = makeUrl('runtime');
  process.env.QWEN_TEST_ADMIN_DATABASE_URL = makeUrl('admin', 'example.com'); // non-loopback
  process.env.QWEN_GATE_OPERATOR_DATABASE_URL = makeUrl('operator');
  
  try {
    requireGateTestRoles();
    record('non-local-host', false, `Expected ${EXPECTED_ERROR} but got success`);
    exitCode = 1;
  } catch (err) {
    if (err.message === EXPECTED_ERROR) {
      record('non-local-host', true, `Correctly threw ${EXPECTED_ERROR}`);
    } else {
      record('non-local-host', false, `Expected ${EXPECTED_ERROR} but got: ${err.message}`);
      exitCode = 1;
    }
  }

  // ── Тест 6: Не _test suffix ─────────────────────────────────────────────────
  process.env.QWEN_TEST_DATABASE_URL = makeUrl('runtime');
  process.env.QWEN_TEST_ADMIN_DATABASE_URL = makeUrl('admin', VALID_HOST, VALID_PORT, 'production_db'); // no _test suffix
  process.env.QWEN_GATE_OPERATOR_DATABASE_URL = makeUrl('operator');
  
  try {
    requireGateTestRoles();
    record('not-test-suffix', false, `Expected ${EXPECTED_ERROR} but got success`);
    exitCode = 1;
  } catch (err) {
    if (err.message === EXPECTED_ERROR) {
      record('not-test-suffix', true, `Correctly threw ${EXPECTED_ERROR}`);
    } else {
      record('not-test-suffix', false, `Expected ${EXPECTED_ERROR} but got: ${err.message}`);
      exitCode = 1;
    }
  }

  // ── Тест 7: Query options ───────────────────────────────────────────────────
  process.env.QWEN_TEST_DATABASE_URL = makeUrl('runtime');
  process.env.QWEN_TEST_ADMIN_DATABASE_URL = makeUrl('admin', VALID_HOST, VALID_PORT, VALID_DB, '?sslmode=require');
  process.env.QWEN_GATE_OPERATOR_DATABASE_URL = makeUrl('operator');
  
  try {
    requireGateTestRoles();
    record('query-options', false, `Expected ${EXPECTED_ERROR} but got success`);
    exitCode = 1;
  } catch (err) {
    if (err.message === EXPECTED_ERROR) {
      record('query-options', true, `Correctly threw ${EXPECTED_ERROR}`);
    } else {
      record('query-options', false, `Expected ${EXPECTED_ERROR} but got: ${err.message}`);
      exitCode = 1;
    }
  }

  // ── Тест 8: Fragment/hash ───────────────────────────────────────────────────
  process.env.QWEN_TEST_DATABASE_URL = makeUrl('runtime');
  process.env.QWEN_TEST_ADMIN_DATABASE_URL = makeUrl('admin', VALID_HOST, VALID_PORT, VALID_DB, '', '#fragment');
  process.env.QWEN_GATE_OPERATOR_DATABASE_URL = makeUrl('operator');
  
  try {
    requireGateTestRoles();
    record('fragment', false, `Expected ${EXPECTED_ERROR} but got success`);
    exitCode = 1;
  } catch (err) {
    if (err.message === EXPECTED_ERROR) {
      record('fragment', true, `Correctly threw ${EXPECTED_ERROR}`);
    } else {
      record('fragment', false, `Expected ${EXPECTED_ERROR} but got: ${err.message}`);
      exitCode = 1;
    }
  }

  // ── Тест 9: Пустой username ─────────────────────────────────────────────────
  process.env.QWEN_TEST_DATABASE_URL = makeUrl('runtime');
  process.env.QWEN_TEST_ADMIN_DATABASE_URL = `postgres://@${VALID_HOST}:${VALID_PORT}/${VALID_DB}`; // empty username
  process.env.QWEN_GATE_OPERATOR_DATABASE_URL = makeUrl('operator');
  
  try {
    requireGateTestRoles();
    record('empty-username', false, `Expected ${EXPECTED_ERROR} but got success`);
    exitCode = 1;
  } catch (err) {
    if (err.message === EXPECTED_ERROR) {
      record('empty-username', true, `Correctly threw ${EXPECTED_ERROR}`);
    } else {
      record('empty-username', false, `Expected ${EXPECTED_ERROR} but got: ${err.message}`);
      exitCode = 1;
    }
  }

  // ── Тест 10: Отсутствующий URL ──────────────────────────────────────────────
  delete process.env.QWEN_TEST_DATABASE_URL;
  process.env.QWEN_TEST_ADMIN_DATABASE_URL = makeUrl('admin');
  process.env.QWEN_GATE_OPERATOR_DATABASE_URL = makeUrl('operator');
  
  try {
    requireGateTestRoles();
    record('missing-url', false, `Expected ${EXPECTED_ERROR} but got success`);
    exitCode = 1;
  } catch (err) {
    if (err.message === EXPECTED_ERROR) {
      record('missing-url', true, `Correctly threw ${EXPECTED_ERROR}`);
    } else {
      record('missing-url', false, `Expected ${EXPECTED_ERROR} but got: ${err.message}`);
      exitCode = 1;
    }
  }

} finally {
  // Восстанавливаем оригинальные значения env
  if (originalRuntime !== undefined) process.env.QWEN_TEST_DATABASE_URL = originalRuntime;
  else delete process.env.QWEN_TEST_DATABASE_URL;
  
  if (originalAdmin !== undefined) process.env.QWEN_TEST_ADMIN_DATABASE_URL = originalAdmin;
  else delete process.env.QWEN_TEST_ADMIN_DATABASE_URL;
  
  if (originalOperator !== undefined) process.env.QWEN_GATE_OPERATOR_DATABASE_URL = originalOperator;
  else delete process.env.QWEN_GATE_OPERATOR_DATABASE_URL;
}

// Вывод summary
const passed = results.filter((r) => r.ok).length;
const total = results.length;
console.log(`\nSUMMARY: ${passed}/${total} scenarios passed`);

if (exitCode !== 0) {
  console.error('FAILED_SCENARIOS:', results.filter((r) => !r.ok).map((r) => r.scenario).join('; '));
  process.exit(exitCode);
} else {
  console.log(`EXIT_CODE=0`);
}