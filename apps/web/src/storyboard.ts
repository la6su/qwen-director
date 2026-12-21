/**
 * типы контракта /v1/storyboard/* и ЧИСТЫЕ функции редактора
 * раскадровки. Без DOM, без Vue, без fetch: всё это тестируется отдельно
 * (scripts/smoke_storyboard_ui.mjs). HTTP-слой и рендер — в
 * components/StoryboardView.vue.
 */

// ——— Типы контракта (см. шапку apps/api/src/storyboard-routes.ts) ———

export type SBAssetRole = 'character' | 'scene' | 'prop' | 'shot';

export type SBAsset = {
  id: string;
  name: string;
  role: SBAssetRole | string;
  description?: string;
  parent_id?: string;
  region_id?: string;
  box?: [number, number, number, number];
  width: number;
  height: number;
  sha256: string;
  origin?: string;
  character_name?: string;
  reference_kind?: string;
  views?: unknown;
  review_status?: string;
};

export type SBRUN = {
  runId?: string | null;
  status?: string | null;
  revision?: number | null;
  createdAt?: number | null;
  completed: boolean;
  hasOutput: boolean;
  /**  размеры тейка и признак текущего выбора (для previous_shot). */
  width?: number | null;
  height?: number | null;
  selected?: boolean;
};

export type SBShotPrompt = {
  sections?: Record<string, string> | null;
  basis?: string | null;
  [key: string]: unknown;
};

export type SBShot = {
  id: string;
  title: string;
  duration_s: number;
  width: number;
  height: number;
  framing?: string;
  camera?: string;
  action?: string;
  dialogue?: string;
  sound?: string;
  start_state?: string;
  end_state?: string;
  reference_asset_ids: string[];
  continuation?: { mode?: string } | null;
  runs?: SBRUN[];
  prompt?: SBShotPrompt | null;
  global_range_s?: [number, number];
  revision?: number;
};

export type SBRegion = { id: string; box: [number, number, number, number]; [key: string]: unknown };

export type SBBoard = {
  boardId: string;
  projectId: string;
  approved: boolean;
  directorLinks: Record<string, { shotId?: string; jobId?: string; digest?: string }>;
  revision: number | null;
  inputHash: string | null;
  title: string;
  updatedAt?: string | number | null;
  source: { width: number; height: number; sha256?: string } | null;
  shots: SBShot[];
  assets: SBAsset[];
  extraction: Record<string, unknown>;
  regions: SBRegion[];
  operation?: { id?: string; kind?: string; status?: string; detail?: string } | null;
  assembly?: { shotRuns?: string[]; createdAt?: number } | null;
  basisByShot: Record<string, string | null>;
};

export type SBBoardSummary = {
  boardId: string;
  projectId: string;
  title: string;
  revision: number;
  updatedAt?: string | number | null;
  approved: boolean;
  shotCount: number;
  source: { width?: number | null; height?: number | null } | null;
};

export type SBStatus = {
  enabled: boolean;
  reason?: 'STORYBOARD_DISABLED' | 'STORYBOARD_UNAVAILABLE' | string;
  configured?: Record<string, boolean>;
  queue?: { depth: number; running: boolean };
  issues?: string[];
  /** Лимит загружаемого PNG/JPEG на сервере (байты); UI берёт его с запасным 12 MiB. */
  maxImageBytes?: number | null;
};

export type SBOperationState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out';

export type SBOperation = {
  operationId: string;
  kind: 'analyse' | 'write' | string;
  boardId: string;
  shotId?: string;
  state: SBOperationState | string;
  progress?: string;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
};

/** результат подготовки плана/серии (POST /prepare). */
export type SBPrepareItem = {
  shotKey: string;
  state: 'create-job' | 'skip-existing' | 'not-ready' | 'invalid-references' | 'waiting-previous' | 'failed' | string;
  reason?: string | null;
  jobId?: string | null;
  replayed?: boolean;
  length?: number;
};

export type SBPrepareResult = {
  boardId: string;
  projectId: string;
  sceneId: string;
  sceneTitle: string;
  items: SBPrepareItem[];
  revision?: number | null;
  inputHash?: string | null;
};

/** результат импорта готового ролика (POST /import-take). */
export type SBImportTakeResult = {
  boardId: string;
  shotId: string;
  runId?: string;
  replayed?: boolean;
  width?: number;
  height?: number;
  revision?: number | null;
  inputHash?: string | null;
};

/** Video-результат проекта для выбора при импорте тейка (/v1/assets?projectId). */
export type SBProjectVideoAsset = {
  id: string;
  sha256: string;
  byteSize: number;
  mimeType: string;
  createdAt?: string;
};

/** Черновик правки шота (поля PATCH-контракта в camelCase). */
export type SBShotDraft = {
  title: string;
  camera: string;
  action: string;
  sound: string;
  dialogue: string;
  framing: string;
  startState: string;
  endState: string;
  durationSeconds: number;
  width: number;
  height: number;
  continuationMode: 'none' | 'external_workflow' | 'previous_shot';
  referenceAssetIds: string[];
};

// ——— Константы контракта ———

export const PROMPT_SECTION_KEYS = [
  'subject_definitions',
  'summary',
  'retention_analysis',
  'detailed_description',
  'overall_soundscape',
  'non_diegetic_music',
] as const;

export const PROMPT_SECTION_LABELS: Record<(typeof PROMPT_SECTION_KEYS)[number], string> = {
  subject_definitions: 'Определения subjects',
  summary: 'Краткое описание',
  retention_analysis: 'Разбор удержания',
  detailed_description: 'Подробное описание',
  overall_soundscape: 'Звуковая среда',
  non_diegetic_music: 'Не-диегетическая музыка',
};

export const MAX_REFERENCE_ASSETS = 9;
export const MIN_CROP_SIZE = 24;
export const SIZE_STEP = 32;
export const MIN_SIZE = 32;
export const MAX_SIZE = 4096;

// ——— Deep link ———

/** ?view=storyboard[&project=<uuid>[&board=<32-hex>]] → параметры или null. */
export function parseStoryboardDeepLink(search: string): { project: string; board: string } | null {
  const params = new URLSearchParams(search);
  if (params.get('view') !== 'storyboard') return null;
  const project = params.get('project') ?? '';
  const board = params.get('board') ?? '';
  return { project, board: /^[0-9a-f]{32}$/i.test(board) ? board.toLowerCase() : '' };
}

// ——— Числа и размеры ———

/** Ближайшее целое, кратное 32, в диапазоне [32, 4096] (требование upstream). */
export function snapToMultipleOf32(value: number): number {
  if (!Number.isFinite(value)) return MIN_SIZE;
  const snapped = Math.round(value / SIZE_STEP) * SIZE_STEP;
  return Math.min(MAX_SIZE, Math.max(MIN_SIZE, snapped));
}

export function formatSeconds(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 с';
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} с`;
}

export function formatTimecode(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00.0';
  const minutes = Math.floor(seconds / 60);
  const rest = seconds - minutes * 60;
  return `${String(minutes).padStart(2, '0')}:${rest.toFixed(1).padStart(4, '0')}`;
}

export function totalDuration(shots: SBShot[]): number {
  return shots.reduce((sum, shot) => sum + (Number.isFinite(shot.duration_s) ? shot.duration_s : 0), 0);
}

/**
 * Crop-область в пикселях исходника: целые числа, порядок left<right/top<bottom,
 * вхождение в=image, минимум MIN_CROP_SIZE (лимиты upstream assets/crop).
 */
export function clampBox(box: [number, number, number, number], imageWidth: number, imageHeight: number): [number, number, number, number] | null {
  const ints = box.map((value) => Math.round(value));
  let [left, top, right, bottom] = ints;
  left = Math.max(0, Math.min(left, imageWidth));
  top = Math.max(0, Math.min(top, imageHeight));
  right = Math.max(0, Math.min(right, imageWidth));
  bottom = Math.max(0, Math.min(bottom, imageHeight));
  if (right - left < MIN_CROP_SIZE || bottom - top < MIN_CROP_SIZE) return null;
  return [left, top, right, bottom];
}

// ——— Шоты: черновик, промпты, статусы ———

export function draftFromShot(shot: SBShot): SBShotDraft {
  return {
    title: shot.title ?? '',
    camera: shot.camera ?? '',
    action: shot.action ?? '',
    sound: shot.sound ?? '',
    dialogue: shot.dialogue ?? '',
    framing: shot.framing ?? '',
    startState: shot.start_state ?? '',
    endState: shot.end_state ?? '',
    durationSeconds: Number.isFinite(shot.duration_s) ? shot.duration_s : 1,
    width: snapToMultipleOf32(shot.width),
    height: snapToMultipleOf32(shot.height),
    continuationMode: (['none', 'external_workflow', 'previous_shot'] as const).includes(shot.continuation?.mode as never)
      ? (shot.continuation?.mode as SBShotDraft['continuationMode'])
      : 'none',
    referenceAssetIds: Array.isArray(shot.reference_asset_ids) ? [...shot.reference_asset_ids] : [],
  };
}

/** Keys of draft fields that differ from the saved shot (PATCH payload control). */
export function shotDraftChanges(draft: SBShotDraft, shot: SBShot): string[] {
  const saved = draftFromShot(shot);
  const changed: string[] = [];
  for (const key of Object.keys(draft) as Array<keyof SBShotDraft>) {
    const before = saved[key];
    const after = draft[key];
    if (Array.isArray(before) && Array.isArray(after)) {
      if (before.length !== after.length || before.some((value, index) => value !== after[index])) changed.push(key);
    } else if (before !== after) changed.push(key);
  }
  return changed;
}

/** Payload для PATCH /shots/:shotKey из изменившихся полей черновика. */
export function shotDraftPayload(draft: SBShotDraft, changed: string[]): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const key of changed) {
    if (key === 'durationSeconds') payload.durationSeconds = draft.durationSeconds;
    else if (key === 'width') payload.width = snapToMultipleOf32(draft.width);
    else if (key === 'height') payload.height = snapToMultipleOf32(draft.height);
    else if (key === 'continuationMode') payload.continuationMode = draft.continuationMode;
    else if (key === 'referenceAssetIds') payload.referenceAssetIds = draft.referenceAssetIds;
    else payload[key] = draft[key as keyof SBShotDraft];
  }
  return payload;
}

/**
 * Готовность промпта плана.
 *
 * - Без второго аргумента: шесть непустых секций (историческое поведение).
 * - С аргументом boardBasis (basisByShot[shot.id] из GET доски): дополнительно
 *   требуется актуальный basis шота (shot.prompt.basis), совпадающий с basis
 *   доски; stale-промпт после правки не считается готовым.
 */
export function shotPromptReady(shot: SBShot | null | undefined, boardBasis?: string | null): boolean {
  if (!shot?.prompt) return false;
  const sections = shot.prompt.sections;
  if (!sections || typeof sections !== 'object') return false;
  const filled = PROMPT_SECTION_KEYS.every((key) => typeof sections[key] === 'string' && (sections[key] as string).trim().length > 0);
  if (!filled) return false;
  if (boardBasis === undefined) return true;
  const shotBasis = typeof shot.prompt.basis === 'string' ? shot.prompt.basis.trim() : '';
  const expected = typeof boardBasis === 'string' ? boardBasis.trim() : '';
  return shotBasis.length > 0 && shotBasis === expected;
}

export function shotRunsSummary(shot: SBShot): { total: number; completed: number; hasOutput: number } {
  const runs = Array.isArray(shot.runs) ? shot.runs : [];
  return {
    total: runs.length,
    completed: runs.filter((run) => run.completed).length,
    hasOutput: runs.filter((run) => run.hasOutput).length,
  };
}

export function operationStateLabel(state: string): string {
  const labels: Record<string, string> = {
    queued: 'В очереди',
    running: 'Выполняется',
    succeeded: 'Готово',
    failed: 'Ошибка',
    cancelled: 'Отменена',
    timed_out: 'Тайм-аут',
    cancelling: 'Отмена…',
  };
  return labels[state] ?? state;
}

export function isTerminalOperationState(state: string): boolean {
  return ['succeeded', 'failed', 'cancelled', 'timed_out'].includes(state);
}

export function operationIsActive(state: string): boolean {
  return state === 'queued' || state === 'running' || state === 'cancelling';
}

// ——— Подписи ———

export function assetRoleLabel(role: string): string {
  const labels: Record<string, string> = { character: 'Персонаж', scene: 'Сцена', prop: 'Предмет', shot: 'Кадр', storyboard: 'Исходник' };
  return labels[role] ?? role;
}

export function continuationModeLabel(mode: string | undefined): string {
  const labels: Record<string, string> = {
    none: 'Без непрерывности',
    external_workflow: 'Внешний workflow',
    previous_shot: 'Предыдущий план',
  };
  return labels[mode ?? 'none'] ?? mode ?? '—';
}

/** Короткий человеческий текст для кодов ошибок контракта. */
export function storyboardErrorText(code: string, fallback?: string): string {
  const messages: Record<string, string> = {
    SB_REVISION_CONFLICT: 'Доска изменилась с момента чтения (конфликт ревизии). Загрузите свежую версию.',
    SB_BASIS_CONFLICT: 'Шот изменился с момента чтения промпта (конфликт basis). Перечитайте доску.',
    STALE_INPUT: 'Входные данные устарели: перечитайте доску перед записью.',
    BOARD_APPROVED_CONFIRM_REQUIRED: 'Доска утверждена. Повторный анализ требует явного подтверждения перезаписи.',
    SB_NOT_FOUND: 'Доска или ресурс не найдены.',
    SB_LLM_UNAVAILABLE: 'Локальный сервер модели недоступен. Проверьте QWEN_STORYBOARD_URL и запуск модели.',
    SB_TIMEOUT: 'Операция превысила тайм-аут и остановлена.',
    SB_CANCELLED: 'Операция отменена.',
    SB_IMAGE_TOO_LARGE: 'Изображение больше лимита импорта.',
    SB_IMAGE_PIXEL_LIMIT: 'Изображение превышает лимит пикселей (40 MP).',
    SB_IMAGE_INVALID: 'Файл не распознан как PNG/JPEG.',
    SB_IMAGE_NOT_BASE64: 'Некорректные данные изображения.',
    SB_REJECTED: 'Сервер отклонил operation.',
    SB_INVALID: 'Некорректный запрос.',
    STORYBOARD_DISABLED: 'Storyboard Agent выключен на сервере.',
    STORYBOARD_UNAVAILABLE: 'Storyboard Agent недоступен: неполная конфигурация.',
    PROJECT_NOT_FOUND: 'Проект не найден.',
  };
  if (messages[code]) return messages[code];
  return fallback?.trim() ? fallback : code;
}

// ——— Ключи blob-кеша ———

/** Ключ кеша исходника: доска + хеш исходного изображения. */
export function sourceBlobKey(boardId: string, sourceSha256: string | undefined): string {
  return `source:${boardId}:${sourceSha256 ?? 'none'}`;
}

/** Ключ кеша ассета: идентификатор + хеш (содержимое неизменяемо). */
export function assetBlobKey(boardId: string, assetId: string, sha256: string | undefined): string {
  return `asset:${boardId}:${assetId}:${sha256 ?? 'none'}`;
}

// ——— Пути API (чистые строки) ———

const sb = (boardId: string) => `/v1/storyboard/boards/${encodeURIComponent(boardId)}`;

export const storyboardApi = {
  status: () => '/v1/storyboard/status',
  boards: (projectId: string) => `/v1/storyboard/boards?projectId=${encodeURIComponent(projectId)}`,
  board: (boardId: string) => sb(boardId),
  createBoard: () => '/v1/storyboard/boards',
  approve: (boardId: string) => `${sb(boardId)}/approve`,
  addShot: (boardId: string) => `${sb(boardId)}/shots`,
  updateShot: (boardId: string, shotKey: string) => `${sb(boardId)}/shots/${encodeURIComponent(shotKey)}`,
  writeShot: (boardId: string, shotKey: string) => `${sb(boardId)}/shots/${encodeURIComponent(shotKey)}/write`,
  detailReference: (boardId: string, shotKey: string) => `${sb(boardId)}/shots/${encodeURIComponent(shotKey)}/detail-reference`,
  selectKeyframe: (boardId: string, shotKey: string) => `${sb(boardId)}/shots/${encodeURIComponent(shotKey)}/keyframes/select`,
  setPrompt: (boardId: string) => `${sb(boardId)}/prompt`,
  cropAsset: (boardId: string) => `${sb(boardId)}/assets`,
  updateAsset: (boardId: string, assetId: string) => `${sb(boardId)}/assets/${encodeURIComponent(assetId)}`,
  assetBytes: (boardId: string, assetId: string) => `${sb(boardId)}/assets/${encodeURIComponent(assetId)}`,
  probe: (boardId: string) => `${sb(boardId)}/probe`,
  analyse: (boardId: string) => `${sb(boardId)}/analyse`,
  versions: (boardId: string) => `${sb(boardId)}/versions`,
  exportPlan: (boardId: string) => `${sb(boardId)}/export`,
  prepare: (boardId: string) => `${sb(boardId)}/prepare`,
  importTake: (boardId: string, shotId: string) => `${sb(boardId)}/shots/${encodeURIComponent(shotId)}/import-take`,
  operation: (operationId: string) => `/v1/storyboard/operations/${encodeURIComponent(operationId)}`,
  cancelOperation: (operationId: string) => `/v1/storyboard/operations/${encodeURIComponent(operationId)}/cancel`,
};
