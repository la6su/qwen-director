/**
 * клиент моста storyboard_bridge.py.
 *
 * Один мост-процесс за раз (строгая очередь): upstream StoryboardStore не
 * рассчитан на конкурентную запись из нескольких процессов. Subprocess
 * запускается БЕЗ shell, запрос — один JSON в stdin (до EOF), ответ —
 * NDJSON в stdout: прогресс-события, затем ровно один result/error.
 *
 * Окружение моста — строгий allowlist: ни секретов, ни proxy-переменных,
 * ни QWEN_*-настроек API. Разрешены только PATH/HOME/LANG/LC-переменные/TZ
 * для нормального поведения libc/PIL, PYTHONIOENCODING/PYTHONDONTWRITEBYTECODE
 * (байт-код в upstream не пишется), QWEN_STORYBOARD_ROOT/DATA и — если
 * сервер явно настроил имя — ОДНА именованная переменная с ключом модели
 * (значение остаётся локальным, в логи/ответы не попадает).
 *
 * Таймаут/отмена: SIGKILL своему процессу; чужие процессы не затрагиваются.
 * stderr моста копится локально (хвост) для диагностики сервера и НИКОГДА
 * не уходит клиенту.
 */

import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { StoryboardConfig } from './storyboard-config.js';

export class StoryboardBridgeError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** HTTP-статус для кодов моста; клиент видит только этот статус и код. */
export function bridgeErrorStatus(code: string): number {
  if (code === 'SB_REVISION_CONFLICT' || code === 'SB_BASIS_CONFLICT') return 409;
  if (code === 'SB_NOT_FOUND') return 404;
  if (code === 'SB_LLM_UNAVAILABLE') return 502;
  if (code === 'SB_TIMEOUT') return 504;
  if (code === 'SB_DISABLED' || code === 'SB_SETUP') return 503;
  if (code === 'SB_INTERNAL' || code === 'SB_FFMPEG_MISSING' || code === 'SB_PROTOCOL') return 500;
  return 400;
}

export type BridgeRunOptions = {
  timeoutMs?: number;
  onProgress?: (detail: string) => void;
  signal?: AbortSignal;
};

const ENV_ALLOWLIST = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR'];

function sanitizedEnv(config: StoryboardConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PYTHONIOENCODING: 'utf-8',
    PYTHONDONTWRITEBYTECODE: '1',
    QWEN_STORYBOARD_ROOT: config.root,
    QWEN_STORYBOARD_DATA: config.dataDir,
  };
  for (const name of ENV_ALLOWLIST) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  // Ключ модели — только по явно заданному ИМЕНИ переменной; значение
  // не логируется и не возвращается. Proxy-переменные намеренно исключены.
  if (config.apiKeyEnv) {
    const key = process.env[config.apiKeyEnv];
    if (key !== undefined) env[config.apiKeyEnv] = key;
  }
  return env;
}

export class StoryboardBridgeClient {
  private readonly config: StoryboardConfig;
  private queue: Promise<unknown> = Promise.resolve();
  private depth = 0;
  private active: { child: import('node:child_process').ChildProcess | null; cancelled: boolean; timedOut: boolean } | null = null;
  private stderrTail = '';

  constructor(config: StoryboardConfig) {
    this.config = config;
  }

  /** Глубина очереди и признак занятого моста — для /status. */
  stats(): { depth: number; running: boolean } {
    return { depth: this.depth, running: this.depth > 0 };
  }

  lastStderr(): string {
    return this.stderrTail;
  }

  /** LLM-контекст строго из серверной конфигурации; клиент его не задаёт. */
  llmContext(): Record<string, unknown> {
    return {
      baseUrl: this.config.baseUrl,
      textModel: this.config.model,
      visionModel: this.config.model,
      apiKeyEnv: this.config.apiKeyEnv,
      timeoutS: Math.max(1, Math.ceil(this.config.opTimeoutMs / 1000)),
    };
  }

  /**
   * Постановка команды в строгую очередь. Возвращает data успешного result
   * или StoryboardBridgeError. Отмена через signal: SIGKILL своему процессу.
   */
  run(command: string, params: Record<string, unknown>, options: BridgeRunOptions = {}): Promise<Record<string, unknown>> {
    const task = this.queue.then(() => this.execute(command, params, options));
    //_queue не должен «ломаться» на ошибке предыдущей команды.
    this.queue = task.catch(() => undefined);
    return task;
  }

  private async execute(command: string, params: Record<string, unknown>, options: BridgeRunOptions): Promise<Record<string, unknown>> {
    this.depth += 1;
    const timeoutMs = options.timeoutMs ?? this.config.fastTimeoutMs;
    try {
      if (options.signal?.aborted) throw new StoryboardBridgeError('SB_CANCELLED', 'Operation cancelled before start.', 409);
      const child = spawn(this.config.python, [this.config.bridgeScript], {
        env: sanitizedEnv(this.config),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
      const handle = { child, cancelled: false, timedOut: false };
      this.active = handle;
      let onAbort: (() => void) | undefined;
      if (options.signal) {
        onAbort = () => {
          handle.cancelled = true;
          if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
        };
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
      const timer = setTimeout(() => {
        handle.timedOut = true;
        if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
      }, timeoutMs);
      try {
        return await this.collect(child, command, params, handle, options.onProgress);
      } finally {
        clearTimeout(timer);
        if (onAbort && options.signal) options.signal.removeEventListener('abort', onAbort);
        if (this.active === handle) this.active = null;
      }
    } finally {
      this.depth -= 1;
    }
  }

  private collect(child: ChildProcessWithoutNullStreams, command: string, params: Record<string, unknown>, handle: { child: import('node:child_process').ChildProcess | null; cancelled: boolean; timedOut: boolean }, onProgress?: (detail: string) => void): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      let stdout = '';
      let settled = false;
      const fail = (error: StoryboardBridgeError): void => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        this.stderrTail = (this.stderrTail + chunk).slice(-4000);
      });
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
        let index: number;
        while ((index = stdout.indexOf('\n')) >= 0) {
          const line = stdout.slice(0, index).trim();
          stdout = stdout.slice(index + 1);
          if (!line) continue;
          let event: { type?: string; data?: Record<string, unknown>; code?: string; message?: string; detail?: string };
          try { event = JSON.parse(line); } catch { continue; }
          if (event.type === 'progress' && onProgress) {
            try { onProgress(String(event.detail ?? '')); } catch { /* прогресс не должен ронять запрос */ }
            continue;
          }
          if (event.type === 'result') {
            if (settled) return;
            settled = true;
            resolve(event.data ?? {});
            return;
          }
          if (event.type === 'error') {
            const code = typeof event.code === 'string' ? event.code : 'SB_INTERNAL';
            fail(new StoryboardBridgeError(code, String(event.message ?? 'Adapter failure.'), bridgeErrorStatus(code)));
            return;
          }
        }
      });
      child.on('error', (error: NodeJS.ErrnoException) => {
        const code = error.code === 'ENOENT' ? 'SB_SETUP' : 'SB_INTERNAL';
        fail(new StoryboardBridgeError(code, code === 'SB_SETUP' ? 'Python interpreter or bridge script is unavailable.' : 'Bridge process failed to start.', bridgeErrorStatus(code)));
      });
      child.on('close', (code) => {
        if (settled) return;
        if (handle.cancelled) {
          fail(new StoryboardBridgeError('SB_CANCELLED', 'Operation cancelled.', 409));
          return;
        }
        if (handle.timedOut) {
          fail(new StoryboardBridgeError('SB_TIMEOUT', 'Operation timed out; the adapter process was stopped.', 504));
          return;
        }
        const message = code === 0 ? 'Bridge produced no result.' : `Bridge exited with code ${code ?? 'null'} (command ${command.slice(0, 40)}).`;
        fail(new StoryboardBridgeError('SB_INTERNAL', message, 500));
      });
      try {
        child.stdin.end(JSON.stringify({ command, params }));
      } catch {
        fail(new StoryboardBridgeError('SB_INTERNAL', 'Bridge stdin write failed.', 500));
      }
    });
  }

  /** Закрытие: убиваем активный мост (onClose приложения). */
  dispose(): void {
    const active = this.active;
    if (active?.child && active.child.exitCode === null && !active.child.killed) active.child.kill('SIGKILL');
  }
}
