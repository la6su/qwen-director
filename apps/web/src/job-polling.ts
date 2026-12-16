// Жизненный цикл опроса одной задачи director: не более одного активного
// интервала; при перезапуске старый очищается; запоздавший ответ старой
// сессии (в том числе после unmount) не изменяет состояние новой задачи.
// Таймеры и fetch передаются извне — модуль сам по себе без побочных эффектов.

export type JobPollState = 'idle' | 'awaiting_approval' | 'queued' | 'leased' | 'running' | 'reconciling' | 'cancel_requested' | 'succeeded' | 'failed' | 'cancelled' | 'needs_attention';

export interface JobPollSnapshot {
  state: JobPollState;
  payload: Record<string, unknown>;
}

export interface JobPollEvent {
  type: 'state' | 'stopped';
  jobId: string;
  snapshot?: JobPollSnapshot;
}

export interface JobPollDeps {
  fetchJob: (jobId: string, signal?: AbortSignal) => Promise<{ ok: boolean; json: () => Promise<Record<string, unknown>> }>;
  setTimer: (callback: () => void, intervalMs: number) => unknown;
  clearTimer: (timer: unknown) => void;
  onEvent: (event: JobPollEvent) => void;
}

const TERMINAL_STATES = new Set<JobPollState>(['succeeded', 'failed', 'cancelled']);

export function isTerminalJobState(state: string): boolean {
  return TERMINAL_STATES.has(state as JobPollState);
}

// Единственный источник русской метки состояния задачи для UI-статуса.
// Словарь покрывает все состояния JobState домена и служебный 'unknown'
// попыток; неизвестные значения отображаются как есть.
const STATE_LABELS: Record<JobPollState, string> = {
  idle: 'Готово к работе',
  awaiting_approval: 'Ожидает утверждения',
  queued: 'В очереди',
  leased: 'Назначена исполнителю',
  running: 'Выполняется',
  reconciling: 'Требует проверки',
  cancel_requested: 'Отменяется',
  succeeded: 'Готова',
  failed: 'Ошибка',
  cancelled: 'Отменена',
  needs_attention: 'Требует внимания',
};

// Состояния попыток исполнителя (lease/attempt), общие с состояниями задач.
const ATTEMPT_STATE_LABELS: Record<string, string> = {
  unknown: 'Результат не подтверждён',
};

export function jobStateLabel(state: string): string {
  return STATE_LABELS[state as JobPollState] ?? ATTEMPT_STATE_LABELS[state] ?? state;
}

// Таймаут запроса по умолчанию (включая ожидание json()).
const DEFAULT_REQUEST_TIMEOUT_MS = 5000;

export class JobPollController {
  private readonly deps: JobPollDeps;
  private timer: unknown = null;
  private epoch = 0;
  private jobId: string | null = null;
  // Один флаг inFlight, сбрасываемый только при совпадении epoch в finally.
  private inFlight = false;
  private readonly requestTimeoutMs: number;

  constructor(deps: JobPollDeps, requestTimeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS) {
    this.deps = deps;
    this.requestTimeoutMs = requestTimeoutMs;
  }

  get activeJobId(): string | null { return this.jobId; }
  get isRunning(): boolean { return this.timer !== null; }

  // Перезапуск очищает старый таймер и инвалидирует все незавершённые ответы
  // предыдущей сессии опроса (epoch-счётчик).
  start(jobId: string): void {
    this.stopInternal();
    this.epoch += 1;
    this.jobId = jobId;
    // Новая epoch сбрасывает inFlight, чтобы новый тик мог отправить запрос.
    this.inFlight = false;
    const sessionEpoch = this.epoch;
    this.timer = this.deps.setTimer(() => { void this.tick(sessionEpoch); }, 1500);
  }

  stop(): void {
    const jobId = this.jobId;
    this.stopInternal();
    this.epoch += 1;
    if (jobId !== null) this.deps.onEvent({ type: 'stopped', jobId });
  }

  private stopInternal(): void {
    if (this.timer !== null) {
      this.deps.clearTimer(this.timer);
      this.timer = null;
    }
    this.jobId = null;
  }

  private async tick(sessionEpoch: number): Promise<void> {
    const jobId = this.jobId;
    // Защита от перекрытия запросов: один активный опрос, один запрос за тик.
    if (jobId === null || sessionEpoch !== this.epoch) return;

    // Проверяем inFlight только для текущей epoch.
    if (this.inFlight) return;

    this.inFlight = true;
    const abortController = new AbortController();
    const timeoutId = setTimeout(() => abortController.abort(), this.requestTimeoutMs);

    try {
      const response = await this.deps.fetchJob(jobId, abortController.signal);
      // Ответ запоздал: задача переключена, опрос перезапущен или компонент
      // размонтирован — состояние не трогаем.
      if (sessionEpoch !== this.epoch || jobId !== this.jobId) return;
      // Если signal уже отменён по таймауту — early return до onEvent/stop.
      if (abortController.signal.aborted) return;
      if (!response.ok) return;
      const payload = await response.json();
      if (sessionEpoch !== this.epoch || jobId !== this.jobId) return;
      // Если signal отменён во время ожидания json() — early return.
      if (abortController.signal.aborted) return;
      const state = typeof payload.state === 'string' ? (payload.state as JobPollState) : null;
      if (!state) return;
      this.deps.onEvent({ type: 'state', jobId, snapshot: { state, payload } });
      if (isTerminalJobState(state)) this.stop();
    } catch {
      // Сетевая ошибка или таймаут не прерывает опрос: следующий тик повторит запрос.
    } finally {
      clearTimeout(timeoutId);
      // finally сбрасывает флаг только при совпадении epoch, не влияя на новые сессии.
      if (sessionEpoch === this.epoch) {
        this.inFlight = false;
      }
    }
  }

  /**
   * Инвалидирует текущую сессию опроса при смене job.value до вызова start(B).
   * Останавливает таймер, увеличивает epoch, чтобы запоздавший ответ A не повлиял на B.
   */
  invalidate(): void {
    this.stopInternal();
    this.epoch += 1;
    // Не отправляем stopped event — это не завершение опроса, а смена задачи.
  }
}
