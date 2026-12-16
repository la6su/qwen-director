// Поведенческая проверка жизненного цикла опроса задачи (job-polling.ts).
// Контролируемые таймеры и ответы; без внешних зависимостей и сервисов.
import assert from 'node:assert/strict';
import { JobPollController, jobStateLabel, isTerminalJobState } from '../apps/web/src/job-polling.ts';

// --- Контролируемый таймер ---------------------------------------------
class FakeClock {
  private nextId = 1;
  readonly intervals = new Map<number, { callback: () => void; intervalMs: number }>();
  cleared: number[] = [];

  setTimer(callback: () => void, intervalMs: number): number {
    const id = this.nextId++;
    this.intervals.set(id, { callback, intervalMs });
    return id;
  }

  clearTimer(timer: unknown): void {
    this.cleared.push(timer as number);
    this.intervals.delete(timer as number);
  }

  get activeCount(): number { return this.intervals.size; }

  tick(id: number): void {
    const entry = this.intervals.get(id);
    assert.ok(entry, `таймер ${id} не активен`);
    entry.callback();
  }

  tickAll(): void {
    for (const id of [...this.intervals.keys()]) this.tick(id);
  }
}

// --- Контролируемые ответы ----------------------------------------------
interface DeferredResponse {
  ok: boolean;
  json: () => Promise<Record<string, unknown>>;
}

function jsonResponse(state: string, extra: Record<string, unknown> = {}): DeferredResponse {
  return { ok: true, json: async () => ({ state, ...extra }) };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

// Ждать N микротиков (для обработки abort-событий и finally).
const tickMicrotasks = async (n: number): Promise<void> => {
  for (let i = 0; i < n; i++) await flush();
};

function makeController(clock: FakeClock, responses: Array<DeferredResponse | Error>, events: Array<{ type: string; jobId: string; snapshot?: { state: string } }>) {
  let callIndex = 0;
  const requestedJobIds: string[] = [];
  const controller = new JobPollController({
    fetchJob: async (jobId) => {
      requestedJobIds.push(jobId);
      const next = responses[callIndex++];
      if (next instanceof Error) throw next;
      return next;
    },
    setTimer: (callback, intervalMs) => clock.setTimer(callback, intervalMs),
    clearTimer: (timer) => clock.clearTimer(timer),
    onEvent: (event) => { events.push(event as { type: string; jobId: string; snapshot?: { state: string } }); },
  });
  return { controller, requestedJobIds };
}

// --- Сценарий 1: воспроизведение исходного бага --------------------------
{
  const clock = new FakeClock();
  const events: Array<{ type: string; jobId: string; snapshot?: { state: string } }> = [];
  const { controller, requestedJobIds } = makeController(clock, [
    jsonResponse('running'), jsonResponse('running'), jsonResponse('succeeded'),
  ], events);

  controller.start('job-A');
  assert.equal(clock.activeCount, 1, 'после первого старта активен один таймер');
  const timerA = [...clock.intervals.keys()][0];
  clock.tick(timerA);
  await flush();

  controller.start('job-B');
  assert.equal(clock.cleared.length, 1, 'старый таймер A очищен при перезапуске');
  assert.equal(clock.activeCount, 1, 'после перезапуска снова ровно один активный таймер');
  const timerB = [...clock.intervals.keys()][0];
  assert.notEqual(timerB, timerA, 'таймер B — новый, не переиспользованный');

  clock.tick(timerB);
  await flush();
  clock.tick(timerB);
  await flush();

  assert.deepEqual(requestedJobIds, ['job-A', 'job-B', 'job-B'], 'после перезапуска запрашивается только B');
  assert.equal(controller.activeJobId, null, 'терминальное состояние остановило опрос');
  assert.equal(clock.activeCount, 0, 'таймер очищен после терминального состояния');
  const states = events.filter((event) => event.type === 'state').map((event) => event.snapshot?.state);
  assert.deepEqual(states, ['running', 'running', 'succeeded'], 'события только по задаче B: два тика и терминальный ответ');
}

// --- Сценарий 2: запоздавший ответ A не изменяет состояние B -------------
{
  const clock = new FakeClock();
  const events: Array<{ type: string; jobId: string; snapshot?: { state: string } }> = [];
  let resolveA: ((value: DeferredResponse) => void) | undefined;
  const aPending = new Promise<DeferredResponse>((resolve) => { resolveA = resolve; });
  let callIndex = 0;
  const requestedJobIds: string[] = [];
  const controller = new JobPollController({
    fetchJob: async (jobId) => {
      requestedJobIds.push(jobId);
      callIndex += 1;
      if (callIndex === 1) return aPending;
      return jsonResponse('running');
    },
    setTimer: (callback, intervalMs) => clock.setTimer(callback, intervalMs),
    clearTimer: (timer) => clock.clearTimer(timer),
    onEvent: (event) => { events.push(event as { type: string; jobId: string; snapshot?: { state: string } }); },
  });

  controller.start('job-A');
  const timerA = [...clock.intervals.keys()][0];
  clock.tick(timerA);
  await flush();

  controller.start('job-B');
  const timerB = [...clock.intervals.keys()][0];
  clock.tick(timerB);
  await flush();
  assert.equal(events.length, 1, 'состояние обновлено только ответом B');
  assert.equal(events[0].snapshot?.state, 'running');

  resolveA!(jsonResponse('succeeded'));
  await flush();
  assert.equal(events.length, 1, 'запоздавший ответ A не создал события');
  assert.equal(controller.activeJobId, 'job-B', 'опрос всё ещё привязан к B');
  assert.equal(clock.activeCount, 1, 'таймер B не остановлен ответом A');
}

// --- Сценарий 3: запоздавший ответ после unmount -------------------------
{
  const clock = new FakeClock();
  const events: Array<{ type: string; jobId: string; snapshot?: { state: string } }> = [];
  let resolveA: ((value: DeferredResponse) => void) | undefined;
  const aPending = new Promise<DeferredResponse>((resolve) => { resolveA = resolve; });
  const controller = new JobPollController({
    fetchJob: async () => aPending,
    setTimer: (callback, intervalMs) => clock.setTimer(callback, intervalMs),
    clearTimer: (timer) => clock.clearTimer(timer),
    onEvent: (event) => { events.push(event as { type: string; jobId: string; snapshot?: { state: string } }); },
  });

  controller.start('job-A');
  const timerA = [...clock.intervals.keys()][0];
  clock.tick(timerA);
  await flush();

  controller.stop();
  assert.equal(clock.activeCount, 0, 'unmount остановил таймер');
  assert.equal(controller.isRunning, false);
  assert.equal(events.length, 1, 'stop эмитил одно событие остановки');
  assert.equal(events[0].type, 'stopped');

  resolveA!(jsonResponse('succeeded'));
  await flush();
  assert.equal(events.length, 1, 'ответ после unmount не создал нового события');
  assert.equal(events[0].type, 'stopped', 'состояние не изменилось: только событие остановки');
}

// --- Сценарий 4: перекрытие запросов внутри одного опроса ----------------
{
  const clock = new FakeClock();
  const events: Array<{ type: string; jobId: string; snapshot?: { state: string } }> = [];
  let resolveFirst: ((value: DeferredResponse) => void) | undefined;
  const firstPending = new Promise<DeferredResponse>((resolve) => { resolveFirst = resolve; });
  let callIndex = 0;
  const requestedJobIds: string[] = [];
  const controller = new JobPollController({
    fetchJob: async (jobId) => {
      requestedJobIds.push(jobId);
      callIndex += 1;
      return callIndex === 1 ? firstPending : jsonResponse('running');
    },
    setTimer: (callback, intervalMs) => clock.setTimer(callback, intervalMs),
    clearTimer: (timer) => clock.clearTimer(timer),
    onEvent: (event) => { events.push(event as { type: string; jobId: string; snapshot?: { state: string } }); },
  });

  controller.start('job-A');
  const timer = [...clock.intervals.keys()][0];
  clock.tick(timer);
  await flush();
  clock.tick(timer);
  await flush();
  assert.equal(requestedJobIds.length, 1, 'второй тик не отправил запрос при перекрытии');

  resolveFirst!(jsonResponse('running'));
  await flush();
  clock.tick(timer);
  await flush();
  assert.equal(requestedJobIds.length, 2, 'после завершения перекрытия запросы возобновились');
  assert.equal(events.length, 2);
}

// --- Сценарий 5: повторный запуск той же задачи --------------------------
{
  const clock = new FakeClock();
  const events: Array<{ type: string; jobId: string; snapshot?: { state: string } }> = [];
  const { controller, requestedJobIds } = makeController(clock, [
    jsonResponse('queued'), jsonResponse('running'),
  ], events);

  controller.start('job-A');
  const timerA = [...clock.intervals.keys()][0];
  clock.tick(timerA);
  await flush();

  controller.start('job-A');
  assert.equal(clock.cleared.length, 1, 'старый таймер очищен при повторном запуске');
  assert.equal(clock.activeCount, 1);
  const timerA2 = [...clock.intervals.keys()][0];
  clock.tick(timerA2);
  await flush();
  assert.deepEqual(requestedJobIds, ['job-A', 'job-A']);
  assert.equal(events.at(-1)?.snapshot?.state, 'running');
}

// --- Сценарий 6: метки состояний -----------------------------------------
{
  assert.equal(jobStateLabel('reconciling'), 'Требует проверки');
  assert.equal(jobStateLabel('queued'), 'В очереди');
  assert.equal(jobStateLabel('running'), 'Выполняется');
  assert.equal(jobStateLabel('succeeded'), 'Готова');
  assert.equal(jobStateLabel('failed'), 'Ошибка');
  assert.equal(jobStateLabel('cancelled'), 'Отменена');
  assert.equal(jobStateLabel('awaiting_approval'), 'Ожидает утверждения');
  assert.equal(jobStateLabel('needs_attention'), 'Требует внимания');
  assert.equal(jobStateLabel('unknown'), 'Результат не подтверждён', 'служебное состояние попыток');
  assert.equal(jobStateLabel('unknown-state'), 'unknown-state', 'неизвестное состояние отображается как есть');
  assert.equal(isTerminalJobState('succeeded'), true);
  assert.equal(isTerminalJobState('failed'), true);
  assert.equal(isTerminalJobState('cancelled'), true);
  assert.equal(isTerminalJobState('reconciling'), false, 'reconciling не терминальное: опрос продолжается');
}

// --- Сценарий 7: reconciling остаётся наблюдаемым ------------------------
{
  const clock = new FakeClock();
  const events: Array<{ type: string; jobId: string; snapshot?: { state: string } }> = [];
  const { controller } = makeController(clock, [
    jsonResponse('reconciling'), jsonResponse('succeeded'),
  ], events);

  controller.start('job-A');
  const timer = [...clock.intervals.keys()][0];
  clock.tick(timer);
  await flush();
  assert.equal(events[0].snapshot?.state, 'reconciling', 'reconciling передано в UI');
  assert.equal(clock.activeCount, 1, 'опрос не остановлен на reconciling');
  assert.equal(controller.isRunning, true);

  clock.tick(timer);
  await flush();
  assert.equal(events[1].snapshot?.state, 'succeeded');
  assert.equal(clock.activeCount, 0, 'после терминального состояния таймер очищен');
}

// --- Сценарий 8: сетевая ошибка не прерывает опрос -----------------------
{
  const clock = new FakeClock();
  const events: Array<{ type: string; jobId: string; snapshot?: { state: string } }> = [];
  let callIndex = 0;
  const controller = new JobPollController({
    fetchJob: async () => {
      callIndex += 1;
      if (callIndex === 1) throw new Error('network down');
      return jsonResponse('running');
    },
    setTimer: (callback, intervalMs) => clock.setTimer(callback, intervalMs),
    clearTimer: (timer) => clock.clearTimer(timer),
    onEvent: (event) => { events.push(event as { type: string; jobId: string; snapshot?: { state: string } }); },
  });

  controller.start('job-A');
  const timer = [...clock.intervals.keys()][0];
  clock.tick(timer);
  await flush();
  assert.equal(events.length, 0, 'ошибка не создала событие');
  assert.equal(clock.activeCount, 1, 'таймер жив после ошибки');
  clock.tick(timer);
  await flush();
  assert.equal(events.length, 1);
  assert.equal(events[0].snapshot?.state, 'running');
}


// =====================================================================
// СЦЕНАРИИ 9–10: ТАЙМАУТ ЗАПРОСА И ABORT — НЕЗАВИСИМЫЕ ПРОВЕРКИ
// =====================================================================
//
// Ключевое ограничение: epoch НЕ меняется при timeout (только start/stop/invalidate).
// Поэтому guard `sessionEpoch !== this.epoch` НЕ отскает запоздавший ответ, если
// fetch/json игнорирует abort и разрешается позже с данными.
//
// Сценарий 9 проверяет корректное поведение при уважении abort: reject при отмене →
// inFlight сбрасывается в finally → следующий тик работает.
//
// Сценарий 10 проверяет, что json() после abort не создаёт событие succeeded,
// даже если промис разрешается позже (проверка signal.aborted ДО onEvent).
// =====================================================================

// --- Сценарий 9: зависший fetch с реальным abort, следующий тик работает --
// Первый запрос «висит» до отмены по таймауту. После reject inFlight сбрасывается,
// второй тик отправляет новый запрос и получает ответ.
{
  const clock = new FakeClock();
  const events: Array<{ type: string; jobId: string; snapshot?: { state: string } }> = [];
  let callIndex = 0;
  const requestedJobIds: string[] = [];
  const abortSignals: AbortSignal[] = [];

  // Мок fetch, который реагирует на abort: первый запрос «висит» до отмены.
  const controller = new JobPollController({
    fetchJob: (jobId, signal) => {
      requestedJobIds.push(jobId);
      if (signal) abortSignals.push(signal);
      callIndex += 1;

      if (callIndex === 1) {
        // Первый запрос зависает: резолвится только при abort.
        return new Promise<DeferredResponse>((resolve, reject) => {
          const onAbort = () => reject(new Error('aborted'));
          if (signal?.aborted) { onAbort(); return; }
          signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      // Последующие запросы возвращают ответ немедленно.
      return Promise.resolve(jsonResponse('running'));
    },
    setTimer: (callback, intervalMs) => clock.setTimer(callback, intervalMs),
    clearTimer: (timer) => clock.clearTimer(timer),
    onEvent: (event) => { events.push(event as { type: string; jobId: string; snapshot?: { state: string } }); },
  }, 50); // таймаут 50 мс для быстрого теста

  controller.start('job-A');
  const timer = [...clock.intervals.keys()][0];

  // Тик 1: запрос уходит и зависает.
  clock.tick(timer);
  await flush();
  assert.equal(requestedJobIds.length, 1, 'первый запрос отправлен');
  assert.ok(abortSignals[0], 'signal передан в fetchJob');
  assert.equal(abortSignals[0].aborted, false, 'signal ещё не отменён');

  // Ждём срабатывания таймаута (реальный setTimeout в контроллере).
  await new Promise<void>((resolve) => setTimeout(resolve, 80));
  assert.equal(abortSignals[0].aborted, true, 'AbortController отменил зависший запрос по таймауту');

  // Даём время на обработку reject и finally.
  await tickMicrotasks(3);

  // Тик 2: inFlight сброшен после отмены — новый запрос уходит.
  clock.tick(timer);
  await flush();
  assert.equal(requestedJobIds.length, 2, 'второй тик отправил запрос после таймаута первого');
  assert.ok(events.length >= 1, 'состояние обновлено ответом второго запроса');
}

// --- Сценарий 10: json() после abort отбрасывает запоздавший succeeded ----
// Headers получены, json() зависает. После таймаута signal.aborted=true,
// запоздавший resolve json() с succeeded НЕ создаёт событие (проверка aborted ДО onEvent).
{
  const clock = new FakeClock();
  const events: Array<{ type: string; jobId: string; snapshot?: { state: string } }> = [];
  let callIndex = 0;
  const requestedJobIds: string[] = [];
  const abortSignals: AbortSignal[] = [];
  let lateResolveJson: ((value: Record<string, unknown>) => void) | undefined;

  const controller = new JobPollController({
    fetchJob: (jobId, signal) => {
      requestedJobIds.push(jobId);
      if (signal) abortSignals.push(signal);
      callIndex += 1;

      if (callIndex === 1) {
        // Headers получены, json() ИГНОРИРУЕТ abort — резолвится только вручную.
        return Promise.resolve({
          ok: true,
          json: () => new Promise<Record<string, unknown>>((resolve) => {
            lateResolveJson = resolve;
          }),
        });
      }
      return Promise.resolve(jsonResponse('running'));
    },
    setTimer: (callback, intervalMs) => clock.setTimer(callback, intervalMs),
    clearTimer: (timer) => clock.clearTimer(timer),
    onEvent: (event) => { events.push(event as { type: string; jobId: string; snapshot?: { state: string } }); },
  }, 50);

  controller.start('job-A');
  const timer = [...clock.intervals.keys()][0];

  clock.tick(timer);
  await flush();
  assert.equal(requestedJobIds.length, 1, 'запрос отправлен, headers получены');

  // Ждём таймаут — signal.aborted=true, но json() не отклоняется (игнорирует).
  await new Promise<void>((resolve) => setTimeout(resolve, 80));
  await tickMicrotasks(3);

  assert.equal(abortSignals[0].aborted, true, 'signal отменён по таймауту');

  // «Запоздавший» резолв json() с succeeded.
  lateResolveJson!({ state: 'succeeded' });
  await tickMicrotasks(3);

  // ТРЕБОВАНИЕ: no onEvent, no terminal stop (signal.aborted=true → early return).
  const succeededEvents = events.filter((e) => e.snapshot?.state === 'succeeded');
  assert.equal(succeededEvents.length, 0,
    'запоздавший ответ при signal.aborted=true НЕ создаёт событие succeeded');

  // Terminal stop не произошёл (опрос всё ещё активен).
  assert.equal(clock.activeCount, 1, 'таймер активен: terminal stop не вызван');
  assert.equal(controller.isRunning, true, 'контроллер продолжает опрос');

  // Следующий тик: новый запрос отправляется.
  clock.tick(timer);
  await flush();
  assert.equal(requestedJobIds.length, 2, 'после разрешения старого промиса следующий тик отправил запрос');
}

console.log('OK: жизненный цикл опроса задачи — один активный таймер, перезапуск очищает старый, запоздавшие ответы изолированы, unmount останавливает, reconciling наблюдаем, таймаут отменяет зависшие запросы.');
