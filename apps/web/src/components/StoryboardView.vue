<script setup lang="ts">
/**
 * полноэкранный редактор раскадровки (тёмный, в духе
 * монтажных приложений). HTTP-слой: props.fetchImpl (авторизованный fetch
 * из App.vue); чистые функции и типы — ../storyboard. При открытии делаются
 * только GET-чтения: данные реального проекта Director не пишутся.
 */
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import StoryboardResults from './StoryboardResults.vue';
import {
  MAX_REFERENCE_ASSETS, MAX_SIZE, MIN_SIZE, SIZE_STEP,
  PROMPT_SECTION_KEYS, PROMPT_SECTION_LABELS,
  type SBAsset, type SBBoard, type SBBoardSummary, type SBOperation, type SBShot, type SBShotDraft, type SBStatus,
  assetBlobKey, assetRoleLabel, clampBox, continuationModeLabel, draftFromShot, formatSeconds, formatTimecode,
  isTerminalOperationState, operationIsActive, operationStateLabel, shotDraftChanges, shotDraftPayload,
  shotPromptReady, snapToMultipleOf32, sourceBlobKey, storyboardApi, storyboardErrorText, totalDuration,
} from '../storyboard';

const props = defineProps<{
  projectId: string;
  initialBoardId?: string;
  fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}>();
const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'board-change', boardId: string): void;
}>();

// ——— Состояние загрузки ———
const status = ref<SBStatus | null>(null);
const statusFailed = ref(false);
const boards = ref<SBBoardSummary[]>([]);
const boardsError = ref('');
const boardId = ref(props.initialBoardId ?? '');
const board = ref<SBBoard | null>(null);
const boardError = ref('');
const loadingBoard = ref(false);
const busy = ref(false);
const message = ref('');
const conflict = ref(false);
const activeShotKey = ref('');
const approveConfirm = ref(false);
const probeResult = ref('');

const enabled = computed(() => status.value?.enabled === true);
const totalSeconds = computed(() => totalDuration(board.value?.shots ?? []));

type ApiResult = { ok: boolean; status: number; data: Record<string, unknown> | null };
async function api(path: string, init: RequestInit = {}): Promise<ApiResult> {
  try {
    const response = await props.fetchImpl(path, { headers: { 'content-type': 'application/json' }, ...init });
    const text = await response.text();
    let data: Record<string, unknown> | null = null;
    try { data = text ? JSON.parse(text) as Record<string, unknown> : null; } catch { data = null; }
    return { ok: response.ok, status: response.status, data };
  } catch (error) {
    return { ok: false, status: 0, data: { code: 'NETWORK', message: String(error) } };
  }
}
function errorText(data: Record<string, unknown> | null): string {
  if (!data) return 'Сервер вернул пустой ответ.';
  return storyboardErrorText(String(data.code ?? 'SB_REJECTED'), data.message ? String(data.message) : undefined);
}

// ——— Blob-кеш: исходник и ассеты скачиваются один раз на хеш ———
const blobUrls = new Map<string, string>();
const blobRequests = new Map<string, Promise<string | null>>();
const sourceUrl = ref('');
const assetUrls = reactive<Record<string, string>>({});

async function fetchBlobUrl(key: string, path: string): Promise<string | null> {
  const cached = blobUrls.get(key);
  if (cached) return cached;
  const pending = blobRequests.get(key);
  if (pending) return pending;
  const request = (async () => {
    try {
      const response = await props.fetchImpl(path);
      if (!response.ok) return null;
      const buffer = await response.arrayBuffer();
      const url = URL.createObjectURL(new Blob([buffer], { type: 'image/png' }));
      blobUrls.set(key, url);
      return url;
    } catch { return null; }
  })();
  blobRequests.set(key, request);
  const url = await request;
  blobRequests.delete(key);
  return url;
}
function clearBlobs() {
  for (const url of blobUrls.values()) URL.revokeObjectURL(url);
  blobUrls.clear();
  for (const key of Object.keys(assetUrls)) delete assetUrls[key];
  sourceUrl.value = '';
}

async function syncMedia() {
  const current = board.value;
  if (!current) return;
  if (current.source && current.source.width > 0 && current.source.height > 0) {
    const key = sourceBlobKey(current.boardId, current.source.sha256);
    const url = await fetchBlobUrl(key, storyboardApi.assetBytes(current.boardId, 'source'));
    if (board.value?.boardId === current.boardId && sourceBlobKey(current.boardId, current.source?.sha256) === key) sourceUrl.value = url ?? '';
  } else if (board.value?.boardId === current.boardId) {
    sourceUrl.value = '';
  }
  for (const asset of current.assets) {
    if (assetUrls[asset.id]) continue;
    const key = assetBlobKey(current.boardId, asset.id, asset.sha256);
    const url = await fetchBlobUrl(key, storyboardApi.assetBytes(current.boardId, asset.id));
    if (board.value?.boardId === current.boardId && url) assetUrls[asset.id] = url;
  }
}

// ——— Чтение: статус, список досок, доска ———
async function loadStatus() {
  const result = await api(storyboardApi.status());
  if (result.ok && result.data) { status.value = result.data as unknown as SBStatus; statusFailed.value = false; }
  else { status.value = null; statusFailed.value = true; }
}
async function loadBoards() {
  if (!props.projectId) { boards.value = []; boardsError.value = 'Проект не выбран: откройте раскадровку из студии с проектом.'; return; }
  const result = await api(storyboardApi.boards(props.projectId));
  if (result.ok && result.data) {
    boards.value = (result.data.boards ?? []) as SBBoardSummary[];
    boardsError.value = '';
  } else {
    boards.value = [];
    boardsError.value = result.status === 404 ? 'Проект не найден на сервере.' : errorText(result.data);
  }
}
async function loadBoard(id: string, silent = false) {
  if (!id) { board.value = null; return; }
  loadingBoard.value = true;
  const result = await api(storyboardApi.board(id));
  loadingBoard.value = false;
  if (!result.ok || !result.data) {
    board.value = null;
    boardError.value = result.status === 404 ? 'Доска не найдена.' : errorText(result.data);
    return;
  }
  boardError.value = '';
  board.value = result.data as unknown as SBBoard;
  if (!silent) { conflict.value = false; }
  const shots = board.value.shots;
  if (!shots.some((shot) => shot.id === activeShotKey.value)) activeShotKey.value = shots[0]?.id ?? '';
  await syncMedia();
  const operation = board.value.operation;
  if (operation?.id && !isTerminalOperationState(String(operation.status ?? ''))) startPolling(operation.id);
}
function reloadBoard() { return loadBoard(boardId.value); }

// ——— Операции (очередь, прогресс, отмена) ———
const operation = ref<SBOperation | null>(null);
const operationVisible = ref(false);
const writeQueue = ref<string[]>([]);
let pollTimer: number | null = null;
let pollingId = '';

function stopPolling() {
  if (pollTimer !== null) { window.clearInterval(pollTimer); pollTimer = null; }
  pollingId = '';
}
async function pollOperationOnce(id: string) {
  const result = await api(storyboardApi.operation(id));
  if (!result.ok || !result.data) return;
  const next = result.data as unknown as SBOperation;
  if (pollingId && next.operationId !== pollingId && !isTerminalOperationState(next.state)) return;
  operation.value = next;
  operationVisible.value = true;
  if (!isTerminalOperationState(next.state)) return;
  stopPolling();
  if (next.state === 'succeeded') {
    message.value = next.kind === 'analyse'
      ? `Анализ завершён: ${board.value?.shots.length ?? 0} планов, ревизия ${board.value?.revision ?? '—'}.`
      : `Промпт ${next.shotId ?? ''} готов.`.trim();
    await loadBoard(boardId.value, true);
  } else {
    message.value = storyboardErrorText(next.error?.code ?? 'SB_REJECTED', next.error?.message);
  }
  pumpWriteQueue();
}
function startPolling(id: string) {
  stopPolling();
  pollingId = id;
  void pollOperationOnce(id);
  pollTimer = window.setInterval(() => { void pollOperationOnce(id); }, 1500);
}
async function cancelOperation() {
  if (!operation.value) return;
  const result = await api(storyboardApi.cancelOperation(operation.value.operationId), { method: 'POST' });
  if (!result.ok) message.value = errorText(result.data);
  else message.value = 'Отмена запрошена.';
}

async function writeShot(shotKey: string) {
  if (!board.value) return;
  busy.value = true;
  const result = await api(storyboardApi.writeShot(board.value.boardId, shotKey), { method: 'POST' });
  busy.value = false;
  if (!result.ok || !result.data) { message.value = errorText(result.data); return; }
  startPolling(String(result.data.operationId));
}
function writeOnePrompt() {
  if (!activeShot.value) return;
  void writeShot(activeShot.value.id);
}
function writeAllPrompts() {
  const shots = board.value?.shots ?? [];
  const pending = shots.filter((shot) => !shotPromptReady(shot, current.basisByShot?.[shot.id] ?? null)).map((shot) => shot.id);
  if (!pending.length) { message.value = 'Все промпты уже готовы.'; return; }
  writeQueue.value = pending;
  message.value = `Очередь записи: ${pending.length} планов.`;
  pumpWriteQueue();
}
function pumpWriteQueue() {
  if (operation.value && operationIsActive(operation.value.state)) return;
  const next = writeQueue.value.shift();
  if (!next) return;
  void writeShot(next);
}

// ——— Создание досок: пример, чистая, своё изображение ———
async function createBoard(source: 'example' | 'blank' | 'image', image?: { contentBase64: string; name: string }) {
  if (!props.projectId) { message.value = 'Сначала выберите проект.'; return; }
  if (!enabled.value) { message.value = 'Storyboard Agent выключен на сервере.'; return; }
  busy.value = true;
  const body: Record<string, unknown> = { projectId: props.projectId, source };
  if (source === 'blank') { body.title = 'Чистая доска'; body.width = 960; body.height = 544; }
  if (image) body.image = image;
  const result = await api(storyboardApi.createBoard(), { method: 'POST', body: JSON.stringify(body) });
  busy.value = false;
  if (!result.ok || !result.data) { message.value = errorText(result.data); return; }
  const created = result.data as unknown as { boardId: string };
  await loadBoards();
  selectBoard(created.boardId);
  message.value = source === 'example' ? 'Пример «The Next Stop» загружен.' : source === 'blank' ? 'Чистая доска создана: добавьте шоты вручную.' : 'Доска из вашего изображения создана.';
}
function selectBoard(id: string) {
  if (id === boardId.value && board.value) return;
  clearBlobs();
  stopPolling();
  operation.value = null;
  operationVisible.value = false;
  writeQueue.value = [];
  boardId.value = id;
  emit('board-change', id);
  void loadBoard(id);
}
watch(() => props.initialBoardId, (value) => { if (value) { boardId.value = value; void loadBoard(value); } });
watch(() => props.projectId, async () => {
  await loadBoards();
  if (!board.value || !boards.value.some((item) => item.boardId === boardId.value)) {
    const first = boards.value[0]?.boardId ?? '';
    if (first) selectBoard(first); else { boardId.value = ''; board.value = null; }
  }
});

// ——— Файлы: PNG/JPEG, лимит из статуса сервера (запасной 12 MiB), base64 ———
const FALLBACK_MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const maxImageBytes = computed(() => {
  const value = status.value?.maxImageBytes;
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : FALLBACK_MAX_IMAGE_BYTES;
});
function maxImageMiB(): string { return String(Math.round(maxImageBytes.value / (1024 * 1024))); }
function isImageFile(file: File): boolean { return file.type === 'image/png' || file.type === 'image/jpeg'; }
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(reader.error ?? new Error('read error'));
    reader.readAsDataURL(file);
  });
}
async function importImageFile(file: File) {
  if (!isImageFile(file)) { message.value = 'Нужен PNG или JPEG.'; return; }
  if (file.size > maxImageBytes.value) { message.value = `Файл больше ${maxImageMiB()} MiB — лимит импорта.`; return; }
  busy.value = true;
  try {
    const contentBase64 = await fileToBase64(file);
    await createBoard('image', { contentBase64, name: file.name });
  } finally { busy.value = false; }
}
const dropActive = ref(false);
async function onDrop(event: DragEvent) {
  dropActive.value = false;
  const file = event.dataTransfer?.files?.[0];
  if (file) await importImageFile(file);
}

// ——— Утверждение, экспорт, модель, анализ ———
async function toggleApprove() {
  if (!board.value) return;
  busy.value = true;
  const result = await api(storyboardApi.approve(board.value.boardId), { method: 'POST', body: JSON.stringify({ approved: !board.value.approved }) });
  busy.value = false;
  if (!result.ok) { message.value = errorText(result.data); return; }
  message.value = board.value.approved ? 'Утверждение снято.' : 'Доска утверждена: анализ не перезапишет её без подтверждения.';
  await loadBoards();
  await reloadBoard();
}
async function exportPlan() {
  if (!board.value) return;
  const result = await api(storyboardApi.exportPlan(board.value.boardId));
  if (!result.ok || !result.data) { message.value = errorText(result.data); return; }
  const blob = new Blob([JSON.stringify(result.data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `storyboard-${board.value.boardId.slice(0, 8)}-r${board.value.revision ?? 0}.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}
async function probeModel() {
  if (!board.value) return;
  busy.value = true;
  probeResult.value = '';
  const result = await api(storyboardApi.probe(board.value.boardId), { method: 'POST' });
  busy.value = false;
  if (!result.ok || !result.data) { probeResult.value = errorText(result.data); return; }
  probeResult.value = `Модель отвечает: ${String(result.data.model ?? '—')} · ${String(result.data.response ?? '').slice(0, 120)}`;
}
async function analyseBoard() {
  if (!board.value) return;
  if (board.value.approved && !approveConfirm.value) { approveConfirm.value = true; return; }
  approveConfirm.value = false;
  busy.value = true;
  const result = await api(storyboardApi.analyse(board.value.boardId), { method: 'POST', body: JSON.stringify({ overwriteApproved: true }) });
  busy.value = false;
  if (!result.ok || !result.data) { message.value = errorText(result.data); return; }
  startPolling(String(result.data.operationId));
}

// ——— Черновики планов: живут по ключу шота, переключение не теряет правки ———
const drafts = reactive<Record<string, SBShotDraft>>({});
const promptDrafts = reactive<Record<string, Record<string, string>>>({});
const activeShot = computed<SBShot | null>(() => board.value?.shots.find((shot) => shot.id === activeShotKey.value) ?? null);
const draft = computed<SBShotDraft | null>(() => (activeShot.value ? draftFor(activeShot.value) : null));
const draftChanges = computed<string[]>(() => (draft.value && activeShot.value ? shotDraftChanges(draft.value, activeShot.value) : []));
const activeBasis = computed<string | null>(() => {
  const shots = board.value;
  if (!shots || !activeShot.value) return null;
  return shots.basisByShot?.[activeShot.value.id] ?? null;
});

function draftFor(shot: SBShot): SBShotDraft {
  if (!drafts[shot.id]) drafts[shot.id] = draftFromShot(shot);
  return drafts[shot.id];
}
function promptFor(shot: SBShot): Record<string, string> {
  if (!promptDrafts[shot.id]) {
    const sections = (shot.prompt?.sections ?? {}) as Record<string, unknown>;
    const initial: Record<string, string> = {};
    for (const key of PROMPT_SECTION_KEYS) initial[key] = typeof sections[key] === 'string' ? (sections[key] as string) : '';
    promptDrafts[shot.id] = initial;
  }
  return promptDrafts[shot.id];
}
function selectShot(key: string) { activeShotKey.value = key; inspectorTab.value = 'plan'; }
/**
 * Превью плана на киноленте: среди reference_asset_ids сначала ассет с ролью
 * shot/keyframe (кадр плана), иначе первый существующий на доске.
 */
function stripThumbAssetId(shot: SBShot): string {
  const ids = shot.reference_asset_ids ?? [];
  if (!ids.length) return '';
  const assets = board.value?.assets ?? [];
  const roleOf = (assetId: string): string => String(assets.find((asset) => asset.id === assetId)?.role ?? '');
  return ids.find((assetId) => { const role = roleOf(assetId); return role === 'shot' || role === 'keyframe'; }) ?? ids[0];
}
/** Ассет-кадр текущего плана: его рамка на холсте в режиме просмотра. */
const activeShotFrameAssetId = computed(() => {
  const shot = activeShot.value;
  return shot ? stripThumbAssetId(shot) : '';
});
function stepShot(delta: number) {
  const shots = board.value?.shots ?? [];
  if (!shots.length) return;
  const index = shots.findIndex((shot) => shot.id === activeShotKey.value);
  const next = shots[(index + delta + shots.length) % shots.length];
  if (next) activeShotKey.value = next.id;
}

function handleMutationFailure(result: ApiResult) {
  if (result.status === 409) conflict.value = true;
  message.value = errorText(result.data);
}

async function saveActiveDraft() {
  const current = board.value;
  const shot = activeShot.value;
  const currentDraft = draft.value;
  if (!current || !shot || !currentDraft) return;
  const changed = shotDraftChanges(currentDraft, shot);
  if (!changed.length) { message.value = 'Изменений нет.'; return; }
  busy.value = true;
  const result = await api(storyboardApi.updateShot(current.boardId, shot.id), {
    method: 'PATCH',
    body: JSON.stringify({ changes: shotDraftPayload(currentDraft, changed), expectedRevision: current.revision ?? undefined }),
  });
  busy.value = false;
  if (!result.ok) { handleMutationFailure(result); return; }
  delete drafts[shot.id];
  message.value = `План ${shot.id} сохранён, ревизия ${String((result.data as { revision?: number })?.revision ?? '—')}.`;
  await loadBoard(boardId.value, true);
}

async function addShotManually() {
  const current = board.value;
  if (!current) return;
  busy.value = true;
  const number = current.shots.length + 1;
  const body = {
    shot: {
      title: `План ${String(number).padStart(3, '0')}`,
      durationSeconds: 2,
      width: snapToMultipleOf32(current.source?.width || 960),
      height: snapToMultipleOf32(current.source?.height || 544),
      continuationMode: 'none',
      referenceAssetIds: [],
    },
    expectedRevision: current.revision ?? undefined,
  };
  const result = await api(storyboardApi.addShot(current.boardId), { method: 'POST', body: JSON.stringify(body) });
  busy.value = false;
  if (!result.ok || !result.data) { handleMutationFailure(result); return; }
  const shotId = String((result.data as { shotId?: string }).shotId ?? '');
  message.value = `Добавлен план ${shotId}.`;
  await loadBoard(boardId.value, true);
  if (shotId) activeShotKey.value = shotId;
}

async function savePrompt() {
  const current = board.value;
  const shot = activeShot.value;
  if (!current || !shot) return;
  const sections = promptFor(shot);
  for (const key of PROMPT_SECTION_KEYS) {
    if (!(sections[key] ?? '').trim()) { message.value = `Секция «${PROMPT_SECTION_LABELS[key]}» пуста: все шесть должны быть непустыми.`; return; }
  }
  if (!activeBasis.value) { message.value = 'Для этого плана нет basis: сначала нажмите «Написать для плана».'; return; }
  busy.value = true;
  const result = await api(storyboardApi.setPrompt(current.boardId), {
    method: 'POST',
    body: JSON.stringify({ shotId: shot.id, sections, expectedBasis: activeBasis.value }),
  });
  busy.value = false;
  if (!result.ok) { handleMutationFailure(result); return; }
  delete promptDrafts[shot.id];
  message.value = `Промпт ${shot.id} сохранён.`;
  await loadBoard(boardId.value, true);
}

// ——— Референсы: порядок, свой файл, кроп, редактирование, основной кадр ———
function toggleReference(assetId: string) {
  const shot = activeShot.value;
  const currentDraft = draft.value;
  if (!shot || !currentDraft) return;
  const list = currentDraft.referenceAssetIds;
  const index = list.indexOf(assetId);
  if (index >= 0) list.splice(index, 1);
  else if (list.length < MAX_REFERENCE_ASSETS) list.push(assetId);
  else message.value = `Не больше ${MAX_REFERENCE_ASSETS} референсов на план.`;
}
function moveReference(index: number, delta: number) {
  const currentDraft = draft.value;
  if (!currentDraft) return;
  const list = currentDraft.referenceAssetIds;
  const target = index + delta;
  if (target < 0 || target >= list.length) return;
  const [item] = list.splice(index, 1);
  list.splice(target, 0, item);
}
function removeReference(index: number) { draft.value?.referenceAssetIds.splice(index, 1); }

const cropMode = ref(false);
const cropBox = ref<[number, number, number, number] | null>(null);
const cropName = ref('');
const cropRole = ref<SBAsset['role']>('character');
const cropError = ref('');
async function createCropAsset() {
  const current = board.value;
  if (!current || !cropBox.value) return;
  if (!cropName.value.trim()) { cropError.value = 'Укажите имя референса.'; return; }
  busy.value = true;
  const result = await api(storyboardApi.cropAsset(current.boardId), {
    method: 'POST',
    body: JSON.stringify({ box: cropBox.value, name: cropName.value.trim(), role: cropRole.value }),
  });
  busy.value = false;
  if (!result.ok) { cropError.value = errorText(result.data); return; }
  cropBox.value = null;
  cropName.value = '';
  cropError.value = '';
  cropMode.value = false;
  message.value = 'Кроп добавлен как референс.';
  await loadBoard(boardId.value, true);
}

const detailFile = ref<File | null>(null);
const detailName = ref('');
const detailRole = ref<SBAsset['role']>('prop');
const detailError = ref('');
async function importDetailReference() {
  const current = board.value;
  const shot = activeShot.value;
  if (!current || !shot) { detailError.value = 'Выберите план.'; return; }
  const file = detailFile.value;
  if (!file) { detailError.value = 'Выберите PNG/JPEG.'; return; }
  if (!isImageFile(file)) { detailError.value = 'Нужен PNG или JPEG.'; return; }
  if (file.size > maxImageBytes.value) { detailError.value = `Файл больше ${maxImageMiB()} MiB.`; return; }
  busy.value = true;
  let contentBase64: string;
  try { contentBase64 = await fileToBase64(file); } catch { detailError.value = 'Не удалось прочитать файл.'; busy.value = false; return; }
  const result = await api(storyboardApi.detailReference(current.boardId, shot.id), {
    method: 'POST',
    body: JSON.stringify({ image: { contentBase64, name: file.name }, ...(detailName.value.trim() ? { name: detailName.value.trim() } : {}), role: detailRole.value }),
  });
  busy.value = false;
  if (!result.ok) { detailError.value = errorText(result.data); return; }
  detailFile.value = null;
  detailName.value = '';
  detailError.value = '';
  message.value = `Деталь-референс импортирован (${shot.id}).`;
  await loadBoard(boardId.value, true);
}

const editingAssetId = ref('');
const editing = reactive({ name: '', role: 'character' as SBAsset['role'], description: '', characterName: '' });
function startEditAsset(asset: SBAsset) {
  editingAssetId.value = asset.id;
  editing.name = asset.name ?? '';
  editing.role = (asset.role as SBAsset['role']) ?? 'character';
  editing.description = asset.description ?? '';
  editing.characterName = asset.character_name ?? '';
}
async function saveAssetEdit() {
  const current = board.value;
  if (!current || !editingAssetId.value) return;
  busy.value = true;
  const result = await api(storyboardApi.updateAsset(current.boardId, editingAssetId.value), {
    method: 'PATCH',
    body: JSON.stringify({ changes: { name: editing.name, role: editing.role, description: editing.description, characterName: editing.characterName } }),
  });
  busy.value = false;
  if (!result.ok) { message.value = errorText(result.data); return; }
  editingAssetId.value = '';
  message.value = 'Референс обновлён.';
  await loadBoard(boardId.value, true);
}
async function selectKeyframe(assetId: string) {
  const current = board.value;
  const shot = activeShot.value;
  if (!current || !shot) return;
  if (!shot.reference_asset_ids.includes(assetId)) { message.value = 'Сначала добавьте этот референс в план.'; return; }
  busy.value = true;
  const result = await api(storyboardApi.selectKeyframe(current.boardId, shot.id), {
    method: 'POST',
    body: JSON.stringify({ sourceAssetId: assetId, selectedAssetId: assetId, expectedRevision: current.revision ?? undefined }),
  });
  busy.value = false;
  if (!result.ok) { handleMutationFailure(result); return; }
  message.value = `Кадр ${shot.id}: выбран текущий референс.`;
  await loadBoard(boardId.value, true);
}

// ——— Просмотрщик: fit, зум колесом, панорама, рисование кропа ———
const inspectorTab = ref<'plan' | 'refs' | 'prompt' | 'results'>('plan');
const viewer = reactive({ scale: 1, tx: 0, ty: 0 });
// Обратный масштаб для рамок внутри .sb-transform-layer: даёт ~2 экранных
// пикселя при любом зуме (рамка 1px иначе схлопывается в 0.07px на больших
// изображениях). Пробрасывается в CSS как --sb-inv-scale.
const sbInvScale = computed(() => String(1 / viewer.scale));
const canvasWrap = ref<HTMLElement | null>(null);
const natural = reactive({ width: 0, height: 0 });
const panState = ref<'none' | 'pan' | 'crop'>('none');
const cropStart = reactive({ x: 0, y: 0 });
const cropCurrent = reactive({ x: 0, y: 0 });
const highlightAssetId = ref('');
// Режим «вписать»: при ресайзе окна холст пересчитывает fit, пока зум не тронули вручную.
const fitMode = ref(true);
let fitResizeObserver: ResizeObserver | null = null;

function onImageLoad(event: Event) {
  const image = event.target as HTMLImageElement;
  natural.width = image.naturalWidth;
  natural.height = image.naturalHeight;
  fitView();
}
function fitView() {
  const element = canvasWrap.value;
  if (!element || !natural.width || !natural.height) return;
  const pad = 32;
  const scale = Math.min((element.clientWidth - pad) / natural.width, (element.clientHeight - pad) / natural.height);
  viewer.scale = Math.max(0.05, Math.min(16, scale));
  viewer.tx = (element.clientWidth - natural.width * viewer.scale) / 2;
  viewer.ty = (element.clientHeight - natural.height * viewer.scale) / 2;
  fitMode.value = true;
}
function zoomBy(factor: number) {
  const element = canvasWrap.value;
  if (!element) return;
  const centerX = element.clientWidth / 2;
  const centerY = element.clientHeight / 2;
  const next = Math.max(0.05, Math.min(16, viewer.scale * factor));
  viewer.tx = centerX - ((centerX - viewer.tx) / viewer.scale) * next;
  viewer.ty = centerY - ((centerY - viewer.ty) / viewer.scale) * next;
  viewer.scale = next;
  fitMode.value = false;
}
function zoomToActual() {
  const element = canvasWrap.value;
  if (!element || !natural.width) return;
  viewer.scale = 1;
  viewer.tx = (element.clientWidth - natural.width) / 2;
  viewer.ty = (element.clientHeight - natural.height) / 2;
  fitMode.value = false;
}
function onWheel(event: WheelEvent) {
  const element = canvasWrap.value;
  if (!element) return;
  event.preventDefault();
  const rect = element.getBoundingClientRect();
  const mouseX = event.clientX - rect.left;
  const mouseY = event.clientY - rect.top;
  const next = Math.max(0.05, Math.min(16, viewer.scale * Math.exp(-event.deltaY * 0.0015)));
  viewer.tx = mouseX - ((mouseX - viewer.tx) / viewer.scale) * next;
  viewer.ty = mouseY - ((mouseY - viewer.ty) / viewer.scale) * next;
  viewer.scale = next;
  fitMode.value = false;
}
function toImageCoords(event: PointerEvent | MouseEvent): { x: number; y: number } {
  const element = canvasWrap.value;
  if (!element) return { x: 0, y: 0 };
  const rect = element.getBoundingClientRect();
  return { x: (event.clientX - rect.left - viewer.tx) / viewer.scale, y: (event.clientY - rect.top - viewer.ty) / viewer.scale };
}
function onCanvasPointerDown(event: PointerEvent) {
  const element = canvasWrap.value;
  if (!element) return;
  element.setPointerCapture(event.pointerId);
  if (cropMode.value && event.button === 0) {
    const point = toImageCoords(event);
    cropStart.x = point.x; cropStart.y = point.y;
    cropCurrent.x = point.x; cropCurrent.y = point.y;
    panState.value = 'crop';
    return;
  }
  if (event.button === 0 || event.button === 1) panState.value = 'pan';
}
function onCanvasPointerMove(event: PointerEvent) {
  if (panState.value === 'pan') {
    const element = canvasWrap.value;
    if (!element) return;
    if (onCanvasPointerMove.lastX !== undefined && onCanvasPointerMove.lastY !== undefined) {
      viewer.tx += event.clientX - onCanvasPointerMove.lastX;
      viewer.ty += event.clientY - onCanvasPointerMove.lastY;
    }
    onCanvasPointerMove.lastX = event.clientX;
    onCanvasPointerMove.lastY = event.clientY;
  } else if (panState.value === 'crop') {
    const point = toImageCoords(event);
    cropCurrent.x = point.x; cropCurrent.y = point.y;
  }
}
(onCanvasPointerMove as { lastX?: number; lastY?: number }).lastX = undefined;
function onCanvasPointerUp(event: PointerEvent) {
  const element = canvasWrap.value;
  element?.releasePointerCapture(event.pointerId);
  (onCanvasPointerMove as { lastX?: number; lastY?: number }).lastX = undefined;
  (onCanvasPointerMove as { lastX?: number; lastY?: number }).lastY = undefined;
  if (panState.value === 'crop') {
    const left = Math.min(cropStart.x, cropCurrent.x);
    const top = Math.min(cropStart.y, cropCurrent.y);
    const right = Math.max(cropStart.x, cropCurrent.x);
    const bottom = Math.max(cropStart.y, cropCurrent.y);
    const box = clampBox([left, top, right, bottom], natural.width, natural.height);
    if (box) { cropBox.value = box; cropError.value = ''; }
    else cropError.value = 'Выделите область не меньше 24×24 px внутри изображения.';
  }
  panState.value = 'none';
}
function selectRegionAsset(assetId: string) {
  // Клик по кадру (без перетаскивания) активирует план, которому он принадлежит.
  const shot = (board.value?.shots ?? []).find((item) => (item.reference_asset_ids ?? []).includes(assetId));
  if (shot) activeShotKey.value = shot.id;
  highlightAssetId.value = highlightAssetId.value === assetId ? '' : assetId;
  inspectorTab.value = 'refs';
}
const cropRect = computed(() => {
  if (panState.value !== 'crop') return null;
  const left = Math.min(cropStart.x, cropCurrent.x);
  const top = Math.min(cropStart.y, cropCurrent.y);
  return { left, top, width: Math.abs(cropCurrent.x - cropStart.x), height: Math.abs(cropCurrent.y - cropStart.y) };
});
const cropRectStyle = computed(() => {
  const rect = cropRect.value;
  if (!rect) return null;
  return { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` };
});
function rectStyle(box: [number, number, number, number]) {
  return { left: `${box[0]}px`, top: `${box[1]}px`, width: `${box[2] - box[0]}px`, height: `${box[3] - box[1]}px` };
}
const assetsWithBoxes = computed<SBAsset[]>(() => (board.value?.assets ?? []).filter((asset) => Array.isArray(asset.box) && asset.box.length === 4));
function assetBoxStyle(asset: SBAsset): Record<string, string> | null {
  if (!asset.box || asset.box.length !== 4) return null;
  return rectStyle(asset.box);
}
function onFilePick(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (file) void importImageFile(file);
}
function onDetailFilePick(event: Event) {
  const input = event.target as HTMLInputElement;
  detailFile.value = input.files?.[0] ?? null;
  detailError.value = '';
  input.value = '';
}
function onPromptInput(key: string, value: string) {
  if (!activeShot.value) return;
  promptFor(activeShot.value)[key] = value;
}

// ——— Горячие клавиши ———
function onKeydown(event: KeyboardEvent) {
  const target = event.target as HTMLElement | null;
  const typing = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
    event.preventDefault();
    void saveActiveDraft();
    return;
  }
  if (event.key === 'Escape') {
    if (cropMode.value || cropBox.value) { cropMode.value = false; cropBox.value = null; cropError.value = ''; }
    else if (editingAssetId.value) editingAssetId.value = '';
    else if (approveConfirm.value) approveConfirm.value = false;
    return;
  }
  if (typing) return;
  if (event.key === 'ArrowRight' || event.key === 'PageDown') { event.preventDefault(); stepShot(1); }
  else if (event.key === 'ArrowLeft' || event.key === 'PageUp') { event.preventDefault(); stepShot(-1); }
}

// ——— Жизненный цикл ———
// «Вписать» должен реагировать на изменение размера окна: следим за холстом.
watch(canvasWrap, (element) => {
  fitResizeObserver?.disconnect();
  fitResizeObserver = null;
  if (!element || typeof ResizeObserver === 'undefined') return;
  fitResizeObserver = new ResizeObserver(() => { if (fitMode.value && natural.width) fitView(); });
  fitResizeObserver.observe(element);
});
onMounted(async () => {
  window.addEventListener('keydown', onKeydown);
  await loadStatus();
  await loadBoards();
  const wanted = props.initialBoardId || boards.value[0]?.boardId || '';
  if (wanted) { boardId.value = wanted; await loadBoard(wanted); }
  else if (boardsError.value) message.value = boardsError.value;
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown);
  stopPolling();
  fitResizeObserver?.disconnect();
  fitResizeObserver = null;
  clearBlobs();
});
</script>

<template>
  <div
    class="sb-root"
    @dragover.prevent="dropActive = true"
    @dragleave="dropActive = false"
    @drop.prevent="onDrop($event)"
  >
    <header class="sb-topbar">
      <div class="sb-topbar-left">
        <button type="button" class="sb-btn" @click="emit('close')" aria-label="Вернуться в студию">← В студию</button>
        <h2 class="sb-title">Раскадровка</h2>
        <span v-if="board" class="sb-board-meta">
          {{ board.title }}
          <template v-if="board.revision !== null"> · ревизия {{ board.revision }}</template>
          <strong v-if="board.approved" class="sb-approved-badge">утверждена</strong>
        </span>
      </div>
      <div class="sb-topbar-right">
        <label class="sb-version-label">
          Версия
          <select class="sb-select" :disabled="!boards.length" :value="boardId" @change="selectBoard(($event.target as HTMLSelectElement).value)">
            <option v-for="item in boards" :key="item.boardId" :value="item.boardId">
              {{ item.title }} · r{{ item.revision }} · {{ item.shotCount }} пл.{{ item.approved ? ' · утв.' : '' }}
            </option>
          </select>
        </label>
        <button type="button" class="sb-btn" :disabled="!board || loadingBoard || busy" @click="reloadBoard" title="Перечитать доску с сервера">Обновить</button>
        <button v-if="board" type="button" class="sb-btn" :disabled="busy" :class="{ 'is-warn': board.approved }" @click="toggleApprove">
          {{ board.approved ? 'Снять утверждение' : 'Утвердить доску' }}
        </button>
        <button v-if="board" type="button" class="sb-btn" :disabled="busy" @click="exportPlan">Экспорт плана</button>
      </div>
    </header>

    <div v-if="statusFailed" class="sb-offline" role="alert">
      <h3>Сервер Director недоступен</h3>
      <p>Не удалось получить /v1/storyboard/status. Запустите API-сервер и обновите страницу. В демо-режиме Storyboard Agent выключен.</p>
    </div>
    <div v-else-if="status && !enabled" class="sb-disabled" role="status">
      <h3>Storyboard Agent недоступен</h3>
      <p v-if="status.reason">{{ status.reason === 'STORYBOARD_DISABLED' ? 'Функция выключена на сервере.' : 'Неполная конфигурация сервера.' }}</p>
      <ul class="sb-requirements">
        <li :class="{ 'is-ok': status.configured?.root }">Каталог upstream-расширения (QWEN_STORYBOARD_ROOT)</li>
        <li :class="{ 'is-ok': status.configured?.python }">Python-интерпретатор моста</li>
        <li :class="{ 'is-ok': status.configured?.data }">Каталог данных досок (QWEN_STORYBOARD_DATA)</li>
        <li :class="{ 'is-ok': status.configured?.baseUrl }">Локальный сервер модели (loopback, QWEN_STORYBOARD_URL)</li>
        <li :class="{ 'is-ok': status.configured?.model }">Имя vision-модели (QWEN_STORYBOARD_MODEL)</li>
      </ul>
      <p v-if="status.issues?.length" class="sb-issues">Коды: {{ status.issues.join(', ') }}</p>
      <p class="sb-requirements-note">Пока требования не выполнены, действия с досками отключены; данные не читаются и не пишутся.</p>
    </div>

    <div v-else class="sb-body">
      <main class="sb-center">
        <div class="sb-toolbar" aria-label="Действия с доской">
          <button type="button" class="sb-btn" :disabled="!enabled || busy || !projectId" @click="createBoard('example')">Открыть пример</button>
          <button type="button" class="sb-btn" :disabled="!enabled || busy || !projectId" @click="createBoard('blank')">Чистая доска</button>
          <label class="sb-btn sb-btn-file" :class="{ 'is-disabled': busy || !projectId }">
            Своё PNG/JPEG
            <input type="file" accept="image/png,image/jpeg" :disabled="busy || !projectId" @change="onFilePick">
          </label>
          <button type="button" class="sb-btn" :disabled="!board || busy" @click="probeModel">Проверить модель</button>
          <button type="button" class="sb-btn sb-btn-accent" :disabled="!board || busy || !board?.source" @click="analyseBoard" :title="board?.source ? '' : 'Нет исходного изображения'">Разобрать доску</button>
          <span class="sb-drop-hint">или перетащите PNG/JPEG в окно (≤ {{ maxImageMiB() }} MiB)</span>
        </div>
        <div v-if="approveConfirm" class="sb-confirm" role="alertdialog">
          <span>Доска утверждена. Анализ перезапишет её планы. Продолжить?</span>
          <button type="button" class="sb-btn sb-btn-accent" @click="analyseBoard">Да, разобрать</button>
          <button type="button" class="sb-btn" @click="approveConfirm = false">Отмена</button>
        </div>
        <p v-if="probeResult" class="sb-line" :class="{ 'is-error': /недоступн|ошибк|Ошибка/i.test(probeResult) }">{{ probeResult }}</p>

        <div ref="canvasWrap" class="sb-canvas" :class="{ 'is-crop': cropMode, 'is-pan': panState === 'pan' }"
          @wheel="onWheel" @pointerdown="onCanvasPointerDown" @pointermove="onCanvasPointerMove" @pointerup="onCanvasPointerUp" @pointercancel="onCanvasPointerUp">
          <img v-if="sourceUrl" :src="sourceUrl" class="sb-source-image" alt="Исходное изображение доски" draggable="false" @load="onImageLoad"
            :style="{ transform: `translate(${viewer.tx}px, ${viewer.ty}px) scale(${viewer.scale})` }" />
          <div v-else class="sb-canvas-empty">
            <template v-if="board && board.source === null">Чистая доска: исходника нет, референсы добавляются файлами.</template>
            <template v-else>{{ loadingBoard ? 'Загрузка…' : 'Доска без исходного изображения или без выбора версии.' }}</template>
          </div>
          <div v-if="sourceUrl" class="sb-transform-layer" :style="{ transform: `translate(${viewer.tx}px, ${viewer.ty}px) scale(${viewer.scale})`, '--sb-inv-scale': sbInvScale }">
            <button v-for="asset in assetsWithBoxes" :key="asset.id" type="button" class="sb-asset-box"
              :class="{ 'is-highlight': highlightAssetId === asset.id, 'is-shot-frame': !cropMode && asset.id === activeShotFrameAssetId }"
              :style="assetBoxStyle(asset)"
              :title="`${asset.name} (${assetRoleLabel(String(asset.role))})`" @pointerdown.stop @click="selectRegionAsset(asset.id)"></button>
            <div v-if="cropBox" class="sb-crop-box is-saved" :style="rectStyle(cropBox)"></div>
            <div v-if="cropRect" class="sb-crop-box" :style="cropRectStyle"></div>
          </div>
          <div v-if="dropActive" class="sb-drop-overlay">Отпустите файл — создастся новая доска из изображения</div>
        </div>

        <div class="sb-viewer-controls" aria-label="Масштаб просмотра">
          <button type="button" class="sb-btn sb-btn-icon" aria-label="Уменьшить" @click="zoomBy(1 / 1.25)">−</button>
          <span class="sb-zoom-readout">{{ natural.width ? Math.round(viewer.scale * 100) + '%' : '—' }}</span>
          <button type="button" class="sb-btn sb-btn-icon" aria-label="Увеличить" @click="zoomBy(1.25)">+</button>
          <button type="button" class="sb-btn" @click="fitView">Вписать</button>
          <button type="button" class="sb-btn" :disabled="!sourceUrl" @click="zoomToActual">1:1</button>
          <span class="sb-viewer-sep"></span>
          <button type="button" class="sb-btn" :class="{ 'is-active': cropMode }" :disabled="!sourceUrl" @click="cropMode = !cropMode; cropBox = null"
            :title="sourceUrl ? 'Выделите область и назначьте роль' : 'Нужен исходник'">
            {{ cropMode ? 'Выделение: рисуйте рамку' : 'Нарисовать кроп' }}
          </button>
          <span class="sb-viewer-hint">колесо — зум, перетаскивание — панорама, ←/→ — планы</span>
        </div>

        <div v-if="cropBox" class="sb-crop-form" role="group" aria-label="Новый кроп">
          <label>Имя <input v-model="cropName" class="sb-input" placeholder="Например: Герой крупно" @keydown.enter="createCropAsset"></label>
          <label>Роль
            <select v-model="cropRole" class="sb-select">
              <option value="character">Персонаж</option>
              <option value="scene">Сцена</option>
              <option value="prop">Предмет</option>
              <option value="shot">Кадр</option>
            </select>
          </label>
          <span class="sb-crop-size">{{ Math.round(cropBox[2] - cropBox[0]) }}×{{ Math.round(cropBox[3] - cropBox[1]) }} px</span>
          <button type="button" class="sb-btn sb-btn-accent" :disabled="busy" @click="createCropAsset">Создать референс</button>
          <button type="button" class="sb-btn" @click="cropBox = null; cropError = ''">Отмена</button>
          <span v-if="cropError" class="sb-inline-error">{{ cropError }}</span>
        </div>

        <div v-if="operationVisible && operation" class="sb-op-bar" role="status">
          <span class="sb-op-state" :class="'is-' + operation.state">{{ operationStateLabel(operation.state) }}</span>
          <span class="sb-op-kind">{{ operation.kind === 'analyse' ? 'Разбор доски' : `Запись промпта ${operation.shotId ?? ''}` }}</span>
          <span v-if="operation.progress" class="sb-op-progress">{{ operation.progress }}</span>
          <span v-if="writeQueue.length" class="sb-op-queue">в очереди ещё: {{ writeQueue.length }}</span>
          <button v-if="operationIsActive(operation.state)" type="button" class="sb-btn" @click="cancelOperation">Отменить</button>
          <button v-else type="button" class="sb-btn sb-btn-ghost" @click="operationVisible = false">Скрыть</button>
        </div>
        <p v-if="message" class="sb-line" role="status">{{ message }}</p>

        <section class="sb-filmstrip" aria-label="Кинолента планов">
          <header class="sb-strip-head">
            <span v-if="board">{{ board.shots.length }} план(ов) · {{ formatTimecode(totalSeconds) }}</span>
            <span v-else class="sb-muted">Планов пока нет</span>
            <button type="button" class="sb-btn" :disabled="!board || busy" @click="addShotManually">＋ Добавить план</button>
          </header>
          <div class="sb-strip-track">
            <button v-for="(shot, index) in board?.shots ?? []" :key="shot.id" type="button" class="sb-strip-item"
              :class="{ 'is-active': shot.id === activeShotKey }" :title="`План ${shot.id}`" @click="selectShot(shot.id)">
              <span class="sb-strip-num">{{ String(index + 1).padStart(2, '0') }}</span>
              <img v-if="assetUrls[stripThumbAssetId(shot)]" :src="assetUrls[stripThumbAssetId(shot)]" class="sb-strip-thumb" alt="" />
              <span v-else class="sb-strip-thumb sb-strip-thumb-empty">нет превью</span>
              <span class="sb-strip-title">{{ shot.title || shot.id }}</span>
              <span class="sb-strip-meta">{{ formatSeconds(shot.duration_s) }} · {{ shot.width }}×{{ shot.height }}</span>
              <span class="sb-strip-status" :class="{ 'is-ready': shotPromptReady(shot, board?.basisByShot?.[shot.id] ?? null) }">
                {{ shotPromptReady(shot, board?.basisByShot?.[shot.id] ?? null) ? 'промпт готов' : (shot.runs?.length ? `тейков: ${shot.runs.length}` : 'промпт не записан') }}
              </span>
            </button>
          </div>
        </section>
      </main>

      <aside class="sb-inspector" aria-label="Инспектор плана">
        <nav class="sb-tabs" aria-label="Вкладки инспектора">
          <button type="button" :class="{ 'is-active': inspectorTab === 'plan' }" @click="inspectorTab = 'plan'">План</button>
          <button type="button" :class="{ 'is-active': inspectorTab === 'refs' }" @click="inspectorTab = 'refs'">Референсы</button>
          <button type="button" :class="{ 'is-active': inspectorTab === 'prompt' }" @click="inspectorTab = 'prompt'">Промпт</button>
          <button type="button" :class="{ 'is-active': inspectorTab === 'results' }" @click="inspectorTab = 'results'">Результат</button>
        </nav>

        <div v-if="conflict" class="sb-conflict" role="alert">
          {{ message || 'Конфликт ревизии.' }}
          <button type="button" class="sb-btn" @click="conflict = false; reloadBoard()">Перечитать доску</button>
        </div>

        <section v-if="inspectorTab === 'plan'" class="sb-panel">
          <template v-if="activeShot && draft">
            <div class="sb-panel-head">
              <h3>{{ activeShot.id }} · {{ activeShot.title }}</h3>
              <span class="sb-muted">глобально {{ activeShot.global_range_s ? formatTimecode(activeShot.global_range_s[0]) + '–' + formatTimecode(activeShot.global_range_s[1]) : '—' }}</span>
            </div>
            <label class="sb-field">Название<input v-model="draft.title" class="sb-input" :disabled="busy"></label>
            <label class="sb-field">Камера<input v-model="draft.camera" class="sb-input" placeholder="Например: медленный наезд" :disabled="busy"></label>
            <label class="sb-field">Действие<textarea v-model="draft.action" class="sb-input sb-textarea" rows="2" :disabled="busy"></textarea></label>
            <label class="sb-field">Звук<textarea v-model="draft.sound" class="sb-input sb-textarea" rows="2" :disabled="busy"></textarea></label>
            <label class="sb-field">Диалог<textarea v-model="draft.dialogue" class="sb-input sb-textarea" rows="2" :disabled="busy"></textarea></label>
            <label class="sb-field">Крупность<input v-model="draft.framing" class="sb-input" placeholder="крупный / средний / общий" :disabled="busy"></label>
            <label class="sb-field">Начальное состояние<input v-model="draft.startState" class="sb-input" :disabled="busy"></label>
            <label class="sb-field">Конечное состояние<input v-model="draft.endState" class="sb-input" :disabled="busy"></label>
            <div class="sb-field-row">
              <label class="sb-field">Длительность, с
                <input type="number" min="0.5" max="120" step="0.5" class="sb-input" v-model.number="draft.durationSeconds" :disabled="busy">
              </label>
              <label class="sb-field">Непрерывность
                <select v-model="draft.continuationMode" class="sb-select" :disabled="busy">
                  <option value="none">Без непрерывности</option>
                  <option value="external_workflow">Внешний workflow</option>
                  <option value="previous_shot">Предыдущий план</option>
                </select>
              </label>
            </div>
            <div class="sb-size-controls">
              <span class="sb-size-label">Размер (кратно {{ SIZE_STEP }})</span>
              <div class="sb-size-row">
                <button type="button" class="sb-btn sb-btn-icon" aria-label="Уменьшить ширину" @click="draft.width = snapToMultipleOf32(draft.width - SIZE_STEP)">−</button>
                <input type="number" class="sb-input sb-size-input" v-model.number="draft.width" :min="MIN_SIZE" :max="MAX_SIZE" :step="SIZE_STEP" aria-label="Ширина">
                <span class="sb-muted">×</span>
                <input type="number" class="sb-input sb-size-input" v-model.number="draft.height" :min="MIN_SIZE" :max="MAX_SIZE" :step="SIZE_STEP" aria-label="Высота">
                <button type="button" class="sb-btn sb-btn-icon" aria-label="Увеличить высоту" @click="draft.height = snapToMultipleOf32(draft.height + SIZE_STEP)">+</button>
                <button type="button" class="sb-btn" @click="draft.width = snapToMultipleOf32(draft.width); draft.height = snapToMultipleOf32(draft.height)">Выровнять</button>
              </div>
            </div>
            <div class="sb-draft-actions">
              <button type="button" class="sb-btn sb-btn-accent" :disabled="!draftChanges.length || busy" @click="saveActiveDraft">
                Сохранить план {{ draftChanges.length ? `(${draftChanges.length})` : '' }}
              </button>
              <span class="sb-muted">Cmd/Ctrl-S — сохранить, Esc — выйти из режима без потери черновика</span>
            </div>
          </template>
          <p v-else class="sb-muted sb-panel-empty">Выберите план на киноленте или добавьте новый.</p>
        </section>

        <section v-else-if="inspectorTab === 'refs'" class="sb-panel">
          <div v-if="activeShot" class="sb-panel-head">
            <h3>Референсы плана {{ activeShot.id }}</h3>
            <span class="sb-muted">{{ draft?.referenceAssetIds.length ?? 0 }}/{{ MAX_REFERENCE_ASSETS }} в порядке использования</span>
          </div>
          <ol v-if="draft && draft.referenceAssetIds.length" class="sb-ref-order">
            <li v-for="(assetId, index) in draft.referenceAssetIds" :key="assetId + index">
              <img v-if="assetUrls[assetId]" :src="assetUrls[assetId]" class="sb-ref-thumb" alt="" />
              <span class="sb-ref-name">{{ board?.assets.find((a) => a.id === assetId)?.name ?? assetId.slice(0, 8) }}</span>
              <span class="sb-ref-actions">
                <button type="button" class="sb-btn sb-btn-icon" aria-label="Выше" @click="moveReference(index, -1)">↑</button>
                <button type="button" class="sb-btn sb-btn-icon" aria-label="Ниже" @click="moveReference(index, 1)">↓</button>
                <button type="button" class="sb-btn sb-btn-icon" aria-label="Убрать" @click="removeReference(index)">✕</button>
              </span>
            </li>
          </ol>
          <p v-else class="sb-muted">В план не выбрано ни одного референса. Для генерации референсы потребуются.</p>

          <h4 class="sb-subhead">Референсы доски ({{ (board?.assets ?? []).length }})</h4>
          <ul class="sb-asset-list">
            <li v-for="asset in board?.assets ?? []" :key="asset.id" class="sb-asset-item" :class="{ 'is-highlight': highlightAssetId === asset.id }">
              <img v-if="assetUrls[asset.id]" :src="assetUrls[asset.id]" class="sb-ref-thumb" alt="" />
              <span v-else class="sb-ref-thumb sb-strip-thumb-empty">…</span>
              <span class="sb-asset-copy">
                <strong>{{ asset.name }}</strong>
                <small>{{ assetRoleLabel(String(asset.role)) }} · {{ asset.width }}×{{ asset.height }}<template v-if="asset.box"> · кроп</template><template v-if="asset.review_status"> · {{ asset.review_status }}</template></small>
              </span>
              <span class="sb-asset-actions">
                <button type="button" class="sb-btn" :disabled="!activeShot || busy" @click="toggleReference(asset.id)">
                  {{ draft?.referenceAssetIds.includes(asset.id) ? 'Убрать из плана' : 'В план' }}
                </button>
                <button type="button" class="sb-btn sb-btn-ghost" @click="startEditAsset(asset)">Правка</button>
              </span>
            </li>
          </ul>
          <p v-if="!(board?.assets ?? []).length" class="sb-muted">Референсов нет: «Разобрать доску» создаст их из исходника, либо нарисуйте кроп.</p>

          <div v-if="editingAssetId" class="sb-edit-form">
            <h4>Правка референса</h4>
            <label class="sb-field">Имя<input v-model="editing.name" class="sb-input"></label>
            <label class="sb-field">Роль
              <select v-model="editing.role" class="sb-select">
                <option value="character">Персонаж</option><option value="scene">Сцена</option>
                <option value="prop">Предмет</option><option value="shot">Кадр</option>
              </select>
            </label>
            <label class="sb-field">Имя персонажа<input v-model="editing.characterName" class="sb-input"></label>
            <label class="sb-field">Описание<textarea v-model="editing.description" class="sb-input sb-textarea" rows="2"></textarea></label>
            <div class="sb-draft-actions">
              <button type="button" class="sb-btn sb-btn-accent" :disabled="busy" @click="saveAssetEdit">Сохранить</button>
              <button type="button" class="sb-btn" @click="editingAssetId = ''">Отмена</button>
            </div>
          </div>

          <div class="sb-detail-import">
            <h4>Свой файл-деталь для плана</h4>
            <label class="sb-field">PNG/JPEG
              <input type="file" accept="image/png,image/jpeg" @change="onDetailFilePick">
            </label>
            <label class="sb-field">Имя (необязательно)<input v-model="detailName" class="sb-input"></label>
            <label class="sb-field">Роль
              <select v-model="detailRole" class="sb-select">
                <option value="character">Персонаж</option><option value="scene">Сцена</option>
                <option value="prop">Предмет</option><option value="shot">Кадр</option>
              </select>
            </label>
            <button type="button" class="sb-btn" :disabled="!activeShot || busy || !detailFile" @click="importDetailReference">Импортировать деталь</button>
            <p v-if="detailError" class="sb-inline-error">{{ detailError }}</p>
            <p v-if="activeShot && draft?.referenceAssetIds.length" class="sb-muted sb-keyframe-note">
              «Оригинал/улучшенный»: выберите референс в списке выше — кнопка «В план» отмечает его; основной кадр плана —
              первый референс того же источника.
            </p>
          </div>
        </section>

        <section v-else-if="inspectorTab === 'prompt'" class="sb-panel">
          <template v-if="activeShot">
            <div class="sb-panel-head">
              <h3>Промпт {{ activeShot.id }}</h3>
              <span class="sb-muted" :class="{ 'is-ok': shotPromptReady(activeShot, board?.basisByShot?.[activeShot.id] ?? null) }">{{ shotPromptReady(activeShot, board?.basisByShot?.[activeShot.id] ?? null) ? 'готов (6 секций)' : 'не готов' }}</span>
            </div>
            <div class="sb-prompt-actions">
              <button type="button" class="sb-btn sb-btn-accent" :disabled="busy || !!operation && operationIsActive(operation.state)" @click="writeOnePrompt">Написать для плана</button>
              <button type="button" class="sb-btn" :disabled="busy || !!operation && operationIsActive(operation.state)" @click="writeAllPrompts">Написать все (пропуская готовые)</button>
            </div>
            <p class="sb-muted sb-basis-line">basis: {{ activeBasis ? activeBasis.slice(0, 16) + '…' : 'нет — сначала запись через модель' }}</p>
            <label v-for="key in PROMPT_SECTION_KEYS" :key="key" class="sb-field">
              {{ PROMPT_SECTION_LABELS[key] }}
              <textarea class="sb-input sb-textarea" rows="3" :value="promptFor(activeShot)[key]" @input="onPromptInput(key, ($event.target as HTMLTextAreaElement).value)"></textarea>
            </label>
            <div class="sb-draft-actions">
              <button type="button" class="sb-btn sb-btn-accent" :disabled="busy || !activeBasis" @click="savePrompt">Сохранить промпт</button>
            </div>
          </template>
          <p v-else class="sb-muted sb-panel-empty">Выберите план на киноленте.</p>
        </section>

        <section v-else class="sb-panel">
          <StoryboardResults :board="board" :project-id="projectId" :shot="activeShot" :fetch-impl="fetchImpl" @refresh="reloadBoard" @open-jobs="emit('close')" />
        </section>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.sb-root { position: fixed; inset: 0; z-index: 40; display: flex; flex-direction: column; background: #10141a; color: #e8edf2; font-family: inherit; overflow: hidden; }
.sb-root *, .sb-root *::before, .sb-root *::after { box-sizing: border-box; }
.sb-topbar { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 8px 14px; border-bottom: 1px solid #232b36; background: #151a21; flex-wrap: wrap; }
.sb-topbar-left, .sb-topbar-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sb-title { margin: 0; font-size: 15px; font-weight: 600; letter-spacing: 0.02em; }
.sb-board-meta { font-size: 12px; color: #97a1af; }
.sb-approved-badge { margin-left: 6px; padding: 2px 7px; border: 1px solid #357b59; border-radius: 99px; color: #58c994; font-size: 10px; font-weight: 500; }
.sb-version-label { display: flex; align-items: center; gap: 6px; font-size: 11px; color: #97a1af; }
.sb-select, .sb-input { background: #1a2029; color: #e8edf2; border: 1px solid #303945; border-radius: 6px; font-size: 12px; padding: 5px 8px; max-width: 100%; }
.sb-select:focus, .sb-input:focus { outline: 1px solid #4a6fa5; border-color: #4a6fa5; }
.sb-btn { border: 1px solid #3a4553; border-radius: 7px; background: #1c232d; color: #e8edf2; font-size: 12px; padding: 5px 11px; cursor: pointer; white-space: nowrap; }
.sb-btn:hover:not(:disabled) { border-color: #566171; background: #232c38; }
.sb-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.sb-btn-accent { border-color: #3d6fb5; background: #1d3a5f; }
.sb-btn-accent:hover:not(:disabled) { background: #24487a; border-color: #4a6fa5; }
.sb-btn-ghost { background: transparent; color: #63a7ff; border-color: #3a4656; }
.sb-btn-icon { padding: 5px 9px; min-width: 30px; }
.sb-btn.is-active { border-color: #d9a75e; color: #e9c07f; }
.sb-btn.is-warn { border-color: #8a6d3b; color: #e9c07f; }
.sb-btn-file { position: relative; overflow: hidden; display: inline-flex; align-items: center; }
.sb-btn-file input { position: absolute; inset: 0; opacity: 0; cursor: pointer; }
.sb-btn-file.is-disabled { opacity: 0.45; }
.sb-offline, .sb-disabled { margin: 40px auto; max-width: 560px; padding: 22px 26px; border: 1px solid #303945; border-radius: 10px; background: #161c24; }
.sb-offline h3, .sb-disabled h3 { margin: 0 0 10px; font-size: 15px; }
.sb-offline p, .sb-disabled p { margin: 0 0 10px; font-size: 13px; color: #97a1af; line-height: 1.5; }
.sb-requirements { margin: 0 0 10px; padding-left: 18px; font-size: 12px; color: #97a1af; display: grid; gap: 4px; }
.sb-requirements li { list-style: '✕  '; color: #d98a8a; }
.sb-requirements li.is-ok { list-style: '✓  '; color: #58c994; }
.sb-issues, .sb-requirements-note { font-size: 11px; color: #77808c; }
.sb-body { flex: 1; display: grid; grid-template-columns: minmax(0, 1fr) 340px; min-height: 0; }
.sb-center { display: flex; flex-direction: column; min-width: 0; min-height: 0; padding: 10px 12px; gap: 8px; }
.sb-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sb-drop-hint { font-size: 11px; color: #77808c; }
.sb-confirm { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border: 1px solid #8a6d3b; border-radius: 8px; background: #241d10; font-size: 12px; color: #e9c07f; flex-wrap: wrap; }
.sb-line { margin: 0; font-size: 12px; color: #9fb3c8; }
.sb-line.is-error, .sb-inline-error { color: #e08f8f; }
.sb-canvas { position: relative; flex: 1; min-height: 180px; border: 1px solid #232b36; border-radius: 10px; background: #0b0e12 radial-gradient(circle at 50% 40%, #131a22 0%, #0b0e12 75%); overflow: hidden; touch-action: none; cursor: grab; }
.sb-canvas.is-pan { cursor: grabbing; }
.sb-canvas.is-crop { cursor: crosshair; }
.sb-source-image { position: absolute; top: 0; left: 0; transform-origin: 0 0; user-select: none; pointer-events: none; max-width: none; }
.sb-canvas-empty { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; text-align: center; padding: 20px; color: #77808c; font-size: 13px; }
.sb-transform-layer { position: absolute; top: 0; left: 0; transform-origin: 0 0; pointer-events: none; }
.sb-asset-box { position: absolute; pointer-events: auto; border: 1px solid rgba(99, 167, 255, 0.55); background: rgba(99, 167, 255, 0.08); cursor: pointer; padding: 0; }
.sb-asset-box.is-highlight { border: 2px solid #63a7ff; background: rgba(99, 167, 255, 0.22); box-shadow: 0 0 0 2px rgba(99, 167, 255, 0.35); }
/* Контрастная ярко-голубая рамка кадра текущего плана: 2 экранных пикселя при
   любом зуме (толщина делится на обратный масштаб --sb-inv-scale). */
.sb-asset-box.is-shot-frame { border-width: calc(2px * var(--sb-inv-scale, 1)); border-style: solid; border-color: #35c5ff; box-shadow: 0 0 0 calc(1px * var(--sb-inv-scale, 1)) rgba(8, 12, 18, 0.85), 0 0 10px rgba(53, 197, 255, 0.5); background: rgba(53, 197, 255, 0.10); }
/* Контур ручного кропа — та же толщина 2 экранных пикселя через обратный масштаб. */
.sb-crop-box { position: absolute; border-width: calc(2px * var(--sb-inv-scale, 1)); border-style: dashed; border-color: #d9a75e; background: rgba(217, 167, 94, 0.12); pointer-events: none; }
.sb-crop-box.is-saved { border-style: solid; border-color: #58c994; background: rgba(88, 201, 148, 0.1); }
.sb-drop-overlay { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; background: rgba(29, 58, 95, 0.75); border: 2px dashed #4a6fa5; border-radius: 10px; font-size: 14px; color: #cfe0f5; }
.sb-viewer-controls { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.sb-zoom-readout { min-width: 44px; text-align: center; font-size: 11px; color: #97a1af; font-variant-numeric: tabular-nums; }
.sb-viewer-sep { width: 1px; height: 18px; background: #232b36; margin: 0 4px; }
.sb-viewer-hint { font-size: 10px; color: #77808c; margin-left: auto; }
.sb-crop-form { display: flex; align-items: end; gap: 8px; flex-wrap: wrap; padding: 8px 10px; border: 1px solid #303945; border-radius: 8px; background: #161c24; }
.sb-crop-form label { display: grid; gap: 3px; font-size: 11px; color: #97a1af; }
.sb-crop-size { font-size: 11px; color: #97a1af; font-variant-numeric: tabular-nums; }
.sb-op-bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 7px 11px; border: 1px solid #303945; border-radius: 8px; background: #161c24; font-size: 12px; }
.sb-op-state { padding: 2px 8px; border-radius: 99px; border: 1px solid #3a4553; font-size: 11px; }
.sb-op-state.is-running, .sb-op-state.is-queued { color: #e9c07f; border-color: #8a6d3b; }
.sb-op-state.is-succeeded { color: #58c994; border-color: #357b59; }
.sb-op-state.is-failed, .sb-op-state.is-timed_out { color: #e08f8f; border-color: #7c4a4a; }
.sb-op-kind { color: #cfd8e3; }
.sb-op-progress { color: #97a1af; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 40%; }
.sb-op-queue { color: #63a7ff; font-size: 11px; }
.sb-filmstrip { border: 1px solid #232b36; border-radius: 10px; background: #131820; padding: 8px 10px; }
.sb-strip-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 11px; color: #97a1af; margin-bottom: 7px; }
.sb-strip-track { display: flex; gap: 8px; overflow-x: auto; padding-bottom: 4px; }
.sb-strip-item { flex: 0 0 128px; display: grid; gap: 3px; justify-items: start; text-align: left; padding: 7px; border: 1px solid #2a3340; border-radius: 8px; background: #1a2029; color: #e8edf2; cursor: pointer; }
.sb-strip-item:hover { border-color: #3a4553; }
.sb-strip-item.is-active { border-color: #4a6fa5; background: #1d2836; box-shadow: 0 0 0 1px #4a6fa5; }
.sb-strip-num { font-size: 10px; color: #77808c; font-variant-numeric: tabular-nums; }
.sb-strip-thumb { width: 112px; height: 56px; object-fit: cover; border-radius: 4px; background: #0b0e12; }
.sb-strip-thumb-empty { display: flex; align-items: center; justify-content: center; font-size: 9px; color: #566171; }
.sb-strip-title { font-size: 11px; max-width: 112px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sb-strip-meta { font-size: 10px; color: #77808c; }
.sb-strip-status { font-size: 10px; color: #97a1af; }
.sb-strip-status.is-ready { color: #58c994; }
.sb-inspector { border-left: 1px solid #232b36; background: #131820; display: flex; flex-direction: column; min-height: 0; }
.sb-tabs { display: flex; border-bottom: 1px solid #232b36; }
.sb-tabs button { flex: 1; padding: 9px 4px; background: transparent; border: 0; border-bottom: 2px solid transparent; color: #97a1af; font-size: 12px; cursor: pointer; }
.sb-tabs button.is-active { color: #e8edf2; border-bottom-color: #4a6fa5; }
.sb-panel { flex: 1; overflow-y: auto; padding: 12px; display: grid; gap: 10px; align-content: start; }
.sb-panel-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
.sb-panel-head h3 { margin: 0; font-size: 13px; }
.sb-panel-empty { margin: 0; }
.sb-subhead { margin: 6px 0 0; font-size: 12px; color: #97a1af; font-weight: 600; }
.sb-field { display: grid; gap: 3px; font-size: 11px; color: #97a1af; }
.sb-textarea { resize: vertical; min-height: 44px; line-height: 1.4; }
.sb-field-row { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.sb-size-controls { display: grid; gap: 5px; }
.sb-size-label { font-size: 11px; color: #97a1af; }
.sb-size-row { display: flex; align-items: center; gap: 5px; }
.sb-size-input { width: 72px; }
.sb-draft-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sb-draft-actions .sb-muted { font-size: 10px; }
.sb-muted { color: #77808c; font-size: 11px; }
.sb-muted.is-ok { color: #58c994; }
.sb-conflict { margin: 10px 12px 0; padding: 8px 10px; border: 1px solid #7c4a4a; border-radius: 8px; background: #241416; color: #e08f8f; font-size: 12px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.sb-ref-order { margin: 0; padding: 0; list-style: none; display: grid; gap: 5px; }
.sb-ref-order li { display: flex; align-items: center; gap: 7px; padding: 5px 7px; border: 1px solid #2a3340; border-radius: 7px; background: #1a2029; font-size: 11px; }
.sb-ref-thumb { width: 46px; height: 30px; object-fit: cover; border-radius: 4px; background: #0b0e12; flex: 0 0 auto; }
.sb-ref-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sb-ref-actions { display: flex; gap: 3px; }
.sb-ref-actions .sb-btn-icon { padding: 2px 6px; min-width: 0; font-size: 10px; }
.sb-asset-list { margin: 0; padding: 0; list-style: none; display: grid; gap: 6px; }
.sb-asset-item { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border: 1px solid #2a3340; border-radius: 8px; background: #1a2029; }
.sb-asset-item.is-highlight { border-color: #4a6fa5; background: #1d2836; }
.sb-asset-copy { flex: 1; min-width: 0; display: grid; gap: 2px; }
.sb-asset-copy strong { font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sb-asset-copy small { font-size: 10px; color: #77808c; }
.sb-asset-actions { display: flex; flex-direction: column; gap: 4px; }
.sb-edit-form, .sb-detail-import { display: grid; gap: 8px; padding: 10px; border: 1px solid #2a3340; border-radius: 8px; background: #161c24; }
.sb-edit-form h4, .sb-detail-import h4 { margin: 0; font-size: 12px; }
.sb-keyframe-note { margin: 0; font-size: 10px; line-height: 1.45; }
.sb-prompt-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.sb-basis-line { margin: 0; font-size: 10px; overflow-wrap: anywhere; }
@media (max-width: 1100px) {
  .sb-body { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) minmax(220px, 42%); }
  .sb-inspector { border-left: 0; border-top: 1px solid #232b36; }
  .sb-viewer-hint { display: none; }
}
</style>
