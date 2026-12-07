// Поведенческая проверка гонки inFlight при переключении задач.
// Сценарий: A запрос висит → start B → B запрос висит → A завершается.
// finally старой сессии безусловно выставляет this.inFlight=false,
// следующий тик B отправляет второй запрос, хотя первый B ещё висит.
import assert from 'node:assert/strict';
import { JobPollController } from '../apps/web/src/job-polling.ts';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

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
}

// --- Гонка: A висит, start B, B висит, A завершается ----------------------
{
  const clock = new FakeClock();
  const events: Array<{ type: string; jobId: string; snapshot?: { state: string } }> = [];
  let resolveA: ((value: any) => void) | undefined;
  let resolveB1: ((value: any) => void) | undefined;
  const aPending = new Promise<any>((resolve) => { resolveA = resolve; });
  const b1Pending = new Promise<any>((resolve) => { resolveB1 = resolve; });

  let callCount = 0;
  const requestedJobIds: string[] = [];

  const controller = new JobPollController({
    fetchJob: async (jobId) => {
      requestedJobIds.push(jobId);
      callCount += 1;

      if (jobId === 'job-A' && callCount === 1) return aPending; // A висит
      if (jobId === 'job-B' && callCount === 2) return b1Pending; // B1 висит
      return { ok: true, json: async () => ({ state: 'running' }) }; // остальные успешны
    },
    setTimer: (callback, intervalMs) => clock.setTimer(callback, intervalMs),
    clearTimer: (timer) => clock.clearTimer(timer),
    onEvent: (event) => { events.push(event as any); },
  });

  // 1. Start A, тик → запрос A уходит и висит
  controller.start('job-A');
  const timerA = [...clock.intervals.keys()][0];
  clock.tick(timerA);
  await flush();
  assert.equal(requestedJobIds.length, 1);
  assert.equal(requestedJobIds[0], 'job-A');

  // 2. Start B (переключение до ответа A)
  controller.start('job-B');
  const timerB = [...clock.intervals.keys()][0];

  // 3. Тик B → запрос B1 уходит и висит
  clock.tick(timerB);
  await flush();
  assert.equal(requestedJobIds.length, 2);
  assert.equal(requestedJobIds[1], 'job-B');

  // 4. A завершается (позже, чем B начал)
  resolveA!({ ok: true, json: async () => ({ state: 'succeeded' }) });
  await flush();

  // Баг: finally старой сессии выставляет inFlight=false, хотя B1 ещё висит.
  // Следующий тик B отправляет второй запрос, хотя первый B не завершился.
  clock.tick(timerB);
  await flush();

  // Проверка: должен быть ровно 2 запроса (A и B1), а не 3.
  assert.equal(requestedJobIds.length, 2, 'второй тик B не должен отправлять запрос при незавершённом B1');
  assert.deepEqual(requestedJobIds, ['job-A', 'job-B'], 'только A и первый B запрос');
}

console.log('OK: гонка inFlight исправлена — запоздавший ответ A не сбрасывает флаг для B');

// --- Смена job.value до вызова watchJob: ответ A не должен менять статус B --
{
  // Пользователь создал B (job.value = B), но таймер A ещё активен.
  // Ответ A не должен повлиять на состояние B.
  const clock = new FakeClock();
  const events: Array<{ type: string; jobId: string; snapshot?: { state: string } }> = [];
  let resolveA: ((value: any) => void) | undefined;
  const aPending = new Promise<any>((resolve) => { resolveA = resolve; });

  const requestedJobIds: string[] = [];

  const controller = new JobPollController({
    fetchJob: async (jobId) => {
      requestedJobIds.push(jobId);
      if (jobId === 'job-A') return aPending; // A висит
      return { ok: true, json: async () => ({ state: 'running' }) };
    },
    setTimer: (callback, intervalMs) => clock.setTimer(callback, intervalMs),
    clearTimer: (timer) => clock.clearTimer(timer),
    onEvent: (event) => { events.push(event as any); },
  });

  // 1. Start A, тик → запрос A уходит и висит
  controller.start('job-A');
  const timerA = [...clock.intervals.keys()][0];
  clock.tick(timerA);
  await flush();
  assert.equal(requestedJobIds.length, 1);
  assert.equal(requestedJobIds[0], 'job-A');

  // 2. Пользователь создал B (job.value = B), но watchJob ещё не вызван.
  // Инвалидируем текущую сессию опроса при смене job.value до вызова start(B).
  controller.invalidate();

  // Проверка: таймер A остановлен, epoch увеличена.
  assert.equal(clock.activeCount, 0, 'таймер A остановлен при invalidate');
  assert.equal(controller.activeJobId, null, 'jobId сброшен при invalidate');

  // 3. Ответ A приходит (позже, чем invalidate)
  resolveA!({ ok: true, json: async () => ({ state: 'succeeded' }) });
  await flush();

  // Проверка: ответ A не должен создать событие для B или остановить опрос B.
  const stateEvents = events.filter(e => e.type === 'state');
  assert.equal(stateEvents.length, 0, 'ответ A не создал событий после invalidate');

  // 4. Start B (watchJob вызван после смены job.value)
  controller.start('job-B');
  const timerB = [...clock.intervals.keys()][0];

  // 5. Тик B → запрос к B
  clock.tick(timerB);
  await flush();
  assert.equal(requestedJobIds.length, 2);
  assert.equal(requestedJobIds[1], 'job-B');

  // Проверка: опрос привязан к B, таймер активен.
  assert.equal(controller.activeJobId, 'job-B', 'опрос привязан к B');
  assert.equal(clock.activeCount, 1, 'таймер B активен');
}

console.log('OK: смена job.value до watchJob — ответ A не влияет на состояние B');
