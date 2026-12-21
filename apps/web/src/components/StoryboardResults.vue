<script setup lang="ts">
/**
 * вкладка «Результаты» редактора раскадровки.
 *
 * Явное создание задач через реальную очередь Director (POST /prepare):
 * «Подготовить план» — текущий шот, «Подготовить серию» — все планы доски.
 * Задачи создаются только в awaiting_approval после проверки актуальных
 * prompt.basis и ссылок; автоматического approve и прямых отправок в ComfyUI
 * нет. Статусы связанных задач берутся из /v1/jobs/:id, пока вкладка открыта.
 *
 * Обратный путь: импорт готового ролика проекта (только проверенный
 * assetVersionId) как текущего тейка — работает даже без AI/ComfyUI;
 * «Собрать фильм» — существующий /assemble, «Скачать MP4» — /assembly/film,
 * «Взять JSON» — экспорт плана.
 */
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import type { SBBoard, SBPrepareItem, SBPrepareResult, SBProjectVideoAsset, SBShot } from '../storyboard';
import { formatSeconds, shotRunsSummary, storyboardApi } from '../storyboard';

const props = defineProps<{
  board: SBBoard | null;
  projectId: string;
  shot: SBShot | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}>();

const emit = defineEmits<{ (event: 'refresh'): void; (event: 'open-jobs'): void }>();

const runsSummary = computed(() => (props.shot ? shotRunsSummary(props.shot) : { total: 0, completed: 0, hasOutput: 0 }));
const runs = computed(() => (props.shot && Array.isArray(props.shot.runs) ? props.shot.runs : []));

// ——— Состояние ———
const busy = ref(false);
const message = ref('');
const messageKind = ref<'ok' | 'error'>('ok');
const prepareItems = ref<SBPrepareItem[]>([]);
const preparingSeries = ref(false);
const jobStates = reactive<Record<string, string>>({});
let pollTimer: number | null = null;

const linkedJobId = computed(() => {
  if (!props.board || !props.shot) return '';
  return props.board.directorLinks?.[props.shot.id]?.jobId ?? '';
});
const jobIdsToPoll = computed(() => {
  const ids = new Set<string>();
  if (linkedJobId.value) ids.add(linkedJobId.value);
  for (const item of prepareItems.value) if (item.jobId) ids.add(item.jobId);
  return [...ids];
});

function say(text: string, kind: 'ok' | 'error' = 'ok') { message.value = text; messageKind.value = kind; }

async function apiJson(path: string, init: RequestInit = {}): Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null }> {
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

// ——— Статусы задач Director (пока вкладка открыта) ———
const JOB_STATE_LABELS: Record<string, string> = {
  awaiting_approval: 'ожидает подтверждения', queued: 'в очереди', pending: 'в очереди',
  running: 'исполняется', succeeded: 'готово', completed: 'готово',
  failed: 'ошибка', cancelled: 'отменена', timed_out: 'тайм-аут',
};
function jobStateLabel(jobId: string): string {
  const state = jobStates[jobId];
  if (!state) return 'статус обновляется';
  return JOB_STATE_LABELS[state] ?? state;
}
async function pollJobStates() {
  for (const jobId of jobIdsToPoll.value) {
    const result = await apiJson(`/v1/jobs/${encodeURIComponent(jobId)}`);
    jobStates[jobId] = result.ok && result.data ? String(result.data.state ?? '—') : 'неизвестно';
  }
}
function startPolling() {
  stopPolling();
  void pollJobStates();
  pollTimer = window.setInterval(() => { void pollJobStates(); }, 5000);
}
function stopPolling() { if (pollTimer !== null) { window.clearInterval(pollTimer); pollTimer = null; } }
onMounted(startPolling);
onBeforeUnmount(() => { stopPolling(); clearPreview(); });

// ——— Подготовка плана/серии (явное создание, без авто-approve) ———
const PREPARE_STATE_LABELS: Record<string, string> = {
  'create-job': 'задача создана', 'skip-existing': 'уже есть в очереди',
  'not-ready': 'промпт не готов', 'invalid-references': 'ссылки невалидны',
  'waiting-previous': 'ждёт предыдущий тейк', failed: 'ошибка',
};
async function prepare(shotIds: string[] | null) {
  const board = props.board;
  if (!board || busy.value) return;
  if (!shotIds && !board.shots.length) { say('На доске пока нет планов.', 'error'); return; }
  busy.value = true;
  preparingSeries.value = !shotIds;
  say(shotIds ? 'Готовим план к отправке в очередь…' : 'Готовим серию: независимые планы по порядку…');
  const body: Record<string, unknown> = { expectedInputHash: board.inputHash ?? undefined };
  if (shotIds) body.shotIds = shotIds;
  const result = await apiJson(storyboardApi.prepare(board.boardId), { method: 'POST', body: JSON.stringify(body) });
  busy.value = false;
  if (!result.ok || !result.data) { say(errorLine(result.data), 'error'); return; }
  const prepared = result.data as unknown as SBPrepareResult;
  prepareItems.value = prepared.items ?? [];
  const created = prepared.items.filter((item) => item.state === 'create-job' || item.state === 'skip-existing').length;
  const waiting = prepared.items.filter((item) => item.state === 'waiting-previous').length;
  say(`В очереди ${created} задач${waiting ? `, ждут предыдущий тейк: ${waiting}` : ''}.`);
  emit('refresh');
  startPolling();
}

function errorLine(data: Record<string, unknown> | null): string {
  if (!data) return 'Сервер вернул пустой ответ.';
  const code = String(data.code ?? 'SB_REJECTED');
  const text = data.message ? String(data.message) : '';
  const known: Record<string, string> = {
    STALE_INPUT: 'Доска изменилась с момента чтения — перечитайте её и повторите подготовку.',
    SB_PROJECT_MISMATCH: 'Доска привязана к другому проекту Director.',
    STORYBOARD_DIRECTOR_UNAVAILABLE: 'Очередь Director недоступна (нужно PostgreSQL-хранилище).',
    SB_NOT_FOUND: 'План не найден на этой доске.',
  };
  return known[code] ?? `${code}${text ? `: ${text}` : ''}`;
}

// ——— Импорт готового ролика проекта как тейка (даже без AI) ———
const videoAssets = ref<SBProjectVideoAsset[]>([]);
const assetsLoaded = ref(false);
const assetsLoading = ref(false);
const assetsError = ref('');
const pickedAssetId = ref('');
// Поколение загрузок: устаревшие ответы (смена проекта/доски) отбрасываются.
let assetsGeneration = 0;
let previewGeneration = 0;
const previewUrl = ref('');

function clearPreview() {
  previewGeneration += 1;
  if (previewUrl.value) { URL.revokeObjectURL(previewUrl.value); previewUrl.value = ''; }
}
function formatAssetDate(raw?: string): string {
  if (!raw) return '';
  const ms = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw);
  if (!Number.isFinite(ms) || ms <= 0) return '';
  return new Date(ms).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' });
}
function assetLabel(asset: SBProjectVideoAsset): string {
  const size = asset.byteSize > 0 ? `${(asset.byteSize / (1024 * 1024)).toFixed(1)} MiB` : 'размер неизвестен';
  const date = formatAssetDate(asset.createdAt);
  return `${asset.id.slice(0, 8)}… · ${size}${date ? ` · ${date}` : ''}`;
}
async function loadVideoAssets() {
  if (!props.projectId) { videoAssets.value = []; assetsLoaded.value = false; return; }
  const generation = ++assetsGeneration;
  assetsLoading.value = true;
  const result = await apiJson(`/v1/assets?projectId=${encodeURIComponent(props.projectId)}`);
  if (generation !== assetsGeneration) return; // устаревший ответ — отбрасываем
  assetsLoading.value = false;
  if (!result.ok || !result.data) { assetsError.value = 'Не удалось получить список видео проекта.'; assetsLoaded.value = false; return; }
  const list = Array.isArray(result.data.assets) ? result.data.assets as Array<Record<string, unknown>> : [];
  videoAssets.value = list
    .filter((asset) => String(asset.mime_type ?? '').startsWith('video/'))
    .map((asset) => ({
      id: String(asset.id ?? ''), sha256: String(asset.sha256 ?? ''),
      byteSize: Number(asset.byte_size ?? 0), mimeType: String(asset.mime_type ?? ''),
      createdAt: asset.created_at ? String(asset.created_at) : undefined,
    }));
  assetsLoaded.value = true;
  assetsError.value = '';
}
// Превью выбранного ролика: компактный <video> через /v1/assets/:id.
watch(pickedAssetId, async (assetId) => {
  clearPreview();
  if (!assetId) return;
  const generation = previewGeneration;
  try {
    const response = await props.fetchImpl(`/v1/assets/${encodeURIComponent(assetId)}`);
    if (!response.ok || generation !== previewGeneration) return;
    previewUrl.value = URL.createObjectURL(await response.blob());
  } catch { /* превью необязательно */ }
});
// Смена проекта: чистый выбор и свежая загрузка (immediate — при входе).
watch(() => props.projectId, () => {
  pickedAssetId.value = '';
  assetsLoaded.value = false;
  assetsError.value = '';
  clearPreview();
  void loadVideoAssets();
}, { immediate: true });
// Смена доски: старый выбор и устаревшие ответы не переезжают на новую доску.
watch(() => props.board?.boardId, () => {
  pickedAssetId.value = '';
  clearPreview();
  prepareItems.value = [];
  message.value = '';
  for (const key of Object.keys(jobStates)) delete jobStates[key];
});
async function importTake() {
  const board = props.board; const shot = props.shot;
  if (!board || !shot || busy.value) return;
  if (!pickedAssetId.value) { say('Выберите видео из проекта.', 'error'); return; }
  busy.value = true;
  const result = await apiJson(storyboardApi.importTake(board.boardId, shot.id), {
    method: 'POST',
    body: JSON.stringify({ assetVersionId: pickedAssetId.value, expectedInputHash: board.inputHash ?? undefined }),
  });
  busy.value = false;
  if (!result.ok || !result.data) { say(errorLine(result.data), 'error'); return; }
  const imported = result.data as unknown as { runId?: string; replayed?: boolean };
  say(imported.replayed ? 'Такой тейк уже есть на доске — дубликат не создан.' : `Готовый ролик зарегистрирован как текущий тейк ${shot.id}.`);
  pickedAssetId.value = '';
  emit('refresh');
}

// ——— Сборка фильма: существующий /assemble + скачивание + JSON ———
const assembling = ref(false);
async function assembleFilm() {
  const board = props.board;
  if (!board || busy.value) return;
  busy.value = true; assembling.value = true;
  say('Собираем фильм из текущих тейков (локальный ffmpeg)…');
  const result = await apiJson(`${storyboardApi.board(board.boardId)}/assemble`, { method: 'POST', body: JSON.stringify({}) });
  busy.value = false; assembling.value = false;
  if (!result.ok || !result.data) { say(errorLine(result.data), 'error'); return; }
  const assembled = result.data as { filmSha256?: string; sizeBytes?: number };
  say(`Фильм собран: ${assembled.sizeBytes ? `${(assembled.sizeBytes / (1024 * 1024)).toFixed(1)} MiB` : 'mp4'}${assembled.filmSha256 ? ` · sha256 ${String(assembled.filmSha256).slice(0, 12)}…` : ''}.`, 'ok');
  emit('refresh');
}
async function downloadFilm() {
  const board = props.board;
  if (!board) return;
  try {
    const response = await props.fetchImpl(`${storyboardApi.board(board.boardId)}/assembly/film`);
    if (!response.ok) { say('Собранного фильма пока нет — сначала «Собрать фильм».', 'error'); return; }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `storyboard-film-${board.boardId.slice(0, 8)}.mp4`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 2000);
  } catch { say('Не удалось скачать фильм.', 'error'); }
}
async function downloadPlanJson() {
  const board = props.board;
  if (!board) return;
  const result = await apiJson(storyboardApi.exportPlan(board.boardId));
  if (!result.ok || !result.data) { say(errorLine(result.data), 'error'); return; }
  const blob = new Blob([JSON.stringify(result.data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `storyboard-${board.boardId.slice(0, 8)}-r${board.revision ?? 0}.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}
</script>

<template>
  <section class="sb-results" aria-label="Результаты">
    <header class="sb-results-head">
      <div>
        <h3>Результаты</h3>
        <p v-if="shot" class="sb-results-sub">{{ shot.id }} · {{ shot.title }} · {{ formatSeconds(shot.duration_s) }}</p>
      </div>
      <div class="sb-results-head-actions">
        <button type="button" class="sb-btn sb-btn-ghost" @click="emit('refresh')">Обновить</button>
        <button type="button" class="sb-btn sb-btn-ghost" title="Вернуться в студию, где видна очередь задач" @click="emit('open-jobs')">К задачам</button>
      </div>
    </header>

    <p v-if="!board || !shot" class="sb-results-note">Выберите план на киноленте, чтобы подготовить его к генерации или импортировать готовый ролик.</p>
    <template v-else>
      <div class="sb-results-actions">
        <button type="button" class="sb-btn sb-btn-accent" :disabled="busy || !board.shots.length" @click="prepare([shot.id])">Подготовить план</button>
        <button type="button" class="sb-btn" :disabled="busy || !board.shots.length" @click="prepare(null)">Подготовить серию</button>
        <button type="button" class="sb-btn" :disabled="assembling" @click="assembleFilm">Собрать фильм</button>
        <button type="button" class="sb-btn sb-btn-ghost" :disabled="!board.assembly" @click="downloadFilm">Скачать MP4</button>
        <button type="button" class="sb-btn sb-btn-ghost" @click="downloadPlanJson">Взять JSON</button>
      </div>
      <p class="sb-results-note">
        «Подготовить» ставит задачи в очередь. Задачи останутся на подтверждении в очереди — утверждение ручное.
      </p>
      <p v-if="message" class="sb-results-line" :class="messageKind === 'error' ? 'is-error' : 'is-ok'" role="status">{{ message }}</p>

      <ul v-if="prepareItems.length" class="sb-results-prep" aria-label="Результаты подготовки">
        <li v-for="item in prepareItems" :key="item.shotKey">
          <span class="sb-prep-shot">{{ item.shotKey }}</span>
          <span class="sb-prep-state" :class="'is-' + item.state">{{ PREPARE_STATE_LABELS[item.state] ?? item.state }}</span>
          <span v-if="item.reason" class="sb-prep-reason">{{ item.reason }}</span>
          <span v-if="item.jobId" class="sb-prep-job">задача {{ item.jobId.slice(0, 8) }}… · {{ jobStateLabel(item.jobId) }}</span>
        </li>
      </ul>

      <p v-if="linkedJobId" class="sb-results-link">
        Связь доски с очередью: задача <strong>{{ linkedJobId.slice(0, 8) }}…</strong>
        <span class="sb-run-status">{{ jobStateLabel(linkedJobId) }}</span>
      </p>

      <div class="sb-results-import">
        <h4>Импорт видео как тейка (работает без AI)</h4>
        <p class="sb-results-note">Выберите видео из проекта — сервер проверит его и запишет как текущий тейк.</p>
        <div class="sb-results-import-row">
          <select class="sb-select" :disabled="busy" :value="pickedAssetId" @change="pickedAssetId = ($event.target as HTMLSelectElement).value">
            <option value="">— видео проекта —</option>
            <option v-for="asset in videoAssets" :key="asset.id" :value="asset.id">{{ assetLabel(asset) }}</option>
          </select>
          <button type="button" class="sb-btn" :disabled="busy" title="Перечитать список видео проекта" @click="loadVideoAssets">Список роликов</button>
          <button type="button" class="sb-btn sb-btn-accent" :disabled="busy || !pickedAssetId" @click="importTake">Импортировать тейк</button>
        </div>
        <video v-if="previewUrl" class="sb-video-preview" :src="previewUrl" controls preload="metadata" aria-label="Превью выбранного видео"></video>
        <p v-if="assetsLoading" class="sb-results-note">Загружаем список видео…</p>
        <p v-else-if="assetsError" class="sb-results-line is-error" role="status">{{ assetsError }}</p>
        <p v-else-if="assetsLoaded && !videoAssets.length" class="sb-results-note">В проекте пока нет видео.</p>
      </div>

      <p class="sb-results-stats">
        {{ runsSummary.total }} тейк(ов) · завершено {{ runsSummary.completed }} · с выходом {{ runsSummary.hasOutput }}
      </p>
      <ul v-if="runs.length" class="sb-results-runs">
        <li v-for="(run, index) in runs" :key="run.runId ?? index">
          <span class="sb-run-id">{{ run.runId ?? `тейк ${index + 1}` }}</span>
          <span class="sb-run-status" :class="{ 'is-done': run.completed }">{{ run.completed ? 'завершён' : (run.status ?? '—') }}</span>
          <span v-if="run.selected" class="sb-run-current">текущий</span>
          <span v-if="run.hasOutput" class="sb-run-output">выход есть{{ run.width ? ` · ${run.width}×${run.height}` : '' }}</span>
        </li>
      </ul>
      <p v-else class="sb-results-empty">Тейков ещё нет: план не отправлялся на генерацию и не импортировался.</p>
      <p v-if="board.assembly" class="sb-results-assembly">
        Есть локальная сборка: {{ board.assembly.shotRuns?.length ?? 0 }} планов,
        {{ board.assembly.createdAt ? new Date(board.assembly.createdAt * 1000).toLocaleString('ru-RU') : 'без даты' }}.
      </p>
    </template>
  </section>
</template>

<style scoped>
.sb-results { display: grid; gap: 10px; }
.sb-results-head { display: flex; justify-content: space-between; align-items: start; gap: 8px; }
.sb-results-head-actions { display: flex; gap: 6px; }
.sb-results h3 { margin: 0; font-size: 14px; }
.sb-results h4 { margin: 0; font-size: 12px; }
.sb-results-sub { margin: 2px 0 0; color: #97a1af; font-size: 11px; }
.sb-results-note { margin: 0; color: #97a1af; font-size: 12px; line-height: 1.45; }
.sb-results-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.sb-results-line { margin: 0; font-size: 12px; line-height: 1.45; }
.sb-results-line.is-ok { color: #58c994; }
.sb-results-line.is-error { color: #e08080; }
.sb-results-prep { margin: 0; padding: 0; list-style: none; display: grid; gap: 5px; }
.sb-results-prep li { display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; padding: 6px 9px; border: 1px solid #303742; border-radius: 7px; background: #1a1f26; font-size: 12px; }
.sb-prep-shot { color: #d5dce4; font-weight: 600; }
.sb-prep-state { color: #97a1af; }
.sb-prep-state.is-create-job { color: #58c994; }
.sb-prep-state.is-waiting-previous { color: #d9a75e; }
.sb-prep-state.is-failed, .sb-prep-state.is-not-ready, .sb-prep-state.is-invalid-references { color: #e08080; }
.sb-prep-reason { color: #97a1af; font-size: 11px; }
.sb-prep-job { color: #63a7ff; font-size: 11px; }
.sb-results-link { margin: 0; font-size: 12px; color: #d5dce4; }
.sb-results-import { display: grid; gap: 7px; padding: 10px; border: 1px solid #2a3340; border-radius: 8px; background: #161c24; }
.sb-results-import-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.sb-results-import-row .sb-select { flex: 1 1 160px; min-width: 120px; }
.sb-results-stats { margin: 0; font-size: 12px; color: #d5dce4; }
.sb-results-runs { margin: 0; padding: 0; list-style: none; display: grid; gap: 6px; }
.sb-results-runs li { display: flex; gap: 8px; align-items: baseline; padding: 7px 9px; border: 1px solid #303742; border-radius: 7px; background: #1a1f26; font-size: 12px; }
.sb-run-id { color: #d5dce4; overflow-wrap: anywhere; }
.sb-run-status { color: #97a1af; }
.sb-run-status.is-done { color: #58c994; }
.sb-run-current { color: #58c994; font-size: 11px; }
.sb-run-output { color: #63a7ff; font-size: 11px; }
.sb-results-empty { margin: 0; color: #97a1af; font-size: 12px; }
.sb-results-assembly { margin: 0; color: #d9a75e; font-size: 11px; }
.sb-btn { border: 1px solid #566171; border-radius: 7px; background: transparent; color: #f1f4f7; font-size: 12px; padding: 5px 10px; cursor: pointer; }
.sb-btn-ghost { color: #63a7ff; border-color: #3a4656; }
.sb-btn-accent { border-color: #4a7dbf; color: #9cc4f5; }
.sb-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.sb-select { border: 1px solid #3a4656; border-radius: 7px; background: #10151c; color: #f1f4f7; font-size: 12px; padding: 5px 8px; }
.sb-video-preview { width: 100%; max-width: 260px; max-height: 150px; border-radius: 7px; background: #000; }
</style>