/**
 * «Аниматик» — типы и константы черновикового аниматика.
 *
 * Модуль чистый (без DOM и без сети): используется экраном AnimaticView.vue,
 * smoke-проверкой scripts/smoke_animatic.mjs и следующим этапом экспорта.
 * Каденция плана наследует Solar: 158 кадров на шот при 24 fps.
 *
 * Редактор правит только черновик: пользовательские ключи живут отдельно от
 * оригинального таймлайна (см. animatic-draft.ts) и не изменяют каталог.
 */

/** Частота кадров аниматика — как у Solar-плана. */
export const ANIMATIC_FPS = 24;
/** Solar-план: 158 кадров на шот (вход 640×1152 · 24 fps). */
export const ANIMATIC_FRAMES_PER_SHOT = 158;
/** Резервная длительность шота, если в каталоге она не задана. */
export const ANIMATIC_DEFAULT_SHOT_SECONDS = 5;
/** Поле зрения камеры аниматика по умолчанию, градусы. */
export const ANIMATIC_CAMERA_FOV_DEG = 55;
/** min/max угла обзора в панели параметров камеры. */
export const ANIMATIC_FOV_MIN_DEG = 20;
export const ANIMATIC_FOV_MAX_DEG = 110;
/** min/max крена камеры в режиме «Управлять камерой», градусы. */
export const ANIMATIC_ROLL_LIMIT_DEG = 45;
/** min/max наклона камеры, градусы (положительный — вниз). */
export const ANIMATIC_PITCH_LIMIT_DEG = 80;
/** Half-size площадки: сетка и «вся площадка» опираются на эти границы. */
export const ANIMATIC_WORLD_EXTENT = 14;

/**
 * Позиция и разворот объекта в мире: x — поперёк, y — вверх, z — в глубину,
 * yaw — вокруг Y (ноль — «нос» по +z). Для камеры необязательны pitch (наклон,
 * градусы, положительный — вниз), roll (крен, градусы) и fov (угол обзора,
 * градусы); отсутствующие поля означают значения по умолчанию.
 */
export type AnimaticPose = {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch?: number;
  roll?: number;
  fov?: number;
};

/** Полная поза с заполненными значениями по умолчанию (для отрисовки). */
export type AnimaticFullPose = Required<AnimaticPose>;

/** Заполняет необязательные поля камеры значениями по умолчанию. */
export function animaticFullPose(pose: AnimaticPose): AnimaticFullPose {
  return {
    x: pose.x,
    y: pose.y,
    z: pose.z,
    yaw: pose.yaw,
    pitch: Number.isFinite(pose.pitch) ? (pose.pitch as number) : 0,
    roll: Number.isFinite(pose.roll) ? (pose.roll as number) : 0,
    fov: Number.isFinite(pose.fov) ? (pose.fov as number) : ANIMATIC_CAMERA_FOV_DEG,
  };
}

/** Ключ анимации: поза в конкретном кадре. Interpolation — линейная между ключами. */
export type AnimaticKeyframe = { frame: number; pose: AnimaticPose };

export type AnimaticTrackId = 'camera' | 'car' | 'prop' | 'marker';

/** Дорожка ключей: «Камера», машина, «Второй объект», «Ориентир». */
export type AnimaticTrack = {
  id: AnimaticTrackId;
  label: string;
  color: string;
  /** Ключи, отсортированные по кадру. */
  keys: AnimaticKeyframe[];
};

/** Сегмент раскадровки: один шот таймлайна занимает свой диапазон кадров. */
export type AnimaticSegment = {
  shotId: string;
  sceneId: string;
  sceneTitle: string;
  /** Исходное название шота из каталога. */
  title: string;
  /** Человекочитаемое название (для проекта Demo Sample Project — русский ракурс). */
  displayTitle: string;
  /** Порядковый номер плана, 0-based. */
  index: number;
  /** Включающий начальный кадр. */
  startFrame: number;
  /** Исключающий конечный кадр. */
  endFrame: number;
  /** Длительность исходного шота из каталога, секунды. */
  durationSeconds: number;
  color: string;
};

/** Медиа-превью шота для киноленты раскадровки. */
export type AnimaticPreview = { id: string; kind: 'video' | 'image'; name: string };

/** Шот таймлайна в формате, который понимает построитель сцены. */
export type AnimaticShotInput = {
  shotId: string;
  sceneId: string;
  sceneTitle?: string | null;
  title?: string | null;
  durationSeconds?: number | null;
  assets?: Array<{ id?: string; mimeType?: string; mime_type?: string; logicalName?: string } | null> | null;
};

/** Полная черновая сцена: сегменты планов и дорожки ключей. */
export type AnimaticScene = {
  projectName: string;
  fps: number;
  framesPerShot: number;
  totalFrames: number;
  segments: AnimaticSegment[];
  tracks: AnimaticTrack[];
};

/** Сцена, разрешённая на конкретный кадр: позы камеры и объектов. */
export type AnimaticRenderScene = {
  frame: number;
  totalFrames: number;
  segmentIndex: number;
  camera: AnimaticFullPose;
  objects: Array<{ id: AnimaticTrackId; label: string; pose: AnimaticFullPose }>;
};

// ——— Черновик редактора (localStorage / JSON) ———

/** Версия схемы черновика: меняется при несовместимых изменениях. */
export const ANIMATIC_DRAFT_VERSION = 1;
/** Идентификатор схемы экспорта/импорта JSON. */
export const ANIMATIC_EXPORT_SCHEMA = 'qwendirector-animatic/v1';

/**
 * Пользовательский черновик: переопределения ключей по дорожкам и список
 * отключённых дорожек. Пустые массивы/отсутствующие дорожки — дефолты сцены.
 */
export type AnimaticDraftState = {
  version: number;
  /** Переопределение ключей: только заданные дорожки заменяют дефолтные. */
  tracks: Partial<Record<AnimaticTrackId, AnimaticKeyframe[]>>;
  /** Отключённые дорожки (второй объект/ориентир можно выключить). */
  hidden: AnimaticTrackId[];
  updatedAt: string;
};

/** Полезная нагрузка экспорта JSON (импорт принимает и голый черновик). */
export type AnimaticExportPayload = {
  schema: typeof ANIMATIC_EXPORT_SCHEMA;
  version: number;
  project: { id: string; name: string };
  exportedAt: string;
  draft: AnimaticDraftState;
};
