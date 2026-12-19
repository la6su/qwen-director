/**
 * «Аниматик» — черновик редактора: localStorage и JSON-обмен.
 *
 * Модуль чистый (без DOM): хранилище передаётся аргументом (в браузере —
 * window.localStorage), поэтому smoke-проверка использует заглушку.
 * Ключ привязан к проекту и списку shotIds и содержит версию схемы;
 * при несовпадении версии или битых данных черновик игнорируется,
 * оригинальный таймлайн при этом никогда не меняется.
 */

import type { AnimaticDraftState, AnimaticExportPayload, AnimaticKeyframe, AnimaticTrackId } from './animatic-types.js';
import { ANIMATIC_DRAFT_VERSION, ANIMATIC_EXPORT_SCHEMA } from './animatic-types.js';

/** Минимальный интерфейс localStorage (для заглушек в проверках). */
export type AnimaticDraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const STORAGE_KEY_PREFIX = 'qwendirector:animatic';

/**
 * Ключ автосохранения: версия + проект + отсортированный список shotIds.
 * Смена состава шотов — новый ключ; правки другого ключа не затираются.
 */
export function animaticDraftStorageKey(projectId: string, shotIds: string[]): string {
  const project = typeof projectId === 'string' && projectId.trim() ? projectId.trim() : '';
  const shots = (Array.isArray(shotIds) ? shotIds : []).filter((id) => typeof id === 'string' && id).slice().sort();
  return `${STORAGE_KEY_PREFIX}:v${ANIMATIC_DRAFT_VERSION}:${project}:${shots.join(',')}`;
}

/** Пустой черновик: все дорожки берут дефолты сцены. */
export function emptyAnimaticDraft(): AnimaticDraftState {
  return { version: ANIMATIC_DRAFT_VERSION, tracks: {}, hidden: [], updatedAt: new Date(0).toISOString() };
}

function normalizePose(raw: unknown): AnimaticKeyframe['pose'] | null {
  if (!raw || typeof raw !== 'object') return null;
  const source = raw as Record<string, unknown>;
  const fields = ['x', 'y', 'z', 'yaw'] as const;
  const pose: AnimaticKeyframe['pose'] = { x: 0, y: 0, z: 0, yaw: 0 };
  for (const field of fields) {
    const value = Number(source[field]);
    if (!Number.isFinite(value)) return null;
    pose[field] = value;
  }
  for (const field of ['pitch', 'roll', 'fov'] as const) {
    if (source[field] === undefined || source[field] === null) continue;
    const value = Number(source[field]);
    if (Number.isFinite(value)) pose[field] = value;
  }
  return pose;
}

function normalizeKeys(raw: unknown, maxFrame: number): AnimaticKeyframe[] | null {
  if (!Array.isArray(raw)) return null;
  const keys: AnimaticKeyframe[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const frame = Number((item as Record<string, unknown>).frame);
    if (!Number.isFinite(frame)) return null;
    const pose = normalizePose((item as Record<string, unknown>).pose);
    if (!pose) return null;
    keys.push({ frame: Math.max(0, Math.min(maxFrame, Math.floor(frame))), pose });
  }
  return keys.sort((a, b) => a.frame - b.frame);
}

/**
 * Валидирует черновик из localStorage/импорта. maxFrame — последний кадр сцены;
 * кадры зажимаются в диапазон. Невалидируемые данные → null (дефолты сцены).
 */
export function normalizeAnimaticDraft(raw: unknown, trackIds: AnimaticTrackId[], maxFrame: number): AnimaticDraftState | null {
  if (!raw || typeof raw !== 'object') return null;
  const source = raw as Record<string, unknown>;
  if (source.version !== ANIMATIC_DRAFT_VERSION) return null;
  const validTracks = new Set(trackIds);
  const tracks: AnimaticDraftState['tracks'] = {};
  const rawTracks = source.tracks;
  if (rawTracks && typeof rawTracks === 'object') {
    for (const [id, keys] of Object.entries(rawTracks as Record<string, unknown>)) {
      if (!validTracks.has(id as AnimaticTrackId)) continue;
      const normalized = normalizeKeys(keys, maxFrame);
      if (normalized && normalized.length) tracks[id as AnimaticTrackId] = normalized;
    }
  }
  const hidden = Array.isArray(source.hidden)
    ? (source.hidden as unknown[]).filter((id): id is AnimaticTrackId => validTracks.has(id as AnimaticTrackId))
    : [];
  const updatedAt = typeof source.updatedAt === 'string' ? source.updatedAt : new Date(0).toISOString();
  return { version: ANIMATIC_DRAFT_VERSION, tracks, hidden, updatedAt };
}

/** Загружает черновик из хранилища; отсутствующий/битый — null. */
export function loadAnimaticDraft(storage: AnimaticDraftStorage | null | undefined, key: string, trackIds: AnimaticTrackId[], maxFrame: number): AnimaticDraftState | null {
  try {
    const text = storage?.getItem(key);
    if (!text) return null;
    return normalizeAnimaticDraft(JSON.parse(text), trackIds, maxFrame);
  } catch {
    return null;
  }
}

/** Сохраняет черновик; ошибка хранилища не должна ронять экран. */
export function saveAnimaticDraft(storage: AnimaticDraftStorage | null | undefined, key: string, draft: AnimaticDraftState): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, JSON.stringify(draft));
    return true;
  } catch {
    return false;
  }
}

/** Собирает полезную нагрузку экспорта JSON. */
export function serializeAnimaticExport(draft: AnimaticDraftState, project: { id: string; name: string }): string {
  const payload: AnimaticExportPayload = {
    schema: ANIMATIC_EXPORT_SCHEMA,
    version: ANIMATIC_DRAFT_VERSION,
    project: { id: project.id ?? '', name: project.name ?? '' },
    exportedAt: new Date().toISOString(),
    draft: { ...draft, updatedAt: new Date().toISOString() },
  };
  return JSON.stringify(payload, null, 2);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isImportedKey(key: unknown): boolean {
  if (!isRecord(key) || !Number.isFinite(key.frame) || !isRecord(key.pose)) return false;
  const pose = key.pose;
  return ['x', 'y', 'z', 'yaw'].every(field => Number.isFinite(pose[field]))
    && ['pitch', 'roll', 'fov'].every(field => !(field in pose) || Number.isFinite(pose[field]));
}

/** Импорт заменяет текущую работу. В отличие от восстановления из кэша
 * здесь нельзя молча отбрасывать повреждённые дорожки. */
export function parseAnimaticImport(text: string, trackIds: AnimaticTrackId[], maxFrame: number): { draft: AnimaticDraftState } | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: 'ANIMATIC_IMPORT_PARSE' };
  }
  if (!isRecord(parsed)) return { error: 'ANIMATIC_IMPORT_SHAPE' };
  const wrapped = 'schema' in parsed;
  if (wrapped && parsed.schema !== ANIMATIC_EXPORT_SCHEMA) return { error: 'ANIMATIC_IMPORT_SHAPE' };
  if (parsed.version !== ANIMATIC_DRAFT_VERSION) return { error: 'ANIMATIC_IMPORT_VERSION' };
  const candidate = wrapped ? parsed.draft : parsed;
  if (!isRecord(candidate)) return { error: 'ANIMATIC_IMPORT_SHAPE' };
  if (candidate.version !== ANIMATIC_DRAFT_VERSION) return { error: 'ANIMATIC_IMPORT_VERSION' };
  const validTracks = new Set<string>(trackIds);
  if (!isRecord(candidate.tracks) || !Array.isArray(candidate.hidden)
    || !candidate.hidden.every(id => validTracks.has(id))) return { error: 'ANIMATIC_IMPORT_SHAPE' };
  for (const [id, keys] of Object.entries(candidate.tracks)) {
    if (!validTracks.has(id) || !Array.isArray(keys) || !keys.every(isImportedKey)) {
      return { error: 'ANIMATIC_IMPORT_SHAPE' };
    }
  }
  const draft = normalizeAnimaticDraft(candidate, trackIds, maxFrame);
  if (!draft) return { error: 'ANIMATIC_IMPORT_VERSION' };
  return { draft };
}
