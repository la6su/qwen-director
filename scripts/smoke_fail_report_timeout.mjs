/**
 * Реальная проверка сетевого таймаута HttpExecutionHooks.fail и HttpExecutionHooks.unknown.
 *
 * В отличие от smoke_fail_report.mts (мок fetch, имитация исключений) здесь:
 *   - РЕАЛЬНЫЙ http.createServer на 127.0.0.1 с ephemeral портом (порт 0, выбор ОС);
 *   - сервер принимает POST /cancel и POST /unknown, но НИКОГДА не отвечает —
 *     соединение висит до реального AbortSignal.timeout(10_000) внутри hooks;
 *   - РЕАЛЬНЫЙ глобальный fetch (не подменяется), реальные сокеты, реальный таймаут.
 *
 * Контракт (apps/worker/src/http-hooks.ts):
 *   fail(ctx, error):    POST /v1/attempts/:id/cancel с AbortSignal.timeout(10_000);
 *                        транспортный сбой/таймаут → ExternalRunUnknownError(FAILURE_REPORT_UNREACHABLE_*);
 *   unknown(ctx, error): POST /v1/attempts/:id/unknown с AbortSignal.timeout(10_000);
 *                        таймаут → отклонение (TimeoutError), не висит бесконечно.
 *
 * Проверки для каждого endpoint:
 *   - ровно один пришедший POST (без повторов после abort);
 *   - фиксация разрыва соединения сервером (события приходят асинхронно — ждём settle);
 *   - fail отклоняется ExternalRunUnknownError с message FAILURE_REPORT_UNREACHABLE_*;
 *   - unknown отклоняется (TimeoutError по реальному таймауту);
 *   - время каждого вызова в коридоре 9–16 с (реальный таймаут 10 с + запас);
 *   - сервер слушает только 127.0.0.1; после abort новых запросов нет.
 *
 * Никакие файлы/данные не создаются и не удаляются; закрываются только созданный
 * сервер и его сокеты (finally). Жёсткий watchdog гарантирует завершение процесса.
 *
 * Запуск: node --import tsx scripts/smoke_fail_report_timeout.mjs  (~20 с)
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { HttpExecutionHooks } from '../apps/worker/src/http-hooks.ts';
import { ExternalRunUnknownError } from '../apps/worker/src/executor.ts';

// Синтетические ctx/token — никаких приватных данных.
const CTX = Object.freeze({ jobId: 'smoke-job-timeout', attemptId: 'smoke-att-timeout', fencingToken: 42, planHash: 'smoke-plan-hash' });
const SYNTHETIC_TOKEN = 'smoke-synthetic-token';

// Журнал сервера: пришедшие запросы и разрывы соединений.
const serverEvents = [];
let socketsDestroyed = 0;
let listenError = null;

const server = http.createServer((req, _res) => {
  const pathname = (req.url ?? '').split('?')[0];
  serverEvents.push({ kind: 'request', method: req.method, path: pathname });
  // Висеть должны только целевые POST-эндпоинты hooks; всё прочее — быстрый 404.
  if (!pathname.endsWith('/cancel') && !pathname.endsWith('/unknown')) {
    _res.writeHead(404, { 'content-type': 'application/json' });
    _res.end('{}');
    return;
  }
  // Не отвечаем: соединение висит до таймаута hooks. Фиксируем разрыв на уровне запроса
  // и сокета — события приходят асинхронно, после reject fetch (см. settleDisconnects).
  req.on('aborted', () => serverEvents.push({ kind: 'aborted', path: pathname }));
});
server.on('error', (error) => { listenError = error; });
server.on('connection', (socket) => {
  socket.on('close', () => { socketsDestroyed++; serverEvents.push({ kind: 'socket-closed' }); });
});

function listenOnLoopback(server) {
  return new Promise((resolve, reject) => {
    server.once('listening', () => {
      const address = server.address();
      if (address && typeof address === 'object') resolve(`http://127.0.0.1:${address.port}`);
      else reject(new Error('unexpected non-INET address'));
    });
    server.once('error', reject);
    // Порт 0 — ephemeral, выбор ОС; только loopback.
    server.listen(0, '127.0.0.1');
  });
}

function withDeadline(promise, ms, label) {
  let timer;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`DEADLINE_EXCEEDED:${label}`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/** События разрыва соединения приходят асинхронно после reject; ждём до 2 с. */
async function settleDisconnects(beforeIndex) {
  const deadline = performance.now() + 2_000;
  while (performance.now() < deadline) {
    const hasDisconnect = serverEvents.slice(beforeIndex).some((event) => event.kind === 'aborted' || event.kind === 'socket-closed');
    if (hasDisconnect) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

async function runCase(name, invoke) {
  const before = serverEvents.length;
  const startedAt = performance.now();
  let error;
  try {
    await withDeadline(invoke(), 14_000, name);
  } catch (caught) {
    error = caught;
  }
  const elapsedMs = performance.now() - startedAt;
  assert.ok(error, `${name}: вызов должен отклониться, а не завершиться успехом`);
  assert.ok(elapsedMs >= 9_000 && elapsedMs <= 16_000,
    `${name}: время ${elapsedMs.toFixed(0)} ms вне коридора 9–16 с (реальный таймаут 10 с)`);
  const requests = serverEvents.slice(before).filter((event) => event.kind === 'request' && event.method === 'POST');
  assert.equal(requests.length, 1, `${name}: ожидался ровно один POST, получено ${requests.length}`);
  assert.ok(await settleDisconnects(before), `${name}: ожидался разрыв соединения после abort`);
  return { error, elapsedMs, requests };
}

async function run() {
  const apiBaseUrl = await listenOnLoopback(server);
  const address = server.address();
  assert.equal(address.address, '127.0.0.1', 'сервер должен слушать только 127.0.0.1');
  assert.ok(listenError === null, `ошибка сервера: ${String(listenError)}`);

  // Реальный HttpExecutionHooks и реальный глобальный fetch — ничего не подменяем.
  const hooks = new HttpExecutionHooks(apiBaseUrl, SYNTHETIC_TOKEN);

  // --- fail: зависший POST /cancel → ExternalRunUnknownError по реальному таймауту ---
  const failResult = await runCase('fail', () => hooks.fail(CTX, new Error('SMOKE_BACKEND_FAILURE')));
  assert.ok(failResult.error instanceof ExternalRunUnknownError,
    `fail: ожидался ExternalRunUnknownError, получено ${failResult.error?.name}: ${failResult.error?.message}`);
  assert.match(failResult.error.message, /^FAILURE_REPORT_UNREACHABLE_/,
    `fail: ожидался FAILURE_REPORT_UNREACHABLE_*, получено: ${failResult.error.message}`);
  assert.equal(failResult.requests[0].path, `/v1/attempts/${CTX.attemptId}/cancel`,
    `fail: путь запроса ${failResult.requests[0].path}`);

  // --- unknown: зависший POST /unknown → отклонение по реальному таймауту ---
  const unknownResult = await runCase('unknown', () => hooks.unknown(CTX, new Error('SMOKE_OUTCOME_UNKNOWN')));
  assert.equal(unknownResult.error?.name, 'TimeoutError',
    `unknown: ожидался TimeoutError, получено ${unknownResult.error?.name}: ${unknownResult.error?.message}`);
  assert.equal(unknownResult.requests[0].path, `/v1/attempts/${CTX.attemptId}/unknown`,
    `unknown: путь запроса ${unknownResult.requests[0].path}`);

  // После abort новых запросов не было: всего ровно два POST за весь прогон.
  const allPosts = serverEvents.filter((event) => event.kind === 'request' && event.method === 'POST');
  assert.equal(allPosts.length, 2, `после abort новых запросов быть не должно, всего POST: ${allPosts.length}`);

  console.log(`PASS fail: отклонился ExternalRunUnknownError(${failResult.error.message}), время ${failResult.elapsedMs.toFixed(0)} ms, POST /cancel=1`);
  console.log(`PASS unknown: отклонился ${unknownResult.error.name}, время ${unknownResult.elapsedMs.toFixed(0)} ms, POST /unknown=1`);
  console.log(`PASS server: только 127.0.0.1:${address.port} (ephemeral), запросов=${serverEvents.filter((e) => e.kind === 'request').length}, разрывов=${socketsDestroyed}`);
  console.log('OK: smoke_fail_report_timeout — реальные таймауты fail/unknown в коридоре 9–16 с, по одному POST на endpoint');
}

// Жёсткий watchdog: два вызова по ~10 с + запас; гарантированное завершение процесса.
const WATCHDOG_MS = 45_000;
const watchdog = setTimeout(() => {
  console.error(`smoke_fail_report_timeout: процесс завис дольше ${WATCHDOG_MS} ms — force exit`);
  process.exit(2);
}, WATCHDOG_MS);

try {
  await run();
} catch (error) {
  console.error(`FAIL smoke_fail_report_timeout: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  // Закрываем только созданный сервер и его активные сокеты.
  server.closeAllConnections();
  await new Promise((resolve) => server.close(() => resolve()));
}
