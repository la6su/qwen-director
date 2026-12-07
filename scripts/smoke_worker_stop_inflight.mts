// Диагностика поведения WorkerLoop.stop() при in-flight claim и executor.
//
// Наблюдаемое поведение (loop.ts, HEAD a3f0dbd):
//   - runOnce() проверяет stopped ТОЛЬКО до запроса claim (строка 18).
//   - stop() лишь ставит флаг; on-going runOnce не прерывается.
//   - После получения успешного ответа claim executor вызывается без
//     повторной проверки stopped.
//   - Следующий runOnce() после stop() возвращает 'idle' без запроса.
//   - Executor, запущенный до stop(), не прерывается: stop() не влияет
//     на уже активную работу (нет abort-сигнала executor'у).
//
// Тест документирует наблюдаемое поведение, а не утверждает его багом.
// Никаких реальных API/DB/GPU — только synthetic mock и deferred.

import assert from 'node:assert/strict';
import { WorkerLoop, type ClaimedJob } from '../apps/worker/src/loop.ts';

// --- Утилиты для deferred ---------------------------------------------------
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

// --- Synthetic job ----------------------------------------------------------
const SYNTHETIC_JOB: ClaimedJob = {
  jobId: 'synthetic-job-1',
  attemptId: 'attempt-1',
  fencingToken: 1,
  planHash: 'sha256:synthetic',
};

// ============================================================================
// Сценарий 1: runOnce с deferred claim; stop() до ответа; затем успешный ответ.
// Наблюдаем: вызывается ли executor после stop и сколько claim-запросов было.
// ============================================================================
{
  const claimGate = deferred<{ status: number; ok: boolean; json: () => Promise<ClaimedJob> }>();
  let claimCount = 0;
  let executorCalled = false;

  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (_url: string | URL | Request, _init?: RequestInit) => {
      claimCount++;
      return claimGate.promise;
    };

    const loop = new WorkerLoop(
      { apiBaseUrl: 'http://mock-api', nodeId: 'node-1' },
      async (_job: ClaimedJob) => { executorCalled = true; },
    );

    // Запускаем runOnce — claim уходит и висит на gate.
    const runPromise = loop.runOnce();
    await flush(); // убеждаемся, что fetch был вызван

    assert.equal(claimCount, 1, 'один claim-запрос отправлен');

    // Вызываем stop() пока claim ещё in-flight.
    loop.stop();

    // Разрешаем ответ успешным synthetic job.
    claimGate.resolve({
      status: 200,
      ok: true,
      json: async () => SYNTHETIC_JOB,
    });

    const result = await runPromise;

    // Наблюдаемое поведение: executor вызывается после stop(), потому что
    // runOnce проверяет stopped только до claim, а не после получения ответа.
    assert.equal(executorCalled, true,
      'executor вызывается после stop() — runOnce не перепроверяет stopped после claim');
    assert.equal(result, 'claimed', 'runOnce возвращает claimed');
    assert.equal(claimCount, 1, 'ровно один claim-запрос (stop не отменяет in-flight)');

    console.log('Сценарий 1 OK: executor вызван после stop() при in-flight claim; claimCount=1');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// ============================================================================
// Сценарий 2: runOnce после stop() — должен вернуть 'idle' без нового запроса.
// ============================================================================
{
  let claimCount = 0;

  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (_url: string | URL | Request, _init?: RequestInit) => {
      claimCount++;
      return { status: 204, ok: true };
    };

    const loop = new WorkerLoop(
      { apiBaseUrl: 'http://mock-api', nodeId: 'node-1' },
      async (_job: ClaimedJob) => {},
    );

    loop.stop();
    const result = await loop.runOnce();

    assert.equal(result, 'idle', 'runOnce после stop() возвращает idle');
    assert.equal(claimCount, 0, 'никакого нового claim-запроса после stop()');

    console.log('Сценарий 2 OK: runOnce после stop() — idle, claimCount=0');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// ============================================================================
// Сценарий 3: executor запущен до stop(); stop() не прерывает активную работу.
// Executor висит на gate; stop() вызывается; executor должен завершиться
// только когда мы разрешим его gate (сигнал завершения mock).
// ============================================================================
{
  const claimGate = deferred<{ status: number; ok: boolean; json: () => Promise<ClaimedJob> }>();
  const executorGate = deferred<void>();
  let executorFinished = false;
  let executorStarted = false;

  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (_url: string | URL | Request, _init?: RequestInit) => {
      return claimGate.promise;
    };

    const loop = new WorkerLoop(
      { apiBaseUrl: 'http://mock-api', nodeId: 'node-1' },
      async (_job: ClaimedJob) => {
        executorStarted = true;
        await executorGate.promise; // имитируем долгую работу
        executorFinished = true;
      },
    );

    // Запускаем runOnce, разрешаем claim.
    const runPromise = loop.runOnce();
    await flush();

    claimGate.resolve({
      status: 200,
      ok: true,
      json: async () => SYNTHETIC_JOB,
    });

    // Ждём пока executor начнёт работу.
    await flush();
    assert.equal(executorStarted, true, 'executor начал работу');
    assert.equal(executorFinished, false, 'executor ещё не завершился');

    // Вызываем stop() пока executor активен.
    loop.stop();
    await flush();

    // Наблюдаемое поведение: stop() не прерывает executor — он всё ещё висит.
    assert.equal(executorFinished, false,
      'stop() не прервал уже активный executor (нет abort-механизма)');

    // Сигнал завершения mock: разрешаем executor.
    executorGate.resolve();
    const result = await runPromise;

    assert.equal(executorFinished, true, 'executor завершился после разрешения gate');
    assert.equal(result, 'claimed', 'runOnce вернул claimed');

    console.log('Сценарий 3 OK: stop() не прервал активный executor; executor завершился по сигналу mock');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

console.log('\nВсе сценарии завершены. Наблюдаемое поведение задокументировано.');