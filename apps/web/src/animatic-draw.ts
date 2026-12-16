/**
 * «Аниматик» — отрисовка на чистом canvas2D, без внешних библиотек.
 *
 * `drawCamera(canvas, scene, gray)` — переиспользуемая функция перспективного
 * вида: её же вызовет следующий этап экспорта кадров (gray=true — серый
 * черновой вариант палитры). `drawPlanView` рисует «Вид сверху» с панорамой,
 * масштабом, выделением и конусом поля зрения; `animaticPlanTransform` /
 * `animaticPlanPick` дают экрану обратную проекцию для перетаскивания.
 * Все функции принимают структурный холст (AnimaticCanvasLike), поэтому
 * модуль не зависит от DOM-типов и тестируется заглушкой контекста.
 *
 * Математика: камера в позе (x, y, z, yaw, pitch, roll, fov); мир — x поперёк,
 * y вверх, z в глубину. Perspective-проекция с отсечением близкой плоскости
 * (Sutherland–Hodgman) и сортировкой граней по глубине (painter's algorithm).
 */

import { ANIMATIC_CAMERA_FOV_DEG, ANIMATIC_WORLD_EXTENT } from './animatic-types.js';
import type { AnimaticFullPose, AnimaticPose, AnimaticRenderScene, AnimaticTrackId } from './animatic-types.js';

/** Минимальный 2D-контекст: только то, что используют обе функции отрисовки. */
export interface AnimaticCtx2D {
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  globalAlpha: number;
  font: string;
  textAlign: string;
  textBaseline: string;
  clearRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  arc(x: number, y: number, radius: number, start: number, end: number): void;
  fill(): void;
  stroke(): void;
  save(): void;
  restore(): void;
  translate(x: number, y: number): void;
  rotate(angle: number): void;
  fillText(text: string, x: number, y: number): void;
}

/** Структурный холст: HTMLCanvasElement совместим, заглушка — тоже. */
export interface AnimaticCanvasLike {
  width: number;
  height: number;
  getContext(contextId: string): AnimaticCtx2D | null;
}

type Vec3 = { x: number; y: number; z: number };
type Vec2 = { x: number; y: number };
/** Вектор в плоскости мира (x, z) — для поворотов вокруг Y и вида сверху. */
type VecXZ = { x: number; z: number };
type Face = { points: Vec2[]; depth: number; fill: string };

const NEAR_PLANE = 0.12;

type Palette = {
  background: string; grid: string; gridStrong: string; outline: string; label: string;
  car: string; carTop: string; carDark: string; glass: string; wheel: string; rim: string;
  headlight: string; taillight: string; intake: string; shadow: string;
  prop: string; propTop: string; marker: string; markerTop: string; camera: string; select: string;
};

const PALETTES: { color: Palette; gray: Palette } = {
  color: {
    background: '#14171d', grid: '#252b34', gridStrong: '#333c48', outline: '#0e1116', label: '#c7d2de',
    car: '#c04a41', carTop: '#d9685c', carDark: '#7e2f2a', glass: '#a9c9ec', wheel: '#1d2127', rim: '#8b929c',
    headlight: '#ffedbe', taillight: '#ff5148', intake: '#14161a', shadow: 'rgba(8,10,14,0.42)',
    prop: '#9a7fd1', propTop: '#b49ae2', marker: '#58c994', markerTop: '#79d9ab', camera: '#63a7ff', select: '#ffd75e',
  },
  gray: {
    background: '#17181a', grid: '#292b2e', gridStrong: '#3b3e42', outline: '#101112', label: '#d5d8db',
    car: '#9aa0a8', carTop: '#b6bbc2', carDark: '#61666d', glass: '#c3c8ce', wheel: '#2d2f32', rim: '#a7abb0',
    headlight: '#e8e8e8', taillight: '#d8d8d8', intake: '#3a3a3a', shadow: 'rgba(10,10,12,0.38)',
    prop: '#b0b5bb', propTop: '#c9cdd2', marker: '#d2d6da', markerTop: '#e2e5e8', camera: '#aeb4bb', select: '#e8e8e8',
  },
};

function shade(hex: string, factor: number): string {
  const value = hex.replace('#', '');
  const channels = [0, 2, 4].map((offset) => {
    const channel = Math.round(Math.min(255, Math.max(0, parseInt(value.slice(offset, offset + 2), 16) * factor)));
    return channel.toString(16).padStart(2, '0');
  });
  return `#${channels.join('')}`;
}

function rotateYaw(x: number, z: number, yaw: number): VecXZ {
  const cos = Math.cos(yaw);
  const sin = Math.sin(yaw);
  return { x: x * cos + z * sin, z: -x * sin + z * cos };
}

/**
 * Мир → пространство камеры: x — вправо, y — вверх, z — вперёд по взгляду.
 * Порядок: сдвиг, поворот на −yaw вокруг Y, на −pitch вокруг X (положительный
 * pitch — наклон вниз), на −roll вокруг Z (крен).
 */
function toCameraSpace(point: Vec3, camera: AnimaticFullPose): Vec3 {
  const dx = point.x - camera.x;
  const dy = point.y - camera.y;
  const dz = point.z - camera.z;
  const cosYaw = Math.cos(camera.yaw);
  const sinYaw = Math.sin(camera.yaw);
  const x1 = dx * cosYaw - dz * sinYaw;
  const z1 = dx * sinYaw + dz * cosYaw;
  const y1 = dy;
  const cosPitch = Math.cos(camera.pitch);
  const sinPitch = Math.sin(camera.pitch);
  const y2 = y1 * cosPitch + z1 * sinPitch;
  const z2 = -y1 * sinPitch + z1 * cosPitch;
  const cosRoll = Math.cos(camera.roll);
  const sinRoll = Math.sin(camera.roll);
  const x3 = x1 * cosRoll + y2 * sinRoll;
  const y3 = -x1 * sinRoll + y2 * cosRoll;
  return { x: x3, y: y3, z: z2 };
}

function focalLength(height: number, fovDeg: number): number {
  const fov = Number.isFinite(fovDeg) && fovDeg > 1 ? fovDeg : ANIMATIC_CAMERA_FOV_DEG;
  return (height / 2) / Math.tan(((fov / 2) * Math.PI) / 180);
}

function projectCameraPoint(point: Vec3, width: number, height: number, focal: number): Vec2 | null {
  if (point.z < NEAR_PLANE) return null;
  return { x: width / 2 + (point.x / point.z) * focal, y: height / 2 - (point.y / point.z) * focal };
}

/** Отсечение полигона по близкой плоскости камеры (в пространстве камеры). */
function clipPolygonNearPlane(points: Vec3[]): Vec3[] {
  const output: Vec3[] = [];
  for (let index = 0; index < points.length; index += 1) {
    const current = points[index];
    const next = points[(index + 1) % points.length];
    const currentInside = current.z >= NEAR_PLANE;
    const nextInside = next.z >= NEAR_PLANE;
    if (currentInside) output.push(current);
    if (currentInside !== nextInside) {
      const ratio = (NEAR_PLANE - current.z) / (next.z - current.z);
      output.push({ x: current.x + (next.x - current.x) * ratio, y: current.y + (next.y - current.y) * ratio, z: NEAR_PLANE });
    }
  }
  return output;
}

function lerpVec3(a: Vec3, b: Vec3, ratio: number): Vec3 {
  return { x: a.x + (b.x - a.x) * ratio, y: a.y + (b.y - a.y) * ratio, z: a.z + (b.z - a.z) * ratio };
}

/** Грань бокса/полигона в мире → экранный полигон с глубиной (или null). */
function faceFromWorldCorners(corners: Vec3[], camera: AnimaticFullPose, width: number, height: number, fill: string, focal: number): Face | null {
  const cameraSpace = corners.map((corner) => toCameraSpace(corner, camera));
  const clipped = clipPolygonNearPlane(cameraSpace);
  if (clipped.length < 3) return null;
  const points: Vec2[] = [];
  let depth = 0;
  for (const point of clipped) {
    const projected = projectCameraPoint(point, width, height, focal);
    if (!projected) return null;
    points.push(projected);
    depth += point.z;
  }
  return { points, depth: depth / clipped.length, fill };
}

/**
 * Бокс в мире (центр, размеры, разворот вокруг Y) → экранные грани:
 * 6 граней, простое шейдинг-затемнение, отсечение близкой плоскости.
 */
function objectBoxFaces(center: Vec3, size: Vec3, yaw: number, baseColor: string, topColor: string, camera: AnimaticFullPose, width: number, height: number, focal: number): Face[] {
  const halfX = size.x / 2;
  const halfY = size.y / 2;
  const halfZ = size.z / 2;
  const local: Vec3[] = [
    { x: -halfX, y: -halfY, z: -halfZ }, { x: halfX, y: -halfY, z: -halfZ }, { x: halfX, y: -halfY, z: halfZ }, { x: -halfX, y: -halfY, z: halfZ },
    { x: -halfX, y: halfY, z: -halfZ }, { x: halfX, y: halfY, z: -halfZ }, { x: halfX, y: halfY, z: halfZ }, { x: -halfX, y: halfY, z: halfZ },
  ];
  const corners = local.map((corner) => {
    const rotated = rotateYaw(corner.x, corner.z, yaw);
    return { x: center.x + rotated.x, y: center.y + corner.y, z: center.z + rotated.z };
  });
  const faces: Array<{ indices: number[]; color: string }> = [
    { indices: [4, 5, 6, 7], color: topColor },
    { indices: [3, 2, 6, 7], color: shade(baseColor, 0.92) },
    { indices: [1, 0, 4, 5], color: shade(baseColor, 0.82) },
    { indices: [2, 1, 5, 6], color: shade(baseColor, 1.0) },
    { indices: [0, 3, 7, 4], color: shade(baseColor, 0.96) },
    { indices: [0, 1, 2, 3], color: shade(baseColor, 0.7) },
  ];
  const result: Face[] = [];
  for (const face of faces) {
    const built = faceFromWorldCorners(face.indices.map((index) => corners[index]), camera, width, height, face.color, focal);
    if (built) result.push(built);
  }
  return result;
}

/** Плоский квадрат (фара/фонарь/воздухозаборник) в локальных координатах машины. */
function localQuadFaces(pose: AnimaticPose, corners: Array<[number, number, number]>, color: string, camera: AnimaticFullPose, width: number, height: number, focal: number): Face[] {
  const world = corners.map(([lx, ly, lz]) => {
    const rotated = rotateYaw(lx, lz, pose.yaw);
    return { x: pose.x + rotated.x, y: pose.y + ly, z: pose.z + rotated.z };
  });
  const built = faceFromWorldCorners(world, camera, width, height, color, focal);
  return built ? [built] : [];
}

/**
 * Низкий спортивный родстер: длинный капот, наклонное стекло, арки, круглые
 * колёса на земле, фары, красные задние фонари, тень под машиной.
 * QA-правка : плоскости колёс вынесены ЗА бока кузова (иначе на
 * передних ¾ их перекрывал бок), фары/воздухозаборник — ЗА передний срез
 * носа, стоп-сигналы — за заднюю панель; добавлены зеркала, выхлоп,
 * сплиттер, диффузор и боковые воздухозаборники (чистый canvas2D, без
 * библиотек). Локальные оси: +z — «нос», +x — правый борт, +y — вверх.
 */
function carFaces(pose: AnimaticPose, palette: Palette, camera: AnimaticFullPose, width: number, height: number): Face[] {
  const faces: Face[] = [];
  const focal = focalLength(height, camera.fov);
  const pushBox = (lx: number, ly: number, lz: number, sx: number, sy: number, sz: number, base: string, top: string): void => {
    const rotated = rotateYaw(lx, lz, pose.yaw);
    faces.push(...objectBoxFaces({ x: pose.x + rotated.x, y: pose.y + ly, z: pose.z + rotated.z }, { x: sx, y: sy, z: sz }, pose.yaw, base, top, camera, width, height, focal));
  };
  const quad = (corners: Array<[number, number, number]>, color: string): void => {
    faces.push(...localQuadFaces(pose, corners, color, camera, width, height, focal));
  };

  // Кузов: нижняя юбка, основной объём, длинный нос, задняя палуба.
  pushBox(0, 0.30, 0, 1.86, 0.36, 4.30, palette.carDark, shade(palette.carDark, 1.05));
  pushBox(0, 0.58, -0.10, 1.90, 0.42, 4.10, palette.car, palette.carTop);
  pushBox(0, 0.52, 1.60, 1.74, 0.30, 1.15, palette.car, shade(palette.carTop, 0.98));
  pushBox(0, 0.62, -1.65, 1.82, 0.34, 1.00, palette.car, palette.carTop);
  // Арки колёс: небольшие крылья над осями.
  for (const [lx, lz] of [[0.90, 1.38], [-0.90, 1.38], [0.90, -1.38], [-0.90, -1.38]] as const) {
    pushBox(lx, 0.60, lz, 0.16, 0.34, 0.94, shade(palette.carDark, 1.08), shade(palette.carDark, 1.15));
  }
  // Наклонное лобовое стекло и боковые рёбра остекления.
  quad([[-0.72, 0.79, 0.85], [0.72, 0.79, 0.85], [0.58, 1.08, 0.22], [-0.58, 1.08, 0.22]], palette.glass);
  quad([[-0.73, 0.80, 0.78], [-0.60, 1.05, 0.24], [-0.64, 1.03, -0.40], [-0.75, 0.80, -0.38]], shade(palette.glass, 0.88));
  quad([[0.73, 0.80, 0.78], [0.60, 1.05, 0.24], [0.64, 1.03, -0.40], [0.75, 0.80, -0.38]], shade(palette.glass, 0.88));
  // Кабек-бампер за сиденьями.
  pushBox(0, 0.86, -0.62, 1.16, 0.22, 0.36, palette.carDark, shade(palette.carDark, 1.1));
  // Передняя панель, фары и воздухозаборник: плоскости ЗА передним срезом
  // носа (срез z=2.175), иначе QA-дефект «фары врезаны в кузов».
  quad([[-0.50 - 0.19, 0.56 - 0.075, 2.22], [-0.50 + 0.19, 0.56 - 0.075, 2.22], [-0.50 + 0.19, 0.56 + 0.075, 2.22], [-0.50 - 0.19, 0.56 + 0.075, 2.22]], palette.headlight);
  quad([[0.50 - 0.19, 0.56 - 0.075, 2.22], [0.50 + 0.19, 0.56 - 0.075, 2.22], [0.50 + 0.19, 0.56 + 0.075, 2.22], [0.50 - 0.19, 0.56 + 0.075, 2.22]], palette.headlight);
  quad([[-0.55, 0.42 - 0.07, 2.22], [0.55, 0.42 - 0.07, 2.22], [0.55, 0.42 + 0.07, 2.22], [-0.55, 0.42 + 0.07, 2.22]], palette.intake);
  // Сплиттер переднего бампера (чуть ниже и за носом).
  pushBox(0, 0.14, 2.24, 1.66, 0.07, 0.22, palette.intake, shade(palette.intake, 1.4));
  // Воздуховоды на капоте.
  quad([[0.25, 0.675, 1.25], [0.45, 0.675, 1.25], [0.45, 0.675, 1.65], [0.25, 0.675, 1.65]], palette.intake);
  quad([[-0.45, 0.675, 1.25], [-0.25, 0.675, 1.25], [-0.25, 0.675, 1.65], [-0.45, 0.675, 1.65]], palette.intake);
  // Боковые воздухозаборники за дверями (плоскости чуть за боком кузова).
  quad([[0.97, 0.44, -0.95], [0.97, 0.60, -0.95], [0.97, 0.60, -0.25], [0.97, 0.44, -0.25]], palette.intake);
  quad([[-0.97, 0.44, -0.95], [-0.97, 0.60, -0.95], [-0.97, 0.60, -0.25], [-0.97, 0.44, -0.25]], palette.intake);
  // Зеркала заднего вида: чуть за боками кузова.
  pushBox(1.02, 0.95, 0.45, 0.16, 0.07, 0.12, palette.carDark, shade(palette.carDark, 1.1));
  pushBox(-1.02, 0.95, 0.45, 0.16, 0.07, 0.12, palette.carDark, shade(palette.carDark, 1.1));
  // Задняя панель, красные стоп-сигналы: за задним срезом палубы (z=-2.15).
  quad([[-0.80, 0.55 - 0.12, -2.19], [0.80, 0.55 - 0.12, -2.19], [0.80, 0.55 + 0.12, -2.19], [-0.80, 0.55 + 0.12, -2.19]], shade(palette.carDark, 0.8));
  quad([[-0.55 - 0.24, 0.60 - 0.055, -2.22], [-0.55 + 0.24, 0.60 - 0.055, -2.22], [-0.55 + 0.24, 0.60 + 0.055, -2.22], [-0.55 - 0.24, 0.60 + 0.055, -2.22]], palette.taillight);
  quad([[0.55 - 0.24, 0.60 - 0.055, -2.22], [0.55 + 0.24, 0.60 - 0.055, -2.22], [0.55 + 0.24, 0.60 + 0.055, -2.22], [0.55 - 0.24, 0.60 + 0.055, -2.22]], palette.taillight);
  // Диффузор и двойной выхлоп сзади.
  pushBox(0, 0.20, -2.22, 1.40, 0.14, 0.20, palette.intake, shade(palette.intake, 1.4));
  pushBox(0.40, 0.26, -2.24, 0.18, 0.12, 0.14, palette.intake, shade(palette.intake, 1.6));
  pushBox(-0.40, 0.26, -2.24, 0.18, 0.12, 0.14, palette.intake, shade(palette.intake, 1.6));

  // Колёса: круглые дисками-полигонами (шина + диск), касаются земли.
  // QA-правка : центры колёс вынесены ЗА бока (|lx| > 0.98 — внешняя
  // грань арок), иначе на передних ¾ колёса перекрывались боком кузова.
  const wheelRadius = 0.34;
  for (const [lx, lz] of [[1.04, 1.38], [-1.04, 1.38], [1.04, -1.38], [-1.04, -1.38]] as const) {
    const rotated = rotateYaw(lx, lz, pose.yaw);
    const center: Vec3 = { x: pose.x + rotated.x, y: pose.y + wheelRadius, z: pose.z + rotated.z };
    const forwardDir: Vec3 = { x: Math.sin(pose.yaw), y: 0, z: Math.cos(pose.yaw) };
    const tire = discPolygonFaces(center, wheelRadius, forwardDir, palette.wheel, camera, width, height, focal, 0);
    const rim = discPolygonFaces(center, wheelRadius * 0.46, forwardDir, palette.rim, camera, width, height, focal, -0.002);
    faces.push(...tire, ...rim);
  }
  return faces;
}

/** Круг в 3D (плоскость ⟂ направлению normalXZ) → полигон-грань или пусто. */
function discPolygonFaces(center: Vec3, radius: number, forwardDir: Vec3, fill: string, camera: AnimaticFullPose, width: number, height: number, focal: number, depthBias: number): Face[] {
  const segments = 14;
  const corners: Vec3[] = [];
  for (let index = 0; index < segments; index += 1) {
    const angle = (index / segments) * Math.PI * 2;
    corners.push({
      x: center.x + Math.cos(angle) * forwardDir.x * radius,
      y: center.y + Math.sin(angle) * radius,
      z: center.z + Math.cos(angle) * forwardDir.z * radius,
    });
  }
  const built = faceFromWorldCorners(corners, camera, width, height, fill, focal);
  if (!built) return [];
  return [{ ...built, depth: built.depth + depthBias }];
}

/** Тень машины: эллипс на полу под кузовом (рисуется до отсортированных граней). */
/**
 * Тень автомобиля под кузовом. soft=true (серый экспорт) — мягкая тень:
 * два прохода (широкий полупрозрачный + основной), без резких контуров.
 */
function drawCarShadow(ctx: AnimaticCtx2D, pose: AnimaticPose, camera: AnimaticFullPose, width: number, height: number, palette: Palette, soft = false): void {
  const focal = focalLength(height, camera.fov);
  const passes: Array<{ spread: number; alpha: number }> = soft
    ? [{ spread: 1.45, alpha: 0.5 }, { spread: 1.0, alpha: 1.0 }]
    : [{ spread: 1.0, alpha: 1.0 }];
  for (const pass of passes) {
    const radiusX = 1.32 * pass.spread;
    const radiusZ = 2.60 * pass.spread;
    const forwardDir = { x: Math.sin(pose.yaw), z: Math.cos(pose.yaw) };
    const rightDir = { x: Math.cos(pose.yaw), z: -Math.sin(pose.yaw) };
    const corners: Vec3[] = [];
    const segments = 18;
    for (let index = 0; index < segments; index += 1) {
      const angle = (index / segments) * Math.PI * 2;
      const lateral = Math.cos(angle) * radiusX;
      const longitudinal = Math.sin(angle) * radiusZ;
      corners.push({
        x: pose.x + rightDir.x * lateral + forwardDir.x * longitudinal,
        y: 0.015,
        z: pose.z + rightDir.z * lateral + forwardDir.z * longitudinal,
      });
    }
    const cameraSpace = corners.map((corner) => toCameraSpace(corner, camera));
    const clipped = clipPolygonNearPlane(cameraSpace);
    if (clipped.length < 3) continue;
    const points: Vec2[] = [];
    for (const point of clipped) {
      const projected = projectCameraPoint(point, width, height, focal);
      if (!projected) { points.length = 0; break; }
      points.push(projected);
    }
    if (points.length < 3) continue;
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (let index = 1; index < points.length; index += 1) ctx.lineTo(points[index].x, points[index].y);
    ctx.closePath();
    ctx.globalAlpha = pass.alpha;
    ctx.fillStyle = palette.shadow;
    ctx.fill();
    ctx.globalAlpha = 1;
  }
}

/** Ориентир: усечённая пирамида-маяк. */
function markerFaces(pose: AnimaticPose, palette: Palette, camera: AnimaticFullPose, width: number, height: number, focal: number): Face[] {
  const baseHalf = 0.95;
  const topHalf = 0.3;
  const heightTop = 3.4;
  const base: Vec3[] = [
    { x: pose.x - baseHalf, y: pose.y, z: pose.z - baseHalf }, { x: pose.x + baseHalf, y: pose.y, z: pose.z - baseHalf },
    { x: pose.x + baseHalf, y: pose.y, z: pose.z + baseHalf }, { x: pose.x - baseHalf, y: pose.y, z: pose.z + baseHalf },
  ];
  const top: Vec3[] = base.map((corner) => {
    const inward = rotateYaw((corner.x - pose.x) * (topHalf / baseHalf), (corner.z - pose.z) * (topHalf / baseHalf), pose.yaw);
    return { x: pose.x + inward.x, y: pose.y + heightTop, z: pose.z + inward.z };
  });
  const faces: Face[] = [];
  for (let index = 0; index < 4; index += 1) {
    const next = (index + 1) % 4;
    const built = faceFromWorldCorners([base[index], base[next], top[next], top[index]], camera, width, height, shade(palette.marker, index % 2 === 0 ? 1 : 0.88), focal);
    if (built) faces.push(built);
  }
  const cap = faceFromWorldCorners(top, camera, width, height, palette.markerTop, focal);
  if (cap) faces.push(cap);
  return faces;
}

/** Пол в перспективе: сетка 2×2 по всей площадке и рамка границ. */
function drawFloor(ctx: AnimaticCtx2D, camera: AnimaticFullPose, width: number, height: number, palette: Palette): void {
  const extent = ANIMATIC_WORLD_EXTENT + 2;
  const step = 2;
  const focal = focalLength(height, camera.fov);
  const drawSegment = (a: Vec3, b: Vec3, color: string): void => {
    let from = toCameraSpace(a, camera);
    let to = toCameraSpace(b, camera);
    if (from.z < NEAR_PLANE && to.z < NEAR_PLANE) return;
    if (from.z < NEAR_PLANE) from = lerpVec3(from, to, (NEAR_PLANE - from.z) / (to.z - from.z));
    else if (to.z < NEAR_PLANE) to = lerpVec3(to, from, (NEAR_PLANE - to.z) / (from.z - to.z));
    const start = projectCameraPoint(from, width, height, focal);
    const end = projectCameraPoint(to, width, height, focal);
    if (!start || !end) return;
    ctx.beginPath();
    ctx.moveTo(start.x, start.y);
    ctx.lineTo(end.x, end.y);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.stroke();
  };
  for (let gx = -extent; gx <= extent; gx += step) drawSegment({ x: gx, y: 0, z: -extent }, { x: gx, y: 0, z: extent }, gx === 0 ? palette.gridStrong : palette.grid);
  for (let gz = -extent; gz <= extent; gz += step) drawSegment({ x: -extent, y: 0, z: gz }, { x: extent, y: 0, z: gz }, gz === 0 ? palette.gridStrong : palette.grid);
}

/**
 * Перспективный вид «Камера»: пол, тень, родстер, второй объект, ориентир.
 * Сортировка граней по глубине (painter's algorithm).
 * gray=true — серый экспортный вариант: без сетки пола (только силуэт,
 * мягкая тень и фон), чтобы в кадре 640×1152 не было лишних линий.
 */
export function drawCamera(canvas: AnimaticCanvasLike, scene: AnimaticRenderScene, gray: boolean): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const width = Math.max(1, Math.floor(canvas.width));
  const height = Math.max(1, Math.floor(canvas.height));
  const palette = gray ? PALETTES.gray : PALETTES.color;
  const camera = scene.camera;
  const focal = focalLength(height, camera.fov);
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = palette.background;
  ctx.fillRect(0, 0, width, height);
  if (!gray) drawFloor(ctx, camera, width, height, palette);
  const car = scene.objects.find((object) => object.id === 'car');
  if (car) drawCarShadow(ctx, car.pose, camera, width, height, palette, gray);
  const faces: Face[] = [];
  for (const object of scene.objects) {
    if (object.id === 'car') faces.push(...carFaces(object.pose, palette, camera, width, height));
    else if (object.id === 'marker') faces.push(...markerFaces(object.pose, palette, camera, width, height, focal));
    else faces.push(...objectBoxFaces({ x: object.pose.x, y: object.pose.y + 0.75, z: object.pose.z }, { x: 1.3, y: 1.5, z: 1.3 }, object.pose.yaw, palette.prop, palette.propTop, camera, width, height, focal));
  }
  faces.sort((a, b) => b.depth - a.depth);
  for (const face of faces) {
    ctx.beginPath();
    ctx.moveTo(face.points[0].x, face.points[0].y);
    for (let index = 1; index < face.points.length; index += 1) ctx.lineTo(face.points[index].x, face.points[index].y);
    ctx.closePath();
    ctx.fillStyle = face.fill;
    ctx.fill();
    ctx.strokeStyle = palette.outline;
    ctx.lineWidth = 1;
    ctx.stroke();
  }
}

// ——— «Вид сверху»: панорама, масштаб, выделение ———

/** Params вида сверху: zoom (px/мир. единица) или null — «вся площадка». */
export type AnimaticPlanViewOptions = {
  zoom: number | null;
  panX?: number;
  panZ?: number;
  selectedId?: AnimaticTrackId | null;
};

/** Преобразование мира (x, z) ↔ экран для вида сверху. */
export function animaticPlanTransform(view: AnimaticPlanViewOptions, width: number, height: number): {
  scale: number;
  panX: number;
  panZ: number;
  toScreen(x: number, z: number): Vec2;
  toWorld(screenX: number, screenY: number): VecXZ;
} {
  const fitScale = Math.min(width / (ANIMATIC_WORLD_EXTENT * 2), height / (ANIMATIC_WORLD_EXTENT * 2)) * 0.95;
  const scale = view.zoom !== null && view.zoom > 0 ? view.zoom : fitScale;
  const panX = Number.isFinite(view.panX) ? (view.panX as number) : 0;
  const panZ = Number.isFinite(view.panZ) ? (view.panZ as number) : 0;
  return {
    scale,
    panX,
    panZ,
    toScreen: (x: number, z: number): Vec2 => ({ x: width / 2 + (x - panX) * scale, y: height / 2 + (z - panZ) * scale }),
    toWorld: (screenX: number, screenY: number): VecXZ => ({ x: panX + (screenX - width / 2) / scale, z: panZ + (screenY - height / 2) / scale }),
  };
}

/** Выбор объекта на плане по экранной точке (порог в пикселях; ближе — побеждает). */
export function animaticPlanPick(screenX: number, screenY: number, view: AnimaticPlanViewOptions, width: number, height: number, scene: AnimaticRenderScene): AnimaticTrackId | null {
  const transform = animaticPlanTransform(view, width, height);
  const thresholds: Record<AnimaticTrackId, number> = { camera: 16, car: 30, prop: 20, marker: 20 };
  let best: AnimaticTrackId | null = null;
  let bestDistance = Infinity;
  const consider = (id: AnimaticTrackId, x: number, z: number): void => {
    const point = transform.toScreen(x, z);
    const distance = Math.hypot(point.x - screenX, point.y - screenY);
    if (distance <= thresholds[id] && distance < bestDistance) { bestDistance = distance; best = id; }
  };
  consider('camera', scene.camera.x, scene.camera.z);
  for (const object of scene.objects) consider(object.id, object.pose.x, object.pose.z);
  return best;
}

/** «Вид сверху»: сетка, объекты, конус поля зрения; выделенный объект — ярким контуром. */
export function drawPlanView(canvas: AnimaticCanvasLike, scene: AnimaticRenderScene, view: AnimaticPlanViewOptions): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const width = Math.max(1, Math.floor(canvas.width));
  const height = Math.max(1, Math.floor(canvas.height));
  const palette = PALETTES.color;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = palette.background;
  ctx.fillRect(0, 0, width, height);

  const transform = animaticPlanTransform(view, width, height);
  const { scale, panX, panZ, toScreen } = transform;

  // Сетка 2×2 в видимом диапазоне (панорама за фон разрешена).
  const halfWorldX = width / 2 / scale + 2;
  const halfWorldZ = height / 2 / scale + 2;
  const gridStep = 2;
  const startX = Math.floor((panX - halfWorldX) / gridStep) * gridStep;
  const endX = panX + halfWorldX;
  const startZ = Math.floor((panZ - halfWorldZ) / gridStep) * gridStep;
  const endZ = panZ + halfWorldZ;
  ctx.lineWidth = 1;
  for (let gx = startX; gx <= endX; gx += gridStep) {
    const from = toScreen(gx, startZ);
    const to = toScreen(gx, endZ);
    ctx.beginPath(); ctx.moveTo(from.x, from.y); ctx.lineTo(to.x, to.y);
    ctx.strokeStyle = gx === 0 ? palette.gridStrong : palette.grid;
    ctx.stroke();
  }
  for (let gz = startZ; gz <= endZ; gz += gridStep) {
    const from = toScreen(startX, gz);
    const to = toScreen(endX, gz);
    ctx.beginPath(); ctx.moveTo(from.x, from.y); ctx.lineTo(to.x, to.y);
    ctx.strokeStyle = gz === 0 ? palette.gridStrong : palette.grid;
    ctx.stroke();
  }
  // Рамка площадки.
  const cornerA = toScreen(-ANIMATIC_WORLD_EXTENT, -ANIMATIC_WORLD_EXTENT);
  const cornerB = toScreen(ANIMATIC_WORLD_EXTENT, ANIMATIC_WORLD_EXTENT);
  ctx.strokeStyle = palette.gridStrong;
  ctx.strokeRect(cornerA.x, cornerA.y, cornerB.x - cornerA.x, cornerB.y - cornerA.y);

  ctx.font = '11px Inter, ui-sans-serif, system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const selectedId = view.selectedId ?? null;

  const drawSelection = (corners: Vec2[]): void => {
    ctx.beginPath();
    ctx.moveTo(corners[0].x, corners[0].y);
    for (let index = 1; index < corners.length; index += 1) ctx.lineTo(corners[index].x, corners[index].y);
    ctx.closePath();
    ctx.strokeStyle = palette.select;
    ctx.globalAlpha = 0.38;
    ctx.lineWidth = 7;
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.lineWidth = 2.25;
    ctx.stroke();
  };

  // Объекты: машина (повёрнутый прямоугольник 4.4×1.9), второй объект, ориентир.
  for (const object of scene.objects) {
    const pose = object.pose;
    const forward = rotateYaw(0, 1, pose.yaw);
    const right = rotateYaw(1, 0, pose.yaw);
    const halfLength = object.id === 'car' ? 2.2 : 0.65;
    const halfWidth = object.id === 'car' ? 0.95 : 0.65;
    const corners = [
      toScreen(pose.x - right.x * halfWidth - forward.x * halfLength, pose.z - right.z * halfWidth - forward.z * halfLength),
      toScreen(pose.x + right.x * halfWidth - forward.x * halfLength, pose.z + right.z * halfWidth - forward.z * halfLength),
      toScreen(pose.x + right.x * halfWidth + forward.x * halfLength, pose.z + right.z * halfWidth + forward.z * halfLength),
      toScreen(pose.x - right.x * halfWidth + forward.x * halfLength, pose.z - right.z * halfWidth + forward.z * halfLength),
    ];
    ctx.beginPath();
    ctx.moveTo(corners[0].x, corners[0].y);
    for (let index = 1; index < corners.length; index += 1) ctx.lineTo(corners[index].x, corners[index].y);
    ctx.closePath();
    ctx.fillStyle = object.id === 'car' ? palette.car : object.id === 'marker' ? palette.marker : palette.prop;
    ctx.globalAlpha = 0.85;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = selectedId === object.id ? palette.select : palette.outline;
    ctx.lineWidth = selectedId === object.id ? 2.25 : 1;
    ctx.stroke();
    if (selectedId === object.id) drawSelection(corners);
    // Стрелка «носа» и подпись.
    const center = toScreen(pose.x, pose.z);
    const nose = toScreen(pose.x + forward.x * (halfLength + 1.1), pose.z + forward.z * (halfLength + 1.1));
    ctx.beginPath(); ctx.moveTo(center.x, center.y); ctx.lineTo(nose.x, nose.y);
    ctx.strokeStyle = palette.label;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = palette.label;
    ctx.fillText(object.label, center.x + 10, center.y - 12);
  }

  // Камера: точка, конус поля зрения (из fov позы) и направление.
  const camera = scene.camera;
  const cameraPoint = toScreen(camera.x, camera.z);
  const fovHalf = ((Math.min(170, Math.max(10, camera.fov)) / 2) * Math.PI) / 180;
  const range = 8;
  const leftDirection = { x: Math.sin(camera.yaw - fovHalf), z: Math.cos(camera.yaw - fovHalf) };
  const rightDirection = { x: Math.sin(camera.yaw + fovHalf), z: Math.cos(camera.yaw + fovHalf) };
  const leftPoint = toScreen(camera.x + leftDirection.x * range, camera.z + leftDirection.z * range);
  const rightPoint = toScreen(camera.x + rightDirection.x * range, camera.z + rightDirection.z * range);
  ctx.beginPath();
  ctx.moveTo(cameraPoint.x, cameraPoint.y);
  ctx.lineTo(leftPoint.x, leftPoint.y);
  ctx.lineTo(rightPoint.x, rightPoint.y);
  ctx.closePath();
  ctx.fillStyle = palette.camera;
  ctx.globalAlpha = 0.18;
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.strokeStyle = palette.camera;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cameraPoint.x, cameraPoint.y, selectedId === 'camera' ? 7 : 5, 0, Math.PI * 2);
  ctx.fillStyle = palette.camera;
  ctx.fill();
  if (selectedId === 'camera') {
    ctx.beginPath();
    ctx.arc(cameraPoint.x, cameraPoint.y, 11, 0, Math.PI * 2);
    ctx.strokeStyle = palette.select;
    ctx.lineWidth = 2.25;
    ctx.stroke();
  }
  ctx.fillStyle = palette.label;
  ctx.fillText('Камера', cameraPoint.x + 10, cameraPoint.y + 2);
}
