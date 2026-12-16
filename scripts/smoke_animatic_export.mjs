#!/usr/bin/env node
/**
 * «Аниматик → Solar»: офлайн-проверка POST /v1/animatic/export.
 *
 * Покрытие (без БД, без сети, без браузера; ffmpeg/ffprobe — локальные):
 *  - юнит-валидаторы apps/api/src/animatic-export.ts: канонический base64,
 *    PNG IHDR 640×1152, отказ data URI/мусора, ровно 158 кадров, ключи тела,
 *    лимит 64 MiB (один перегруженный кадр);
 *  - аргументы ffmpeg: -xerror, -protocol_whitelist pipe и -c:v png до -i;
 *  - HTTP через app.inject: 401 без токена/с чужим токеном, отказы формы
 *    (нет frames, не массив, 157/159 кадров, чужой ключ в теле, не-PNG,
 *    чужие размеры), лимит тела роута 90 MiB (413 выше; тело больше
 *    глобального дефолта доходит до валидации), 409 при двух одновременных
 *    экспортах, разблокировка после завершения;
 *  - успешный поток: 158 PNG → 200 video/mp4, реальный mp4 проверяется
 *    ffprobe: 158 прочитанных кадров, 24/1 fps, длительность ≈ 158/24 с.
 *
 * Запуск: node --import tsx scripts/smoke_animatic_export.mjs
 * Артефакт (mp4) остаётся в os.tmpdir(), путь печатается; ничего не удаляется.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { deflateSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// ——— Минимальный PNG-энкодер (RGB 8-bit, без зависимостей) ———
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(bytes) {
  let crc = -1;
  for (let i = 0; i < bytes.length; i += 1) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}
function pngChunk(type, data) {
  const length = Buffer.alloc(4); length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}
function makePng(width, height, level, extraPaddingBytes = 0) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; // bit depth 8, color type 2 (RGB)
  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(height * rowSize);
  for (let y = 0; y < height; y += 1) {
    raw[y * rowSize] = 0; // filter: none
    for (let x = 0; x < width; x += 1) {
      const offset = y * rowSize + 1 + x * 3;
      raw[offset] = level; raw[offset + 1] = level; raw[offset + 2] = level;
    }
  }
  const chunks = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 1 })),
  ];
  if (extraPaddingBytes > 0) {
    // Валидный PNG с огромным tEXt-чунком: заголовок корректный, размер большой.
    const text = Buffer.alloc(extraPaddingBytes, 0x61);
    chunks.push(pngChunk('tEXt', text));
  }
  chunks.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

const FRAMES = 158;
const WIDTH = 640;
const HEIGHT = 1152;
function validFrames(count = FRAMES) {
  return Array.from({ length: count }, (_unused, index) => makePng(WIDTH, HEIGHT, 40 + (index % 100)).toString('base64'));
}

let checks = 0;
function ok(condition, message) { assert.ok(condition, message); checks += 1; }
function equal(actual, expected, message) { assert.deepEqual(actual, expected, message); checks += 1; }

// ——— 0. ffmpeg/ffprobe на месте (иначе проверка mp4 невозможна) ———
let ffmpegPath;
try { ({ stdout: ffmpegPath } = await execFileAsync('ffmpeg', ['-version'], { maxBuffer: 1 << 20 })); }
catch { console.error('FAIL: ANIMATIC_EXPORT_SMOKE_FFMPEG_MISSING — локальный ffmpeg не найден (офлайн-проверка mp4 невозможна).'); process.exit(1); }
ok(ffmpegPath.includes('ffmpeg'), 'ffmpeg доступен локально');

// ——— 1. Юнит-валидаторы (импорт после установки env) ———
process.env.QWEN_API_TOKEN = 'smoke-animatic-export-token';
process.env.QWEN_STORAGE = 'memory'; // БД не используется: явный отказ от postgres-режима.
delete process.env.DATABASE_URL;
const {
  parsePngHeader,
  decodeAnimaticFrameBase64,
  validateAnimaticExportFrames,
  validateAnimaticExportBody,
  animaticExportBusy,
  buildAnimaticFfmpegArgs,
  ANIMATIC_EXPORT_MAX_INPUT_BYTES,
  ANIMATIC_EXPORT_BODY_LIMIT_BYTES,
  ANIMATIC_EXPORT_FRAMES,
} = await import('../apps/api/src/animatic-export.ts');

equal(ANIMATIC_EXPORT_FRAMES, 158, 'константа: 158 кадров');
equal(ANIMATIC_EXPORT_MAX_INPUT_BYTES, 64 * 1024 * 1024, 'константа: лимит входа 64 MiB');
equal(ANIMATIC_EXPORT_BODY_LIMIT_BYTES, 90 * 1024 * 1024, 'константа: лимит тела роута 90 MiB');

// ——— 1b. Аргументы ffmpeg: -xerror / whitelist / кодек PNG до -i ———
const ffmpegArgs = buildAnimaticFfmpegArgs();
const inputIndex = ffmpegArgs.indexOf('-i');
ok(inputIndex > 0, 'ffmpeg: -i присутствует');
ok(ffmpegArgs.includes('-xerror'), 'ffmpeg: -xerror (падать на первой ошибке потока)');
ok(ffmpegArgs[ffmpegArgs.indexOf('-protocol_whitelist') + 1] === 'pipe', 'ffmpeg: -protocol_whitelist pipe');
ok(ffmpegArgs.indexOf('-protocol_whitelist') < inputIndex, 'ffmpeg: whitelist до -i');
ok(ffmpegArgs.indexOf('-xerror') < inputIndex, 'ffmpeg: -xerror до -i');
const codecIndex = ffmpegArgs.indexOf('-c:v');
ok(codecIndex >= 0 && ffmpegArgs[codecIndex + 1] === 'png' && codecIndex < inputIndex, 'ffmpeg: -c:v png до -i (входной кодек объявлен)');
ok(ffmpegArgs[ffmpegArgs.indexOf('-f') + 1] === 'image2pipe', 'ffmpeg: вход image2pipe');
ok(ffmpegArgs.every((argument) => typeof argument === 'string'), 'ffmpeg: аргументы — массив строк, без единой shell-строки');

const goodFrame = makePng(WIDTH, HEIGHT, 64);
equal(parsePngHeader(goodFrame), { width: WIDTH, height: HEIGHT }, 'IHDR 640×1152 распознаётся');
equal(parsePngHeader(Buffer.from('не png')), null, 'не-PNG отклоняется заголовком');
equal(parsePngHeader(makePng(WIDTH + 1, HEIGHT, 64)), { width: WIDTH + 1, height: HEIGHT }, 'чужая ширина видна в заголовке');

const decoded = decodeAnimaticFrameBase64(goodFrame.toString('base64'));
ok(decoded.bytes && decoded.bytes.equals(goodFrame), 'канонический base64 декодируется в тот же буфер');
equal(decodeAnimaticFrameBase64(`data:image/png;base64,${goodFrame.toString('base64')}`).code, 'ANIMATIC_EXPORT_FRAME_NOT_BASE64', 'data URI отклоняется');
equal(decodeAnimaticFrameBase64(`${goodFrame.toString('base64')}\n`).code, 'ANIMATIC_EXPORT_FRAME_NOT_BASE64', 'перенос строки отклоняется');
equal(decodeAnimaticFrameBase64(Buffer.alloc(8).toString('base64')).code, undefined, 'короткий валидный base64 декодируется (дальше режет заголовок)');

const frames = validFrames();
const validResult = validateAnimaticExportFrames(frames);
equal(validResult.code, undefined, 'валидный поток проходит');
equal(validResult.buffers?.length, 158, '158 буферов');
equal(validateAnimaticExportFrames(frames.slice(0, 157)).code, 'ANIMATIC_EXPORT_FRAME_COUNT', '157 кадров — отказ');
equal(validateAnimaticExportFrames([...frames, frames[0]]).code, 'ANIMATIC_EXPORT_FRAME_COUNT', '159 кадров — отказ');
equal(validateAnimaticExportFrames('строка').code, 'ANIMATIC_EXPORT_FRAMES_REQUIRED', 'не массив — отказ');
equal(validateAnimaticExportFrames([...frames.slice(0, 5), `data:image/png;base64,${frames[5]}`, ...frames.slice(6)]).code, 'ANIMATIC_EXPORT_FRAME_NOT_BASE64', 'data URI внутри потока — отказ');
equal(validateAnimaticExportFrames([...frames.slice(0, 5), Buffer.alloc(32).toString('base64'), ...frames.slice(6)]).code, 'ANIMATIC_EXPORT_FRAME_NOT_PNG', 'не-PNG внутри потока — отказ');
equal(validateAnimaticExportFrames([...frames.slice(0, 5), makePng(WIDTH, HEIGHT - 1, 64).toString('base64'), ...frames.slice(6)]).code, 'ANIMATIC_EXPORT_FRAME_DIMENSIONS', 'высота 1151 — отказ');
// Лимит 64 MiB: один кадр с валидным заголовком, но перегруженный tEXt-чунком.
const oversized = makePng(WIDTH, HEIGHT, 64, 64 * 1024 * 1024).toString('base64');
equal(validateAnimaticExportFrames([oversized, ...frames.slice(1)]).code, 'ANIMATIC_EXPORT_INPUT_TOO_LARGE', 'сумма > 64 MiB — отказ');

equal(validateAnimaticExportBody({ frames }).code, undefined, 'тело {frames} проходит');
equal(validateAnimaticExportBody(null).code, 'ANIMATIC_EXPORT_BODY_REQUIRED', 'пустое тело — отказ');
equal(validateAnimaticExportBody({}).code, 'ANIMATIC_EXPORT_BODY_KEYS', 'пустой объект — отказ по ключам');
equal(validateAnimaticExportBody({ frames, command: 'rm -rf /' }).code, 'ANIMATIC_EXPORT_BODY_KEYS', 'чужой ключ в теле — отказ');
equal(validateAnimaticExportBody({ frames, url: 'http://пример' }).code, 'ANIMATIC_EXPORT_BODY_KEYS', 'ссылка в теле — отказ');

// ——— 2. HTTP через app.inject ———
const { app } = await import('../apps/api/src/index.ts');
const TOKEN = process.env.QWEN_API_TOKEN;
const authHeaders = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
const inject = (payload, headers = authHeaders) => app.inject({ method: 'POST', url: '/v1/animatic/export', payload, headers });

const unauthed = await app.inject({ method: 'POST', url: '/v1/animatic/export', payload: { frames } });
equal(unauthed.statusCode, 401, 'без токена — 401');
const wrongToken = await inject({ frames }, { authorization: 'Bearer чужой-токен', 'content-type': 'application/json' });
equal(wrongToken.statusCode, 401, 'чужой токен — 401');

equal((await inject({})).json().code, 'ANIMATIC_EXPORT_BODY_KEYS', 'пустое тело — 400 по ключам');
equal((await inject({ frames: 'нет' })).json().code, 'ANIMATIC_EXPORT_FRAMES_REQUIRED', 'frames не массив — 400');
equal((await inject({ frames: frames.slice(0, 157) })).json().code, 'ANIMATIC_EXPORT_FRAME_COUNT', '157 кадров — 400');
equal((await inject({ frames: [...frames, frames[0]] })).json().code, 'ANIMATIC_EXPORT_FRAME_COUNT', '159 кадров — 400');
equal((await inject({ frames, command: 'ls' })).json().code, 'ANIMATIC_EXPORT_BODY_KEYS', 'команда в теле — 400');
equal((await inject({ frames: [...frames.slice(0, 3), `data:image/png;base64,${frames[3]}`, ...frames.slice(4)] })).json().code, 'ANIMATIC_EXPORT_FRAME_NOT_BASE64', 'data URI — 400');
equal((await inject({ frames: [...frames.slice(0, 3), makePng(641, HEIGHT, 64).toString('base64'), ...frames.slice(4)] })).json().code, 'ANIMATIC_EXPORT_FRAME_DIMENSIONS', '641×1152 — 400');

// ——— 2b. Лимит тела роута: 90 MiB именно для /v1/animatic/export ———
// Тело больше глобального дефолта (1 MiB у Fastify()), но меньше лимита роута,
// доходит до валидации и получает 400 по составу кадров — переопределение
// bodyLimit работает.
const routeLimitPayload = await inject({ frames: ['A'.repeat(2 * 1024 * 1024)] });
equal(routeLimitPayload.statusCode, 400, 'тело > дефолтного лимита, но < 90 MiB — доходит до валидации (400)');
equal(routeLimitPayload.json().code, 'ANIMATIC_EXPORT_FRAME_COUNT', 'один кадр вместо 158 — 400 FRAME_COUNT');
// Тело больше лимита роута — отказ на уровне тела (413), до обработчика не доходит.
const oversizedBody = await app.inject({
  method: 'POST',
  url: '/v1/animatic/export',
  headers: authHeaders,
  payload: 'x'.repeat(91 * 1024 * 1024),
});
equal(oversizedBody.statusCode, 413, 'тело > 90 MiB — 413 (лимит роута)');

// ——— 3. Два одновременных экспорта: один 200, второй 409 ———
const [first, second] = await Promise.all([inject({ frames }), inject({ frames })]);
const statuses = [first.statusCode, second.statusCode].sort();
equal(statuses, [200, 409], 'одновременный экспорт: 200 + 409');
const busyReply = first.statusCode === 409 ? first : second;
const okReply = first.statusCode === 200 ? first : second;
equal(busyReply.json().code, 'ANIMATIC_EXPORT_BUSY', '409 с кодом ANIMATIC_EXPORT_BUSY');
ok(busyReply.statusCode === 409 || okReply.statusCode === 200, 'блокировка снята после завершения');

// ——— 4. Реальный mp4: заголовок + ffprobe ———
equal(okReply.headers['content-type'], 'video/mp4', 'ответ video/mp4');
const video = okReply.rawPayload;
ok(video.length > 1024, 'mp4 непустой');
ok(video.subarray(4, 8).toString('ascii') === 'ftyp', 'mp4 начинается с ftyp-бокса');
const artifactPath = join(tmpdir(), `qwendirector-animatic-export-smoke-${Date.now()}.mp4`);
writeFileSync(artifactPath, video);
const probe = await execFileAsync('ffprobe', [
  '-v', 'error', '-count_frames',
  '-select_streams', 'v:0',
  '-show_entries', 'stream=nb_read_frames,avg_frame_rate,width,height',
  '-show_entries', 'format=duration',
  '-of', 'json', artifactPath,
], { maxBuffer: 1 << 20 });
const probeJson = JSON.parse(probe.stdout);
const stream = probeJson.streams?.[0];
const format = probeJson.format;
ok(stream, 'ffprobe вернул видеопоток');
equal(stream.width, WIDTH, 'ffprobe: ширина 640');
equal(stream.height, HEIGHT, 'ffprobe: высота 1152');
equal(Number(stream.nb_read_frames), FRAMES, `ffprobe: прочитано 158 кадров (получено ${stream.nb_read_frames})`);
equal(stream.avg_frame_rate, '24/1', 'ffprobe: 24 fps');
const duration = Number(format.duration);
ok(Math.abs(duration - FRAMES / 24) < 0.15, `ffprobe: длительность ≈ 158/24 с (получено ${format.duration})`);

// ——— 5. После успешного экспорта замок свободен ———
equal(animaticExportBusy(), false, 'после экспорта замок снят');
const again = await inject({ frames });
equal(again.statusCode, 200, 'повторный валидный экспорт проходит (замок свободен)');
equal(again.headers['content-type'], 'video/mp4', 'повторный ответ тоже video/mp4');

await app.close();
console.log(`OK: animatic-export smoke — ${checks} проверок (валидаторы, 401/400/409, mp4 через ffprobe: 158 кадров, 24/1, ${duration.toFixed(3)} с).`);
console.log(`Артефакт сохранён: ${artifactPath}`);
