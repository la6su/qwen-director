/**
 * Поведенческая проверка execute() + HttpExecutionHooks против РЕАЛЬНОГО http.createServer:
 * backend-failure попытки при зависшем POST /cancel и POST /unknown.
 *
 * Контракт (apps/worker/src/http-hooks.ts, оба таймаута реальные 10_000 мс):
 *   execute(): prepare → heartbeat(1) → submit → [heartbeat(2) → poll(failed)] → fail → unknown;
 *   hooks.fail:    POST /v1/attempts/:id/cancel с AbortSignal.timeout(10_000);
 *                  таймаут/сбой транспорта → ExternalRunUnknownError(FAILURE_REPORT_UNREACHABLE_*);
 *   hooks.unknown: POST /v1/attempts/:id/unknown с AbortSignal.timeout(10_000);
 *                  ошибка не проглатывается — propagate до execute, тот логирует и бросает failure.
 *
 * Симуляция backend-failure: тестовый адаптер poll → { state:'failed' }. Единственный мок —
 * внешний ExecutionAdapter (без ComfyUI/БД); hooks и execute() — production-код.
 * Реальный сервер на ephemeral 127.0.0.1: heartbeat отвечает 200, /cancel и /unknown
 * принимают запросы (фиксируются в журнале) но НЕ отвечают — соединение висит до таймаута.
 * Ожидаемо execute settles ≈ 20 с (два реальных таймаута), bounded deadline 30 с.
 *
 * Проверки: execute settle'ится под bounded deadline; ровно один POST /cancel и один
 * POST /unknown, в порядке cancel → unknown; adapter.submit ровно один раз (нет повторной
 * отправки backend); сервер слушает только ephemeral 127.0.0.1; cleanup listener/sockets/
 * таймеров выполняется даже при ошибке ассерта или зависании.
 *
 * Запуск: node --import tsx scripts/smoke_fail_report_http.mts
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { execute, ExternalRunUnknownError, type AttemptContext, type ExecutionAdapter } from '../apps/worker/src/executor.ts';
import { HttpExecutionHooks } from '../apps/worker/src/http-hooks.ts';

const BACKEND_FAILURE_MESSAGE = 'SMOKE_BACKEND_EXECUTION_ERROR';
const DEADLINE_MS = 30_000;           // bounded deadline для всего сценария (ожидаемо ~20 с)

type ServerEvent = { method: string | undefined; url: string | undefined };
type Phase = 'idle' | 'listening' | 'running' | 'done';

const serverEvents: ServerEvent[] = [];
let submitCount = 0;
let pollCount = 0;
let phase: Phase = 'idle';
let settleElapsedMs: number | undefined;
let settledFailure: unknown;
let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

const ctx: AttemptContext = { jobId: 'job-smoke-fail-report-http', attemptId: 'att-smoke-fail-report-http', fencingToken: 7, planHash: 'plan-hash-smoke' };

// Единственный мок — внешний ExecutionAdapter. submit/poll имитируют backend;
// hooks и execute() — реальный production-код.
const adapter: ExecutionAdapter = {
  async prepare() {},
  async submit(): Promise<{ externalRunId: string }> {
    submitCount++;
    return { externalRunId: 'backend-run-smoke-fail-report-http' };
  },
  async poll(): Promise<{ state: 'failed'; error: string }> {
    pollCount++;
    return { state: 'failed', error: BACKEND_FAILURE_MESSAGE };
  },
  async collect(): Promise<unknown> { throw new Error('collect must not run on failed execution'); },
  async cancel(): Promise<void> { throw new Error('adapter.cancel must not run — failure path uses hooks.fail'); },
};

// Реальный сервер: heartbeat отвечает; /cancel и /unknown принимают запрос, но не отвечают.
const server = http.createServer((req, res) => {
  serverEvents.push({ method: req.method, url: req.url });
  // req.url в Node — относительный путь ('/v1/attempts/:id/cancel'); парсим вручную.
  const pathname = (req.url ?? '').split('?')[0];
  if (pathname.endsWith('/heartbeat')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
    return;
  }
  if (pathname.endsWith('/cancel') || pathname.endsWith('/unknown')) return; // висит до таймаута hooks
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{}');
});

function listen(server: http.Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const address = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    deadlineTimer = setTimeout(() => reject(new Error(`DEADLINE_EXCEEDED:${label}`)), ms);
    promise.then(
      (value) => { clearTimeout(deadlineTimer); resolve(value); },
      (error) => { clearTimeout(deadlineTimer); reject(error); },
    );
  });
}

async function run(): Promise<void> {
  const apiBaseUrl = await listen(server);
  phase = 'listening';
  const hooks = new HttpExecutionHooks(apiBaseUrl);

  // execute() должен settle'иться под bounded deadline; реальные таймауты ~10 с × 2.
  const startedAt = Date.now();
  let settled: unknown;
  try {
    settled = await withDeadline(execute(ctx, adapter, hooks), DEADLINE_MS, 'execute');
  } catch (error) {
    settledFailure = error;
  }
  settleElapsedMs = Date.now() - startedAt;

  // execute обязан бросить backend-failure, а не висеть и не «успеть».
  assert.ok(settled === undefined, `execute должен отклониться (получено ${String(settled)})`);
  const failure = settledFailure instanceof Error ? settledFailure : null;
  assert.ok(failure, 'execute должен отклониться с ошибкой');
  // При зависшем /cancel hooks.fail → ExternalRunUnknownError(FAILURE_REPORT_UNREACHABLE_*):
  // execute маршрутизирует в unknown (тоже виснет до таймаута), логирует и бросает его.
  assert.ok(failure instanceof ExternalRunUnknownError, `ожидаем ExternalRunUnknownError, получено ${failure.name}: ${failure.message}`);
  assert.equal(failure.code, 'EXTERNAL_SUBMIT_UNKNOWN');
  assert.match(failure.message, /^FAILURE_REPORT_UNREACHABLE_/, `ожидаем FAILURE_REPORT_UNREACHABLE_*, получено: ${failure.message}`);

  // Ровно один POST /cancel и один POST /unknown, в порядке cancel → unknown.
  // (heartbeat'ы — тоже POST, поэтому фильтруем по суффиксу пути.)
  const posts = serverEvents.filter((event) => event.method === 'POST');
  const cancels = posts.filter((event) => event.url?.endsWith('/cancel'));
  const unknowns = posts.filter((event) => event.url?.endsWith('/unknown'));
  assert.equal(cancels.length, 1, `ожидаем ровно один POST /cancel, получено ${cancels.length}`);
  assert.equal(unknowns.length, 1, `ожидаем ровно один POST /unknown, получено ${unknowns.length}`);
  assert.ok(posts[2]?.url?.endsWith('/cancel'), `третий POST должен быть /cancel, получено ${String(posts[2]?.url)}`);
  assert.ok(posts[3]?.url?.endsWith('/unknown'), `четвёртый POST должен быть /unknown, получено ${String(posts[3]?.url)}`);

  // Нет повторной отправки backend: submit ровно один раз.
  assert.equal(submitCount, 1, `adapter.submit должен вызываться ровно один раз, получено ${submitCount}`);
  assert.equal(pollCount, 1, 'adapter.poll должен вызываться ровно один раз');

  // Heartbeat'ы до submit и перед poll — оба отвечают 200.
  const heartbeats = serverEvents.filter((event) => event.url?.endsWith('/heartbeat'));
  assert.equal(heartbeats.length, 2, `ожидаем два heartbeat, получено ${heartbeats.length}`);

  // Сервер слушает только ephemeral 127.0.0.1.
  const address = server.address() as AddressInfo;
  assert.equal(address.address, '127.0.0.1', 'сервер должен слушать только 127.0.0.1');

  console.log(`PASS execute settled: ${settleElapsedMs} ms, failure=${failure.name}: ${failure.message}`);
  console.log(`PASS bounded deadline ${DEADLINE_MS} ms не превышен (ожидаемо ~20 с при реальных таймаутах 10 с)`);
  console.log(`PASS posts: cancel=1 unknown=1, order cancel→unknown; submit=${submitCount}, poll=${pollCount}, heartbeat=${heartbeats.length}`);
  console.log(`PASS server: http://127.0.0.1:${address.port} (ephemeral), events=${serverEvents.length}`);
}

// Ожидаемо ~20 с; если зависло — жёсткий kill после deadline + запас, чтобы не держать процесс.
const watchdog = setTimeout(() => {
  console.error(`smoke_fail_report_http: process hung beyond ${DEADLINE_MS + 5_000} ms — force exit`);
  process.exit(2);
}, DEADLINE_MS + 5_000);

try {
  phase = 'running';
  await run();
  phase = 'done';
  console.log('OK: smoke_fail_report_http — execute settles under bounded deadline, single cancel+unknown in order, no duplicate backend submit');
} catch (error) {
  console.error(`FAIL smoke_fail_report_http (${phase}): ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  if (deadlineTimer) clearTimeout(deadlineTimer);
  // Cleanup: закрыть listener и активные сокеты даже при ошибке или зависании.
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}