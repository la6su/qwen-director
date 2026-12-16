/**
 * «Аниматик → Solar» — чистые вычисления диалога экспорта.
 *
 * Модуль без DOM и сети: используется экраном AnimaticView.vue. Каденция
 * наследует Solar-блокинг: 158 кадров на шот при 24 fps, вход 640×1152
 * (см. solar-blocking.ts). Здесь же — геометрия cover-кадрирования широкого
 * превью под вертикальный Solar с регулировкой горизонтального центра,
 * имена/теги импорта (шот + версия блока помечаются) и байтовые хелперы.
 */

import { SOLAR_BLOCKING_INPUT_CANVAS } from './solar-blocking.js';
import { ANIMATIC_DRAFT_VERSION, ANIMATIC_FPS, ANIMATIC_FRAMES_PER_SHOT } from './animatic-types.js';

/** Точная область рендера Solar: 640×1152 · 158 кадров · 24 fps. */
export const SOLAR_EXPORT_CANVAS = SOLAR_BLOCKING_INPUT_CANVAS;
export const SOLAR_EXPORT_FPS = ANIMATIC_FPS;
export const SOLAR_EXPORT_FRAMES = ANIMATIC_FRAMES_PER_SHOT;
/** Версия блока по умолчанию: схема черновика аниматика. */
export const SOLAR_BLOCKING_VERSION = `v${ANIMATIC_DRAFT_VERSION}`;

/**
 * Cover-кадрирование: исходный широкий кадр масштабируется так, чтобы
 * покрыть вертикальный холст 640×1152, лишнее обрезается. Горизонтальный
 * центр (0..1) выбирает, какая часть ширины остаётся; вертикаль — по центру.
 * Возвращает окно исходника под отрисовку и проценты обрезки для предупреждения.
 */
export type SolarCoverCrop = {
  sourceWidth: number;
  sourceHeight: number;
  scale: number;
  windowWidth: number;
  windowHeight: number;
  offsetX: number;
  offsetY: number;
  keptWidthPercent: number;
  keptHeightPercent: number;
  cutWidthPercent: number;
};

export function animaticSolarCoverCrop(
  sourceWidth: number,
  sourceHeight: number,
  centerX = 0.5,
  targetWidth = SOLAR_EXPORT_CANVAS.width,
  targetHeight = SOLAR_EXPORT_CANVAS.height,
): SolarCoverCrop | null {
  if (!Number.isFinite(sourceWidth) || !Number.isFinite(sourceHeight) || sourceWidth <= 0 || sourceHeight <= 0) return null;
  const scale = Math.max(targetWidth / sourceWidth, targetHeight / sourceHeight);
  const windowWidth = targetWidth / scale;
  const windowHeight = targetHeight / scale;
  const center = Number.isFinite(centerX) ? Math.min(1, Math.max(0, centerX)) : 0.5;
  const offsetX = Math.min(Math.max(0, sourceWidth - windowWidth), center * (sourceWidth - windowWidth));
  const offsetY = Math.max(0, (sourceHeight - windowHeight) / 2);
  const keptWidthPercent = (windowWidth / sourceWidth) * 100;
  return {
    sourceWidth,
    sourceHeight,
    scale,
    windowWidth,
    windowHeight,
    offsetX,
    offsetY,
    keptWidthPercent,
    keptHeightPercent: (windowHeight / sourceHeight) * 100,
    cutWidthPercent: 100 - keptWidthPercent,
  };
}

/** Секунды клипа для кадра превью при 24 fps (ползунок кадра). */
export function animaticSolarClipSecondsAtFrame(frame: number): number {
  const safe = Number.isFinite(frame) ? Math.max(0, frame) : 0;
  return safe / SOLAR_EXPORT_FPS;
}

/** Номер кадра клипа (24 fps) для времени в секундах. */
export function animaticSolarClipFrameAtSeconds(seconds: number): number {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  return Math.round(safe * SOLAR_EXPORT_FPS);
}

/**
 * Имена и теги импорта в Media Pool: шот и версия блока помечаются и в
 * logicalName, и в тегах (теги ≤ 40 символов — ограничение API импорта).
 */
export function animaticSolarBlockingNames(
  projectName: string | null | undefined,
  shotId: string,
  version: string = SOLAR_BLOCKING_VERSION,
): { videoLogicalName: string; imageLogicalName: string; tags: string[]; actor: string } {
  const projectSlug = String(projectName ?? '').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'project';
  const shotSlug = String(shotId ?? '').trim() || 'shot';
  const versionSlug = String(version ?? '').trim() || SOLAR_BLOCKING_VERSION;
  return {
    videoLogicalName: `solar-blocking-${projectSlug}-${shotSlug}-${versionSlug}.mp4`.slice(0, 200),
    imageLogicalName: `solar-blocking-${projectSlug}-${shotSlug}-${versionSlug}-first-frame.png`.slice(0, 200),
    tags: ['animatic-blocking', `solar-blocking-${versionSlug}`.slice(0, 40), `shot-${shotSlug.slice(0, 30)}`.slice(0, 40)],
    actor: 'animatic-export',
  };
}

/** Base64 → байты (атоб есть и в браузере, и в Node ≥ 16). */
export function animaticSolarBase64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** SHA-256 байтов в hex (crypto.subtle; доступен на localhost/HTTPS). */
export async function animaticSolarSha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes); // копия: буфер точно ArrayBuffer для subtle
  const digest = await crypto.subtle.digest('SHA-256', copy);
  return Array.from(new Uint8Array(digest)).map((value) => value.toString(16).padStart(2, '0')).join('');
}

/** Data URL → чистый base64 PNG (префикс отбрасывается; не-PNG — null). */
export function animaticSolarDataUrlBase64(dataUrl: string): string | null {
  const prefix = 'data:image/png;base64,';
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith(prefix)) return null;
  const base64 = dataUrl.slice(prefix.length);
  return base64.length ? base64 : null;
}
