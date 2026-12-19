#!/usr/bin/env node
/**
 * «Аниматик»: офлайн-проверка логики черновика (без БД, сети и браузера).
 *
 * Покрытие:
 *  - построение сцены из трёх реальных-форматных шотов (shot-top/mid/low),
 *    158 кадров на план для Solar, дорожки «Камера»/«Demo Sample Project»/
 *    «Второй объект»/«Ориентир» с ключами в кадрах;
 *  - отсутствие данных: пустой список шотов, шот без длительности/названия/медиа,
 *    пустая дорожка — всё без падений и с резервами;
 *  - смена кадра: зажим диапазона, выбор сегментного плана, таймкод 24 fps;
 *  - камера: ключи относительно машины в начале и конце плана (не внутри
 *    кузова), положительный pitch (прицел вниз на y=0.7), кубы-объекты в
 *    дальнем углу, а не перед машиной;
 *  - QA : pitch хранится в РАДИАНАХ (не в градусах) для всех 474
 *    кадров, первый ключ ≈ 9.6°, машина перед камерой; реальные имена
 *    шотов с суффиксом проекта (shot-top-demo-sample и т.п.);
 *  - линейная интерполяция: середина отрезка — точное среднее, края — зажим;
 *  - отрисовка: drawCamera/drawPlanView на заглушке контекста (цвет и серый
 *    экспорт без сетки пола и с мягкой тенью), переиспользуемая функция
 *    drawCamera не требует DOM.
 *
 * Запуск: node --import tsx scripts/smoke_animatic.mjs
 */
import assert from 'node:assert/strict';

import {
  animaticClampFrame,
  animaticFrameSpan,
  animaticPlural,
  animaticPoseAt,
  animaticPreviewAsset,
  animaticProjectDisplayName,
  animaticSegmentIndexAt,
  animaticShotDisplayTitle,
  animaticTimecode,
  buildAnimaticScene,
  resolveAnimaticFrame,
} from '../apps/web/src/animatic-scene.ts';
import { drawCamera, drawPlanView } from '../apps/web/src/animatic-draw.ts';
import { ANIMATIC_FRAMES_PER_SHOT, ANIMATIC_PITCH_LIMIT_DEG } from '../apps/web/src/animatic-types.ts';

let checks = 0;
function ok(condition, message) {
  assert.ok(condition, message);
  checks += 1;
}
function equal(actual, expected, message) {
  assert.deepEqual(actual, expected, message);
  checks += 1;
}
function notEqual(actual, expected, message) {
  assert.notDeepEqual(actual, expected, message);
  checks += 1;
}

// ——— 1. Три шота таймлайна ———
const shots = [
  { shotId: 'shot-top', sceneId: 'scene-1', sceneTitle: 'Сцена 01', title: 'shot-top', durationSeconds: 5, assets: [{ id: 'a1', mimeType: 'video/mp4', logicalName: 'top.mp4' }] },
  { shotId: 'shot-mid', sceneId: 'scene-1', sceneTitle: 'Сцена 01', title: 'shot-mid', durationSeconds: 5, assets: [{ id: 'a2', mimeType: 'image/png', logicalName: 'mid.png' }] },
  { shotId: 'shot-low', sceneId: 'scene-1', sceneTitle: 'Сцена 01', title: 'shot-low', durationSeconds: 5, assets: [] },
];
const scene = buildAnimaticScene(shots);
equal(scene.totalFrames, 3 * ANIMATIC_FRAMES_PER_SHOT, '474 кадра на три плана');
equal(scene.framesPerShot, 158, '158 кадров на план для Solar');
equal(scene.fps, 24, '24 fps');
equal(scene.segments.length, 3, 'три сегмента планов');
equal(scene.segments.map((segment) => segment.shotId), ['shot-top', 'shot-mid', 'shot-low'], 'порядок шотов таймлайна');
equal(scene.segments.map((segment) => [segment.startFrame, segment.endFrame]), [[0, 158], [158, 316], [316, 474]], 'границы сегментов');
equal(scene.segments.map((segment) => segment.title), ['shot-top', 'shot-mid', 'shot-low'], 'названия из таймлайна');
const trackLabels = scene.tracks.map((track) => track.label);
equal(trackLabels, ['Камера', 'Машина', 'Второй объект', 'Ориентир'], 'дорожки ключей без имени проекта');
// Проект Demo Sample Project: человекочитаемые имя, ракурсы и подпись машины.
const demo = buildAnimaticScene(shots, 'demo-sample-project');
equal(demo.tracks[1].label, 'Demo Sample Project', 'подпись машины для демо-проекта');
equal(demo.segments.map((segment) => segment.displayTitle), ['Передние ¾', 'Задний фонарь', 'Боковой проезд'], 'краткие русские ракурсы shot-top/mid/low');
equal(demo.segments.map((segment) => segment.title), ['shot-top', 'shot-mid', 'shot-low'], 'исходные названия не теряются');
equal(animaticProjectDisplayName('demo-sample-project'), 'Demo Sample Project', 'человекочитаемое имя проекта');
equal(animaticProjectDisplayName('other-project'), 'other-project', 'прочие проекты — имя как есть');
equal(animaticShotDisplayTitle('shot-top', 'other-project'), 'shot-top', 'в прочих проектах без Demo-подписей');
equal(animaticShotDisplayTitle('shot-top', 'demo-sample-project'), 'Передние ¾', 'краткий ракурс для демо-проекта');
ok(!JSON.stringify(buildAnimaticScene(shots, 'other-project')).includes('Demo'), 'в прочих проектах нет имени Demo');
for (const track of scene.tracks) {
  ok(track.keys.length >= 1, `${track.label}: есть ключи`);
  const frames = track.keys.map((key) => key.frame);
  equal(frames, [...frames].sort((a, b) => a - b), `${track.label}: ключи отсортированы`);
  for (const frame of frames) ok(frame >= 0 && frame <= scene.totalFrames - 1, `${track.label}: ключ ${frame} в диапазоне`);
  for (const key of track.keys) {
    for (const field of ['x', 'y', 'z', 'yaw']) ok(Number.isFinite(key.pose[field]), `${track.label}: поза ${field} конечна`);
  }
}

// ——— 1b. Камера: ключи ОТНОСИТЕЛЬНО машины в начале и конце каждого плана ———
// (дефект QA: статичная «середина сегмента» заводила камеру внутрь кузова —
// у второго плана были видны только три квадрата борта).
for (const segment of scene.segments) {
  const startFrame = segment.startFrame;
  const endFrame = Math.min(segment.endFrame - 1, scene.totalFrames - 1);
  for (const [boundary, resolvedFrame] of [['начало', startFrame], ['конец', endFrame]]) {
    const resolved = resolveAnimaticFrame(scene, resolvedFrame);
    const carPose = resolved.objects.find((object) => object.id === 'car')?.pose;
    ok(carPose, `${segment.shotId} ${boundary}: машина присутствует в сцене`);
    const distance = Math.hypot(resolved.camera.x - carPose.x, resolved.camera.z - carPose.z);
    ok(distance >= 3, `${segment.shotId} ${boundary}: камера не внутри машины (дистанция ${distance.toFixed(2)})`);
    ok(resolved.camera.pitch > 0, `${segment.shotId} ${boundary}: положительный pitch — прицел вниз на y=0.7`);
  }
}
// «Второй объект» и «Ориентир» — в дальнем углу: кубы не перед машиной.
const propKey = scene.tracks.find((track) => track.id === 'prop')?.keys[0];
const markerKey = scene.tracks.find((track) => track.id === 'marker')?.keys[0];
ok(propKey && propKey.pose.x <= -7 && propKey.pose.z <= -7, 'второй объект в дальнем углу площадки');
ok(markerKey && markerKey.pose.x <= -7 && markerKey.pose.z <= -7, 'ориентир в дальнем углу площадки');

// ——— 1c. QA : pitch хранится в РАДИАНАХ; реальные имена шотов ———
// Блокер: keyAt умножал pitch на 180/π (градусы), а UI сам умножает на
// RAD_TO_DEG → наклон ≈550° и пустая сцена при открытии 1280×720.
// fov — единственное угловое поле в градусах; yaw/pitch/roll — в радианах.
const PITCH_LIMIT_RAD = ANIMATIC_PITCH_LIMIT_DEG * (Math.PI / 180);
const firstKeyPitch = animaticPoseAt(scene.tracks.find((track) => track.id === 'camera'), 0).pitch;
ok(Math.abs(firstKeyPitch - 0.1675) < 0.005, `ключ 0: pitch ≈ 0.1675 рад (9.6°), получено ${firstKeyPitch.toFixed(4)}`);
ok(firstKeyPitch < 1, 'pitch в радианах, а не в градусах (в градусах было бы ≈9.6)');
let pitchBadFrame = -1;
let angleBadFrame = -1;
let carBehindFrame = -1;
for (let frame = 0; frame < scene.totalFrames; frame += 1) {
  const resolved = resolveAnimaticFrame(scene, frame);
  const { pitch, yaw, fov } = resolved.camera;
  if (pitchBadFrame === -1 && !(Number.isFinite(pitch) && Math.abs(pitch) <= PITCH_LIMIT_RAD)) pitchBadFrame = frame;
  if (angleBadFrame === -1 && !(Number.isFinite(yaw) && fov >= 20 && fov <= 110)) angleBadFrame = frame;
  const carPose = resolved.objects.find((object) => object.id === 'car')?.pose;
  const forward = { x: Math.sin(yaw), z: Math.cos(yaw) };
  const towards = carPose ? (carPose.x - resolved.camera.x) * forward.x + (carPose.z - resolved.camera.z) * forward.z : -1;
  if (carBehindFrame === -1 && towards <= 0) carBehindFrame = frame;
}
ok(pitchBadFrame === -1, `все ${scene.totalFrames} кадров: camera.pitch конечен и в радианах (±${ANIMATIC_PITCH_LIMIT_DEG}°)`);
ok(angleBadFrame === -1, `все ${scene.totalFrames} кадров: yaw конечен (радианы), fov в градусах 20–110`);
ok(carBehindFrame === -1, `все ${scene.totalFrames} кадров: машина перед камерой (кадры не пустеют)`);
// Реальные имена шотов проекта: суффикс «-demo-sample» принимается.
const realShots = ['shot-top-demo-sample', 'shot-mid-demo-sample', 'shot-low-demo-sample'].map((title) => ({
  shotId: title, sceneId: 'scene-1', sceneTitle: 'Сцена 01', title, durationSeconds: 5, assets: [],
}));
const realScene = buildAnimaticScene(realShots, 'demo-sample-project');
equal(realScene.segments.map((segment) => segment.displayTitle), ['Передние ¾', 'Задний фонарь', 'Боковой проезд'], 'реальные имена шотов с суффиксом проекта → краткие русские ракурсы');
equal(realScene.segments.map((segment) => segment.title), realShots.map((shot) => shot.title), 'исходные реальные названия не теряются');
equal(realScene.tracks[1].label, 'Demo Sample Project', 'демо-проект опознаётся по реальным шотам');
equal(animaticShotDisplayTitle('shot-top-demo-sample', 'other-project'), 'shot-top-demo-sample', 'в прочих проектах реальные имена как есть');
equal(animaticShotDisplayTitle('shot-upper', 'demo-sample-project'), 'shot-upper', 'неизвестный шот демо-проекта — имя как есть');
equal(animaticShotDisplayTitle('shot-top', 'demo-sample-project'), 'Передние ¾', 'точное имя shot-top по-прежнему принимается');

// ——— 2. Превью: реальное медиа шота ———
equal(animaticPreviewAsset(shots[0])?.kind, 'video', 'видео-превью шота top');
equal(animaticPreviewAsset(shots[1])?.kind, 'image', 'картинка-превью шота mid');
equal(animaticPreviewAsset(shots[2]), null, 'шот без медиа — превью нет');
equal(animaticPreviewAsset({ shotId: 'x', sceneId: 'y', assets: [{ id: '', mimeType: 'image/png' }, { mimeType: 'image/png' }] }), null, 'мусорные ассеты игнорируются');

// ——— 3. Отсутствие данных: пусто, резервы, пустая дорожка ———
const empty = buildAnimaticScene([]);
equal(empty.totalFrames, 0, 'пустой таймлайн — 0 кадров');
equal(empty.segments.length, 0, 'пустой таймлайн — 0 сегментов');
for (const track of empty.tracks) equal(track.keys.length, 0, `${track.label}: без ключей при пустом таймлайне`);
const broken = buildAnimaticScene([
  { shotId: 's1', sceneId: 'sc' }, // без названия и длительности
  null,
  { shotId: 's2', sceneId: 'sc', title: '  ', durationSeconds: -3, assets: null },
]);
equal(broken.segments.length, 2, 'null-шот отброшен');
equal(broken.segments[0].durationSeconds, 5, 'резервная длительность 5 с');
equal(broken.segments[0].title, 'Шот 1', 'резервное название шота');
equal(broken.segments[1].durationSeconds, 5, 'отрицательная длительность — резерв');
equal(animaticPoseAt(null, 10), null, 'отсутствующая дорожка — null поза');
equal(animaticPoseAt({ id: 'car', label: 'x', color: '#000', keys: [] }, 10), null, 'пустая дорожка — null поза');
const emptyResolved = resolveAnimaticFrame(empty, 42);
equal(emptyResolved.camera, { x: 0, y: 5, z: -13, yaw: 0, pitch: 0, roll: 0, fov: 55 }, 'резервная камера без данных (полная поза)');
equal(emptyResolved.objects.length, 3, 'три объекта без данных');
for (const object of emptyResolved.objects) equal(object.pose, { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0, fov: 55 }, `${object.label}: нейтральная поза (полная)`);
equal(animaticTimecode(0), '00:00:00', 'таймкод нуля');

// ——— 4. Смена кадра: зажим, сегмент, таймкод ———
equal(animaticClampFrame(scene, -5), 0, 'кадр слева зажимается');
equal(animaticClampFrame(scene, 9999), scene.totalFrames - 1, 'кадр справа зажимается');
equal(animaticClampFrame(scene, 120.7), 120, 'дробный кадр округляется вниз');
equal(animaticClampFrame(scene, Number.NaN), 0, 'NaN — резервный кадр');
equal(animaticSegmentIndexAt(scene, 0), 0, 'кадр 0 — план 1');
equal(animaticSegmentIndexAt(scene, 157), 0, 'кадр 157 — план 1');
equal(animaticSegmentIndexAt(scene, 158), 1, 'кадр 158 — план 2');
equal(animaticSegmentIndexAt(scene, 316), 2, 'кадр 316 — план 3');
equal(animaticSegmentIndexAt(scene, 473), 2, 'кадр 473 — план 3');
equal(animaticSegmentIndexAt(empty, 10), -1, 'пустая сцена — сегмента нет');
equal(animaticTimecode(24), '00:01:00', 'таймкод 24 кадра');
equal(animaticTimecode(158), '00:06:14', 'таймкод 158 кадра');
equal(animaticFrameSpan(scene), 473, 'знаменатель процентов');
equal(animaticPlural(1, ['шот', 'шота', 'шотов']), 'шот', '1 шот');
equal(animaticPlural(3, ['шот', 'шота', 'шотов']), 'шота', '3 шота');
equal(animaticPlural(5, ['шот', 'шота', 'шотов']), 'шотов', '5 шотов');
equal(animaticPlural(11, ['шот', 'шота', 'шотов']), 'шотов', '11 шотов');
equal(animaticPlural(21, ['шот', 'шота', 'шотов']), 'шот', '21 шот');

// ——— 5. Линейная интерполяция ———
const track = {
  id: 'car', label: 'Demo Sample Project', color: '#d9a75e',
  keys: [
    { frame: 0, pose: { x: 0, y: 0, z: 0, yaw: 0 } },
    { frame: 10, pose: { x: 10, y: 2, z: -4, yaw: 1 } },
  ],
};
equal(animaticPoseAt(track, 0), { x: 0, y: 0, z: 0, yaw: 0 }, 'ключ начала точный');
equal(animaticPoseAt(track, 10), { x: 10, y: 2, z: -4, yaw: 1 }, 'ключ конца точный');
equal(animaticPoseAt(track, 5), { x: 5, y: 1, z: -2, yaw: 0.5 }, 'середина — точное среднее');
equal(animaticPoseAt(track, 3), { x: 3, y: 0.6, z: -1.2, yaw: 0.3 }, 'линейная доля 0.3');
equal(animaticPoseAt(track, -7), { x: 0, y: 0, z: 0, yaw: 0 }, 'до первого ключа — зажим');
equal(animaticPoseAt(track, 77), { x: 10, y: 2, z: -4, yaw: 1 }, 'после последнего ключа — зажим');
// Смена кадра в реальной сцене: поза машины меняется.
const carTrack = scene.tracks.find((item) => item.id === 'car');
const poseStart = animaticPoseAt(carTrack, 0);
const poseEnd = animaticPoseAt(carTrack, scene.totalFrames - 1);
ok(poseStart.x !== poseEnd.x || poseStart.z !== poseEnd.z, 'машина смещается между краями аниматика');
const cameraTrack = scene.tracks.find((item) => item.id === 'camera');
ok(animaticPoseAt(cameraTrack, 0).yaw !== animaticPoseAt(cameraTrack, 473).yaw, 'камера поворачивается по ходу плана');

// ——— 6. Отрисовка на заглушке контекста (без DOM) ———
function makeStubCanvas(width, height) {
  const calls = [];
  const fillStyles = [];
  const ctx = {
    fillStyle: '#000', strokeStyle: '#000', lineWidth: 1, globalAlpha: 1,
    font: '', textAlign: 'left', textBaseline: 'alphabetic',
    clearRect: (...args) => calls.push(['clearRect', args]),
    fillRect: (...args) => { calls.push(['fillRect', args]); fillStyles.push(ctx.fillStyle); },
    strokeRect: (...args) => calls.push(['strokeRect', args]),
    beginPath: () => calls.push(['beginPath']),
    closePath: () => calls.push(['closePath']),
    moveTo: (...args) => calls.push(['moveTo', args]),
    lineTo: (...args) => calls.push(['lineTo', args]),
    arc: (...args) => calls.push(['arc', args]),
    fill: () => calls.push(['fill']),
    stroke: () => calls.push(['stroke']),
    save: () => calls.push(['save']),
    restore: () => calls.push(['restore']),
    translate: (...args) => calls.push(['translate', args]),
    rotate: (...args) => calls.push(['rotate', args]),
    fillText: (...args) => calls.push(['fillText', args]),
  };
  return { canvas: { width, height, getContext: (id) => (id === '2d' ? ctx : null) }, calls, fillStyles, ctx };
}

const midScene = resolveAnimaticFrame(scene, 100);
const colorStub = makeStubCanvas(640, 360);
drawCamera(colorStub.canvas, midScene, false);
ok(colorStub.calls.some(([name]) => name === 'fillRect'), 'фон нарисован');
ok(colorStub.calls.filter(([name]) => name === 'fill').length >= 5, 'грани машины/объектов залиты');
ok(colorStub.calls.some(([name]) => name === 'lineTo'), 'линии нарисованы');
const grayStub = makeStubCanvas(640, 360);
drawCamera(grayStub.canvas, midScene, true);
ok(grayStub.calls.filter(([name]) => name === 'fill').length >= 5, 'серый черновик рисует грани');
// Серый экспортный рендер — без сетки пола: обводок (stroke) меньше, чем у
// цветного вида с сеткой; мягкая тень — два прохода (один лишний fill).
const strokeCount = (stub) => stub.calls.filter(([name]) => name === 'stroke').length;
const fillCount = (stub) => stub.calls.filter(([name]) => name === 'fill').length;
ok(strokeCount(grayStub) < strokeCount(colorStub), 'серый рендер без сетки пола: меньше обводок, чем у цветного');
equal(fillCount(grayStub), fillCount(colorStub) + 1, 'серый рендер с мягкой тенью: два прохода тени');
notEqual(colorStub.fillStyles[0], grayStub.fillStyles[0], 'цветная и серая палитры различаются');

// План: сетка, подписи, конус камеры; zoom/null — «вся площадка».
const planFit = makeStubCanvas(640, 360);
drawPlanView(planFit.canvas, midScene, { zoom: null });
ok(planFit.calls.filter(([name]) => name === 'stroke').length >= 10, 'сетка плана нарисована');
ok(planFit.calls.some(([name]) => name === 'fillText'), 'подписи объектов на плане');
const planZoomed = makeStubCanvas(640, 360);
drawPlanView(planZoomed.canvas, midScene, { zoom: 40 });
ok(planZoomed.calls.some(([name]) => name === 'fillText'), 'приближённый план рисует подписи');
// Камера внутри объекта: отсечение близкой плоскости не роняет отрисовку.
const inside = resolveAnimaticFrame(scene, 0);
const car = inside.objects.find((object) => object.id === 'car');
inside.camera = { x: car.pose.x, y: car.pose.y + 0.6, z: car.pose.z, yaw: car.pose.yaw };
const insideStub = makeStubCanvas(480, 270);
drawCamera(insideStub.canvas, inside, false);
ok(insideStub.calls.length > 0, 'камера внутри машины: отрисовка завершилась без падений');

// ——— 7. Черновик: хранилище, версия, экспорт/импорт, операции ключей ———
import {
  animaticDraftStorageKey,
  emptyAnimaticDraft,
  loadAnimaticDraft,
  normalizeAnimaticDraft,
  parseAnimaticImport,
  saveAnimaticDraft,
  serializeAnimaticExport,
} from '../apps/web/src/animatic-draft.ts';
import { animaticRemoveKeyAt, animaticUpsertKey } from '../apps/web/src/animatic-scene.ts';
import { ANIMATIC_DRAFT_VERSION } from '../apps/web/src/animatic-types.ts';

function makeMemoryStorage() {
  const map = new Map();
  return { getItem: (key) => (map.has(key) ? map.get(key) : null), setItem: (key, value) => map.set(key, String(value)), removeItem: (key) => map.delete(key) };
}
const trackIds = ['camera', 'car', 'prop', 'marker'];
const key1 = 'qwendirector:animatic:v1:proj-1:shot-a,shot-b';
equal(animaticDraftStorageKey('proj-1', ['shot-b', 'shot-a']), key1, 'ключ черновика: проект + отсортированные... список shotIds');
ok(animaticDraftStorageKey('proj-1', ['shot-a']) !== key1, 'другой состав шотов — другой ключ');
ok(animaticDraftStorageKey('proj-2', ['shot-a', 'shot-b']) !== key1, 'другой проект — другой ключ');
const storage = makeMemoryStorage();
equal(loadAnimaticDraft(storage, key1, trackIds, 473), null, 'нет ключа — пустой черновик (null)');
const draft = { version: ANIMATIC_DRAFT_VERSION, tracks: { car: [{ frame: 100, pose: { x: 1, y: 0, z: 2, yaw: 0.5 } }] }, hidden: ['prop'], updatedAt: '2026-12-16T00:00:00.000Z' };
ok(saveAnimaticDraft(storage, key1, draft), 'сохранение в хранилище успешно');
for (const unavailable of [null, undefined, { setItem() { throw new Error('quota'); } }]) {
  equal(saveAnimaticDraft(unavailable, key1, draft), false, 'без записи нет подтверждения автосохранения');
}
equal(loadAnimaticDraft(storage, key1, trackIds, 473)?.tracks?.car?.[0]?.pose?.x, 1, 'черновик читается тем же ключом');
storage.setItem(key1, '{"version":999,"tracks":{}}');
equal(loadAnimaticDraft(storage, key1, trackIds, 473), null, 'чужая версия схемы — черновик игнорируется');
storage.setItem(key1, '{сломанный json');
equal(loadAnimaticDraft(storage, key1, trackIds, 473), null, 'битый JSON — черновик игнорируется');
const normalized = normalizeAnimaticDraft({ version: ANIMATIC_DRAFT_VERSION, tracks: { car: [{ frame: 9999, pose: { x: 0, y: 0, z: 0, yaw: 0 } }], bogus: [] }, hidden: ['marker', 'nope'] }, trackIds, 473);
equal(normalized?.tracks?.car?.[0]?.frame, 473, 'кадр зажимается в диапазон сцены');
equal(normalized?.hidden, ['marker'], 'неизвестные дорожки из hidden отбрасываются');
equal(normalizeAnimaticDraft(null, trackIds, 473), null, 'пустой черновик — null');
const exported = JSON.parse(serializeAnimaticExport(emptyAnimaticDraft(), { id: 'p1', name: 'demo-sample-project' }));
equal(exported.schema, 'qwendirector-animatic/v1', 'схема экспорта');
equal(exported.project.name, 'demo-sample-project', 'проект в экспорте');
equal(parseAnimaticImport(JSON.stringify(exported), trackIds, 473)?.draft?.version, ANIMATIC_DRAFT_VERSION, 'полная схема импортируется');
equal(parseAnimaticImport(JSON.stringify(emptyAnimaticDraft()), trackIds, 473)?.draft?.version, ANIMATIC_DRAFT_VERSION, 'голый черновик импортируется');
equal(parseAnimaticImport('не json', trackIds, 473)?.error, 'ANIMATIC_IMPORT_PARSE', 'битый импорт — код ошибки');
equal(parseAnimaticImport('{"version":7}', trackIds, 473)?.error, 'ANIMATIC_IMPORT_VERSION', 'чужая версия при импорте — код ошибки');
const parseFile = (value) => parseAnimaticImport(JSON.stringify(value), trackIds, 473);
equal(parseFile({ ...exported, draft }).draft, draft, 'импорт сохраняет ключи и скрытые дорожки');
equal(parseFile({ ...exported, version: 7 }).error, 'ANIMATIC_IMPORT_VERSION', 'проверяется версия оболочки');
for (const invalid of [
  { version: ANIMATIC_DRAFT_VERSION }, { ...draft, schema: 'unrelated' },
  { ...draft, tracks: [] }, { ...draft, tracks: { car: 'broken' } },
  { ...draft, tracks: { ...draft.tracks, camera: [{ frame: 5, pose: {} }] } },
  { ...draft, tracks: { car: [{ frame: null, pose: draft.tracks.car[0].pose }] } },
  { ...draft, hidden: 'camera' }, { ...exported, draft: null },
]) {
  equal(parseFile(invalid).error, 'ANIMATIC_IMPORT_SHAPE', 'некорректный файл отклоняется целиком');
}
// Операции ключей: upsert заменяет ключ того же кадра, удаление — копия.
let keys = [{ frame: 0, pose: { x: 0, y: 0, z: 0, yaw: 0 } }, { frame: 10, pose: { x: 1, y: 0, z: 1, yaw: 0 } }];
keys = animaticUpsertKey(keys, 10, { x: 5, y: 2, z: -1, yaw: 1 });
equal(keys.length, 2, 'upsert заменяет ключ того же кадра');
equal(keys[1].pose.x, 5, 'новый pose записан');
keys = animaticUpsertKey(keys, 55, { x: 2, y: 0, z: 0, yaw: 0 });
equal(keys.map((key) => key.frame), [0, 10, 55], 'вставка с сортировкой');
const removed = animaticRemoveKeyAt(keys, 1);
equal(removed.length, 2, 'удаление ключа');
equal(keys.length, 3, 'исходный список не мутируется (undo возможен)');

console.log(`OK: animatic smoke — ${checks} проверок (3 шота, краткие ракурсы, камера от машины, отсутствие данных, смена кадра, интерполяция, отрисовка без сетки в сером, черновик).`);
