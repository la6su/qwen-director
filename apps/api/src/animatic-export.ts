/**
 * «Аниматик → Solar» — POST /v1/animatic/export.
 *
 * Endpoint принимает ровно {frames: string[]}: 158 PNG-кадров 640×1152 в
 * base64 (не data URI), по порядку, строго от начала сегмента выбранного шота.
 * Валидация строгая: только base64-алфавит, PNG-сигнатура и IHDR 640×1152,
 * суммарный лимит 64 MiB декодированных байт; файлы, ссылки и пользовательские
 * команды не принимаются. Коды ошибок — ANIMATIC_EXPORT_*.
 *
 * Кодирование: один одновременный экспорт (второй запрос — 409), ffmpeg
 * запускается без shell и без сети: stdin image2pipe PNG 24 fps → libx264
 * yuv420p, mp4 во fragmented-виде (frag_keyframe+empty_moov) в stdout.
 * Длительность — 158/24 с; лимит выхода, таймаут, отмена запроса и закрытие
 * приложения обрабатываются. Endpoint не трогает БД и не создаёт задач.
 *
 * Лимит тела — только для этого роута: 90 MiB (ANIMATIC_EXPORT_BODY_LIMIT_
 * BYTES); глобальный bodyLimit приложения для маршрута переопределён.
 * Отмена: слушается 'close' на reply.raw (не request.raw — тот приходит
 * сразу после чтения тела) с проверкой !writableEnded; обработчик снимается
 * в finally, убивается только свой ffmpeg — более поздний чужой экспорт не
 * останавливается. ffmpeg получает -xerror, -protocol_whitelist pipe и
 * -c:v png до -i (см. buildAnimaticFfmpegArgs).
 */

import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

/** Solar-каденция: 158 кадров на шот при 24 fps, вход 640×1152. */
export const ANIMATIC_EXPORT_FRAMES = 158;
export const ANIMATIC_EXPORT_WIDTH = 640;
export const ANIMATIC_EXPORT_HEIGHT = 1152;
export const ANIMATIC_EXPORT_FPS = 24;
/** Суммарный лимит декодированных PNG-байт одного экспорта. */
export const ANIMATIC_EXPORT_MAX_INPUT_BYTES = 64 * 1024 * 1024;
/**
 * Лимит тела запроса ИМЕННО этого роута: 158 PNG в строгом base64 — это
 * ~87.5 МиБ + JSON-обвязка; 90 MiB покрывает полный поток. Глобальный
 * bodyLimit приложения (дефолт 2 MiB) для маршрута переопределён.
 */
export const ANIMATIC_EXPORT_BODY_LIMIT_BYTES = 90 * 1024 * 1024;
/** Лимит собранного mp4: выше — процесс убивается. */
export const ANIMATIC_EXPORT_MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
/** Жёсткий таймаут кодирования одного экспорта. */
export const ANIMATIC_EXPORT_TIMEOUT_MS = 180_000;
/** Хвост stderr для диагностики (в ответ не уходит целиком). */
const STDERR_EXCERPT_LIMIT = 2000;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Строгий base64: без пробелов/переносов/data URI/прочего мусора. */
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export type AnimaticPngHeader = { width: number; height: number };

/** PNG-сигнатура + IHDR-размеры; null — не PNG или слишком короткий буфер. */
export function parsePngHeader(bytes: Buffer): AnimaticPngHeader | null {
  if (!Buffer.isBuffer(bytes) || bytes.length < 24) return null;
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (bytes.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/**
 * Строгий base64-декодер кадра: отклоняет data URI, пробелы, команды и мусор,
 * который Buffer/base64 молча «терпит» (обратная пересборка обязана совпасть).
 */
export function decodeAnimaticFrameBase64(value: unknown): { code?: string; bytes?: Buffer } {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0) return { code: 'ANIMATIC_EXPORT_FRAME_NOT_BASE64' };
  if (!BASE64_PATTERN.test(value)) return { code: 'ANIMATIC_EXPORT_FRAME_NOT_BASE64' };
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) return { code: 'ANIMATIC_EXPORT_FRAME_NOT_BASE64' };
  return { bytes };
}

/**
 * Полная валидация {frames}: ровно 158 элементов, каждый — канонический
 * base64 PNG с IHDR 640×1152; суммарно не более 64 MiB декодированных байт.
 * Чистая функция: используется endpoint'ом и smoke-проверкой.
 */
export function validateAnimaticExportFrames(frames: unknown): { code?: string; buffers?: Buffer[]; totalBytes?: number } {
  if (!Array.isArray(frames)) return { code: 'ANIMATIC_EXPORT_FRAMES_REQUIRED' };
  if (frames.length !== ANIMATIC_EXPORT_FRAMES) return { code: 'ANIMATIC_EXPORT_FRAME_COUNT' };
  const buffers: Buffer[] = [];
  let totalBytes = 0;
  for (const frame of frames) {
    const decoded = decodeAnimaticFrameBase64(frame);
    if (decoded.code || !decoded.bytes) return { code: decoded.code ?? 'ANIMATIC_EXPORT_FRAME_NOT_BASE64' };
    const header = parsePngHeader(decoded.bytes);
    if (!header) return { code: 'ANIMATIC_EXPORT_FRAME_NOT_PNG' };
    if (header.width !== ANIMATIC_EXPORT_WIDTH || header.height !== ANIMATIC_EXPORT_HEIGHT) return { code: 'ANIMATIC_EXPORT_FRAME_DIMENSIONS' };
    totalBytes += decoded.bytes.length;
    if (totalBytes > ANIMATIC_EXPORT_MAX_INPUT_BYTES) return { code: 'ANIMATIC_EXPORT_INPUT_TOO_LARGE' };
    buffers.push(decoded.bytes);
  }
  return { buffers, totalBytes };
}

/** Тело запроса: единственный допустимый ключ — frames; ничего больше. */
export function validateAnimaticExportBody(body: unknown): { code?: string; frames?: unknown } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { code: 'ANIMATIC_EXPORT_BODY_REQUIRED' };
  const keys = Object.keys(body as Record<string, unknown>);
  if (keys.length !== 1 || keys[0] !== 'frames') return { code: 'ANIMATIC_EXPORT_BODY_KEYS' };
  return { frames: (body as Record<string, unknown>).frames };
}

// ——— Состояние единственного одновременного экспорта ———

let exportBusy = false;
let activeChild: ChildProcessWithoutNullStreams | null = null;

/** Занят ли экспорт (для smoke и диагностики). */
export function animaticExportBusy(): boolean {
  return exportBusy;
}

/** Убить активный ffmpeg (отмена запроса / закрытие приложения). */
export function stopActiveAnimaticExport(): void {
  if (activeChild && activeChild.exitCode === null && !activeChild.killed) activeChild.kill('SIGKILL');
  activeChild = null;
}

/**
 * Аргументы ffmpeg без shell: вход — image2pipe PNG 24 fps (кодек и protocol
 * whitelist объявлены ДО -i, -xerror — падать на первой ошибке потока),
 * выход — libx264 yuv420p, fragmented mp4 (frag_keyframe+empty_moov) в stdout.
 * Отдельная функция: её же проверяет smoke-скрипт.
 */
export function buildAnimaticFfmpegArgs(): string[] {
  return [
    '-hide_banner', '-loglevel', 'error',
    '-xerror', '-protocol_whitelist', 'pipe', '-c:v', 'png',
    '-f', 'image2pipe', '-framerate', String(ANIMATIC_EXPORT_FPS), '-i', 'pipe:0',
    '-frames:v', String(ANIMATIC_EXPORT_FRAMES),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
    '-pix_fmt', 'yuv420p',
    '-movflags', 'frag_keyframe+empty_moov',
    '-f', 'mp4', 'pipe:1',
  ];
}

/**
 * PNG-поток → mp4: ffmpeg без shell, stdin image2pipe 24 fps, libx264 yuv420p,
 * fragmented mp4 в stdout. Лимит выхода, таймаут, отмена и ошибки — здесь же.
 * `isCancelled` опрашивается раз в 250 мс: клиент уже мог закрыть соединение.
 * `childHandle` получает живой процесс: отмена роута убивает именно свой
 * ffmpeg, а не чужой более поздний экспорт.
 */
function encodeBlockingVideo(frames: Buffer[], isCancelled: () => boolean, childHandle: { child: ChildProcessWithoutNullStreams | null }): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    if (isCancelled()) { reject(new Error('ANIMATIC_EXPORT_CANCELLED')); return; }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn('ffmpeg', buildAnimaticFfmpegArgs(), { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      reject(new Error('ANIMATIC_EXPORT_FFMPEG_MISSING'));
      return;
    }
    activeChild = child;
    childHandle.child = child;
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let outputTooLarge = false;
    const chunks: Buffer[] = [];
    let outputBytes = 0;
    let stderrTail = '';
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
    }, ANIMATIC_EXPORT_TIMEOUT_MS);
    const cancelCheck = setInterval(() => {
      if (isCancelled()) {
        cancelled = true;
        if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
      }
    }, 250);
    const cleanup = (): void => { clearTimeout(timer); clearInterval(cancelCheck); };
    const fail = (code: string): void => { if (!settled) { settled = true; cleanup(); reject(new Error(code)); } };
    const kill = (): void => { if (child.exitCode === null && !child.killed) child.kill('SIGKILL'); };

    child.on('error', (error) => {
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
      fail(missing ? 'ANIMATIC_EXPORT_FFMPEG_MISSING' : `ANIMATIC_EXPORT_FFMPEG_FAILED: ${String((error as Error).message ?? error).slice(0, 200)}`);
    });
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      outputBytes += chunk.length;
      if (outputBytes > ANIMATIC_EXPORT_MAX_OUTPUT_BYTES) {
        outputTooLarge = true;
        kill();
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-STDERR_EXCERPT_LIMIT);
    });
    child.on('close', (code) => {
      if (settled) return;
      if (timedOut) { fail('ANIMATIC_EXPORT_TIMEOUT'); return; }
      if (cancelled) { fail('ANIMATIC_EXPORT_CANCELLED'); return; }
      if (outputTooLarge) { fail('ANIMATIC_EXPORT_OUTPUT_TOO_LARGE'); return; }
      if (code !== 0) { fail(`ANIMATIC_EXPORT_FFMPEG_FAILED (exit ${code ?? 'null'}): ${stderrTail || 'нет stderr'}`); return; }
      if (!chunks.length) { fail('ANIMATIC_EXPORT_FFMPEG_FAILED: пустой вывод'); return; }
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    });

    // stdin: последовательная запись с учётом backpressure.
    let index = 0;
    const pump = (): void => {
      if (settled || cancelled) return;
      if (index >= frames.length) { child.stdin.end(); return; }
      const accepted = child.stdin.write(frames[index]);
      index += 1;
      if (accepted) setImmediate(pump);
      else child.stdin.once('drain', pump);
    };
    pump();
  });
}

/**
 * Регистрация маршрута. Авторизация — обычный глобальный preHandler (Bearer
 * QWEN_API_TOKEN); дополнительных механизмов здесь нет. БД не используется.
 * Тип инстанса намеренно широкий: в index.ts он меняется при включённом TLS,
 * и узкий FastifyInstance<…> туда не присваивается.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function registerAnimaticExportRoute(app: any): void {
  // Лимит тела только для этого роута: полный поток 158 PNG ≈ 88 МиБ.
  app.post('/v1/animatic/export', { bodyLimit: ANIMATIC_EXPORT_BODY_LIMIT_BYTES }, async (request: any, reply: any) => {
    const bodyCheck = validateAnimaticExportBody(request.body);
    if (bodyCheck.code) return reply.code(400).send({ code: bodyCheck.code });
    const validation = validateAnimaticExportFrames(bodyCheck.frames);
    if (validation.code || !validation.buffers) return reply.code(400).send({ code: validation.code ?? 'ANIMATIC_EXPORT_FRAME_NOT_BASE64' });
    // Единственный одновременный экспорт: флаг ставится синхронно до await.
    if (exportBusy) return reply.code(409).send({ code: 'ANIMATIC_EXPORT_BUSY' });
    exportBusy = true;
    let cancelled = false;
    const childHandle: { child: ChildProcessWithoutNullStreams | null } = { child: null };
    /**
     * Отмена: соединение клиента закрыто. Слушаем reply.raw, а не request.raw:
     * 'close' запроса приходит сразу после чтения тела и не означает обрыв.
     * writableEnded — ответ уже отправлен, это нормальное завершение, не
     * отмена. Убиваем только свой ffmpeg: чужой более поздний экспорт
     * (когда activeChild уже заменён) не трогаем.
     */
    const onConnectionClose = (): void => {
      if (reply.writableEnded) return;
      cancelled = true;
      const child = childHandle.child;
      if (child && child.exitCode === null && !child.killed) child.kill('SIGKILL');
    };
    reply.raw.once('close', onConnectionClose);
    try {
      const video = await encodeBlockingVideo(validation.buffers, () => cancelled, childHandle);
      return reply
        .header('content-type', 'video/mp4')
        .header('cache-control', 'no-store')
        .header('content-disposition', 'attachment; filename="animatic-blocking.mp4"')
        .send(video);
    } catch (error) {
      const code = String((error as Error).message ?? error);
      if (code.startsWith('ANIMATIC_EXPORT_') && code !== 'ANIMATIC_EXPORT_CANCELLED') {
        const status = code === 'ANIMATIC_EXPORT_TIMEOUT' ? 504 : code.startsWith('ANIMATIC_EXPORT_FFMPEG') && code.includes('MISSING') ? 500 : 502;
        return reply.code(status).send({ code });
      }
      return reply.code(500).send({ code: 'ANIMATIC_EXPORT_FAILED' });
    } finally {
      // Обработчик чистим; замок снимаем только по своему экспорту.
      reply.raw.removeListener('close', onConnectionClose);
      const child = childHandle.child;
      if (child && activeChild === child) activeChild = null;
      if (child && child.exitCode === null && !child.killed) child.kill('SIGKILL');
      exportBusy = false;
    }
  });
  app.addHook('onClose', async () => { stopActiveAnimaticExport(); });
}
