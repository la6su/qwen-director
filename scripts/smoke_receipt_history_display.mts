// Smoke-проверка отображения истории попыток в App.vue: полный external_run_id
// (если непустая строка) и полный error_detail без обрезки .slice(0,90);
// null/undefined не ломают рендер; вредный HTML отображается как текст.
// Точные backend ID с ведущими/повторяющимися/конечными пробелами SSR-рендерятся
// без нормализации (API требует точного совпадения), а CSS для history-run-id code
// использует white-space:break-spaces (не normal, схлопывающий пробелы).
// Приём smoke_receipt_ui.mts: App.vue реально компилируется при каждом запуске,
// артефакт пишется только в новый временный каталог ОС и НЕ удаляется;
// window.fetch — синтетический mock, никаких реальных запросов после ответа mock.
// DOM-окружение: минимальный фейковый document + @vue/server-renderer (SSR),
// без полноценного DOM (jsdom/happy-dom отсутствуют в зависимостях).
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, compileScript, compileTemplate } from '@vue/compiler-sfc';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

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

// --- Компилируем реальный App.vue (script setup + template) ------------------
const appSourcePath = new URL('../apps/web/src/App.vue', import.meta.url);
const { descriptor } = parse(readFileSync(appSourcePath, 'utf-8'));
if (!descriptor.scriptSetup) throw new Error('App.vue: отсутствует <script setup>');
if (!descriptor.template) throw new Error('App.vue: отсутствует <template>');
const compiledScript = compileScript(descriptor, { id: 'smoke-history-display' });
const compiledTemplate = compileTemplate({
  source: descriptor.template.content,
  id: 'smoke-history-display',
  filename: 'App.vue',
  compilerOptions: { bindingMetadata: compiledScript.bindings },
});
if (compiledTemplate.errors.length) throw new Error(`compileTemplate errors: ${compiledTemplate.errors.join('; ')}`);

// Новый временный каталог ОС; артефакт НЕ удаляется (по требению задачи).
const tmpDir = mkdtempSync(join(tmpdir(), 'smoke-history-display-'));
const scriptPath = join(tmpDir, 'app_script.mts');
writeFileSync(scriptPath, compiledScript.content, 'utf-8');
// Template-код содержит TS-аннотации в сигнатуре render; убираем для чистого JS.
const templateCode = compiledTemplate.code.replace(/:\s*any\b/g, '');
const templatePath = join(tmpDir, 'app_template.mjs');
writeFileSync(templatePath, templateCode, 'utf-8');

// --- Загружаем реальный App.vue с подменой внешних зависимостей --------------
const realJobPolling = new URL('../apps/web/src/job-polling.ts', import.meta.url).href;

const STUB_SOURCE = `
import { h } from 'vue';
const handler = { get: (t, p) => (p === '__esModule' ? true : t[p]) };
export default new Proxy({ name: 'Stub', render() { return h('div'); } }, handler);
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
globalThis.localStorage = { getItem: () => null, setItem: () => {} };
globalThis.window = globalThis as unknown as typeof window & { fetch: typeof fetch };
window.fetch = (async () => ({ ok: true, json: async () => ({}) })) as typeof window.fetch;
window.setInterval = ((callback: () => void, _intervalMs: number) => 1) as typeof window.setInterval;
window.clearInterval = (() => {}) as typeof window.clearInterval;
(window as unknown as Record<string, unknown>).setTimeout = ((_callback: () => void, _ms: number) => 1) as typeof window.setTimeout;
window.prompt = (() => null) as typeof window.prompt;
window.confirm = (() => true) as typeof window.confirm;

// --- Синтетические данные ----------------------------------------------------
const LONG_RUN_ID = 'comfy-run-' + 'x'.repeat(120);
const LONG_ERROR_DETAIL = 'error: timeout after 300s, backend run id at tail: ' + LONG_RUN_ID;
assert.ok(LONG_ERROR_DETAIL.length > 90, 'синтетический error_detail длиннее 90 символов');
assert.ok(LONG_ERROR_DETAIL.endsWith(LONG_RUN_ID), 'ID находится в конце error_detail');

const XSS_PAYLOAD = '<img src=x onerror=alert(1)>';

type SyntheticAttempt = {
  id: string;
  state: string;
  node_id?: string | null;
  created_at?: string | null;
  external_run_id?: string | null;
  error_detail?: string | null;
};

async function renderAttempts(attempts: SyntheticAttempt[]): Promise<string> {
  const scriptMod = await import(pathToFileURL(scriptPath).href);
  const templateMod = await import(pathToFileURL(templatePath).href);
  const { createSSRApp } = await import('vue');
  const { renderToString } = await import('@vue/server-renderer');

  const component = {
    setup(props: Record<string, unknown>, ctx: { expose: () => void }) {
      const bindings = (scriptMod.default as { setup: (p: unknown, c: unknown) => Record<string, any> }).setup(props, ctx);
      bindings.selectedJobAttempts.value = attempts;
      bindings.selectedJobId.value = 'job-synthetic';
      return bindings;
    },
    render: templateMod.render,
  };

  const app = createSSRApp(component);
  return renderToString(app);
}

// --- Сценарий 1: длинный external_run_id и error_detail отображаются полностью -
{
  const html = await renderAttempts([
    { id: 'attempt-1', state: 'unknown', node_id: 'node-A', created_at: '2025-01-01T00:00:00Z', external_run_id: LONG_RUN_ID, error_detail: LONG_ERROR_DETAIL },
  ]);

  assert.ok(html.includes('История попыток'), 'секция истории отрендерена');
  assert.ok(html.includes(LONG_RUN_ID), `полный external_run_id виден в истории (длина ${LONG_RUN_ID.length})`);
  assert.ok(html.includes(LONG_ERROR_DETAIL), `полный error_detail виден в истории (длина ${LONG_ERROR_DETAIL.length}, не обрезан .slice(0,90))`);
  assert.ok(html.includes('history-run-id'), 'класс history-run-id присутствует (перенос длинных строк)');
  assert.ok(html.includes('history-error-detail'), 'класс history-error-detail присутствует (перенос длинных строк)');

  console.log('OK: полный external_run_id и error_detail (>90 символов, ID в конце) отображаются в истории попыток');
}

// --- Сценарий 2: null/undefined не ломают рендер ------------------------------
{
  const html = await renderAttempts([
    { id: 'attempt-2', state: 'succeeded', node_id: null, created_at: null, external_run_id: null, error_detail: null },
    { id: 'attempt-3', state: 'failed' }, // поля external_run_id/error_detail отсутствуют (undefined)
  ]);

  assert.ok(html.includes('История попыток'), 'секция истории рендерится при null/undefined полях');
  assert.ok(!html.includes('external_run_id:'), 'пустой/null external_run_id не отображается');
  // error_detail=null и undefined — блок не рендерится
  const dangerSpans = (html.match(/uk-text-danger/g) ?? []).length;
  assert.equal(dangerSpans, 0, 'null/undefined error_detail не создаёт uk-text-danger блок');

  console.log('OK: null/undefined external_run_id и error_detail не ломают рендер истории');
}

// --- Сценарий 3: пустая строка external_run_id не отображается ----------------
{
  const html = await renderAttempts([
    { id: 'attempt-4', state: 'failed', node_id: null, created_at: null, external_run_id: '', error_detail: 'plain error' },
  ]);

  assert.ok(html.includes('История попыток'), 'секция истории рендерится');
  assert.ok(!html.includes('external_run_id:'), 'пустая строка external_run_id не отображается');
  assert.ok(html.includes('plain error'), 'error_detail отображается при пустом external_run_id');

  console.log('OK: пустая строка external_run_id не создаёт блок, error_detail виден');
}

// --- Сценарий 4: вредный HTML отображается как текст (без v-html) -------------
{
  const html = await renderAttempts([
    { id: 'attempt-5', state: 'failed', node_id: null, created_at: null, external_run_id: XSS_PAYLOAD, error_detail: XSS_PAYLOAD },
  ]);

  assert.ok(!html.includes('<img'), 'вредный <img> не инъецирован как HTML-тег');
  assert.ok(html.includes('&lt;img') || html.includes(XSS_PAYLOAD), 'вредный HTML отображается как экранированный текст');
  // external_run_id и error_detail с XSS должны быть видимы как текст
  assert.ok(html.includes('external_run_id:'), 'блок external_run_id присутствует');

  console.log('OK: вредный HTML отображается как текст, без v-html инъекции');
}

// --- Сценарий 5: точный backend ID с пробелами (ведущие, повторяющиеся, конечные) -
{
  // API требует точного совпадения строки; SSR не должен нормализовать пробелы.
  const SPACED_RUN_ID = '   comfy-run-42  trailing  ';
  assert.ok(SPACED_RUN_ID.startsWith('   '), 'синтетический ID начинается с ведущих пробелов');
  assert.ok(SPACED_RUN_ID.includes('  '), 'синтетический ID содержит повторяющиеся пробелы');
  assert.ok(SPACED_RUN_ID.endsWith('  '), 'синтетический ID заканчивается конечными пробелами');

  const html = await renderAttempts([
    { id: 'attempt-6', state: 'failed', node_id: null, created_at: null, external_run_id: SPACED_RUN_ID, error_detail: null },
  ]);

  assert.ok(html.includes('История попыток'), 'секция истории рендерится');
  // SSR выводит текст интерполяции как есть; нормализация пробелов сломала бы точное совпадение.
  assert.ok(
    html.includes(SPACED_RUN_ID),
    `external_run_id с ведущими/повторяющимися/конечными пробелами рендерится SSR без нормализации`,
  );
  // В HTML-тексте пробелы не схлопываются и не заменяются &nbsp;; проверим сырой вид.
  assert.ok(
    html.includes('>   comfy-run-42  trailing  <'),
    'пробелы в code сохранены дословно (без &nbsp; и без обрезки краёв)',
  );

  // CSS: white-space:break-spaces для history-run-id code (сохраняет пробелы,
  // переносит длинные строки, оставляет выделение). normal бы схлопывал пробелы.
  const appCss = readFileSync(appSourcePath, 'utf-8');
  const runIdCodeRule = appCss.match(/\.history-run-id code\{[^}]*\}/);
  assert.ok(runIdCodeRule, 'CSS-правило .history-run-id code присутствует в App.vue');
  assert.ok(
    /white-space:\s*break-spaces/.test(runIdCodeRule![0]),
    '.history-run-id code использует white-space:break-spaces (не normal)',
  );
  assert.ok(
    !/white-space:\s*normal/.test(runIdCodeRule![0]),
    '.history-run-id code не содержит white-space:normal',
  );
  // Перенос длинных строк и выделение сохранены.
  assert.ok(/overflow-wrap:\s*anywhere/.test(runIdCodeRule![0]), 'перенос длинных строк (overflow-wrap:anywhere) сохранён');
  assert.ok(/user-select:all/.test(runIdCodeRule![0]), 'выделение кода (user-select:all) сохранено');

  console.log('OK: точный backend ID с пробелами рендерится SSR без нормализации; CSS white-space:break-spaces присутствует');
}

// После всех сценариев mock отключён; реальных запросов не было.
globalThis.window.fetch = (async () => { throw new Error('fetch после mock вызван — это ошибка теста'); }) as typeof window.fetch;

console.log('OK: история попыток — полный external_run_id и error_detail, null/undefined безопасны, HTML экранирован, пробелы в точных ID сохранены (SSR)');
// Временный каталог с артефактом НЕ удаляется (по требению задачи).