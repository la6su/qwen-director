/**
 * gate-test-roles.mjs — helper для smoke-тестов с разделением ролей.
 *
 * Экспортирует requireGateTestRoles() которая валидирует три env vars:
 * - QWEN_TEST_DATABASE_URL (runtime, уже проверяется test-database.mjs)
 * - QWEN_TEST_ADMIN_DATABASE_URL (admin/superuser для подготовки fixture)
 * - QWEN_GATE_OPERATOR_DATABASE_URL (operator role для gate operations)
 *
 * Все три должны:
 * - быть postgres/postgresql протоколом
 * - иметь одинаковый hostname из {127.0.0.1, localhost, [::1]}
 * - иметь одинаковый порт (явный или default 5432)
 * - иметь одинаковое декодированное имя БД оканчивающееся на _test
 * - НЕ содержать query/hash параметры (запрет скрытого host/options/перенаправления)
 *
 * При любой невалидности бросает фиксированный Error('GATE_TEST_DATABASES_INVALID').
 * Пароли/URL/имена никогда не логируются.
 */

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const DEFAULT_PORT = 5432;

/**
 * Валидирует одну строку подключения и возвращает нормализованные компоненты.
 * Бросает Error при любой невалидности.
 */
function validateDatabaseUrl(urlString, envName) {
  if (!urlString || typeof urlString !== 'string') {
    throw new Error('GATE_TEST_DATABASES_INVALID');
  }

  let url;
  try {
    url = new URL(urlString);
  } catch {
    throw new Error('GATE_TEST_DATABASES_INVALID');
  }

  // Протокол должен быть postgres или postgresql
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('GATE_TEST_DATABASES_INVALID');
  }

  // Hostname должен быть loopback и одинаковый для всех трёх URL
  const hostname = url.hostname;
  if (!LOOPBACK_HOSTS.has(hostname)) {
    throw new Error('GATE_TEST_DATABASES_INVALID');
  }

  // Порт: явный или default 5432
  let port;
  if (url.port) {
    port = parseInt(url.port, 10);
    if (isNaN(port) || port < 1 || port > 65535) {
      throw new Error('GATE_TEST_DATABASES_INVALID');
    }
  } else {
    port = DEFAULT_PORT;
  }

  // Имя БД: декодированное, оканчивается на _test (case-insensitive)
  const dbName = decodeURIComponent(url.pathname.slice(1));
  if (!dbName || !/_test$/i.test(dbName)) {
    throw new Error('GATE_TEST_DATABASES_INVALID');
  }

  // Username не пустой
  const username = url.username;
  if (!username) {
    throw new Error('GATE_TEST_DATABASES_INVALID');
  }

  // Запрет query и hash параметров (скрытый host/options/перенаправление)
  if (url.search || url.hash) {
    throw new Error('GATE_TEST_DATABASES_INVALID');
  }

  return { hostname, port, dbName };
}

/**
 * Требует три env vars с разделением ролей и валидирует их.
 * Возвращает объект с тремя URL для использования в тестах.
 */
export function requireGateTestRoles() {
  const runtimeUrl = process.env.QWEN_TEST_DATABASE_URL;
  const adminUrl = process.env.QWEN_TEST_ADMIN_DATABASE_URL;
  const operatorUrl = process.env.QWEN_GATE_OPERATOR_DATABASE_URL;

  // Все три обязательны
  if (!runtimeUrl || !adminUrl || !operatorUrl) {
    throw new Error('GATE_TEST_DATABASES_INVALID');
  }

  // Валидируем все три и получаем компоненты
  const runtime = validateDatabaseUrl(runtimeUrl, 'QWEN_TEST_DATABASE_URL');
  const admin = validateDatabaseUrl(adminUrl, 'QWEN_TEST_ADMIN_DATABASE_URL');
  const operator = validateDatabaseUrl(operatorUrl, 'QWEN_GATE_OPERATOR_DATABASE_URL');

  // Все три должны иметь одинаковый hostname, порт и имя БД
  if (runtime.hostname !== admin.hostname || runtime.hostname !== operator.hostname) {
    throw new Error('GATE_TEST_DATABASES_INVALID');
  }
  if (runtime.port !== admin.port || runtime.port !== operator.port) {
    throw new Error('GATE_TEST_DATABASES_INVALID');
  }
  if (runtime.dbName !== admin.dbName || runtime.dbName !== operator.dbName) {
    throw new Error('GATE_TEST_DATABASES_INVALID');
  }

  // Возвращаем оригинальные URL strings (не нормализованные компоненты)
  return {
    adminUrl,
    operatorUrl,
  };
}