/**
 * Поведенческая проверка HttpExecutionHooks.fail и HttpExecutionHooks.unknown:
 * как worker сообщает API о сбое попытки и о неопределённом исходе.
 *
 * Контракт fail (POST /cancel):
 *   2xx                      — успех, без ошибки;
 *   409                      — ExternalRunUnknownError('FAILURE_REPORT_REJECTED_409');
 *   5xx и сетевой сбой/таймаут — ExternalRunUnknownError (execute может вызвать unknown);
 *   прочие 4xx               — явная ошибка отчёта (не unknown).
 * Ровно один POST, без повторов; вызов ограничен AbortSignal.timeout(10_000).
 *
 * Контракт unknown (POST /unknown):
 *   2xx                      — успех, без ошибки;
 *   не-2xx                   — явная ошибка UNKNOWN_SUBMIT_RECORD_FAILED_<status>, не unknown;
 *   зависшее соединение      — запрос прерывается таймаутом (signal задан и abortable),
 *                              unknown отклоняется, а не висит бесконечно.
 * Ровно один POST, без повторов; вызов ограничен AbortSignal.timeout(10_000).
 *
 * Без сети и сервисов: контролируемый mock fetch. Сетевой сбой и AbortError имитируются
 * выбросом ошибок — это НЕ проверка реального сетевого тайм-аута, только поведение hooks
 * на такие исключения. Мок AbortSignal.timeout возвращает сигнал, который немедленно
 * прерывается (имитация истёкшего тайм-аута без долгого реального ожидания); оригинал
 * восстанавливается в finally.
 *
 * Запуск: node --import tsx scripts/smoke_fail_report.mts
 */
import assert from 'node:assert/strict';
import { HttpExecutionHooks } from '../apps/worker/src/http-hooks.ts';
import { ExternalRunUnknownError, type AttemptContext } from '../apps/worker/src/executor.js';

// --- Controlled fetch mock -------------------------------------------------
type FetchCall = { url: string; method: string | undefined; body: unknown; signal: AbortSignal | undefined };

const calls: FetchCall[] = [];
type Behavior = () => Promise<Response> | never;
let nextBehavior: Behavior = () => new Response('{}', { status: 200 });

function installFetchMock(): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method, body: init?.body, signal: init?.signal });
    return nextBehavior();
  }) as typeof fetch;
}

installFetchMock();

const ctx: AttemptContext = { jobId: 'job-1', attemptId: 'att-1', fencingToken: 7, planHash: 'plan-hash' };
const hooks = new HttpExecutionHooks('http://api.invalid'); // never actually dialed: fetch is mocked

function resetCalls(): void { calls.length = 0; }

// --- Cases ------------------------------------------------------------------

async function caseSuccess(): Promise<void> {
  nextBehavior = () => new Response('{}', { status: 200 });
  resetCalls();
  await hooks.fail(ctx, new Error('backend failed'));
  assert.equal(calls.length, 1, '2xx: ровно один POST');
  assert.equal(calls[0].method, 'POST', '2xx: метод POST');
}

async function caseConflict(): Promise<void> {
  nextBehavior = () => new Response('{}', { status: 409 });
  resetCalls();
  await assert.rejects(hooks.fail(ctx, new Error('backend failed')), (error: unknown) => {
    assert.ok(error instanceof ExternalRunUnknownError, `409: ожидается ExternalRunUnknownError, получено ${String(error)}`);
    assert.equal((error as ExternalRunUnknownError).message, 'FAILURE_REPORT_REJECTED_409');
    return true;
  });
  assert.equal(calls.length, 1, '409: ровно один POST, без повторов');
}

async function caseServerError(): Promise<void> {
  nextBehavior = () => new Response('{}', { status: 503 });
  resetCalls();
  await assert.rejects(hooks.fail(ctx, new Error('backend failed')), (error: unknown) => {
    assert.ok(error instanceof ExternalRunUnknownError, `503: ожидается ExternalRunUnknownError, получено ${String(error)}`);
    return true;
  });
  assert.equal(calls.length, 1, '503: ровно один POST, без повторов');
}

async function caseClientError(): Promise<void> {
  nextBehavior = () => new Response('{}', { status: 401 });
  resetCalls();
  await assert.rejects(hooks.fail(ctx, new Error('backend failed')), (error: unknown) => {
    assert.ok(!(error instanceof ExternalRunUnknownError), `401: явная ошибка отчёта, не unknown, получено ${String(error)}`);
    return true;
  });
  assert.equal(calls.length, 1, '401: ровно один POST');
}

async function caseNetworkThrow(): Promise<void> {
  nextBehavior = () => { throw new TypeError('fetch failed'); };
  resetCalls();
  await assert.rejects(hooks.fail(ctx, new Error('backend failed')), (error: unknown) => {
    assert.ok(error instanceof ExternalRunUnknownError, `сетевой сбой: ожидается ExternalRunUnknownError, получено ${String(error)}`);
    return true;
  });
  assert.equal(calls.length, 1, 'сетевой сбой: ровно один POST, без повторов');
}

async function caseAbortError(): Promise<void> {
  // Имитация тайм-аута через AbortError — НЕ проверка реального сетевого тайм-аута.
  const abortError = new DOMException('The operation was aborted', 'AbortError');
  nextBehavior = () => { throw abortError; };
  resetCalls();
  await assert.rejects(hooks.fail(ctx, new Error('backend failed')), (error: unknown) => {
    assert.ok(error instanceof ExternalRunUnknownError, `AbortError: ожидается ExternalRunUnknownError, получено ${String(error)}`);
    return true;
  });
  assert.equal(calls.length, 1, 'AbortError: ровно один POST, без повторов');
}

// --- unknown() cases ---------------------------------------------------------

async function caseUnknownSuccess(): Promise<void> {
  nextBehavior = () => new Response('{}', { status: 200 });
  resetCalls();
  await hooks.unknown(ctx, new Error('outcome uncertain'));
  assert.equal(calls.length, 1, 'unknown 2xx: ровно один POST');
  assert.equal(calls[0].method, 'POST', 'unknown 2xx: метод POST');
  assert.ok(calls[0].url.endsWith('/unknown'), `unknown 2xx: URL оканчивается на /unknown, получено ${calls[0].url}`);
}

async function caseUnknownNonOk(): Promise<void> {
  // не-2xx: явная ошибка записи unknown, НЕ ExternalRunUnknownError (исходный контракт сохранён).
  nextBehavior = () => new Response('{}', { status: 500 });
  resetCalls();
  await assert.rejects(hooks.unknown(ctx, new Error('outcome uncertain')), (error: unknown) => {
    assert.ok(!(error instanceof ExternalRunUnknownError), `unknown 500: явная ошибка, не unknown, получено ${String(error)}`);
    assert.equal((error as Error).message, 'UNKNOWN_SUBMIT_RECORD_FAILED_500');
    return true;
  });
  assert.equal(calls.length, 1, 'unknown 500: ровно один POST, без повторов');
}

async function caseUnknownSignalProvided(): Promise<void> {
  // Ключевая проверка гипотезы: init.signal должен быть задан (timeout-сигнал), иначе
  // зависшее соединение держит execute() бесконечно. Мок AbortSignal.timeout заменяется
  // на сигнал, который уже прерван (имитация истёкшего тайм-аута без реального ожидания);
  // оригинал восстанавливается в finally.
  const originalTimeout = AbortSignal.timeout;
  try {
    AbortSignal.timeout = ((ms: number) => {
      assert.equal(ms, 10_000, `unknown: ожидается тайм-аут 10 секунд, получено ${ms}`);
      const controller = new AbortController();
      controller.abort(new DOMException('The operation was aborted', 'TimeoutError'));
      return controller.signal;
    }) as typeof AbortSignal.timeout;
    // Мок fetch «висит», пока не придёт abort: если signal не задан — запрос виснет.
    nextBehavior = () => new Promise<Response>((_resolve, reject) => {
      const signal = calls[0]?.signal;
      if (signal?.aborted) { reject(signal.reason); return; }
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    resetCalls();
    await assert.rejects(hooks.unknown(ctx, new Error('outcome uncertain')), (error: unknown) => {
      assert.equal((error as Error).name, 'TimeoutError', `зависший запрос: ожидается отклонение по тайм-ауту, получено ${String(error)}`);
      return true;
    });
    assert.equal(calls.length, 1, 'тайм-аут: ровно один POST, без повторов');
    const signal = calls[0].signal;
    assert.ok(signal, 'unknown: init.signal задан (защита от зависшего соединения)');
    assert.equal(typeof signal?.addEventListener, 'function', 'unknown: signal abortable');
  } finally {
    AbortSignal.timeout = originalTimeout;
  }
}

async function caseUnknownAbortRespected(): Promise<void> {
  // Прерывание запроса: fetch уважает init.signal и отклоняется при abort.
  // Мок AbortSignal.timeout возвращает сигнал, прерванный немедленно (без долгого ожидания).
  const originalTimeout = AbortSignal.timeout;
  try {
    AbortSignal.timeout = (() => {
      const controller = new AbortController();
      controller.abort(new DOMException('The operation was aborted', 'AbortError'));
      return controller.signal;
    }) as typeof AbortSignal.timeout;
    nextBehavior = () => new Promise<Response>((_resolve, reject) => {
      const signal = calls[0]?.signal;
      if (signal?.aborted) { reject(signal.reason); return; }
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    resetCalls();
    await assert.rejects(hooks.unknown(ctx, new Error('outcome uncertain')), (error: unknown) => {
      assert.equal((error as Error).name, 'AbortError', `прерванный запрос: ожидается отклонение AbortError, получено ${String(error)}`);
      return true;
    });
    assert.equal(calls.length, 1, 'abort: ровно один POST, без повторов');
    assert.ok(calls[0].signal, 'unknown: init.signal задан и запрос прерван по нему');
  } finally {
    AbortSignal.timeout = originalTimeout;
  }
}

// --- Run --------------------------------------------------------------------

const cases: Array<[string, () => Promise<void>]> = [
  ['2xx — успех', caseSuccess],
  ['409 — ExternalRunUnknownError', caseConflict],
  ['503 — ExternalRunUnknownError', caseServerError],
  ['401 — явная ошибка отчёта', caseClientError],
  ['сетевой сбой — ExternalRunUnknownError', caseNetworkThrow],
  ['AbortError (имитация) — ExternalRunUnknownError', caseAbortError],
  ['unknown 2xx — успех', caseUnknownSuccess],
  ['unknown не-2xx — явная ошибка записи', caseUnknownNonOk],
  ['unknown: signal задан, зависший запрос прерывается таймаутом', caseUnknownSignalProvided],
  ['unknown: прерванный запрос отклоняется (AbortError)', caseUnknownAbortRespected],
];

let failures = 0;
for (const [name, run] of cases) {
  try {
    await run();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

if (failures > 0) {
  console.error(`smoke_fail_report: ${failures}/${cases.length} сценариев не пройдено`);
  process.exit(1);
}
console.log('smoke_fail_report: все сценарии пройдены');