/**
 * Solar blocking (Blender → SolarRenderer H3 · Steppe ×2) — веб-константы и
 * проверки формы. Зеркалирует контракт workflow-adapters/solar-blocking без
 * node-импортов: фиксированный вход 640×1152 · 158 кадров · 24 fps и выход
 * 1280×2304 · 24 fps без аудио (Steppe ×2, только spatial).
 */

export const SOLAR_BLOCKING_INPUT_CANVAS = { width: 640, height: 1152, length: 158, fps: 24 } as const;
/** Выход после общего апскейла Steppe ×2: размер удваивается, тайминг не меняется. */
export const SOLAR_BLOCKING_OUTPUT_CANVAS = { width: 1280, height: 2304, fps: 24 } as const;
export const SOLAR_BLOCKING_VIDEO_ROLE = 'video';
export const SOLAR_BLOCKING_FIRST_FRAME_ROLE = 'first-frame';

export type SolarAssetLike = { id: string; logicalName?: string; provenance?: { logicalName?: string }; filename?: string; name?: string; storageKey?: string; storage_key?: string; mimeType?: string; mime_type?: string; asset_kind?: string; assetKind?: string };

function assetMime(asset: SolarAssetLike): string { return asset.mimeType ?? asset.mime_type ?? ''; }

/** Безопасное корректное расширение по MIME: резервное имя не теряет формат. */
const SOLAR_MIME_EXTENSIONS: Record<string, string> = {
  'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'video/x-matroska': '.mkv', 'video/x-m4v': '.m4v', 'video/mpeg': '.mpg',
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'image/bmp': '.bmp',
};

export function solarAssetExtension(asset: SolarAssetLike): string {
  const mime = assetMime(asset).split(';')[0].trim().toLowerCase();
  if (SOLAR_MIME_EXTENSIONS[mime]) return SOLAR_MIME_EXTENSIONS[mime];
  if (mime.startsWith('video/')) return '.mp4';
  if (mime.startsWith('image/')) return '.png';
  return '.bin';
}

/**
 * Понятное имя ассета для label/filename: сначала `provenance.logicalName`
 * (наши импорты из БД), затем прочие известные имена; если ничего нет —
 * MIME-резерв с безопасным корректным расширением. UUID не используется как имя.
 */
export function solarAssetFilename(asset: SolarAssetLike, fallbackStem: string): string {
  const storageKey = asset.storageKey ?? asset.storage_key ?? '';
  const candidates = [asset.provenance?.logicalName, asset.logicalName, asset.filename, asset.name, storageKey.split('/').pop()];
  const named = candidates.map((value) => value?.trim()).find((value) => Boolean(value));
  const base = (named ?? fallbackStem).replace(/[\\/]/g, '_').trim() || fallbackStem;
  return /\.[a-zA-Z0-9]{1,10}$/.test(base) ? base : `${base}${solarAssetExtension(asset)}`;
}
function assetType(asset: SolarAssetLike): 'video' | 'image' | 'audio' | 'unknown' {
  const mime = assetMime(asset);
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  return 'unknown';
}

/** Кандидаты видео блокинга из Media Pool: только video/*. */
export function solarVideoCandidates(assets: SolarAssetLike[]): SolarAssetLike[] {
  return assets.filter((asset) => assetType(asset) === 'video');
}

/** Кандидаты первого кадра: только image/*. */
export function solarImageCandidates(assets: SolarAssetLike[]): SolarAssetLike[] {
  return assets.filter((asset) => assetType(asset) === 'image');
}

/**
 * Проверка выбора для submit: ровно одно видео блокинга (роль «Видео») и один
 * первый кадр (роль «First Frame»); любые другие входы путь не принимает.
 */
export function solarSelectionError(videoAsset: SolarAssetLike | null, imageAsset: SolarAssetLike | null): string | null {
  if (!videoAsset || !imageAsset) return 'Выберите видео блокинга и первый кадр из Media Pool — путь принимает ровно эти два входа.';
  if (assetType(videoAsset) !== 'video') return 'Видео блокинга должно быть видеофайлом (video/*).';
  if (assetType(imageAsset) !== 'image') return 'Первый кадр должен быть изображением (image/*).';
  if (videoAsset.id === imageAsset.id) return 'Видео блокинга и первый кадр должны быть разными ассетами.';
  return null;
}

/** Готовые references для /v1/director/jobs с фиксированными ролями. */
export function solarJobReferences(videoAsset: SolarAssetLike, imageAsset: SolarAssetLike) {
  return [
    { assetVersionId: videoAsset.id, filename: solarAssetFilename(videoAsset, 'solar-blocking-video'), type: 'video' as const, role: SOLAR_BLOCKING_VIDEO_ROLE },
    { assetVersionId: imageAsset.id, filename: solarAssetFilename(imageAsset, 'solar-first-frame'), type: 'image' as const, role: SOLAR_BLOCKING_FIRST_FRAME_ROLE },
  ];
}

/** Параметры job: граф пиннит холст; клиент посылает те же значения. */
export function solarJobParameters() {
  return { width: SOLAR_BLOCKING_INPUT_CANVAS.width, height: SOLAR_BLOCKING_INPUT_CANVAS.height, length: SOLAR_BLOCKING_INPUT_CANVAS.length };
}