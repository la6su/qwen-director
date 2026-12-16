// Поведенческая проверка reconcileQueueJob в реальном App.vue: подтверждённый
// externalRunId с ведущими/хвостовыми пробелами должен уходить в manifest
// побайтово (без trim), пустой/пробельный ID не создаёт POST /reconcile.
// Приём smoke_approve_job_race.mts: App.vue реально компилируется при каждом
// запуске, артефакт пишется только в новый временный каталог ОС и НЕ удаляется;
// window.prompt — синтетический подтверждённый ID с пробелами и валидный JSON
// выходов; POST /reconcile перехватывается в window.fetch. Никаких реальных
// запросов после ответа mock, внешних сервисов и БД.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, compileScript } from '@vue/compiler-sfc';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

// --- Минимальный фейковый DOM для vue runtime-dom ----------------------------
function makeElement(tag = 'div') {
  const el: Record<string, unknown> = {
    tagName: String(tag).toUpperCase(), nodeType: 1, style: {}, children: [], childNodes: [], parentNode: null,
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    setAttribute() {}, removeAttribute() {}, addEventListener() {}, removeEventListener() {},
    appendChild(child: unknown) { el.childNodes.push(child); return child; },
    insertBefore(child: unknown) { el.childNodes.push(child); return child; },
    removeChild(child: unknown) { el.childNodes = (el.childNodes as unknown[]).filter((c) => c !== child); return child; },
    contains() { return false; }, querySelector() { return null; }, querySelectorAll() { return []; },
    get textContent() { return ''; }, set textContent(_v: string) {},
    ownerDocument: null, nodeValue: '', click() {}, focus() {}, blur() {},
  };
  Object.defineProperty(el, 'firstChild', { get: () => (el.childNodes as unknown[])[0] ?? null });
  return el;
}
globalThis.document = {
  nodeType: 9, createElement: makeElement, createElementNS: (_ns: string, tag: string) => makeElement(tag),
  createTextNode: (text: string) => ({ nodeType: 3, textContent: String(text), parentNode: null }),
  createComment: (text: string) => ({ nodeType: 8, textContent: String(text), parentNode: null }),
  querySelector: () => null, documentElement: makeElement('html'), body: makeElement('body'),
};
globalThis.Element = class {}; globalThis.SVGElement = class {}; globalThis.HTMLElement = class {}; globalThis.MathMLElement = class {};

// --- Компилируем реальный App.vue (script setup) при каждом запуске ----------
const appSourcePath = new URL('../apps/web/src/App.vue', import.meta.url);
const { descriptor } = parse(readFileSync(appSourcePath, 'utf-8'));
if (!descriptor.scriptSetup) throw new Error('App.vue: отсутствует <script setup>');
const compiled = compileScript(descriptor, { id: 'smoke-receipt-ui' });

// Новый временный каталог ОС; артефакт НЕ удаляется (по требению задачи).
const tmpDir = mkdtempSync(join(tmpdir(), 'smoke-receipt-ui-'));
const compiledPath = join(tmpDir, 'app_compiled.mts');
writeFileSync(compiledPath, compiled.content, 'utf-8');

// --- Загружаем реальный App.vue с подменой внешних зависимостей --------------
const realJobPolling = new URL('../apps/web/src/job-polling.ts', import.meta.url).href;

const STUB_SOURCE = `
const handler = { get: (t, p) => (p === '__esModule' ? true : () => undefined) };
export default new Proxy({}, handler);
export const alignMiniMaxH3Frames = () => 0;
export const compileH3BasePrompt = () => '';
export const compileH3Ref2VAPrompt = () => '';
export const inspectH3Prompt = () => [];
export const normalizeH3EventPlan = () => null;
export const reviewH3EventCausality = () => null;
export const minimaxDirectorMediaKey = () => '';
export const parseMiniMaxDirectorTimeline = () => null;
export const normalizeComfyWorkflow = () => ({});
export const compactImageEditReferences = () => [];
`;

const vueUrl = new URL('../node_modules/vue/index.mjs', import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './job-polling') return { url: realJobPolling, shortCircuit: true };
    if (specifier === 'vue') return { url: vueUrl, shortCircuit: true };
    if (
      specifier.endsWith('.vue') ||
      specifier.startsWith('@qwendirector/') ||
      specifier === './workflow-import' ||
      specifier === './image-edit-references'
    ) {
      return { url: 'data:text/javascript,' + encodeURIComponent(STUB_SOURCE), shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

// --- Контролируемые браузерные глобалы до импорта модуля ---------------------
const timers = new Map<number, { callback: () => void; intervalMs: number }>();
let nextTimerId = 1;
globalThis.localStorage = { getItem: () => null, setItem: () => {} };
globalThis.window = globalThis as unknown as typeof window & { fetch: typeof fetch };
window.fetch = (async () => ({ ok: true, json: async () => ({}) })) as typeof window.fetch;
window.setInterval = ((callback: () => void, intervalMs: number) => { const id = nextTimerId++; timers.set(id, { callback, intervalMs }); return id; }) as typeof window.setInterval;
window.clearInterval = ((id: number) => { timers.delete(id); }) as typeof window.clearInterval;
(window as unknown as Record<string, unknown>).setTimeout = (callback: () => void, _ms: number) => { const id = nextTimerId++; timers.set(id, { callback, intervalMs: 0 }); return id; };
window.prompt = (() => null) as typeof window.prompt;
window.confirm = (() => true) as typeof window.confirm;

// Синтетические данные: подтверждённый ID с ведущими/хвостовыми пробелами и
// валидный JSON выходов (assetVersionId — UUID, sha256 — 64 hex).
const CONFIRMED_RUN_ID = '  comfy-run-abc123  ';
const SYNTHETIC_OUTPUTS = [
  { logicalName: 'take-01.mp4', assetVersionId: '11111111-2222-4333-8444-555555555555', sha256: 'a'.repeat(64), mimeType: 'video/mp4' },
];
const OUTPUTS_JSON = JSON.stringify(SYNTHETIC_OUTPUTS, null, 2);

// Перехват fetch: GET /result отдаёт синтетические выходы для prompt-подстановки,
// POST /reconcile записывает body и отвечает успехом; прочие запросы — пустой OK.
type ReconcileCapture = { url: string; method?: string; body: Record<string, unknown> };
const reconcilePosts: ReconcileCapture[] = [];
let resultPayload: Record<string, unknown> | null = null;

function installMockFetch() {
  globalThis.window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = String(init?.method ?? 'GET').toUpperCase();
    if (url.includes('/result') && method === 'GET') {
      return { ok: true, json: async () => resultPayload ?? {} };
    }
    if (url.includes('/reconcile') && method === 'POST') {
      reconcilePosts.push({ url, method, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      return { ok: true, json: async () => ({ attemptId: 'attempt-01', jobId: 'job-A', state: 'succeeded' }) };
    }
    if (url.includes('/jobs') && method === 'GET') {
      return { ok: true, json: async () => ({ jobs: [] }) };
    }
    return { ok: true, json: async () => ({}) };
  };
}

// Очередь-задача в состоянии reconciling с attempt_id (иначе reconcileQueueJob
// выходит по !item.attempt_id).
const QUEUE_ITEM = { id: 'job-A', state: 'reconciling', attempt_id: 'attempt-01', plan_hash: 'hash-A' };

function resetState() {
  reconcilePosts.length = 0;
  timers.clear();
}

try {
  const mod = await import(pathToFileURL(compiledPath).href);
  const ctx = mod.default.setup({}, { expose: () => {} });

  // --- Сценарий 1: ID с пробелами уходит в manifest побайтово ------------------
  {
    resetState();
    resultPayload = { attempt_id: 'attempt-01', assets: SYNTHETIC_OUTPUTS };

    const promptCalls: Array<string | null> = [];
    let promptIndex = 0;
    window.prompt = ((message?: string, _defaultValue?: unknown) => {
      promptCalls.push(String(message ?? ''));
      // Первый prompt — подтверждённый ID с пробелами; второй — JSON выходов.
      return promptIndex++ === 0 ? CONFIRMED_RUN_ID : OUTPUTS_JSON;
    }) as typeof window.prompt;

    installMockFetch();
    await ctx.reconcileQueueJob(QUEUE_ITEM, 'success');
    await flush();

    assert.equal(reconcilePosts.length, 1, `ожидаем ровно 1 POST /reconcile, получено ${reconcilePosts.length}`);
    const manifest = reconcilePosts[0].body.manifest as Record<string, unknown>;
    // Побайтовое совпадение с исходной строкой (Buffer сравнение без нормализации).
    assert.equal(
      Buffer.from(String(manifest.externalRunId), 'utf8').toString('hex'),
      Buffer.from(CONFIRMED_RUN_ID, 'utf8').toString('hex'),
      `manifest.externalRunId должен совпадать с исходной строкой побайтово: получено ${JSON.stringify(manifest.externalRunId)}`,
    );
    assert.notEqual(String(manifest.externalRunId), CONFIRMED_RUN_ID.trim(), 'externalRunId не должен быть trim-нутым');
    assert.deepEqual(manifest.outputs, SYNTHETIC_OUTPUTS, 'manifest.outputs содержит подтверждённые выходы');
    assert.equal(reconcilePosts[0].body.decision, 'success', 'decision=success');
    assert.ok(promptCalls.length >= 2, 'запрошены prompt ID и prompt выходов');

    console.log('OK: externalRunId с ведущими/хвостовыми пробелами уходит в manifest побайтово (без trim)');
  }

  // --- Сценарий 2: пустой ID не создаёт POST ------------------------------------
  {
    resetState();
    resultPayload = null;
    let promptIndex = 0;
    window.prompt = (() => { promptIndex++; return promptIndex === 1 ? '' : OUTPUTS_JSON; }) as typeof window.prompt;

    installMockFetch();
    await ctx.reconcileQueueJob(QUEUE_ITEM, 'success');
    await flush();

    assert.equal(reconcilePosts.length, 0, `пустой ID не должен создавать POST /reconcile, получено ${reconcilePosts.length}`);

    console.log('OK: пустой подтверждённый ID не создаёт POST /reconcile');
  }

  // --- Сценарий 3: пробельный ID не создаёт POST --------------------------------
  {
    resetState();
    resultPayload = null;
    let promptIndex = 0;
    window.prompt = (() => { promptIndex++; return promptIndex === 1 ? '   ' : OUTPUTS_JSON; }) as typeof window.prompt;

    installMockFetch();
    await ctx.reconcileQueueJob(QUEUE_ITEM, 'success');
    await flush();

    assert.equal(reconcilePosts.length, 0, `пробельный ID не должен создавать POST /reconcile, получено ${reconcilePosts.length}`);

    console.log('OK: пробельный подтверждённый ID не создаёт POST /reconcile');
  }

  // --- Сценарий 4: отмена подтверждения (prompt null) не создаёт POST ----------
  {
    resetState();
    resultPayload = null;
    window.prompt = (() => null) as typeof window.prompt;

    installMockFetch();
    await ctx.reconcileQueueJob(QUEUE_ITEM, 'success');
    await flush();

    assert.equal(reconcilePosts.length, 0, `отмена подтверждения не должна создавать POST /reconcile, получено ${reconcilePosts.length}`);

    console.log('OK: отмена ввода ID (prompt null) не создаёт POST /reconcile');
  }

  // --- Сценарий 5: decision=failed отправляет reconcile без prompt ID ----------
  {
    resetState();
    resultPayload = null;
    let promptCalls = 0;
    window.prompt = (() => { promptCalls++; return OUTPUTS_JSON; }) as typeof window.prompt;

    installMockFetch();
    await ctx.reconcileQueueJob(QUEUE_ITEM, 'failed');
    await flush();

    assert.equal(reconcilePosts.length, 1, `ожидаем 1 POST /reconcile для failed, получено ${reconcilePosts.length}`);
    assert.equal(promptCalls, 0, 'decision=failed не запрашивает prompt ID/выходов');
    const manifest = reconcilePosts[0].body.manifest as Record<string, unknown>;
    assert.equal(manifest.externalRunId, undefined, 'manifest failed не содержит externalRunId');
    assert.deepEqual(manifest.outputs, undefined, 'manifest failed не содержит outputs');

    console.log('OK: decision=failed фиксируется без запроса ID и выходов');
  }

  // После всех сценариев mock отключён; реальных запросов не было.
  globalThis.window.fetch = (async () => { throw new Error('fetch после mock вызван — это ошибка теста'); }) as typeof window.fetch;

  console.log('OK: reconcile UI — manifest.externalRunId побайтово, пустой/пробельный ID без POST');
} finally {
  // Временный каталог с артефактом НЕ удаляется (по требению задачи).
}