<script setup lang="ts">
/**
 * «Аниматик» — широкий экран черновикового аниматика поверх студии.
 *
 * Данные только реальные: шоты — из таймлайна проекта, превью — медиа шотов
 * через авторизованный загрузчик /v1/assets/:id, стадии и очередь — опрос
 * /v1/jobs, пока экран открыт. Никаких фиктивных процентов: 3D-сцена —
 * черновой аниматик (подпись на экране), а не результат генерации.
 * Закрытие возвращает обычную студию; deep link /?project=<id>&view=animatic
 * обрабатывается в App.vue.
 */
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, shallowRef, watch } from 'vue';
import { jobStateLabel } from '../job-polling';
import {
  animaticClampFrame,
  animaticDurationSeconds,
  animaticFrameSpan,
  animaticNearestKeyIndex,
  animaticPlural,
  animaticPreviewAsset,
  animaticProjectDisplayName,
  animaticRemoveKeyAt,
  animaticSegmentIndexAt,
  animaticSourceSeconds,
  animaticTimecode,
  animaticUpsertKey,
  applyAnimaticDraft,
  buildAnimaticScene,
  resolveAnimaticFrame,
} from '../animatic-scene';
import { animaticPlanPick, animaticPlanTransform, drawCamera, drawPlanView } from '../animatic-draw';
import {
  animaticDraftStorageKey,
  emptyAnimaticDraft,
  loadAnimaticDraft,
  parseAnimaticImport,
  saveAnimaticDraft,
  serializeAnimaticExport,
} from '../animatic-draft';
import {
  animaticSolarBase64ToBytes,
  animaticSolarBlockingNames,
  animaticSolarClipFrameAtSeconds,
  animaticSolarCoverCrop,
  animaticSolarDataUrlBase64,
  animaticSolarSha256Hex,
  SOLAR_EXPORT_CANVAS,
  SOLAR_EXPORT_FPS,
  SOLAR_EXPORT_FRAMES,
} from '../animatic-export';
import type { AnimaticDraftState, AnimaticKeyframe, AnimaticPose, AnimaticScene, AnimaticSegment, AnimaticShotInput, AnimaticTrackId } from '../animatic-types';
import {
  ANIMATIC_FOV_MAX_DEG,
  ANIMATIC_FOV_MIN_DEG,
  ANIMATIC_FRAMES_PER_SHOT,
  ANIMATIC_PITCH_LIMIT_DEG,
  ANIMATIC_ROLL_LIMIT_DEG,
  ANIMATIC_WORLD_EXTENT,
} from '../animatic-types';

const props = defineProps<{
  projectId: string;
  projectName: string;
  scenes: Array<any>;
  selectedShotId: string;
  comfyLabel: string;
  comfyCls: string;
  queueCount: number;
  fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}>();
const emit = defineEmits<{
  (event: 'close'): void;
  (event: 'open-shot', payload: { sceneId: string; shotId: string }): void;
  (event: 'solar-handoff', payload: { sceneId: string; shotId: string; videoAssetId: string; imageAssetId: string; videoName: string; imageName: string }): void;
}>();

const TRACK_LABEL_WIDTH_PX = 138;
const TRACK_IDS: AnimaticTrackId[] = ['camera', 'car', 'prop', 'marker'];
const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;

// ——— Шоты таймлайна и черновая сцена (черновик правится отдельно от оригинала) ———
const shotInputs = computed<AnimaticShotInput[]>(() =>
  (Array.isArray(props.scenes) ? props.scenes : []).flatMap((sceneItem: any) =>
    (Array.isArray(sceneItem?.shots) ? sceneItem.shots : []).map((shotItem: any) => ({
      shotId: String(shotItem?.shotId ?? ''),
      sceneId: String(sceneItem?.sceneId ?? ''),
      sceneTitle: sceneItem?.title ?? '',
      title: shotItem?.title ?? '',
      durationSeconds: shotItem?.durationSeconds ?? null,
      assets: Array.isArray(shotItem?.assets) ? shotItem.assets : [],
    })).filter((shot: AnimaticShotInput) => shot.shotId),
  ),
);
const shotIds = computed(() => shotInputs.value.map((shot) => shot.shotId));
const baseAnimatic = computed<AnimaticScene>(() => buildAnimaticScene(shotInputs.value, props.projectName));
const projectDisplay = computed(() => animaticProjectDisplayName(props.projectName));

// ——— Черновик: localStorage (ключ: версия + проект + shotIds), история для undo ———
const draft = ref<AnimaticDraftState>(emptyAnimaticDraft());
const draftKey = computed(() => animaticDraftStorageKey(props.projectId ?? '', shotIds.value));
const draftHistory = ref<AnimaticDraftState[]>([]);
const storageAvailable = ref(true);
function animaticStorage(): Storage | null {
  try { return window.localStorage; } catch { return null; }
}
function pushDraftHistory(): void {
  draftHistory.value.push(JSON.parse(JSON.stringify(draft.value)) as AnimaticDraftState);
  if (draftHistory.value.length > 60) draftHistory.value.shift();
}
function undoDraft(): void {
  const previous = draftHistory.value.pop();
  if (previous) draft.value = previous;
}
function loadDraftForKey(): void {
  draft.value = loadAnimaticDraft(animaticStorage(), draftKey.value, TRACK_IDS, Math.max(0, baseAnimatic.value.totalFrames - 1)) ?? emptyAnimaticDraft();
  draftHistory.value = [];
}
// Автосохранение: любое изменение черновика сразу уходит в хранилище.
watch(draft, () => { storageAvailable.value = saveAnimaticDraft(animaticStorage(), draftKey.value, draft.value); });
// Смена проекта/состава шотов — новый ключ черновика; правки не переносятся.
watch(draftKey, () => loadDraftForKey());

/**-effectiveScene — дефолты сцены + ключи черновика; оригинальный таймлайн не меняется. */
const animatic = computed<AnimaticScene>(() => applyAnimaticDraft(baseAnimatic.value, draft.value));
const totalFrames = computed(() => animatic.value.totalFrames);
const frameSpan = computed(() => animaticFrameSpan(animatic.value));
const maxFrame = computed(() => Math.max(0, totalFrames.value - 1));

// ——— Кадры, транспорт, воспроизведение ———
const frame = ref(0);
const playing = ref(false);
const grayDraft = ref(false);
let playTimer: number | undefined;

function stopPlayback(): void {
  playing.value = false;
  if (playTimer !== undefined) { window.clearInterval(playTimer); playTimer = undefined; }
}
function togglePlayback(): void {
  if (playing.value) { stopPlayback(); return; }
  if (!totalFrames.value) return;
  if (frame.value >= maxFrame.value) frame.value = 0;
  playing.value = true;
  playTimer = window.setInterval(() => {
    if (frame.value >= maxFrame.value) { stopPlayback(); return; }
    frame.value += 1;
  }, 1000 / 24);
}
function stepFrame(delta: number): void {
  stopPlayback();
  frame.value = animaticClampFrame(animatic.value, frame.value + delta);
}
const frameInput = computed({
  get: () => frame.value,
  set: (value: number) => { frame.value = animaticClampFrame(animatic.value, Number.isFinite(value) ? value : 0); },
});
const timecode = computed(() => animaticTimecode(frame.value));
const activeSegmentIndex = computed(() => animaticSegmentIndexAt(animatic.value, frame.value));
const activeShotId = computed(() => animatic.value.segments[activeSegmentIndex.value]?.shotId ?? '');
const shotCountLabel = computed(() => `${animatic.value.segments.length} ${animaticPlural(animatic.value.segments.length, ['шот', 'шота', 'шотов'])}`);
const durationLabel = computed(() => {
  const scene = animatic.value;
  if (!scene.segments.length) return '0 кадров';
  return `${scene.totalFrames} кадр · ${animaticDurationSeconds(scene).toFixed(1)} с · ${ANIMATIC_FRAMES_PER_SHOT}/план · исходные: ${animaticSourceSeconds(scene).toFixed(1)} с`;
});

// ——— Выделение дорожки/объекта и редакция ключей ———
const selectedId = ref<AnimaticTrackId>('camera');
// Активный план — только от текущего кадра (activeSegmentIndex): один
// активный сегмент для подсветки карточек, сегментов и экспорта в Solar.
// «Прошлый выбор» (OR с props.selectedShotId) убран: подсветка и экспорт
// всегда согласованы с кадром.

/** Сцена, разрешённая на текущий кадр (скрытые дорожки исключены из объектов). */
const renderScene = computed(() => resolveAnimaticFrame(animatic.value, frame.value, draft.value.hidden));

function trackKeysOf(trackId: AnimaticTrackId): AnimaticKeyframe[] {
  return animatic.value.tracks.find((track) => track.id === trackId)?.keys ?? [];
}
function commitTrackKeys(trackId: AnimaticTrackId, nextKeys: AnimaticKeyframe[]): void {
  draft.value = { ...draft.value, tracks: { ...draft.value.tracks, [trackId]: nextKeys }, updatedAt: new Date().toISOString() };
}
/** Текущая поза выбранного объекта/камеры на кадре (для панели параметров). */
const selectedPose = computed<AnimaticPose | null>(() => {
  if (!selectedId.value) return null;
  if (selectedId.value === 'camera') {
    const camera = renderScene.value.camera;
    return { x: camera.x, y: camera.y, z: camera.z, yaw: camera.yaw, pitch: camera.pitch, roll: camera.roll, fov: camera.fov };
  }
  const object = renderScene.value.objects.find((item) => item.id === selectedId.value);
  if (!object) return null;
  return { x: object.pose.x, y: object.pose.y, z: object.pose.z, yaw: object.pose.yaw };
});
function clampField(field: keyof AnimaticPose, value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (field === 'y') return Math.min(14, Math.max(0, value));
  if (field === 'x' || field === 'z') return Math.min(ANIMATIC_WORLD_EXTENT + 2, Math.max(-(ANIMATIC_WORLD_EXTENT + 2), value));
  if (field === 'pitch') return Math.min(ANIMATIC_PITCH_LIMIT_DEG, Math.max(-ANIMATIC_PITCH_LIMIT_DEG, value)) * DEG_TO_RAD;
  if (field === 'roll') return Math.min(ANIMATIC_ROLL_LIMIT_DEG, Math.max(-ANIMATIC_ROLL_LIMIT_DEG, value)) * DEG_TO_RAD;
  if (field === 'fov') return Math.min(ANIMATIC_FOV_MAX_DEG, Math.max(ANIMATIC_FOV_MIN_DEG, value));
  return value;
}
/** Правка параметра выбранного объекта: ключ на текущем кадре создаётся/обновляется. */
function updateSelectedPose(field: keyof AnimaticPose, value: number, withHistory: boolean): void {
  if (!selectedId.value) return;
  const pose = selectedPose.value;
  if (!pose) return;
  if (withHistory) pushDraftHistory();
  const next = { ...pose, [field]: clampField(field, value) } as AnimaticPose;
  commitTrackKeys(selectedId.value, animaticUpsertKey(trackKeysOf(selectedId.value), frame.value, next));
}
function addKeyAtFrame(): void {
  if (!selectedId.value || !selectedPose.value) return;
  pushDraftHistory();
  commitTrackKeys(selectedId.value, animaticUpsertKey(trackKeysOf(selectedId.value), frame.value, selectedPose.value));
}
function removeNearestKey(): void {
  if (!selectedId.value) return;
  const keys = trackKeysOf(selectedId.value);
  const index = animaticNearestKeyIndex(keys, frame.value);
  if (index < 0) return;
  pushDraftHistory();
  commitTrackKeys(selectedId.value, animaticRemoveKeyAt(keys, index));
}
function gotoKey(trackId: AnimaticTrackId, keyFrame: number): void {
  stopPlayback();
  selectedId.value = trackId;
  frame.value = animaticClampFrame(animatic.value, keyFrame);
}
function selectSegment(segment: AnimaticScene['segments'][number]): void {
  stopPlayback();
  // Переход к началу сегмента: активный план станет этим сегментом сам,
  // потому что определяется кадром.
  frame.value = animaticClampFrame(animatic.value, segment.startFrame);
}
function toggleTrackHidden(trackId: AnimaticTrackId): void {
  const hidden = draft.value.hidden.includes(trackId)
    ? draft.value.hidden.filter((id) => id !== trackId)
    : [...draft.value.hidden, trackId];
  draft.value = { ...draft.value, hidden, updatedAt: new Date().toISOString() };
}
function isTrackHidden(trackId: AnimaticTrackId): boolean {
  return draft.value.hidden.includes(trackId);
}

// ——— Реальные задачи по шотам: опрос, пока экран открыт ———
type ShotJobSummary = { state: string; createdAt: string };
const shotJobs = ref<Record<string, ShotJobSummary>>({});
async function loadJobs(): Promise<void> {
  try {
    const response = await props.fetchImpl('/v1/jobs');
    if (!response.ok) return;
    const payload = await response.json();
    const next: Record<string, ShotJobSummary> = { ...shotJobs.value };
    let changed = false;
    for (const job of Array.isArray(payload?.jobs) ? payload.jobs : []) {
      const shotId = typeof job?.shot_id === 'string' ? job.shot_id : '';
      if (!shotId) continue;
      const createdAt = typeof job.created_at === 'string' ? job.created_at : '';
      const current = next[shotId];
      if (!current || createdAt >= current.createdAt) {
        next[shotId] = { state: typeof job.state === 'string' ? job.state : 'unknown', createdAt };
        changed = true;
      }
    }
    if (changed) shotJobs.value = next;
  } catch {
    // Опрос не должен ронять экран: показываем последнее известное состояние.
  }
}
function shotJobLabel(shotId: string): string {
  const summary = shotJobs.value[shotId];
  return summary ? jobStateLabel(summary.state) : 'задач нет';
}

// ——— Превью шотов: реальные медиа через авторизованный загрузчик ———
const previews = ref<Record<string, { url: string; kind: 'video' | 'image' }>>({});
const previewUrlsToRevoke: string[] = [];
async function loadPreviews(): Promise<void> {
  for (const shot of shotInputs.value) {
    if (previews.value[shot.shotId]) continue;
    const asset = animaticPreviewAsset(shot);
    if (!asset) continue;
    try {
      const response = await props.fetchImpl(`/v1/assets/${encodeURIComponent(asset.id)}`);
      if (!response.ok) continue;
      const url = URL.createObjectURL(await response.blob());
      previewUrlsToRevoke.push(url);
      previews.value = { ...previews.value, [shot.shotId]: { url, kind: asset.kind } };
    } catch {
      // Превью опционально: карточка покажет «нет медиа».
    }
  }
}

// ——— «В Solar»: экспорт активного шота в Solar-блокинг ———
// Диалог показывает точную область рендера (640×1152 · 24 fps · 158 кадров):
// первый кадр чернового блокинга рядом со стартовым референсом. Референс —
// кадр настоящего превью шота (ползунок) или своя картинка; cover-кадрирование
// под вертикальный Solar с регулировкой горизонтального центра и предупреждением
// об обрезке. Экспорт: копия ключей фиксируется на всё время рендера, счётчик
// готовых кадров, отмена и обработка ошибок; на сервер уходит один запрос
// {frames: PNG base64×158}, ответ — готовый mp4.
type SolarPhase = 'idle' | 'render' | 'encode' | 'import';
const solar = reactive({
  open: false,
  previewFrame: 0,
  clipTime: 0,
  clipDuration: 0,
  cropCenter: 50,
  busy: false,
  phase: 'idle' as SolarPhase,
  frameDone: 0,
  error: '',
  note: '',
  cancelRequested: false,
});
const solarBlockingCanvas = ref<HTMLCanvasElement | null>(null);
const solarRefVideo = ref<HTMLVideoElement | null>(null);
const solarRefCanvas = ref<HTMLCanvasElement | null>(null);
/** Исходный кадр референса (широкий): холст + размеры. shallowRef: пересчёт предупреждения об обрезке. */
const solarRefBitmap = shallowRef<{ canvas: HTMLCanvasElement; width: number; height: number } | null>(null);
/**
 * Источник референса: 'clip' — кадр клипа шота, 'file' — своя картинка.
 * События загрузки/перемотки медиа (loadeddata/seeked) не затирают файл
 * пользователя: захват клипа пишется только, пока источник — 'clip'.
 */
const solarRefSource = ref<'clip' | 'file'>('clip');
/** Готов ли кадр референса для передачи в студию (иначе transfer отключён). */
const solarRefReady = ref(false);
/**
 * QA: выбор ячейки из загруженной картинки-раскадровки (в духе
 * Storyboard Agent). Только для своего файла: пресет сетки + номер ячейки;
 * сброс при смене картинки или шота. Порядок: сначала ячейка, потом
 * существующий кроп «центр по горизонтали»; передача PNG — как в превью.
 * Реальный клип остаётся умолчанием (пресет не показывается).
 */
type SolarGridPreset = 'whole' | '3x2' | '2x3' | '2x2' | '3x3';
const SOLAR_GRID_SPECS: Record<SolarGridPreset, { cols: number; rows: number } | null> = {
  whole: null,
  '3x2': { cols: 3, rows: 2 },
  '2x3': { cols: 2, rows: 3 },
  '2x2': { cols: 2, rows: 2 },
  '3x3': { cols: 3, rows: 3 },
};
const solarGridPreset = ref<SolarGridPreset>('whole');
const solarGridCell = ref(-1);
const solarGridSpec = computed(() => SOLAR_GRID_SPECS[solarGridPreset.value]);
watch(solarGridPreset, () => { solarGridCell.value = -1; });
/**
 * Effective-область референса: ячейка сетки (если выбрана) либо вся картинка.
 * Крок и передача считаются уже внутри этой области — путь передачи не меняется.
 */
function solarSourceRect(): { x: number; y: number; width: number; height: number } | null {
  const bitmap = solarRefBitmap.value;
  if (!bitmap) return null;
  const spec = solarGridSpec.value;
  if (!spec || solarGridCell.value < 0) return { x: 0, y: 0, width: bitmap.width, height: bitmap.height };
  const cell = Math.min(solarGridCell.value, spec.cols * spec.rows - 1);
  const col = cell % spec.cols;
  const row = Math.floor(cell / spec.cols);
  return {
    x: (col * bitmap.width) / spec.cols,
    y: (row * bitmap.height) / spec.rows,
    width: bitmap.width / spec.cols,
    height: bitmap.height / spec.rows,
  };
}
/** Сброс выбора ячеек: при смене картинки, шота или возврате к клипу. */
function resetSolarGrid(): void {
  solarGridPreset.value = 'whole';
  solarGridCell.value = -1;
}
/** Копия сцены и ключей на время экспорта: правки в диалоге не влияют на рендер. */
let solarFrozenScene: AnimaticScene | null = null;
let solarFrozenHidden: AnimaticTrackId[] = [];
let solarAbort: AbortController | null = null;

const solarSegment = computed<AnimaticSegment | null>(() => animatic.value.segments[activeSegmentIndex.value] ?? null);
const solarClipFrame = computed(() => animaticSolarClipFrameAtSeconds(solar.clipTime));
// Кроп считается по effective-области (ячейка раскадровки или вся картинка):
// предупреждение об обрезке соответствует тому, что уходит в передачу.
const solarCropInfo = computed(() => {
  const rect = solarSourceRect();
  return rect ? animaticSolarCoverCrop(rect.width, rect.height, solar.cropCenter / 100) : null;
});

function renderSolarBlockingPreview(): void {
  const canvas = solarBlockingCanvas.value;
  const segment = solarSegment.value;
  if (!canvas || !segment) return;
  const resolved = resolveAnimaticFrame(animatic.value, segment.startFrame + solar.previewFrame, draft.value.hidden);
  drawCamera(canvas, resolved, true);
}
function renderSolarReference(): void {
  const canvas = solarRefCanvas.value;
  const ctx = canvas?.getContext('2d');
  if (!canvas || !ctx) return;
  ctx.fillStyle = '#17181a';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const rect = solarSourceRect();
  const bitmap = solarRefBitmap.value;
  if (!rect || !bitmap) return;
  const crop = animaticSolarCoverCrop(rect.width, rect.height, solar.cropCenter / 100);
  if (!crop) return;
  // Ячейка раскадровки (если выбрана) берётся из исходника, затем внутри неё
  // — существующий cover-кроп; тот же путь и для передачи PNG (solarRefCanvas).
  ctx.drawImage(bitmap.canvas, rect.x + crop.offsetX, rect.y + crop.offsetY, crop.windowWidth, crop.windowHeight, 0, 0, canvas.width, canvas.height);
}
watch(() => solar.previewFrame, renderSolarBlockingPreview);
watch(() => solar.cropCenter, renderSolarReference);
// Смена ячейки/пресета раскадровки перерисовывает референс тем же путём.
watch(() => [solarGridPreset.value, solarGridCell.value], renderSolarReference);

function openSolarDialog(): void {
  if (!solarSegment.value || solar.busy || !totalFrames.value) return;
  stopPlayback();
  solarPoolCache = null; // пул мог измениться с прошлого экспорта
  solar.open = true;
  solar.error = '';
  solar.note = '';
  solar.phase = 'idle';
  solar.frameDone = 0;
  solar.cancelRequested = false;
  // Между планами сбрасываем предыдущий кадр/bitmap/clipTime: референс
  // прошлого плана не «переезжает» в новый, ползунок клипа — с нуля.
  // Выбор ячеек раскадровки тоже сбрасывается (другой шот).
  solarRefBitmap.value = null;
  solarRefSource.value = 'clip';
  solarRefReady.value = false;
  solar.clipTime = 0;
  solar.clipDuration = 0;
  resetSolarGrid();
  const segment = solarSegment.value;
  solar.previewFrame = Math.min(SOLAR_EXPORT_FRAMES - 1, Math.max(0, animaticClampFrame(animatic.value, frame.value) - segment.startFrame));
  void nextTick(() => { renderSolarBlockingPreview(); renderSolarReference(); solarCaptureVideoFrame(); });
}
function closeSolarDialog(): void {
  if (solar.busy) return;
  solar.open = false;
}

/** Ползунок клипа: время в секундах → перемотка превью шота. */
function solarSeekVideo(): void {
  const video = solarRefVideo.value;
  if (!video || !Number.isFinite(video.duration)) return;
  video.currentTime = Math.min(Math.max(0, solar.clipTime), Math.max(0, video.duration - 0.001));
}
/** Захват текущего кадра превью как исходника референса. */
function solarCaptureVideoFrame(): void {
  // События загрузки медиа не затирают пользовательский файл: пока источник
  // — 'file', кадр клипа игнорируется.
  if (solarRefSource.value !== 'clip') return;
  const video = solarRefVideo.value;
  if (!video || !video.videoWidth || !video.videoHeight) return;
  const bitmapCanvas = solarRefBitmap.value?.canvas ?? document.createElement('canvas');
  bitmapCanvas.width = video.videoWidth;
  bitmapCanvas.height = video.videoHeight;
  const ctx = bitmapCanvas.getContext('2d');
  if (!ctx) return;
  ctx.drawImage(video, 0, 0);
  solarRefBitmap.value = { canvas: bitmapCanvas, width: video.videoWidth, height: video.videoHeight };
  solarRefReady.value = true;
  if (Number.isFinite(video.duration)) solar.clipDuration = video.duration;
  renderSolarReference();
}
/** Вернуть источник референса к клипу шота (свой файл сбрасывается). */
function solarUseClipSource(): void {
  solarRefSource.value = 'clip';
  solarRefBitmap.value = null;
  solarRefReady.value = false;
  solar.clipTime = 0;
  resetSolarGrid();
  const video = solarRefVideo.value;
  if (video) video.currentTime = 0;
  solarCaptureVideoFrame();
}
/** Своя картинка заменяет справочный кадр. */
async function onSolarRefFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  solar.error = '';
  if (!file.type.startsWith('image/')) { solar.error = 'Справочный кадр — изображение (image/*).'; return; }
  const url = URL.createObjectURL(file);
  const image = new Image();
  image.onload = () => {
    const bitmapCanvas = document.createElement('canvas');
    bitmapCanvas.width = image.naturalWidth || 1;
    bitmapCanvas.height = image.naturalHeight || 1;
    bitmapCanvas.getContext('2d')?.drawImage(image, 0, 0);
    solarRefBitmap.value = { canvas: bitmapCanvas, width: bitmapCanvas.width, height: bitmapCanvas.height };
    // Файл пользователя — источник до явного возврата к клипу; события
    // загрузки/перемотки видео его не затирают. Загрузка новой картинки —
    // выбор ячеек сбрасывается: старая ячейка к новой сетке не привязана.
    solarRefSource.value = 'file';
    solarRefReady.value = true;
    resetSolarGrid();
    URL.revokeObjectURL(url);
    renderSolarReference();
  };
  image.onerror = () => { URL.revokeObjectURL(url); solar.error = 'Не удалось прочитать картинку.'; };
  image.src = url;
}

/** Фиксация копии ключей: рендер идёт по снятому слепку, а не по живой правке. */
function freezeSolarDraft(): void {
  solarFrozenScene = JSON.parse(JSON.stringify(animatic.value)) as AnimaticScene;
  solarFrozenHidden = [...draft.value.hidden];
}
/**
 * Ровно 158 изображений 640×1152 строго от начала сегмента активного шота:
 * существующий drawCamera(gray=true), без наложений UI; непрозрачный серый
 * фон палитры. PNG — чистый base64 (без data URI), по порядку.
 */
async function renderSolarFrames(): Promise<string[]> {
  const segment = solarSegment.value;
  if (!segment || !solarFrozenScene) throw new Error('ANIMATIC_SOLAR_NO_SEGMENT');
  const canvas = document.createElement('canvas');
  canvas.width = SOLAR_EXPORT_CANVAS.width;
  canvas.height = SOLAR_EXPORT_CANVAS.height;
  const frames: string[] = [];
  for (let index = 0; index < SOLAR_EXPORT_FRAMES; index += 1) {
    if (solar.cancelRequested) throw new Error('ANIMATIC_SOLAR_EXPORT_CANCELLED');
    const resolved = resolveAnimaticFrame(solarFrozenScene, segment.startFrame + index, solarFrozenHidden);
    drawCamera(canvas, resolved, true);
    const base64 = animaticSolarDataUrlBase64(canvas.toDataURL('image/png'));
    if (!base64) throw new Error('ANIMATIC_SOLAR_CANVAS_UNAVAILABLE');
    frames.push(base64);
    solar.frameDone = index + 1;
    if (index % 8 === 7) await new Promise((resolve) => { window.setTimeout(resolve, 0); });
  }
  return frames;
}
/** Один запрос на сервер: {frames: PNG base64×158}; ответ — video/mp4. */
async function solarPostExport(frames: string[]): Promise<Response> {
  solarAbort = new AbortController();
  try {
    const response = await props.fetchImpl('/v1/animatic/export', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ frames }),
      signal: solarAbort.signal,
    });
    if (!response.ok) {
      let code = 'ANIMATIC_EXPORT_FAILED';
      try { const body = await response.json(); if (typeof body?.code === 'string') code = body.code; } catch { /* код по умолчанию */ }
      throw new Error(code);
    }
    return response;
  } finally {
    solarAbort = null;
  }
}
/** Импорт версии в Media Pool штатным /v1/assets/import (sha256 обязателен). */
async function solarImportAsset(logicalName: string, bytes: Uint8Array, sha256: string, mimeType: string, assetKind: string, tags: string[]): Promise<string> {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  const response = await props.fetchImpl('/v1/assets/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ logicalName, sha256, mimeType, contentBase64: btoa(binary), actor: 'animatic-export', assetKind, tags }),
  });
  const body = await response.json().catch(() => null) as { assetVersionId?: string; code?: string } | null;
  if (!response.ok || !body?.assetVersionId) throw new Error(body?.code ?? 'ASSET_IMPORT_FAILED');
  return body.assetVersionId;
}
/** Пул читается один раз за открытие диалога: повторы (тот же sha256) не дублируем. */
let solarPoolCache: Array<{ id: string; sha256?: string }> | null = null;
async function solarPoolAssets(): Promise<Array<{ id: string; sha256?: string }>> {
  if (solarPoolCache) return solarPoolCache;
  try {
    const response = await props.fetchImpl('/v1/assets');
    if (response.ok) solarPoolCache = ((await response.json()).assets ?? []) as Array<{ id: string; sha256?: string }>;
  } catch {
    // Пул недоступен — импортируем без предварительной проверки повторов.
  }
  return solarPoolCache ?? [];
}
function cancelSolarExport(): void {
  solar.cancelRequested = true;
  solarAbort?.abort();
}
async function runSolarExport(mode: 'download' | 'transfer'): Promise<void> {
  const segment = solarSegment.value;
  if (!segment || solar.busy) return;
  if (mode === 'transfer' && !solarRefReady.value) {
    solar.error = 'Нет готового кадра референса: дождитесь кадра клипа или загрузите свою картинку.';
    return;
  }
  // Кадр референса фиксируется ДО экспорта: именно текущая картинка из
  // solarRefCanvas с видимым кропом 640×1152 (PNG), а не серый frames[0] блока.
  const frozenReferenceBase64 = mode === 'transfer'
    ? animaticSolarDataUrlBase64(solarRefCanvas.value?.toDataURL('image/png') ?? '')
    : null;
  if (mode === 'transfer' && !frozenReferenceBase64) {
    solar.error = 'Не удалось снять кадр референса — кадр ещё не готов.';
    return;
  }
  solar.busy = true;
  solar.error = '';
  solar.note = '';
  solar.cancelRequested = false;
  solar.frameDone = 0;
  solar.phase = 'render';
  freezeSolarDraft();
  try {
    const frames = await renderSolarFrames();
    solar.phase = 'encode';
    const response = await solarPostExport(frames);
    const videoBytes = new Uint8Array(await response.arrayBuffer());
    const names = animaticSolarBlockingNames(props.projectName ?? '', segment.shotId);
    if (mode === 'download') {
      const url = URL.createObjectURL(new Blob([videoBytes], { type: 'video/mp4' }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = names.videoLogicalName;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 8000);
      solar.note = `Блокинг скачан: ${names.videoLogicalName} · ${SOLAR_EXPORT_FRAMES} кадров · ${SOLAR_EXPORT_CANVAS.width}×${SOLAR_EXPORT_CANVAS.height} · ${SOLAR_EXPORT_FPS} fps`;
      return;
    }
    solar.phase = 'import';
    // First Frame — зафиксированный референс (крытый crop 640×1152 PNG).
    const firstFrameBytes = animaticSolarBase64ToBytes(frozenReferenceBase64 as string);
    const [videoSha256, imageSha256] = await Promise.all([
      animaticSolarSha256Hex(videoBytes),
      animaticSolarSha256Hex(firstFrameBytes),
    ]);
    const pool = await solarPoolAssets();
    const existingVideo = pool.find((asset) => asset.sha256 === videoSha256);
    const existingImage = pool.find((asset) => asset.sha256 === imageSha256);
    const videoAssetId = existingVideo?.id ?? await solarImportAsset(names.videoLogicalName, videoBytes, videoSha256, 'video/mp4', 'video', names.tags);
    const imageAssetId = existingImage?.id ?? await solarImportAsset(names.imageLogicalName, firstFrameBytes, imageSha256, 'image/png', 'reference', names.tags);
    // Проектная связь без создания задачи: штатный attach-роут
    // POST /v1/projects/:projectId/assets. /v1/assets?projectId показывает
    // только привязанные версии — сам импорт в проектный список не попадает.
    let attached = 0;
    const attachTargets: Array<[string, string, string]> = [
      [videoAssetId, 'source_video', names.videoLogicalName],
      [imageAssetId, 'reference', names.imageLogicalName],
    ];
    for (const [assetVersionId, role, logicalName] of attachTargets) {
      if (!props.projectId) break;
      try {
        const attachResponse = await props.fetchImpl(`/v1/projects/${encodeURIComponent(props.projectId)}/assets`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ assetVersionId, role, logicalName, actor: 'animatic-export' }),
        });
        if (attachResponse.ok) attached += 1;
      } catch {
        // Связь с проектом не критична: версии уже в Media Pool.
      }
    }
    solar.note = attached === attachTargets.length
      ? `Передано в студию: ${names.videoLogicalName} + ${names.imageLogicalName} · обе версии привязаны к проекту`
      : `Передано в студию: ${names.videoLogicalName} + ${names.imageLogicalName} · без проектной связи (версии в Media Pool)`;
    emit('solar-handoff', {
      sceneId: segment.sceneId,
      shotId: segment.shotId,
      videoAssetId,
      imageAssetId,
      videoName: existingVideo ? `${names.videoLogicalName} (повтор — уже был в пуле)` : names.videoLogicalName,
      imageName: existingImage ? `${names.imageLogicalName} (повтор — уже был в пуле)` : names.imageLogicalName,
    });
    solar.open = false;
  } catch (error) {
    const message = String((error as Error).message ?? error);
    if (message === 'ANIMATIC_SOLAR_EXPORT_CANCELLED' || message.toLowerCase().includes('abort')) solar.error = 'Экспорт отменён.';
    else solar.error = `Экспорт не выполнен: ${message}`;
  } finally {
    solar.busy = false;
    solar.phase = 'idle';
    solar.frameDone = 0;
    solar.cancelRequested = false;
  }
}

// ——— Дорожки: позиция ключей, курсор, скраб ———
function keyPercent(keyFrame: number): string {
  return `${(Math.min(1, Math.max(0, keyFrame / frameSpan.value)) * 100).toFixed(3)}%`;
}
const cursorLeft = computed(() => {
  const ratio = Math.min(1, Math.max(0, frame.value / frameSpan.value));
  return `calc(${TRACK_LABEL_WIDTH_PX}px + (100% - ${TRACK_LABEL_WIDTH_PX}px) * ${ratio.toFixed(4)})`;
});
const lanesRef = ref<HTMLElement | null>(null);
let seeking = false;
function seekFromPointer(clientX: number): void {
  const lanes = lanesRef.value;
  if (!lanes || !totalFrames.value) return;
  const rect = lanes.getBoundingClientRect();
  const laneWidth = Math.max(1, rect.width - TRACK_LABEL_WIDTH_PX);
  const ratio = Math.min(1, Math.max(0, (clientX - rect.left - TRACK_LABEL_WIDTH_PX) / laneWidth));
  frame.value = animaticClampFrame(animatic.value, Math.round(ratio * frameSpan.value));
}
function onLanesPointerDown(event: PointerEvent): void {
  if (!totalFrames.value) return;
  stopPlayback();
  seeking = true;
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  seekFromPointer(event.clientX);
}
function onLanesPointerMove(event: PointerEvent): void { if (seeking) seekFromPointer(event.clientX); }
function onLanesPointerUp(): void { seeking = false; }

// ——— Канвасы: «Вид сверху» и перспективная «Камера» ———
const planCanvas = ref<HTMLCanvasElement | null>(null);
const cameraCanvas = ref<HTMLCanvasElement | null>(null);
/** Wrap-контейнеры канвасов: на них смотрит ResizeObserver (оба). */
const planCanvasWrap = ref<HTMLElement | null>(null);
const cameraCanvasWrap = ref<HTMLElement | null>(null);
const planZoom = ref<number | null>(null); // null — «вся площадка»
const planPanX = ref(0);
const planPanZ = ref(0);
const planView = computed(() => ({ zoom: planZoom.value, panX: planPanX.value, panZ: planPanZ.value, selectedId: selectedId.value }));
function sizeCanvases(): void {
  for (const element of [planCanvas.value, cameraCanvas.value]) {
    if (!element) continue;
    const rect = element.getBoundingClientRect();
    const width = Math.max(2, Math.round(rect.width));
    const height = Math.max(2, Math.round(rect.height));
    // Размер меняется только при реальном изменении габаритов — иначе
    // ResizeObserver ушёл бы в цикл.
    if (element.width === width && element.height === height) continue;
    element.width = width;
    element.height = height;
  }
  renderCanvases();
}
// ResizeObserver на оба wrap: канвасы перерасмериваются при смене выделения
// (строка параметров появляется/исчезает и меняет высоту панели), при ресайзе
// окна и при смене раскладки. Один rAF-шаг на пачку уведомлений — без цикла.
let canvasResizeObserver: ResizeObserver | null = null;
let canvasResizeRaf = 0;
function scheduleCanvasResize(): void {
  if (canvasResizeRaf) return;
  canvasResizeRaf = window.requestAnimationFrame(() => { canvasResizeRaf = 0; sizeCanvases(); });
}
function renderCanvases(): void {
  if (planCanvas.value) drawPlanView(planCanvas.value, renderScene.value, planView.value);
  if (cameraCanvas.value) drawCamera(cameraCanvas.value, renderScene.value, grayDraft.value);
}
function zoomIn(): void { planZoom.value = Math.min(220, (planZoom.value ?? 26) * 1.3); }
function zoomOut(): void { planZoom.value = Math.max(6, (planZoom.value ?? 26) / 1.3); }
function zoomFit(): void { planZoom.value = null; planPanX.value = 0; planPanZ.value = 0; }
function onPlanWheel(event: WheelEvent): void {
  event.preventDefault();
  const current = planZoom.value ?? 26;
  planZoom.value = Math.min(220, Math.max(6, current * (event.deltaY > 0 ? 0.88 : 1.14)));
}

// ——— Plan-редактирование: перетаскивание объекта создаёт ключ, панорама — вид ———
type PlanDrag =
  | { mode: 'object'; trackId: AnimaticTrackId; moved: boolean }
  | { mode: 'pan'; startClientX: number; startClientY: number; startPanX: number; startPanZ: number; moved: boolean };
let planDrag: PlanDrag | null = null;
function planPointerScreen(event: PointerEvent): { x: number; y: number } | null {
  const canvas = planCanvas.value;
  if (!canvas) return null;
  const rect = canvas.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}
function onPlanPointerDown(event: PointerEvent): void {
  if (!totalFrames.value || camMode.value) return;
  const screen = planPointerScreen(event);
  const canvas = planCanvas.value;
  if (!screen || !canvas) return;
  stopPlayback();
  const hit = animaticPlanPick(screen.x, screen.y, planView.value, canvas.width, canvas.height, renderScene.value);
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  if (hit) {
    selectedId.value = hit;
    planDrag = { mode: 'object', trackId: hit, moved: false };
  } else {
    planDrag = { mode: 'pan', startClientX: event.clientX, startClientY: event.clientY, startPanX: planPanX.value, startPanZ: planPanZ.value, moved: false };
  }
  event.preventDefault();
}
function onPlanPointerMove(event: PointerEvent): void {
  if (!planDrag) return;
  const canvas = planCanvas.value;
  if (!canvas) return;
  if (planDrag.mode === 'pan') {
    const transform = animaticPlanTransform(planView.value, canvas.width, canvas.height);
    const dx = event.clientX - planDrag.startClientX;
    const dy = event.clientY - planDrag.startClientY;
    if (Math.abs(dx) + Math.abs(dy) > 3) planDrag.moved = true;
    planPanX.value = planDrag.startPanX - dx / transform.scale;
    planPanZ.value = planDrag.startPanZ - dy / transform.scale;
    return;
  }
  const screen = planPointerScreen(event);
  if (!screen) return;
  // Один шаг undo на всё перетаскивание: пишется при первом реальном движении.
  if (!planDrag.moved) pushDraftHistory();
  planDrag.moved = true;
  const transform = animaticPlanTransform(planView.value, canvas.width, canvas.height);
  const world = transform.toWorld(screen.x, screen.y);
  const pose = planDrag.trackId === 'camera' ? renderScene.value.camera : renderScene.value.objects.find((item) => item.id === planDrag.trackId)?.pose;
  if (!pose) return;
  // Ключ на текущем кадре: позиция берётся из курсора, остальная поза — прежняя.
  const limit = ANIMATIC_WORLD_EXTENT + 2;
  const next: AnimaticPose = { ...pose, x: Math.min(limit, Math.max(-limit, world.x)), z: Math.min(limit, Math.max(-limit, world.z)) };
  commitTrackKeys(planDrag.trackId, animaticUpsertKey(trackKeysOf(planDrag.trackId), frame.value, next));
}
function onPlanPointerUp(): void { planDrag = null; }

// ——— «Управлять камерой»: WASD, мышь, Space/Ctrl, Q/E, Esc ———
const camMode = ref(false);
const camKeys = new Set<string>();
const CAM_CONTROL_CODES = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE', 'Space', 'ControlLeft', 'ControlRight', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
let camRaf: number | undefined;
let camMouse = false;
function isTypingTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element || !element.tagName) return false;
  return element.tagName === 'INPUT' || element.tagName === 'TEXTAREA' || element.tagName === 'SELECT' || element.isContentEditable === true;
}
function applyCamPose(pose: AnimaticPose): void {
  commitTrackKeys('camera', animaticUpsertKey(trackKeysOf('camera'), frame.value, pose));
}
function camTick(): void {
  if (!camMode.value) return;
  const camera = renderScene.value.camera;
  const pose: AnimaticPose = { x: camera.x, y: camera.y, z: camera.z, yaw: camera.yaw, pitch: camera.pitch, roll: camera.roll, fov: camera.fov };
  let active = false;
  const move = (forwardAmount: number, rightAmount: number): void => {
    const forward = { x: Math.sin(pose.yaw), z: Math.cos(pose.yaw) };
    const right = { x: Math.cos(pose.yaw), z: -Math.sin(pose.yaw) };
    pose.x += forward.x * forwardAmount + right.x * rightAmount;
    pose.z += forward.z * forwardAmount + right.z * rightAmount;
    active = true;
  };
  const step = 0.16;
  if (camKeys.has('KeyW') || camKeys.has('ArrowUp')) move(step, 0);
  if (camKeys.has('KeyS') || camKeys.has('ArrowDown')) move(-step, 0);
  if (camKeys.has('KeyA') || camKeys.has('ArrowLeft')) move(0, -step);
  if (camKeys.has('KeyD') || camKeys.has('ArrowRight')) move(0, step);
  if (camKeys.has('Space')) { pose.y = Math.min(14, pose.y + 0.1); active = true; }
  if (camKeys.has('ControlLeft') || camKeys.has('ControlRight')) { pose.y = Math.max(0.2, pose.y - 0.1); active = true; }
  if (camKeys.has('KeyQ')) { pose.roll = Math.max(-ANIMATIC_ROLL_LIMIT_DEG * DEG_TO_RAD, (pose.roll ?? 0) - 0.018); active = true; }
  if (camKeys.has('KeyE')) { pose.roll = Math.min(ANIMATIC_ROLL_LIMIT_DEG * DEG_TO_RAD, (pose.roll ?? 0) + 0.018); active = true; }
  if (active) applyCamPose(pose);
  camRaf = window.requestAnimationFrame(camTick);
}
function onCamKeyDown(event: KeyboardEvent): void {
  if (isTypingTarget(event.target)) return; // набор текста игнорируется
  if (event.code === 'Escape') { exitCamMode(); return; }
  if (CAM_CONTROL_CODES.has(event.code)) { camKeys.add(event.code); event.preventDefault(); }
}
function onCamKeyUp(event: KeyboardEvent): void { camKeys.delete(event.code); }
function onCamCanvasPointerDown(event: PointerEvent): void {
  if (!camMode.value || event.button !== 0) return;
  camMouse = true;
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  event.preventDefault();
}
function onCamCanvasPointerMove(event: PointerEvent): void {
  if (!camMode.value || !camMouse) return;
  const camera = renderScene.value.camera;
  const yaw = camera.yaw + event.movementX * 0.0042;
  const pitch = Math.min(ANIMATIC_PITCH_LIMIT_DEG * DEG_TO_RAD, Math.max(-ANIMATIC_PITCH_LIMIT_DEG * DEG_TO_RAD, camera.pitch + event.movementY * 0.0042));
  applyCamPose({ ...camera, yaw, pitch });
}
function onCamCanvasPointerUp(): void { camMouse = false; }
function enterCamMode(): void {
  if (camMode.value || !totalFrames.value) return;
  stopPlayback();
  pushDraftHistory();
  camMode.value = true;
  camKeys.clear();
  window.addEventListener('keydown', onCamKeyDown);
  window.addEventListener('keyup', onCamKeyUp);
  camRaf = window.requestAnimationFrame(camTick);
}
function exitCamMode(): void {
  if (!camMode.value) return;
  camMode.value = false;
  camMouse = false;
  camKeys.clear();
  window.removeEventListener('keydown', onCamKeyDown);
  window.removeEventListener('keyup', onCamKeyUp);
  if (camRaf !== undefined) { window.cancelAnimationFrame(camRaf); camRaf = undefined; }
}

// ——— Сброс, экспорт и импорт черновика ———
const importInput = ref<HTMLInputElement | null>(null);
function resetDraft(): void {
  if (!window.confirm('Сбросить черновик аниматика к дефолтным ключам? Отмена доступна кнопкой «Отменить».')) return;
  pushDraftHistory();
  draft.value = emptyAnimaticDraft();
}
function exportDraft(): void {
  const text = serializeAnimaticExport(draft.value, { id: props.projectId ?? '', name: props.projectName ?? '' });
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `animatic-${(props.projectId || 'project').replace(/[^\w-]+/g, '-')}.json`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}
async function onImportFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  try {
    const result = parseAnimaticImport(await file.text(), TRACK_IDS, maxFrame.value);
    if ('error' in result) {
      const reason = result.error === 'ANIMATIC_IMPORT_PARSE' ? 'Файл не удалось разобрать как JSON.'
        : result.error === 'ANIMATIC_IMPORT_VERSION' ? 'Эта версия черновика не поддерживается.'
        : 'Проверьте формат файла, дорожки и ключевые кадры.';
      window.alert(`Импорт отклонён. ${reason} Текущий черновик не изменён.`);
      return;
    }
    pushDraftHistory();
    draft.value = result.draft;
  } catch {
    window.alert('Импорт отклонён: не удалось прочитать файл.');
  }
}

// ——— Глобальный транспорт: пробел/стрелки вне режима камеры ———
function onResize(): void { sizeCanvases(); }
function onKeydown(event: KeyboardEvent): void {
  if (camMode.value) return; // в режиме камеры клавиши обрабатывает свой слушатель
  if (isTypingTarget(event.target)) return;
  if (event.code === 'Space') { event.preventDefault(); togglePlayback(); }
  else if (event.code === 'ArrowLeft') { event.preventDefault(); stepFrame(-1); }
  else if (event.code === 'ArrowRight') { event.preventDefault(); stepFrame(1); }
  else if (event.code === 'Escape') { if (solar.open) closeSolarDialog(); else emit('close'); }
}

watch([frame, grayDraft, planView, animatic], () => renderCanvases());
// Сцена перестроилась (шоты добавили/убрали): кадр зажимается в новый диапазон.
watch(animatic, () => { const clamped = animaticClampFrame(animatic.value, frame.value); if (clamped !== frame.value) frame.value = clamped; });
watch(shotInputs, () => { void loadPreviews(); }, { deep: false });

let pollTimer: number | undefined;
onMounted(async () => {
  await nextTick();
  loadDraftForKey();
  sizeCanvases();
  window.addEventListener('resize', onResize);
  window.addEventListener('keydown', onKeydown);
  if (typeof ResizeObserver !== 'undefined') {
    canvasResizeObserver = new ResizeObserver(() => scheduleCanvasResize());
    if (planCanvasWrap.value) canvasResizeObserver.observe(planCanvasWrap.value);
    if (cameraCanvasWrap.value) canvasResizeObserver.observe(cameraCanvasWrap.value);
  }
  void loadJobs();
  void loadPreviews();
  // Поллинг только обновляет статусы задач и не трогает черновик: правки/editor не сбрасываются.
  pollTimer = window.setInterval(() => { void loadJobs(); }, 5000);
});
onUnmounted(() => {
  stopPlayback();
  exitCamMode();
  if (pollTimer !== undefined) window.clearInterval(pollTimer);
  canvasResizeObserver?.disconnect();
  canvasResizeObserver = null;
  if (canvasResizeRaf) window.cancelAnimationFrame(canvasResizeRaf);
  canvasResizeRaf = 0;
  window.removeEventListener('resize', onResize);
  window.removeEventListener('keydown', onKeydown);
  for (const url of previewUrlsToRevoke) URL.revokeObjectURL(url);
});
</script>

<template>
  <div class="animatic-overlay" role="dialog" aria-modal="true" aria-label="Аниматик проекта">
    <header class="animatic-header">
      <div class="animatic-title">
        <span class="animatic-eyebrow animatic-draft-badge">ЧЕРНОВОЙ АНИМАТИК · НЕ РЕАЛЬНОЕ ВИДЕО</span>
        <h1>{{ projectDisplay }}</h1>
      </div>
      <div class="animatic-meta" aria-label="Состояние аниматика">
        <span class="animatic-meta-item">{{ shotCountLabel }}</span>
        <span class="animatic-meta-item" :class="comfyCls"><i class="animatic-dot"></i>{{ comfyLabel }}</span>
        <span
          class="animatic-meta-item"
          title="Активные задачи текущего проекта: queued / leased / running"
        >очередь проекта: <strong>{{ queueCount }}</strong></span>
        <span class="animatic-meta-item animatic-duration">{{ durationLabel }}</span>
        <span class="animatic-meta-item animatic-draft-state" :class="{ 'is-bad': !storageAvailable }" role="status">
          <i class="animatic-dot"></i>{{ storageAvailable ? 'черновик: автосохранение' : 'черновик: хранилище недоступно' }}
        </span>
        <button
          type="button"
          class="animatic-solar-button"
          :disabled="!totalFrames || solar.busy || !solarSegment"
          :title="solarSegment ? `Экспорт шота «${solarSegment.displayTitle}» в Solar-блокинг: ${SOLAR_EXPORT_FRAMES} кадров ${SOLAR_EXPORT_CANVAS.width}×${SOLAR_EXPORT_CANVAS.height} при ${SOLAR_EXPORT_FPS} fps` : 'Выберите план раскадровки'"
          @click="openSolarDialog"
        >В Solar</button>
      </div>
      <button type="button" class="animatic-close" aria-label="Закрыть аниматик и вернуться в студию" @click="emit('close')">✕ Закрыть</button>
    </header>

    <section class="animatic-strip" aria-label="Кинолента раскадровки">
      <article
        v-for="segment in animatic.segments"
        :key="segment.shotId"
        class="animatic-shot-card"
        :class="{ 'is-active': segment.index === activeSegmentIndex }"
        tabindex="0"
        role="button"
        :aria-label="`Выбрать план ${segment.index + 1}: ${segment.displayTitle}`"
        @click="selectSegment(segment)"
        @keydown.enter="selectSegment(segment)"
      >
        <div class="animatic-shot-media">
          <video v-if="previews[segment.shotId]?.kind === 'video'" muted playsinline preload="metadata" :src="previews[segment.shotId].url" :aria-label="`Превью шота ${segment.title}`"></video>
          <img v-else-if="previews[segment.shotId]?.kind === 'image'" :src="previews[segment.shotId].url" :alt="`Превью шота ${segment.title}`">
          <span v-else class="animatic-shot-empty">нет медиа</span>
        </div>
        <div class="animatic-shot-info">
          <strong>{{ String(segment.index + 1).padStart(2, '0') }} · {{ segment.displayTitle }}</strong>
          <small>{{ animaticTimecode(segment.startFrame) }}–{{ animaticTimecode(segment.endFrame - 1) }} · {{ segment.durationSeconds }} с</small>
          <small class="animatic-shot-job">генерация: {{ shotJobLabel(segment.shotId) }}</small>
          <button type="button" class="animatic-open-shot" @click.stop="emit('open-shot', { sceneId: segment.sceneId, shotId: segment.shotId })">Открыть шот в студии</button>
        </div>
        <span class="animatic-shot-segment" :style="{ background: segment.color }"></span>
      </article>
      <p v-if="!animatic.segments.length" class="animatic-empty" role="status">
        В проекте пока нет шотов. Создайте сцену и шоты в студии — раскадровка соберётся из реального таймлайна.
      </p>
    </section>

    <section class="animatic-panels" aria-label="План и камера">
      <div class="animatic-panel">
        <div class="animatic-panel-head">
          <h2>Вид сверху · план</h2>
          <div class="animatic-zoom" role="group" aria-label="Масштаб плана">
            <button type="button" aria-label="Уменьшить" :disabled="!totalFrames" @click="zoomOut">−</button>
            <button type="button" aria-label="Увеличить" :disabled="!totalFrames" @click="zoomIn">+</button>
            <button type="button" :disabled="!totalFrames" @click="zoomFit">вся площадка</button>
          </div>
        </div>
        <div class="animatic-params" v-if="selectedId && selectedPose && totalFrames" role="group" :aria-label="`Параметры: ${selectedId === 'camera' ? 'камера' : 'объект'}`">
          <label>X <input type="number" step="0.1" :value="Number(selectedPose.x.toFixed(2))" :disabled="!totalFrames" @change="updateSelectedPose('x', Number(($event.target as HTMLInputElement).value), true)"></label>
          <label>Z <input type="number" step="0.1" :value="Number(selectedPose.z.toFixed(2))" :disabled="!totalFrames" @change="updateSelectedPose('z', Number(($event.target as HTMLInputElement).value), true)"></label>
          <label>высота <input type="number" step="0.1" :value="Number(selectedPose.y.toFixed(2))" :disabled="!totalFrames" @change="updateSelectedPose('y', Number(($event.target as HTMLInputElement).value), true)"></label>
          <label>угол° <input type="number" step="1" :value="Math.round(selectedPose.yaw * RAD_TO_DEG)" :disabled="!totalFrames" @change="updateSelectedPose('yaw', Number(($event.target as HTMLInputElement).value) * DEG_TO_RAD, true)"></label>
          <template v-if="selectedId === 'camera'">
            <label>наклон° <input type="number" step="1" :value="Math.round((selectedPose.pitch ?? 0) * RAD_TO_DEG)" :disabled="!totalFrames" @change="updateSelectedPose('pitch', Number(($event.target as HTMLInputElement).value), true)"></label>
            <label>обзор° <input type="number" step="1" :min="ANIMATIC_FOV_MIN_DEG" :max="ANIMATIC_FOV_MAX_DEG" :value="Math.round(selectedPose.fov ?? 55)" :disabled="!totalFrames" @change="updateSelectedPose('fov', Number(($event.target as HTMLInputElement).value), true)"></label>
          </template>
          <button type="button" class="animatic-param-button" :disabled="!totalFrames || !selectedId" @click="addKeyAtFrame">+ Ключ</button>
          <button type="button" class="animatic-param-button" :disabled="!totalFrames || !selectedId || !trackKeysOf(selectedId).length" @click="removeNearestKey">Удалить ключ</button>
          <button type="button" class="animatic-param-button" :disabled="!draftHistory.length" @click="undoDraft" title="Отменить последнее действие с черновиком">↶ Отменить</button>
        </div>
        <div ref="planCanvasWrap" class="animatic-canvas-wrap animatic-canvas-slot">
          <canvas
            ref="planCanvas"
            aria-label="Схема площадки: перетаскивайте камеру, машину или ориентир, чтобы править ключи"
            @pointerdown="onPlanPointerDown"
            @pointermove="onPlanPointerMove"
            @pointerup="onPlanPointerUp"
            @pointercancel="onPlanPointerUp"
            @wheel="onPlanWheel"
          ></canvas>
          <p class="animatic-plan-hint" v-if="totalFrames">Клик — выбор, перетаскивание — ключ на текущем кадре, пробел-фон — панорама, колесо — масштаб.</p>
          <p v-if="!totalFrames" class="animatic-canvas-empty">Нет шотов — нечего показывать на плане.</p>
        </div>
      </div>
      <div class="animatic-panel">
        <div class="animatic-panel-head">
          <h2>Камера · перспектива</h2>
          <div class="animatic-camera-head-tools">
            <label class="animatic-gray-toggle"><input v-model="grayDraft" type="checkbox"> серый черновик</label>
            <button
              type="button"
              class="animatic-cam-control"
              :class="{ 'is-on': camMode }"
              :disabled="!totalFrames"
              :aria-pressed="camMode"
              @click="camMode ? exitCamMode() : enterCamMode()"
            >{{ camMode ? 'Выйти из управления (Esc)' : 'Управлять камерой' }}</button>
          </div>
        </div>
        <div ref="cameraCanvasWrap" class="animatic-canvas-wrap animatic-canvas-slot">
          <canvas
            ref="cameraCanvas"
            aria-label="Перспективный вид с камеры аниматика"
            @pointerdown="onCamCanvasPointerDown"
            @pointermove="onCamCanvasPointerMove"
            @pointerup="onCamCanvasPointerUp"
            @pointercancel="onCamCanvasPointerUp"
          ></canvas>
          <!-- QA: границы вертикального кадра Solar (640×1152) видны
               поверх канваса; слой внутри правого wrap, pointer-events none —
               управление камерой не перехватывается. -->
          <div v-if="totalFrames" class="animatic-solar-frame" aria-hidden="true">
            <span class="animatic-solar-frame-label">Solar 640×1152</span>
          </div>
          <p class="animatic-cam-hint" v-if="camMode" role="status">WASD — ход · мышь с зажатой кнопкой — поворот · Space/Ctrl — высота · Q/E — крен · Esc — сохранить ключ и выйти.</p>
          <p v-if="!totalFrames" class="animatic-canvas-empty">Нет шотов — нечего показывать в камере.</p>
        </div>
      </div>
    </section>

    <footer class="animatic-transport" aria-label="Транспорт аниматика">
      <div class="animatic-controls">
        <button type="button" class="animatic-transport-button" aria-label="Предыдущий кадр" :disabled="frame <= 0 || !totalFrames" @click="stepFrame(-1)">‹ кадр</button>
        <button type="button" class="animatic-transport-button is-play" :disabled="!totalFrames || camMode" @click="togglePlayback">{{ playing ? '❚❚ Пауза' : '▶ Смотреть' }}</button>
        <button type="button" class="animatic-transport-button" aria-label="Следующий кадр" :disabled="frame >= maxFrame || !totalFrames" @click="stepFrame(1)">кадр ›</button>
        <label class="animatic-frame-field">кадр
          <input type="number" :min="0" :max="maxFrame" :disabled="!totalFrames" v-model.number="frameInput" aria-label="Номер кадра">
          <span class="animatic-frame-total">/ {{ maxFrame || 0 }}</span>
        </label>
        <span class="animatic-timecode" aria-label="Таймкод 24 fps">{{ timecode }}</span>
        <div class="animatic-draft-tools" role="group" aria-label="Черновик аниматика">
          <button type="button" class="animatic-transport-button" :disabled="!draftHistory.length" @click="undoDraft" title="Отменить последнее действие">↶ Отменить</button>
          <button type="button" class="animatic-transport-button" @click="resetDraft" title="Сбросить ключи к дефолтным (с отменой)">Сбросить</button>
          <button type="button" class="animatic-transport-button" @click="exportDraft" title="Экспорт черновика в JSON">Экспорт</button>
          <button type="button" class="animatic-transport-button" @click="importInput?.click()" title="Импорт черновика из JSON">Импорт</button>
          <input ref="importInput" type="file" accept="application/json,.json" hidden @change="onImportFile">
        </div>
      </div>
      <div class="animatic-segment-row" role="group" aria-label="Сегменты планов">
        <span class="animatic-track-label animatic-segment-title">Планы</span>
        <span class="animatic-segments">
          <button
            v-for="segment in animatic.segments"
            :key="`segment-${segment.shotId}`"
            type="button"
            class="animatic-segment"
            :class="{ 'is-active': segment.index === activeSegmentIndex }"
            :style="{ width: `${(animatic.framesPerShot / Math.max(1, totalFrames)) * 100}%`, background: segment.color }"
            :title="`${segment.sceneTitle} / ${segment.displayTitle}`"
            @click.stop="selectSegment(segment)"
          >
            <span>{{ String(segment.index + 1).padStart(2, '0') }} · {{ segment.displayTitle }}</span>
          </button>
        </span>
      </div>
      <div
        ref="lanesRef"
        class="animatic-tracks"
        @pointerdown="onLanesPointerDown"
        @pointermove="onLanesPointerMove"
        @pointerup="onLanesPointerUp"
        @pointercancel="onLanesPointerUp"
      >
        <div v-for="track in animatic.tracks" :key="track.id" class="animatic-track-row" :class="{ 'is-selected': track.id === selectedId, 'is-hidden': isTrackHidden(track.id) }">
          <span class="animatic-track-label" :style="{ color: track.color }">
            <button
              type="button"
              class="animatic-track-toggle"
              :aria-label="`${isTrackHidden(track.id) ? 'Включить' : 'Отключить'} дорожку «${track.label}»`"
              :aria-pressed="!isTrackHidden(track.id)"
              :title="isTrackHidden(track.id) ? 'Дорожка отключена — включить' : 'Дорожка включена — отключить'"
              @click.stop="toggleTrackHidden(track.id)"
            >{{ isTrackHidden(track.id) ? '◌' : '◉' }}</button>
            <button type="button" class="animatic-track-name" @click.stop="selectedId = track.id">{{ track.label }}</button>
          </span>
          <span class="animatic-track-lane">
            <i
              v-for="(key, keyIndex) in track.keys"
              :key="`${track.id}-${keyIndex}`"
              class="animatic-key"
              :class="{ 'is-current': key.frame === frame }"
              :style="{ left: keyPercent(key.frame), borderColor: track.color }"
              :title="`${track.label}: ключ на кадре ${key.frame} — клик переходит к ключу`"
              @click.stop="gotoKey(track.id, key.frame)"
            ></i>
          </span>
        </div>
        <div v-if="totalFrames" class="animatic-cursor" :style="{ left: cursorLeft }" aria-hidden="true"></div>
      </div>
    </footer>

    <!-- «В Solar»: точная область рендера активного плана + стартовый референс -->
    <div v-if="solar.open" class="animatic-solar-backdrop" role="dialog" aria-modal="true" aria-label="Экспорт в Solar">
      <section class="animatic-solar-dialog">
        <header class="animatic-solar-head">
          <div>
            <span class="animatic-eyebrow">SOLAR-BLOCKING · ЭКСПОРТ АКТИВНОГО ПЛАНА</span>
            <h2 v-if="solarSegment">{{ solarSegment.index + 1 }} · {{ solarSegment.displayTitle }} — {{ SOLAR_EXPORT_FRAMES }} кадров · {{ SOLAR_EXPORT_FPS }} fps · {{ SOLAR_EXPORT_CANVAS.width }}×{{ SOLAR_EXPORT_CANVAS.height }}</h2>
            <h2 v-else>План не выбран</h2>
          </div>
          <button type="button" class="animatic-close" :disabled="solar.busy" aria-label="Закрыть окно экспорта" @click="closeSolarDialog">✕</button>
        </header>
        <div class="animatic-solar-grid">
          <div class="animatic-solar-cell">
            <h3>Первый кадр блока · камера</h3>
            <canvas
              ref="solarBlockingCanvas"
              :width="SOLAR_EXPORT_CANVAS.width"
              :height="SOLAR_EXPORT_CANVAS.height"
              class="animatic-solar-canvas"
              aria-label="Предпросмотр области рендера: серый черновой блокинг"
            ></canvas>
            <label class="animatic-solar-slider">кадр плана
              <input
                type="range"
                :min="0"
                :max="SOLAR_EXPORT_FRAMES - 1"
                step="1"
                :value="solar.previewFrame"
                :disabled="solar.busy"
                aria-label="Кадр плана для предпросмотра"
                @input="solar.previewFrame = Number(($event.target as HTMLInputElement).value)"
              >
              <span>{{ solar.previewFrame + 1 }}/{{ SOLAR_EXPORT_FRAMES }}</span>
            </label>
            <p class="animatic-solar-hint">Ключи фиксируются на время экспорта.</p>
          </div>
          <div class="animatic-solar-cell">
            <h3>Стартовый референс</h3>
            <video
              v-if="previews[solarSegment?.shotId ?? '']?.kind === 'video'"
              ref="solarRefVideo"
              muted
              playsinline
              preload="auto"
              :src="previews[solarSegment?.shotId ?? ''].url"
              class="animatic-solar-video"
              aria-label="Превью шота: кадр для референса"
              @loadeddata="solarCaptureVideoFrame"
              @seeked="solarCaptureVideoFrame"
            ></video>
            <p v-else class="animatic-solar-hint">Нет видео-превью — загрузите свой кадр.</p>
            <canvas
              ref="solarRefCanvas"
              :width="SOLAR_EXPORT_CANVAS.width"
              :height="SOLAR_EXPORT_CANVAS.height"
              class="animatic-solar-canvas"
              aria-label="Референс после cover-кадрирования под вертикальный Solar 640×1152"
            ></canvas>
            <div class="animatic-solar-source">
              <span>{{ solarRefSource === 'file' ? 'Источник: свой файл' : solarRefReady ? `Источник: клип шота · кадр ${solarClipFrame}` : 'Источник: не задан' }}</span>
              <button v-if="solarRefSource === 'file' && previews[solarSegment?.shotId ?? '']?.kind === 'video'" type="button" :disabled="solar.busy" @click="solarUseClipSource">Взять кадр клипа</button>
            </div>
            <label v-if="previews[solarSegment?.shotId ?? '']?.kind === 'video'" class="animatic-solar-slider">кадр клипа
              <input
                type="range"
                min="0"
                :max="Math.max(0.04, solar.clipDuration - 0.04)"
                step="0.04"
                :value="solar.clipTime"
                :disabled="solar.busy || solarRefSource === 'file'"
                aria-label="Ползунок кадра клипа превью"
                @input="solar.clipTime = Number(($event.target as HTMLInputElement).value); solarSeekVideo()"
              >
              <span>{{ solarClipFrame }}</span>
            </label>
            <label class="animatic-solar-slider">центр по горизонтали
              <input
                type="range"
                min="0"
                max="100"
                step="1"
                :value="solar.cropCenter"
                :disabled="solar.busy || !solarCropInfo"
                aria-label="Горизонтальный центр кадрирования"
                @input="solar.cropCenter = Number(($event.target as HTMLInputElement).value)"
              >
              <span>{{ solar.cropCenter }}%</span>
            </label>
            <label class="animatic-solar-file">Заменить референс
              <input type="file" accept="image/*" :disabled="solar.busy" aria-label="Свой кадр референса" @change="onSolarRefFile">
            </label>
            <!-- QA: выбор ячейки из загруженной картинки-раскадровки
                 (в духе Storyboard Agent). Только для своего файла; порядок:
                 ячейка → существующий кроп → передача PNG как в превью. -->
            <div v-if="solarRefSource === 'file'" class="animatic-solar-cells" role="group" aria-label="Ячейка раскадровки">
              <label class="animatic-solar-grid-select">панель
                <select :value="solarGridPreset" :disabled="solar.busy" aria-label="Сетка картинки-раскадровки" @change="solarGridPreset = ($event.target as HTMLSelectElement).value as SolarGridPreset">
                  <option value="whole">Вся картинка</option>
                  <option value="3x2">3×2</option>
                  <option value="2x3">2×3</option>
                  <option value="2x2">2×2</option>
                  <option value="3x3">3×3</option>
                </select>
              </label>
              <div
                v-if="solarGridSpec"
                class="animatic-solar-cell-grid"
                :style="{ gridTemplateColumns: `repeat(${solarGridSpec.cols}, 24px)` }"
                role="group"
                :aria-label="`Ячейки сетки ${solarGridSpec.cols}×${solarGridSpec.rows}`"
              >
                <button
                  v-for="cellIndex in solarGridSpec.cols * solarGridSpec.rows"
                  :key="`solar-cell-${cellIndex}`"
                  type="button"
                  class="animatic-solar-cell-button"
                  :class="{ 'is-selected': solarGridCell === cellIndex - 1 }"
                  :disabled="solar.busy"
                  :aria-pressed="solarGridCell === cellIndex - 1"
                  :title="`Панель ${cellIndex}`"
                  @click="solarGridCell = solarGridCell === cellIndex - 1 ? -1 : cellIndex - 1"
                >{{ cellIndex }}</button>
              </div>
              <p v-if="solarGridSpec" class="animatic-solar-hint">
                {{ solarGridCell >= 0 ? `Ячейка ${solarGridCell + 1} выбрана — дальше кроп и передача как в превью.` : 'Выберите ячейку панели (или «Вся картинка»).' }}
              </p>
            </div>
            <p v-if="solarCropInfo" class="animatic-solar-crop" :class="{ 'is-warning': solarCropInfo.cutWidthPercent > 25 }">
              Кроп {{ Math.round(solarCropInfo.sourceWidth) }}×{{ Math.round(solarCropInfo.sourceHeight) }} → {{ SOLAR_EXPORT_CANVAS.width }}×{{ SOLAR_EXPORT_CANVAS.height }}:
              обрезка {{ solarCropInfo.cutWidthPercent.toFixed(0) }}% ширины{{ solarCropInfo.cutWidthPercent > 25 ? ' — проверьте центр силуэта.' : '.' }}
            </p>
          </div>
        </div>
        <div class="animatic-solar-actions">
          <div class="animatic-solar-status" role="status">
            <template v-if="solar.busy">
              <span v-if="solar.phase === 'render'">Готово кадров: {{ solar.frameDone }}/{{ SOLAR_EXPORT_FRAMES }} — рендерим блокинг…</span>
              <span v-else-if="solar.phase === 'encode'">Кодируем mp4 на сервере ({{ SOLAR_EXPORT_FRAMES }} кадров → {{ SOLAR_EXPORT_FPS }} fps)…</span>
              <span v-else>Импортируем версии в Media Pool…</span>
              <button type="button" class="animatic-solar-cancel" @click="cancelSolarExport">Отменить</button>
            </template>
            <p v-else-if="solar.error" class="animatic-solar-error">{{ solar.error }}</p>
            <p v-else-if="solar.note" class="animatic-solar-note">{{ solar.note }}</p>
            <p v-else class="animatic-solar-hint">
              «Скачать блокинг» сохранит mp4 локально; «Передать в студию» импортирует блокинг и текущий референс
              (PNG 640×1152 с видимым кропом) — задача не создаётся, GPU не задействуется.
            </p>
          </div>
          <div class="animatic-solar-buttons">
            <button type="button" class="animatic-solar-button-main" :disabled="solar.busy || !solarSegment" @click="runSolarExport('download')">Скачать блокинг</button>
            <button
              type="button"
              class="animatic-solar-button-main is-transfer"
              :disabled="solar.busy || !solarSegment || !solarRefReady"
              :title="solarRefReady ? 'Импорт блокинга и первого кадра в Media Pool; задача не создаётся' : 'Референс ещё не готов: дождитесь кадра клипа или загрузите картинку'"
              @click="runSolarExport('transfer')"
            >Передать в студию</button>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.animatic-overlay {
  position: fixed; inset: 0; z-index: 2000; display: grid; grid-template-rows: auto auto minmax(0, 1fr) auto;
  gap: 10px; padding: 12px 18px 12px; overflow: hidden;
  background:
    linear-gradient(90deg, #ffffff08 1px, transparent 1px) 0 0 / 44px 44px,
    linear-gradient(#ffffff08 1px, transparent 1px) 0 0 / 44px 44px,
    radial-gradient(circle at 78% -10%, #24405e55 0, transparent 42%),
    #14161a;
  color: #eef1f5; font-family: Inter, ui-sans-serif, system-ui, sans-serif;
}
/* UIkit перекрашивает заголовки в тёмный: явно белый для всего текста оверлея. */
.animatic-overlay :deep(h1), .animatic-overlay :deep(h2), .animatic-overlay :deep(h3) { color: #f2f5f9; }
.animatic-header { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; border-bottom: 1px solid #2c333d; padding-bottom: 9px; }
.animatic-title { min-width: 0; }
.animatic-eyebrow { display: block; font-size: 10px; font-weight: 700; letter-spacing: .13em; color: #97a1af; }
.animatic-draft-badge { color: #d9a75e; }
.animatic-title h1 { margin: 2px 0 0; font-size: 21px; font-weight: 620; letter-spacing: -.03em; color: #f2f5f9; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.animatic-meta { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-left: auto; color: #97a1af; font-size: 12px; }
.animatic-meta-item { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.animatic-meta-item.is-ok { color: #58c994; } .animatic-meta-item.is-warn { color: #d9a75e; } .animatic-meta-item.is-bad { color: #ed7a87; }
.animatic-duration { color: #b5cff1; font-variant-numeric: tabular-nums; }
.animatic-draft-state { color: #58c994; }
.animatic-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
.animatic-close { border: 1px solid #3a424d; border-radius: 8px; background: transparent; color: #eef1f5; padding: 6px 12px; font-size: 12px; cursor: pointer; }
.animatic-close:hover { border-color: #63a7ff; color: #63a7ff; }

/* Кинолента: карточки «превью слева (~40%, 16:9 целиком) + подписи справа».
   Верхняя фиксированная полоса превью раньше обрезала кузов — теперь весь
   кадр 16:9 помещается в своей колонке; на узких экранах карточки переносятся. */
.animatic-strip { display: flex; gap: 10px; min-height: 0; }
.animatic-shot-card { position: relative; flex: 1 1 0; min-width: 0; display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); border: 1px solid #2c333d; border-radius: 10px; background: #191d23; overflow: hidden; cursor: pointer; }
.animatic-shot-card.is-active { border-color: #63a7ff; box-shadow: 0 0 0 1px #63a7ff55, 0 6px 18px #00000055; }
.animatic-shot-media { aspect-ratio: 16 / 9; align-self: start; background: #0c0e12; overflow: hidden; }
.animatic-shot-media video, .animatic-shot-media img { width: 100%; height: 100%; object-fit: contain; display: block; }
.animatic-shot-empty { color: #6b7480; font-size: 11px; }
.animatic-shot-info { display: grid; gap: 4px; align-content: center; padding: 7px 11px 8px; min-width: 0; }
.animatic-shot-info strong { font-size: 13px; line-height: 1.25; font-weight: 600; color: #f2f5f9; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.animatic-shot-info small { color: #a7b1bf; font-size: 11px; line-height: 1.35; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* QA : статус генерации («Ожидает утверждения» и т.п.) — отдельной
   строкой, без обрезки: CSS больше не режет карточку статусов. */
.animatic-shot-info .animatic-shot-job { color: #8b95a3; white-space: normal; overflow: visible; text-overflow: clip; }
.animatic-open-shot { justify-self: start; border: 0; background: transparent; color: #7db4ff; font-size: 11px; padding: 0; cursor: pointer; }
.animatic-open-shot:hover { text-decoration: underline; color: #a8ccff; }
.animatic-shot-segment { position: absolute; top: 0; left: 0; right: 0; height: 3px; opacity: .9; }
.animatic-empty { margin: 4px 0; color: #97a1af; font-size: 13px; }

.animatic-panels { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; min-height: 0; }
.animatic-panel { display: grid; grid-template-rows: auto auto minmax(0, 1fr); border: 1px solid #2c333d; border-radius: 10px; background: #171a20; min-height: 0; overflow: hidden; }
/* Явный слот канваса — всегда последняя строка 1fr. Без этого класс-пара
   (шапка + канвас) ставил канвас в пустую auto-строку: clientHeight=0 при
   1440×900 (QA-дефект). grid-template-rows: auto auto minmax(0,1fr) + фикс. */
.animatic-panel > .animatic-canvas-slot { grid-row: 3; }
.animatic-panel-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 7px 12px; border-bottom: 1px solid #262c35; }
.animatic-panel-head h2 { margin: 0; font-size: 12.5px; font-weight: 620; letter-spacing: .01em; color: #eef1f5; }
.animatic-zoom { display: flex; gap: 5px; }
.animatic-zoom button { border: 1px solid #3a424d; border-radius: 7px; background: transparent; color: #cdd5df; min-width: 28px; height: 24px; padding: 0 8px; font-size: 12px; cursor: pointer; }
.animatic-zoom button:hover:not(:disabled) { border-color: #63a7ff; color: #63a7ff; }
.animatic-zoom button:disabled { opacity: .4; cursor: not-allowed; }

/* Компактная строка параметров выбранного объекта. */
.animatic-params { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 6px 12px; border-bottom: 1px solid #262c35; background: #14171d; }
.animatic-params label { display: inline-flex; align-items: center; gap: 5px; color: #97a1af; font-size: 11px; white-space: nowrap; }
.animatic-params input { width: 64px; border: 1px solid #3a424d; border-radius: 6px; background: #12151a; color: #eef1f5; padding: 3px 6px; font-size: 11.5px; font-variant-numeric: tabular-nums; }
.animatic-param-button { border: 1px solid #3a424d; border-radius: 7px; background: #1b2027; color: #eef1f5; padding: 3px 9px; font-size: 11px; cursor: pointer; white-space: nowrap; }
.animatic-param-button:hover:not(:disabled) { border-color: #63a7ff; color: #63a7ff; }
.animatic-param-button:disabled { opacity: .4; cursor: not-allowed; }

.animatic-camera-head-tools { display: flex; align-items: center; gap: 10px; }
.animatic-gray-toggle { display: inline-flex; align-items: center; gap: 6px; color: #97a1af; font-size: 11px; cursor: pointer; }
.animatic-cam-control { border: 1px solid #34587e; border-radius: 7px; background: #274565; color: #eef1f5; padding: 4px 10px; font-size: 11.5px; cursor: pointer; white-space: nowrap; }
.animatic-cam-control:hover:not(:disabled) { border-color: #63a7ff; }
.animatic-cam-control.is-on { background: #6a3d2a; border-color: #a05a3a; }
.animatic-cam-control:disabled { opacity: .4; cursor: not-allowed; }

.animatic-canvas-wrap { position: relative; min-height: 0; }
.animatic-canvas-wrap canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; touch-action: none; }
/* QA : границы вертикального кадра Solar (640×1152) — абсолютный слой
   внутри правого wrap (третья строка .animatic-panel), поверх канваса;
   pointer-events none — клики/перетаскивание камеры не перехватываются. */
.animatic-solar-frame { position: absolute; top: 0; bottom: 0; left: 50%; transform: translateX(-50%); aspect-ratio: 640 / 1152; border: 1.5px solid #63a7ffcc; border-radius: 2px; box-shadow: 0 0 0 1px #0b0d1166, 0 0 14px #63a7ff33; pointer-events: none; z-index: 2; }
.animatic-solar-frame-label { position: absolute; top: 4px; left: 50%; transform: translateX(-50%); padding: 1px 7px; border-radius: 5px; background: #10131ae0; border: 1px solid #63a7ff55; color: #9cc4ff; font-size: 9.5px; font-weight: 600; letter-spacing: .04em; white-space: nowrap; }
.animatic-canvas-empty { position: absolute; inset: 0; display: grid; place-items: center; margin: 0; color: #59616d; font-size: 12px; }
.animatic-plan-hint { position: absolute; left: 8px; bottom: 6px; margin: 0; padding: 2px 8px; border-radius: 6px; background: #10131acc; color: #8b95a3; font-size: 10px; pointer-events: none; }
.animatic-cam-hint { position: absolute; left: 8px; bottom: 6px; right: 8px; margin: 0; padding: 4px 9px; border-radius: 7px; background: #10131ae0; border: 1px solid #a05a3a66; color: #e8cbb8; font-size: 10.5px; pointer-events: none; }

.animatic-transport { display: grid; gap: 7px; border-top: 1px solid #2c333d; padding-top: 9px; }
.animatic-controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.animatic-transport-button { border: 1px solid #3a424d; border-radius: 8px; background: #1b2027; color: #eef1f5; padding: 5px 11px; font-size: 12px; cursor: pointer; }
.animatic-transport-button:hover:not(:disabled) { border-color: #63a7ff; }
.animatic-transport-button:disabled { opacity: .4; cursor: not-allowed; }
.animatic-transport-button.is-play { background: #274565; border-color: #34587e; min-width: 92px; }
.animatic-frame-field { display: inline-flex; align-items: center; gap: 7px; color: #97a1af; font-size: 12px; }
.animatic-frame-field input { width: 76px; border: 1px solid #3a424d; border-radius: 7px; background: #12151a; color: #eef1f5; padding: 4px 8px; font-size: 12px; font-variant-numeric: tabular-nums; }
.animatic-frame-total { font-variant-numeric: tabular-nums; }
.animatic-timecode { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; color: #b5cff1; letter-spacing: .06em; font-variant-numeric: tabular-nums; }
.animatic-draft-tools { display: flex; gap: 6px; margin-left: auto; }

/* Сегменты планов выровняны над дорожками: та же колонка имён, затем ось кадров.
   Подпись «01 · Передние ¾» — читаемый размер, активный сегмент от кадра. */
.animatic-segment-row { display: grid; grid-template-columns: 138px minmax(0, 1fr); align-items: center; height: 22px; }
.animatic-segment-title { font-size: 10.5px; color: #8b95a3; }
.animatic-segments { display: flex; gap: 2px; height: 22px; min-width: 0; }
.animatic-segment { border: 0; border-radius: 4px; min-width: 0; overflow: hidden; opacity: .55; cursor: pointer; padding: 0; }
.animatic-segment.is-active { opacity: 1; outline: 1px solid #eef1f5; }
.animatic-segment span { display: block; font-size: 10.5px; line-height: 22px; color: #10131a; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; padding: 0 6px; }

.animatic-tracks { position: relative; display: grid; gap: 3px; padding: 3px 0 2px; cursor: crosshair; touch-action: none; user-select: none; }
.animatic-track-row { display: grid; grid-template-columns: 138px minmax(0, 1fr); align-items: center; }
.animatic-track-row.is-selected .animatic-track-name { color: #ffd75e; }
.animatic-track-row.is-hidden { opacity: .45; }
.animatic-track-label { display: flex; align-items: center; gap: 4px; font-size: 11px; font-weight: 600; min-width: 0; padding-right: 8px; }
.animatic-track-toggle { border: 0; background: transparent; color: inherit; font-size: 11px; padding: 0 1px; cursor: pointer; line-height: 1; }
.animatic-track-name { border: 0; background: transparent; color: inherit; font-size: 11px; font-weight: 600; padding: 0; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.animatic-track-lane { position: relative; height: 16px; border-radius: 5px; background: #1b202766; border: 1px solid #262c35; }
.animatic-key { position: absolute; top: 50%; width: 8px; height: 8px; margin: -4px 0 0 -4px; background: #12151a; border: 1.5px solid #63a7ff; transform: rotate(45deg); cursor: pointer; }
.animatic-key.is-current { background: #ffd75e; box-shadow: 0 0 5px #ffd75e88; }
.animatic-cursor { position: absolute; top: 0; bottom: 0; width: 1.5px; margin-left: -.75px; background: #ed7a87; box-shadow: 0 0 6px #ed7a8788; pointer-events: none; }

@media (max-width: 1100px) {
  .animatic-overlay { overflow-y: auto; grid-template-rows: auto auto auto auto; }
  .animatic-panels { grid-template-columns: 1fr; }
  .animatic-panel { min-height: 300px; }
  .animatic-strip { flex-wrap: wrap; }
  .animatic-shot-card { flex: 1 1 260px; }
  .animatic-draft-tools { margin-left: 0; }
}

/* «В Solar»: кнопка в шапке и диалог экспорта.
   Два вертикальных превью одного размера рядом на одном уровне: чёткая
   граница точной области 640×1152, ползунки под превью, компактный источник
   под референсом; на макетах высотой 720 размеры ужимаются, кнопки видны. */
/* «В Solar»: ключевая кнопка шапки — контрастная полоса слева и
   насыщенный фон, чтобы путь «раскадровка → Solar» читался сразу. */
.animatic-solar-button { position: relative; overflow: hidden; border: 1px solid #63a7ff; border-radius: 8px; background: linear-gradient(180deg, #2f6fdb, #255294); color: #ffffff; padding: 6px 13px 6px 19px; font-size: 12px; font-weight: 700; letter-spacing: .01em; cursor: pointer; white-space: nowrap; box-shadow: 0 2px 10px #63a7ff2e; }
.animatic-solar-button::before { content: ''; position: absolute; left: 0; top: 0; bottom: 0; width: 5px; background: linear-gradient(180deg, #ffd75e, #e8a83d); }
.animatic-solar-button:hover:not(:disabled) { border-color: #9cc4ff; background: linear-gradient(180deg, #3b7ceb, #2b5ca6); }
.animatic-solar-button:disabled { opacity: .45; cursor: default; box-shadow: none; }
.animatic-solar-backdrop { position: fixed; inset: 0; z-index: 2100; display: grid; place-items: center; padding: 14px; background: #0b0d11cc; backdrop-filter: blur(2px); }
.animatic-solar-dialog { width: min(880px, 100%); max-height: 94vh; overflow-y: auto; display: grid; gap: 10px; border: 1px solid #2c333d; border-radius: 12px; background: #171a20; padding: 12px 16px; box-shadow: 0 18px 50px #000000aa; }
.animatic-solar-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; border-bottom: 1px solid #2c333d; padding-bottom: 7px; }
.animatic-solar-head h2 { margin: 3px 0 0; font-size: 14.5px; font-weight: 620; color: #f2f5f9; }
.animatic-solar-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; align-items: start; }
.animatic-solar-cell { display: grid; gap: 6px; align-content: start; min-width: 0; justify-items: center; }
.animatic-solar-cell h3 { margin: 0; font-size: 12px; font-weight: 600; color: #b5cff1; letter-spacing: .02em; justify-self: start; }
/* Превью одного размера: высота задаёт форму, ширина выводится из 640:1152.
   Border — чёткая граница точной области рендера, без object-fit-искажений. */
.animatic-solar-canvas { display: block; width: auto; height: min(40vh, 320px); aspect-ratio: 640 / 1152; max-width: 100%; border: 1px solid #4a5568; border-radius: 5px; background: #101318; box-shadow: 0 4px 16px #00000059; }
.animatic-solar-video { width: 100%; max-width: 320px; max-height: 110px; object-fit: contain; border: 1px solid #2c333d; border-radius: 6px; background: #0c0e12; }
.animatic-solar-source { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: center; font-size: 10.5px; color: #97a1af; text-align: center; }
.animatic-solar-source button { border: 1px solid #3a424d; border-radius: 6px; background: transparent; color: #9cc4ff; font-size: 10.5px; padding: 2px 8px; cursor: pointer; }
.animatic-solar-source button:hover:not(:disabled) { border-color: #63a7ff; }
.animatic-solar-slider { display: flex; align-items: center; gap: 8px; width: 100%; font-size: 11px; color: #a7b1bf; }
.animatic-solar-slider input[type="range"] { flex: 1; min-width: 0; accent-color: #63a7ff; }
.animatic-solar-slider span { font-variant-numeric: tabular-nums; color: #b5cff1; white-space: nowrap; }
.animatic-solar-file { display: flex; align-items: center; gap: 8px; width: 100%; font-size: 11px; color: #a7b1bf; }
.animatic-solar-file input { font-size: 11px; color: #a7b1bf; max-width: 100%; }
/* QA : компактный выбор ячейки раскадровки (селектор сетки + кнопки
   с номерами). Только для своего файла; окно диалога не расширяется. */
.animatic-solar-cells { display: grid; gap: 5px; justify-items: center; width: 100%; }
.animatic-solar-grid-select { display: inline-flex; align-items: center; gap: 7px; font-size: 11px; color: #a7b1bf; }
.animatic-solar-grid-select select { border: 1px solid #3a424d; border-radius: 6px; background: #12151a; color: #eef1f5; font-size: 11px; padding: 2px 6px; }
.animatic-solar-cell-grid { display: grid; gap: 4px; justify-content: center; }
.animatic-solar-cell-button { width: 24px; height: 22px; border: 1px solid #3a424d; border-radius: 5px; background: #1b2027; color: #cdd5df; font-size: 10.5px; font-weight: 600; line-height: 1; cursor: pointer; padding: 0; font-variant-numeric: tabular-nums; }
.animatic-solar-cell-button:hover:not(:disabled) { border-color: #63a7ff; color: #9cc4ff; }
.animatic-solar-cell-button.is-selected { border-color: #ffd75e; background: #3a3320; color: #ffd75e; box-shadow: 0 0 6px #ffd75e44; }
.animatic-solar-cell-button:disabled { opacity: .45; cursor: default; }
.animatic-solar-hint { margin: 0; font-size: 10.5px; color: #97a1af; text-align: center; }
.animatic-solar-crop { margin: 0; font-size: 10.5px; color: #58c994; text-align: center; }
.animatic-solar-crop.is-warning { color: #d9a75e; }
.animatic-solar-actions { display: grid; gap: 8px; border-top: 1px solid #2c333d; padding-top: 9px; }
.animatic-solar-status { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 11.5px; color: #b5cff1; min-height: 20px; }
.animatic-solar-status p { margin: 0; }
.animatic-solar-error { color: #ed7a87; }
.animatic-solar-note { color: #58c994; }
.animatic-solar-cancel { border: 1px solid #ed7a8766; border-radius: 7px; background: transparent; color: #ed7a87; padding: 3px 10px; font-size: 11px; cursor: pointer; }
.animatic-solar-cancel:hover { border-color: #ed7a87; }
.animatic-solar-buttons { display: flex; gap: 8px; flex-wrap: wrap; }
.animatic-solar-button-main { border: 1px solid #3a424d; border-radius: 8px; background: #1d232b; color: #eef1f5; padding: 8px 14px; font-size: 12.5px; font-weight: 600; cursor: pointer; }
.animatic-solar-button-main:hover:not(:disabled) { border-color: #63a7ff; }
.animatic-solar-button-main:disabled { opacity: .45; cursor: default; }
.animatic-solar-button-main.is-transfer { border-color: #58c99466; background: #58c9941a; color: #7fd9ae; }
.animatic-solar-button-main.is-transfer:hover:not(:disabled) { border-color: #58c994; }
/* VIEWPORT-высота 720 (Mac): ужимаем превью и отступы, кнопки остаются видимыми. */
@media (max-height: 800px) {
  .animatic-solar-dialog { padding: 9px 12px; gap: 8px; }
  .animatic-solar-canvas { height: min(33vh, 252px); }
  .animatic-solar-video { max-height: 84px; }
  .animatic-solar-cell { gap: 5px; }
}
@media (max-width: 760px) {
  .animatic-solar-grid { grid-template-columns: 1fr; }
}
</style>
