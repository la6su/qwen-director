/**
 * «Аниматик» — построение черновой сцены из реальных шотов таймлайна.
 *
 * Чистый модуль без DOM: экран, smoke-проверка и будущий экспорт используют
 * одни и те же функции. Данные шотов приходят из таймлайна студии; первоначальные
 * ключи — осмысленный черновик по границам планов (для трёх планов демо-проекта
 * Demo RS: подъезд к передним 3/4, камера сзади у стоп-сигнала, боковой проезд),
 * который в редакторе заменяют пользовательские ключи. Никаких фиктивных
 * процентов и выдуманных статусов здесь нет.
 */

import type {
  AnimaticKeyframe,
  AnimaticPreview,
  AnimaticPose,
  AnimaticRenderScene,
  AnimaticScene,
  AnimaticSegment,
  AnimaticShotInput,
  AnimaticTrack,
  AnimaticTrackId,
} from './animatic-types.js';
import { animaticFullPose, ANIMATIC_CAMERA_FOV_DEG, ANIMATIC_DEFAULT_SHOT_SECONDS, ANIMATIC_FPS, ANIMATIC_FRAMES_PER_SHOT } from './animatic-types.js';

export { ANIMATIC_CAMERA_FOV_DEG, ANIMATIC_DEFAULT_SHOT_SECONDS, ANIMATIC_FPS, ANIMATIC_FRAMES_PER_SHOT } from './animatic-types.js';

/** Цвета сегментов планов в полосе раскадровки (мягкие акценты, по кругу). */
export const ANIMATIC_SEGMENT_COLORS = ['#63a7ff', '#58c994', '#d9a75e', '#b48ce0', '#ed7a87', '#7fd1d9'];

/** Нейтральная поза по умолчанию — используется, когда дорожка пуста. */
export const ANIMATIC_NEUTRAL_POSE: AnimaticPose = { x: 0, y: 0, z: 0, yaw: 0 };

function finiteNumber(value: unknown): number | null {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

/** Нормализует имя проекта для сравнения (регистр/дефисы/подчёркивания). */
function normalizeName(name: string): string {
  return name.trim().toLowerCase().replace(/[\s_]+/g, '-');
}

/**
 * Человекочитаемое имя проекта: «demo-sample-project» → «Demo Sample Project».
 * В прочих проектах имя возвращается как есть — имя Demo не показывается.
 */
export function animaticProjectDisplayName(projectName: string | null | undefined): string {
  const name = typeof projectName === 'string' ? projectName.trim() : '';
  if (!name) return 'Без проекта';
  if (/^demo-sample-project/.test(normalizeName(name))) return 'Demo Sample Project';
  return name;
}

/** Проект Demo Sample Project — для подписей дорожек и осмысленных дефолтов. */
export function animaticIsDemoProject(projectName: string | null | undefined): boolean {
  return /^demo-sample-project/.test(normalizeName(typeof projectName === 'string' ? projectName : ''));
}

/**
 * Человекочитаемое название шота: shot-top/mid/low демо-проекта → краткие
 * русские ракурсы («Передние ¾», «Задний фонарь», «Боковой проезд»).
 * Принимаются и точные имена, и реальные суффиксы проекта
 * (shot-top-demo-sample и т.п.): совпадение по префиксу «shot-top-».
 * Прочие названия остаются как есть; исходный title шота не теряется.
 */
export function animaticShotDisplayTitle(title: string | null | undefined, projectName?: string | null): string {
  const raw = typeof title === 'string' ? title.trim() : '';
  if (raw && animaticIsDemoProject(projectName)) {
    const normalized = normalizeName(raw);
    if (/^shot-top(-|$)/.test(normalized)) return 'Передние ¾';
    if (/^shot-mid(-|$)/.test(normalized)) return 'Задний фонарь';
    if (/^shot-low(-|$)/.test(normalized)) return 'Боковой проезд';
  }
  return raw;
}

/** Длительность шота из каталога; отсутствующая/некорректная — резервная 5 с. */
export function animaticShotSeconds(shot: AnimaticShotInput): number {
  const seconds = finiteNumber(shot.durationSeconds);
  return seconds !== null && seconds > 0 ? seconds : ANIMATIC_DEFAULT_SHOT_SECONDS;
}

/** Название шота из таймлайна; пустое — резервное «Шот N». */
export function animaticShotTitle(shot: AnimaticShotInput, index: number): string {
  const title = typeof shot.title === 'string' ? shot.title.trim() : '';
  return title || `Шот ${index + 1}`;
}

/** Первое пригодное медиа шота (видео или изображение) для превью раскадровки. */
export function animaticPreviewAsset(shot: AnimaticShotInput): AnimaticPreview | null {
  for (const asset of shot.assets ?? []) {
    if (!asset || typeof asset.id !== 'string' || !asset.id) continue;
    const mime = String(asset.mimeType ?? asset.mime_type ?? '').toLowerCase();
    if (mime.startsWith('video/')) return { id: asset.id, kind: 'video', name: asset.logicalName ?? asset.id };
    if (mime.startsWith('image/')) return { id: asset.id, kind: 'image', name: asset.logicalName ?? asset.id };
  }
  return null;
}

// ——— Геометрия дефолтного черновика ———

/** Путь машины: слева-сзади направо-вперёд через центр площадки. */
const CAR_PATH = { x0: -6.8, x1: 6.8, z0: 4.8, z1: -3.6 };

function carYaw(): number {
  return Math.atan2(CAR_PATH.x1 - CAR_PATH.x0, CAR_PATH.z1 - CAR_PATH.z0);
}

/** поза машины на доле пути t ∈ [0, 1] (низко над землёй, по курсу движения). */
function carPoseAt(fraction: number): AnimaticPose {
  const t = Math.min(1, Math.max(0, fraction));
  return {
    x: CAR_PATH.x0 + (CAR_PATH.x1 - CAR_PATH.x0) * t,
    y: 0,
    z: CAR_PATH.z0 + (CAR_PATH.z1 - CAR_PATH.z0) * t,
    yaw: carYaw(),
  };
}

/** Вектор «нос» (вперёд) и «правый борт» при курсе yaw (единичные, в xz). */
function forwardOf(yaw: number): { x: number; z: number } {
  return { x: Math.sin(yaw), z: Math.cos(yaw) };
}
function rightOf(yaw: number): { x: number; z: number } {
  return { x: Math.cos(yaw), z: -Math.sin(yaw) };
}

function lookYaw(from: { x: number; z: number }, to: { x: number; z: number }): number {
  return Math.atan2(to.x - from.x, to.z - from.z);
}

/**
 * Высота прицела камеры: середина автомобиля (y=0.7). Positive pitch = вниз.
 */
const CAMERA_TARGET_HEIGHT = 0.7;

/**
 * Камера плана i (0-based) по границам [startFrame, endFrame].
 *
 * Ключи ставятся ОТНОСИТЕЛЬНО автомобиля в НАЧАЛЕ и КОНЦЕ плана: машина едет
 * по дуге, поэтому статичная точка «середина сегмента» на границах плана
 * заводила камеру внутрь кузова (у второго плана были видны только три
 * квадрата борта). Прицел — на высоту y=0.7, положительный pitch (вниз).
 *
 *  - план 1 (shot-top): передние ¾ — подход с правого борта спереди;
 *  - план 2 (shot-mid): вторая камера сзади у стоп-сигнала, крупно, но не
 *    насквозь (запас до заднего бампера ≥ 4 м — весь кузов в вертикальном
 *    кадре Solar 640×1152);
 *  - план 3 (shot-low): боковой трэкинг вдоль борта с запасом по ширине.
 * Для прочих чисел планов чередуются те же три паттерна.
 */
function shotCameraKeys(index: number, segmentCount: number, startFrame: number, endFrame: number): AnimaticKeyframe[] {
  const safeCount = Math.max(1, segmentCount);
  // Доля пути машины на границах плана: камера следует за автомобилем.
  const startCar = carPoseAt(index / safeCount);
  const endCar = carPoseAt((index + 1) / safeCount);
  const pattern = ((index % 3) + 3) % 3;
  /** Поза камеры на смещении (вперёд/назад, поперёк, высота) ОТНОСИТЕЛЬНО машины. */
  const keyAt = (car: AnimaticPose, fwd: number, side: number, height: number): AnimaticPose => {
    const forward = forwardOf(car.yaw);
    const right = rightOf(car.yaw);
    const pose: AnimaticPose = {
      x: car.x + forward.x * fwd + right.x * side,
      y: height,
      z: car.z + forward.z * fwd + right.z * side,
      yaw: 0,
    };
    pose.yaw = lookYaw(pose, car);
    const distance = Math.max(0.001, Math.hypot(car.x - pose.x, car.z - pose.z));
    // Прицел на y=0.7: положительный pitch — наклон вниз.
    // Pitch хранится в РАДИАНАХ (как yaw/roll); UI сам умножает на RAD_TO_DEG.
    pose.pitch = Math.atan2(height - CAMERA_TARGET_HEIGHT, distance);
    return pose;
  };
  let start: AnimaticPose;
  let end: AnimaticPose;
  if (pattern === 0) {
    // Передние ¾: из дали ближе, с правого борта спереди; запас по ширине авто.
    start = keyAt(startCar, 9.5, 6.0, 2.6);
    end = keyAt(endCar, 7.6, 5.0, 1.7);
  } else if (pattern === 1) {
    // Camera сзади у стоп-сигнала: низко, почти по курсу. Вертикальный кадр
    // Solar узкий (640:1152), поэтому запас больше: 6.6 м от центра ≈ 4.45 м
    // за задним бампером — весь кузов (и хвост под углом) остаётся в кадре.
    start = keyAt(startCar, -7.6, 0.8, 1.15);
    end = keyAt(endCar, -6.6, 0.5, 1.05);
  } else {
    // Третья камера едет сбоку: трэкинг вдоль правого борта с запасом
    // (длинный кузов 4.3 м целиком в узком вертикальном кадре).
    start = keyAt(startCar, -2.6, 9.2, 1.35);
    end = keyAt(endCar, 2.2, 9.6, 1.15);
  }
  return [
    { frame: startFrame, pose: start },
    { frame: Math.max(startFrame, endFrame - 1), pose: end },
  ];
}

/**
 * Первоначальные ключи дорожки. Машина едет по пути; камера по планам ведёт
 * себя как три разных оператора; «Второй объект» статичен у края площадки;
 * «Ориентир» статичен (один ключ — интерполяция зажимает позу).
 */
function defaultTrackKeys(trackId: AnimaticTrackId, segments: AnimaticSegment[], framesPerShot: number): AnimaticKeyframe[] {
  const segmentCount = segments.length;
  if (segmentCount <= 0) return [];
  const lastFrame = Math.max(0, segmentCount * framesPerShot - 1);
  const boundary = (index: number): number => (index >= segmentCount ? lastFrame : index * framesPerShot);
  if (trackId === 'car') {
    const keys: AnimaticKeyframe[] = [];
    for (let index = 0; index <= segmentCount; index += 1) {
      keys.push({ frame: boundary(index), pose: carPoseAt(segmentCount <= 1 ? 0 : index / segmentCount) });
    }
    return keys;
  }
  if (trackId === 'camera') {
    const keys: AnimaticKeyframe[] = [];
    for (const segment of segments) {
      keys.push(...shotCameraKeys(segment.index, segmentCount, segment.startFrame, segment.endFrame));
    }
    return keys.sort((a, b) => a.frame - b.frame);
  }
  if (trackId === 'prop') {
    // Второй объект: статичная точка в дальнем углу площадки (можно отключить).
    // Позиция вне конусов зрения всех планов — кубы не появляются перед машиной.
    return [{ frame: 0, pose: { x: -11.5, y: 0, z: -9.5, yaw: 0.5 } }];
  }
  // Ориентир: статичен — один ключ, интерполяция зажимает позу. Дальний угол.
  return [{ frame: 0, pose: { x: -8.5, y: 0, z: -12, yaw: 0 } }];
}

/**
 * Собирает черновую сцену аниматика из шотов таймлайна.
 * Пустой/некорректный список не роняет построение: сцена без сегментов.
 * projectName даёт человекочитаемые подписи (Demo Sample Project).
 */
export function buildAnimaticScene(shots: AnimaticShotInput[] | null | undefined, projectName?: string | null): AnimaticScene {
  const inputs = (Array.isArray(shots) ? shots : []).filter((shot): shot is AnimaticShotInput => Boolean(shot && typeof shot.shotId === 'string' && shot.shotId));
  const name = typeof projectName === 'string' ? projectName : '';
  const demo = animaticIsDemoProject(name);
  const segments: AnimaticSegment[] = inputs.map((shot, index) => {
    const startFrame = index * ANIMATIC_FRAMES_PER_SHOT;
    const title = animaticShotTitle(shot, index);
    return {
      shotId: shot.shotId,
      sceneId: typeof shot.sceneId === 'string' ? shot.sceneId : '',
      sceneTitle: typeof shot.sceneTitle === 'string' && shot.sceneTitle.trim() ? shot.sceneTitle.trim() : 'Сцена',
      title,
      displayTitle: animaticShotDisplayTitle(title, name) || title,
      index,
      startFrame,
      endFrame: startFrame + ANIMATIC_FRAMES_PER_SHOT,
      durationSeconds: animaticShotSeconds(shot),
      color: ANIMATIC_SEGMENT_COLORS[index % ANIMATIC_SEGMENT_COLORS.length],
    };
  });
  const carLabel = demo ? 'Demo Sample Project' : 'Машина';
  const definitions: Array<{ id: AnimaticTrackId; label: string; color: string }> = [
    { id: 'camera', label: 'Камера', color: '#63a7ff' },
    { id: 'car', label: carLabel, color: '#d9a75e' },
    { id: 'prop', label: 'Второй объект', color: '#b48ce0' },
    { id: 'marker', label: 'Ориентир', color: '#58c994' },
  ];
  const tracks: AnimaticTrack[] = definitions.map((definition) => ({
    ...definition,
    keys: defaultTrackKeys(definition.id, segments, ANIMATIC_FRAMES_PER_SHOT),
  }));
  return { projectName: name, fps: ANIMATIC_FPS, framesPerShot: ANIMATIC_FRAMES_PER_SHOT, totalFrames: segments.length * ANIMATIC_FRAMES_PER_SHOT, segments, tracks };
}

/**
 * Применяет пользовательский черновик к дефолтной сцене: заданные дорожки
 * замещают дефолтные ключи. Скрытые дорожки (draft.hidden) не трогаются здесь —
 * они передаются в resolveAnimaticFrame отдельным параметром, поэтому ключи
 * скрытой дорожки сохраняются и возвращаются при повторном включении.
 * Оригинальный таймлайн не меняется — результат это новый объект сцены.
 */
export function applyAnimaticDraft(scene: AnimaticScene, draft: { tracks?: Partial<Record<AnimaticTrackId, AnimaticKeyframe[]>> } | null | undefined): AnimaticScene {
  if (!draft) return scene;
  const tracks = scene.tracks.map((track) => {
    const override = draft.tracks?.[track.id];
    if (!Array.isArray(override) || !override.length) return track;
    const keys = override
      .filter((key) => key && Number.isFinite(key.frame))
      .map((key) => ({ frame: Math.max(0, Math.floor(key.frame)), pose: { ...key.pose } }))
      .sort((a, b) => a.frame - b.frame);
    return keys.length ? { ...track, keys } : track;
  });
  return { ...scene, tracks };
}

/** Знаменатель для процентов и курсора: последний воспроизводимый кадр. */
export function animaticFrameSpan(scene: AnimaticScene): number {
  return Math.max(1, scene.totalFrames - 1);
}

/** Кадр в воспроизводимом диапазоне 0…totalFrames-1 (для пустой сцены — 0). */
export function animaticClampFrame(scene: AnimaticScene, frame: number): number {
  const numeric = finiteNumber(frame);
  if (numeric === null) return 0;
  const max = Math.max(0, scene.totalFrames - 1);
  return Math.min(max, Math.max(0, Math.floor(numeric)));
}

/**
 * Линейная интерполяция позы по дорожке. Пустая дорожка → null.
 * Кадр за границами зажимается к ближайшему ключу.
 */
export function animaticPoseAt(track: AnimaticTrack | null | undefined, frame: number): AnimaticPose | null {
  const keys = track?.keys ?? [];
  if (!keys.length) return null;
  const numeric = finiteNumber(frame);
  const target = numeric === null ? keys[0].frame : numeric;
  if (target <= keys[0].frame) return { ...keys[0].pose };
  const last = keys.at(-1)!;
  if (target >= last.frame) return { ...last.pose };
  for (let index = 0; index < keys.length - 1; index += 1) {
    const current = keys[index];
    const next = keys[index + 1];
    if (target < next.frame || index === keys.length - 2) {
      const span = next.frame - current.frame;
      const ratio = span > 0 ? (target - current.frame) / span : 0;
      const blend = (from: number | undefined, to: number | undefined, fallback: number): number => {
        const a = finiteNumber(from) ?? fallback;
        const b = finiteNumber(to) ?? fallback;
        return a + (b - a) * ratio;
      };
      const blended: AnimaticPose = {
        x: current.pose.x + (next.pose.x - current.pose.x) * ratio,
        y: current.pose.y + (next.pose.y - current.pose.y) * ratio,
        z: current.pose.z + (next.pose.z - current.pose.z) * ratio,
        yaw: current.pose.yaw + (next.pose.yaw - current.pose.yaw) * ratio,
      };
      // Камера добавляет pitch/roll/fov только если их задал хотя бы один ключ.
      if (Number.isFinite(current.pose.pitch) || Number.isFinite(next.pose.pitch)) blended.pitch = blend(current.pose.pitch, next.pose.pitch, 0);
      if (Number.isFinite(current.pose.roll) || Number.isFinite(next.pose.roll)) blended.roll = blend(current.pose.roll, next.pose.roll, 0);
      if (Number.isFinite(current.pose.fov) || Number.isFinite(next.pose.fov)) blended.fov = blend(current.pose.fov, next.pose.fov, ANIMATIC_CAMERA_FOV_DEG);
      return blended;
    }
  }
  return { ...last.pose };
}

/** Индекс сегментного плана, содержащего кадр frame. */
export function animaticSegmentIndexAt(scene: AnimaticScene, frame: number): number {
  if (!scene.segments.length) return -1;
  const index = Math.floor(animaticClampFrame(scene, frame) / scene.framesPerShot);
  return Math.min(scene.segments.length - 1, Math.max(0, index));
}

/** Таймкод 24 fps вида MM:SS:FF. */
export function animaticTimecode(frame: number, fps: number = ANIMATIC_FPS): string {
  const numeric = Math.max(0, Math.floor(finiteNumber(frame) ?? 0));
  const minutes = Math.floor(numeric / fps / 60);
  const seconds = Math.floor(numeric / fps) % 60;
  const frames = numeric % fps;
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${pad(minutes)}:${pad(seconds)}:${pad(frames)}`;
}

/** Длительность аниматика в секундах (кадры/fps) — отдельно от исходных. */
export function animaticDurationSeconds(scene: AnimaticScene): number {
  return scene.totalFrames / scene.fps;
}

/** Суммарная длительность исходных шотов таймлайна, секунды. */
export function animaticSourceSeconds(scene: AnimaticScene): number {
  return scene.segments.reduce((sum, segment) => sum + segment.durationSeconds, 0);
}

/** Русская плюрализация: plural(3, ['шот','шота','шотов']) → 'шота'. */
export function animaticPlural(count: number, forms: [string, string, string]): string {
  const absolute = Math.abs(Math.floor(count)) % 100;
  const tail = absolute % 10;
  if (absolute > 10 && absolute < 20) return forms[2];
  if (tail > 1 && tail < 5) return forms[1];
  if (tail === 1) return forms[0];
  return forms[2];
}

// ——— Редактирование ключей (чистые операции, используются экраном) ———

/**
 * Добавляет/обновляет ключ на кадре frame: точное совпадение по кадру заменяет
 * ключ, иначе вставляет с сортировкой. Поза копируется.
 */
export function animaticUpsertKey(keys: AnimaticKeyframe[], frame: number, pose: AnimaticPose): AnimaticKeyframe[] {
  const target = Math.max(0, Math.floor(finiteNumber(frame) ?? 0));
  const next = keys.filter((key) => key.frame !== target);
  next.push({ frame: target, pose: { ...pose } });
  return next.sort((a, b) => a.frame - b.frame);
}

/** Индекс ближайшего к кадру ключа (−1 для пустого списка). */
export function animaticNearestKeyIndex(keys: AnimaticKeyframe[], frame: number): number {
  if (!keys.length) return -1;
  const target = finiteNumber(frame) ?? 0;
  let best = 0;
  let bestDistance = Math.abs(keys[0].frame - target);
  for (let index = 1; index < keys.length; index += 1) {
    const distance = Math.abs(keys[index].frame - target);
    if (distance < bestDistance) { bestDistance = distance; best = index; }
  }
  return best;
}

/** Удаляет ключ с указанным индексом (копия списка). */
export function animaticRemoveKeyAt(keys: AnimaticKeyframe[], index: number): AnimaticKeyframe[] {
  if (index < 0 || index >= keys.length) return [...keys];
  return keys.filter((_, position) => position !== index);
}

/**
 * Разрешает сцену на кадр: позы камеры и всех объектов для отрисовки.
 * hiddenTracks — отключённые дорожки (второй объект/ориентир можно выключить).
 */
export function resolveAnimaticFrame(scene: AnimaticScene, frame: number, hiddenTracks?: AnimaticTrackId[] | null): AnimaticRenderScene {
  const resolvedFrame = animaticClampFrame(scene, frame);
  const hidden = new Set(Array.isArray(hiddenTracks) ? hiddenTracks : []);
  const trackById = new Map(scene.tracks.map((track) => [track.id, track]));
  const cameraTrack = trackById.get('camera');
  const cameraPose = animaticPoseAt(cameraTrack, resolvedFrame);
  const camera = animaticFullPose(cameraPose ?? { x: 0, y: 5, z: -13, yaw: 0 });
  const objects: AnimaticRenderScene['objects'] = [];
  for (const track of scene.tracks) {
    if (track.id === 'camera' || hidden.has(track.id)) continue;
    // Пустая дорожка — нейтральная поза: план и камера не остаются без объектов.
    const pose = animaticPoseAt(track, resolvedFrame) ?? ANIMATIC_NEUTRAL_POSE;
    objects.push({ id: track.id, label: track.label, pose: animaticFullPose(pose) });
  }
  return { frame: resolvedFrame, totalFrames: scene.totalFrames, segmentIndex: animaticSegmentIndexAt(scene, resolvedFrame), camera, objects };
}
