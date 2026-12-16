// Поведенческая проверка гонки approveJob при смене задачи и после unmount.
// Сценарии: (1) запрос утверждения A висит → createJob заменяет job на B →
// ответ A приходит — не меняет status/result/опрос B; (2) успешное утверждение
// при неизменной задаче опрашивает A; (3) неудачное утверждение не запускает опрос;
// (4) реальный Vue lifecycle: approveJob висит → app.unmount() (onUnmounted
// останавливает опрос) → ответ A приходит — ни status/result, ни новый интервал.
// Без внешних сервисов: контролируемые fetch/таймеры и минимальный фейковый DOM.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, compileScript } from '@vue/compiler-sfc';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

// --- Минимальный фейковый DOM для vue runtime-dom (lifecycle-тесты) ---------
// runtime-dom читает `document` при загрузке модуля → глобалы задаются до импорта.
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

// --- Компилируем реальный App.vue (script setup) при каждом запуске -----------
// Артефакт пересобирается из текущего исходника, чтобы тест никогда не выполнял
// устаревшую копию. Скомпилированный код исполняется через tsx-загрузчик:
// './job-polling' резолвится в реальный job-polling.ts, остальные импорты — стабы.
const appSourcePath = new URL('../apps/web/src/App.vue', import.meta.url);
const { descriptor } = parse(readFileSync(appSourcePath, 'utf-8'));
if (!descriptor.scriptSetup) throw new Error('App.vue: отсутствует <script setup>');
const compiled = compileScript(descriptor, { id: 'smoke-approve-race' });

// Артефакт во временном каталоге (вне репозитория), удаляется в finally.
const tmpDir = mkdtempSync(join(tmpdir(), 'smoke-approve-job-race-'));
const compiledPath = join(tmpDir, 'app_compiled.mts');
writeFileSync(compiledPath, compiled.content, 'utf-8');

// --- Загружаем реальный App.vue (script setup) с подменой внешних зависимостей --
// './job-polling' → реальный файл; .vue и пакетные импорты → data-стабы.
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
    if (specifier === './job-polling') {
      return { url: realJobPolling, shortCircuit: true };
    }
    // Артефакт лежит во временном каталоге вне репозитория, поэтому bare-импорты
    // ('vue') не резолвятся от его пути — указываем на node_modules репозитория.
    if (specifier === 'vue') {
      return { url: vueUrl, shortCircuit: true };
    }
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

// Контролируемые браузерные глобалы до импорта модуля.
const timers = new Map<number, { callback: () => void; intervalMs: number }>();
let nextTimerId = 1;
const clearedTimers: number[] = [];
globalThis.localStorage = { getItem: () => null, setItem: () => {} };
globalThis.window = globalThis as unknown as typeof window & { fetch: typeof fetch };
window.fetch = (async () => ({ ok: true, json: async () => ({}) })) as typeof window.fetch;
window.setInterval = ((callback: () => void, intervalMs: number) => { const id = nextTimerId++; timers.set(id, { callback, intervalMs }); return id; }) as typeof window.setInterval;
window.clearInterval = ((id: number) => { clearedTimers.push(id); timers.delete(id); }) as typeof window.clearInterval;
(window as unknown as Record<string, unknown>).setTimeout = (callback: () => void, _ms: number) => { const id = nextTimerId++; timers.set(id, { callback, intervalMs: 0 }); return id; };
window.prompt = (() => null) as typeof window.prompt;
window.confirm = (() => true) as typeof window.confirm;

try {
  const mod = await import(pathToFileURL(compiledPath).href);
  const ctx = mod.default.setup({}, { expose: () => {} });

  // --- Сценарий 1: ответ утверждения A после смены задачи на B -------------------
  {
    // Контролируемый fetch: утверждение A «висит» до завершения createJob(B).
    let resolveApproveA: ((value: { ok: boolean; json: () => Promise<Record<string, unknown>> }) => void) | undefined;
    const approveAPending = new Promise<{ ok: boolean; json: () => Promise<Record<string, unknown>> }>((resolve) => { resolveApproveA = resolve; });
    const requestedUrls: string[] = [];

    globalThis.window.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('/approve')) return approveAPending; // утверждение A висит
      return { ok: true, json: async () => ({ jobId: 'job-B', planHash: 'hash-B' }) }; // createJob(B) успешен
    };

    // Исходное состояние: задача A awaiting approval, опрос не запущен.
    ctx.job.value = { id: 'job-A', planHash: 'hash-A' };
    ctx.status.value = 'awaiting approval';
    ctx.result.value = '';
    assert.equal(ctx.jobPoll.isRunning, false, 'исходно опрос не запущен');

    // 1. Запущено утверждение A (запрос висит).
    const approvePromise = ctx.approveJob();
    await flush();
    assert.ok(requestedUrls.some((url) => url.includes('/v1/jobs/job-A/approve')), 'запрос утверждения A отправлен');

    // 2. createJob успешно заменил job на B (во время висения ответа A).
    ctx.jobPoll.invalidate(); // как в createJob: инвалидация сессии опроса при смене задачи
    ctx.job.value = { id: 'job-B', planHash: 'hash-B' };
    ctx.status.value = 'awaiting approval';
    await flush();

    const statusBeforeLateResponse = ctx.status.value;
    const resultBeforeLateResponse = ctx.result.value;
    const timersBeforeLateResponse = timers.size;

    // 3. Ответ утверждения A приходит после смены задачи.
    resolveApproveA!({ ok: true, json: async () => ({ jobId: 'job-A', state: 'queued' }) });
    await approvePromise;
    await flush();

    // Баг (до исправления): status/result overwritten ответом A ('queued'),
    // watchJob() запущен для job.value.id === 'job-B' — опрос B от утверждения A.
    assert.equal(ctx.status.value, statusBeforeLateResponse, 'поздний ответ утверждения A не меняет статус задачи B');
    assert.equal(ctx.result.value, resultBeforeLateResponse, 'поздний ответ утверждения A не меняет результат задачи B');
    assert.equal(timers.size, timersBeforeLateResponse, 'поздний ответ утверждения A не запускает опрос B');
    assert.equal(ctx.jobPoll.isRunning, false, 'опрос не запущен после позднего ответа утверждения A');
    assert.equal(ctx.job.value.id, 'job-B', 'текущая задача всё ещё B');

    console.log('OK: поздний ответ утверждения A не влияет на задачу B (статус/результат/опрос)');
  }

  // --- Сценарий 1б: заголовки ответа A пришли, json() висит → смена задачи на B --
  // Ровно тот случай из review-находки: проверка job.value?.id выполняется ДО
  // await response.json(); за это время createJob заменяет A на B; json() A
  // завершается позже — status/result и опрос B не должны меняться.
  {
    let resolveApproveAJson: ((value: Record<string, unknown>) => void) | undefined;
    const approveAJsonPending = new Promise<Record<string, unknown>>((resolve) => { resolveApproveAJson = resolve; });
    // Заголовки/ok уже доступны сразу — висит только тело ответа (json()).
    const approveAResponse = { ok: true, json: () => approveAJsonPending };

    globalThis.window.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/approve')) return approveAResponse;
      return { ok: true, json: async () => ({ jobId: 'job-B', planHash: 'hash-B' }) };
    };

    ctx.job.value = { id: 'job-A', planHash: 'hash-A' };
    ctx.status.value = 'awaiting approval';
    ctx.result.value = '';
    assert.equal(ctx.jobPoll.isRunning, false, 'исходно опрос не запущен');

    // 1. Утверждение A запущено; fetch уже вернул response (заголовки пришли).
    const approvePromise = ctx.approveJob();
    await flush();

    // 2. Во время висения json() createJob заменил задачу на B (как в App.vue:
    //    jobPoll.invalidate() перед подменой job.value).
    ctx.jobPoll.invalidate();
    ctx.job.value = { id: 'job-B', planHash: 'hash-B' };
    ctx.status.value = 'awaiting approval';
    await flush();

    const statusBeforeJson = ctx.status.value;
    const resultBeforeJson = ctx.result.value;
    const timersBeforeJson = timers.size;

    // 3. json() задачи A завершается после смены задачи на B.
    resolveApproveAJson!({ jobId: 'job-A', state: 'queued' });
    await approvePromise;
    await flush();

    // Баг (до исправления): проверка до await response.json() уже прошла, поэтому
    // result/status перезаписываются ответом A и watchJob() опрашивает job-B.
    assert.equal(ctx.status.value, statusBeforeJson, 'поздний json() утверждения A не меняет статус задачи B');
    assert.equal(ctx.result.value, resultBeforeJson, 'поздний json() утверждения A не меняет результат задачи B');
    assert.equal(timers.size, timersBeforeJson, 'поздний json() утверждения A не запускает опрос B');
    assert.equal(ctx.jobPoll.isRunning, false, 'опрос не запущен после позднего json() утверждения A');
    assert.equal(ctx.job.value.id, 'job-B', 'текущая задача всё ещё B');

    console.log('OK: json() утверждения A, завершившийся после смены задачи на B, изолирован');
  }

  // --- Сценарий 2: успешное утверждение при неизменной задаче опрашивает её -----
  {
    const requestedUrls: string[] = [];
    globalThis.window.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('/approve')) return { ok: true, json: async () => ({ jobId: 'job-A', state: 'queued' }) };
      return { ok: true, json: async () => ({ state: 'running' }) };
    };

    ctx.job.value = { id: 'job-A', planHash: 'hash-A' };
    ctx.status.value = 'awaiting approval';
    ctx.result.value = '';

    await ctx.approveJob();
    await flush();

    assert.equal(ctx.status.value, 'queued', 'успешное утверждение при неизменной задаче ставит статус queued');
    assert.equal(ctx.jobPoll.isRunning, true, 'успешное утверждение запускает опрос текущей задачи');
    assert.equal(ctx.jobPoll.activeJobId, 'job-A', 'опрос привязан к утверждённой задаче A');
    assert.equal(timers.size, 1, 'активен ровно один таймер опроса');

    console.log('OK: успешное утверждение при неизменной задаче запускает её опрос');
  }

  // --- Сценарий 3: неудачное утверждение не запускает опрос ---------------------
  {
    // Сброс состояния опроса после сценария 2 (задача A была успешно утверждена).
    ctx.jobPoll.stop();
    timers.clear();

    globalThis.window.fetch = async () => ({ ok: false, json: async () => ({ code: 'INVALID_STATE' }) });

    ctx.job.value = { id: 'job-A', planHash: 'hash-A' };
    ctx.status.value = 'awaiting approval';

    await ctx.approveJob();
    await flush();

    assert.equal(ctx.status.value, 'error', 'неудачное утверждение ставит статус error');
    assert.equal(ctx.jobPoll.isRunning, false, 'неудачное утверждение не запускает опрос');
    assert.equal(timers.size, 0, 'таймеры не созданы при неудачном утверждении');

    console.log('OK: неудачное утверждение не запускает опрос');
  }

  // --- Сценарий 4: реальный Vue lifecycle — approveJob после app.unmount() ------
  // Гипотеза: approveJob(A) ждёт response/json; компонент размонтирован
  // (onUnmounted остановил опрос); ответ A приходит; job.value всё ещё A, и
  // обработчик снова запускает интервал после unmount. Критерий: после
  // размонтирования ни ответа в status/result, ни вновь созданного интервала.
  {
    const { createApp, h } = await import('vue');

    // Перехватим bindings реального setup через обёртку компонента.
    let mountedCtx: ReturnType<typeof mod.default.setup> | null = null;
    const WrappedComponent = {
      ...mod.default,
      render: () => h('div'),
      setup(props: Record<string, unknown>, exposeCtx: { expose: () => void }) {
        const result = mod.default.setup(props, exposeCtx);
        mountedCtx = result;
        return result;
      },
    };

    // Контролируемый fetch для onMounted-запросов (projects/runtime/jobs/assets/profiles).
    window.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/projects')) return { ok: true, json: async () => ({ projects: [] }) };
      if (url.includes('/runtime')) return { ok: true, json: async () => ({ runtimes: [], nodes: [] }) };
      if (url.includes('/jobs')) return { ok: true, json: async () => ({ jobs: [] }) };
      if (url.includes('/assets')) return { ok: true, json: async () => ({ assets: [] }) };
      if (url.includes('/workflow-profiles')) return { ok: true, json: async () => ({ profiles: [] }) };
      return { ok: true, json: async () => ({}) };
    };

    const app = createApp(WrappedComponent);
    const container = makeElement('div');
    app.mount(container);
    await flush(); // даём onMounted-запросам завершиться

    assert.ok(mountedCtx, 'setup компонента выполнен и bindings перехвачены');
    const ctx4 = mountedCtx;

    // Исходное состояние: задача A awaiting approval, опрос не запущен.
    ctx4.job.value = { id: 'job-A', planHash: 'hash-A' };
    ctx4.status.value = 'awaiting approval';
    ctx4.result.value = '';
    assert.equal(ctx4.jobPoll.isRunning, false, 'исходно опрос не запущен');

    // Утверждение A висит до размонтирования.
    let resolveApproveA: ((value: { ok: boolean; json: () => Promise<Record<string, unknown>> }) => void) | undefined;
    const approveAPending = new Promise<{ ok: boolean; json: () => Promise<Record<string, unknown>> }>((resolve) => { resolveApproveA = resolve; });
    window.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/approve')) return approveAPending;
      return { ok: true, json: async () => ({}) };
    };

    const approvePromise = ctx4.approveJob();
    await flush();

    const timersBeforeUnmount = timers.size;
    const statusBeforeUnmount = ctx4.status.value;

    // Реальный unmount: onUnmounted останавливает опрос и refresh-таймер.
    app.unmount();
    await flush();

    assert.equal(ctx4.jobPoll.isRunning, false, 'unmount остановил опрос задачи');
    const timersAfterUnmount = timers.size;
    assert.ok(timersAfterUnmount < timersBeforeUnmount, `unmount очистил таймеры (${timersBeforeUnmount} → ${timersAfterUnmount})`);

    // Ответ A приходит после размонтирования; job.value всё ещё A.
    resolveApproveA!({ ok: true, json: async () => ({ jobId: 'job-A', state: 'queued' }) });
    await approvePromise;
    await flush();

    // Критерий: ни ответа в status/result, ни вновь созданного интервала.
    assert.equal(ctx4.status.value, statusBeforeUnmount, 'поздний ответ утверждения A после unmount не меняет статус');
    assert.equal(ctx4.result.value, '', 'поздний ответ утверждения A после unmount не записывает результат');
    assert.equal(timers.size, timersAfterUnmount, 'поздний ответ утверждения A после unmount не создаёт новый интервал');
    assert.equal(ctx4.jobPoll.isRunning, false, 'опрос не перезапущен после unmount');

    console.log('OK: реальный Vue lifecycle — поздний ответ утверждения A после unmount изолирован (status/result/интервал)');
  }

  // --- Сценарий 5: двойное нажатие «Утвердить» до ответа для одного job ---------
  // Критерии: (a) не более одного POST /approve на одно утверждение;
  // (b) поздний ответ не создаёт лишний таймер;
  // (c) ошибка позволяет безопасно повторить после завершения;
  // (d) смена задания и unmount не ломаются.
  // Реальный Vue lifecycle: createApp + mount, управляемые Promise.
  {
    const { createApp, h } = await import('vue');

    let mountedCtx5: ReturnType<typeof mod.default.setup> | null = null;
    const WrappedComponent5 = {
      ...mod.default,
      render: () => h('div'),
      setup(props: Record<string, unknown>, exposeCtx: { expose: () => void }) {
        const result = mod.default.setup(props, exposeCtx);
        mountedCtx5 = result;
        return result;
      },
    };

    // onMounted-запросы.
    window.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/projects')) return { ok: true, json: async () => ({ projects: [] }) };
      if (url.includes('/runtime')) return { ok: true, json: async () => ({ runtimes: [], nodes: [] }) };
      if (url.includes('/jobs')) return { ok: true, json: async () => ({ jobs: [] }) };
      if (url.includes('/assets')) return { ok: true, json: async () => ({ assets: [] }) };
      if (url.includes('/workflow-profiles')) return { ok: true, json: async () => ({ profiles: [] }) };
      return { ok: true, json: async () => ({}) };
    };

    const app5 = createApp(WrappedComponent5);
    app5.mount(makeElement('div'));
    await flush();

    assert.ok(mountedCtx5, 'setup компонента выполнен и bindings перехвачены');
    const ctx5 = mountedCtx5;

    // Сброс таймеров после mount (refreshTimer от onMounted) для чистого подсчёта.
    timers.clear();

    // Исходное состояние.
    ctx5.job.value = { id: 'job-A', planHash: 'hash-A' };
    ctx5.status.value = 'awaiting approval';
    ctx5.result.value = '';
    assert.equal(ctx5.jobPoll.isRunning, false, 'исходно опрос не запущен');

    // Счётчик POST /approve и управляемый ответ.
    let approvePostCount = 0;
    let resolveApprove: ((value: { ok: boolean; json: () => Promise<Record<string, unknown>> }) => void) | undefined;
    const approvePending = new Promise<{ ok: boolean; json: () => Promise<Record<string, unknown>> }>((resolve) => { resolveApprove = resolve; });

    window.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/approve')) { approvePostCount++; return approvePending; }
      return { ok: true, json: async () => ({}) };
    };

    // (a) Двойное нажатие до ответа — не более одного POST.
    const p1 = ctx5.approveJob();
    await flush();
    const p2 = ctx5.approveJob();
    await flush();

    assert.equal(approvePostCount, 1, `двойное нажатие: ожидаем 1 POST /approve, получено ${approvePostCount}`);
    assert.equal(timers.size, 0, 'до ответа нет таймеров опроса');

    // Разрешаем ответ.
    resolveApprove!({ ok: true, json: async () => ({ jobId: 'job-A', state: 'queued' }) });
    await Promise.all([p1, p2]);
    await flush();

    // (b) Поздний ответ не создаёт лишний таймер.
    assert.equal(approvePostCount, 1, 'после ответа по-прежнему 1 POST');
    assert.equal(timers.size, 1, `после успешного утверждения ровно 1 таймер опроса, получено ${timers.size}`);
    assert.equal(ctx5.jobPoll.isRunning, true, 'опрос запущен после успешного утверждения');
    assert.equal(ctx5.status.value, 'queued', 'статус queued после успешного утверждения');

    // (c) Ошибка позволяет безопасно повторить после завершения.
    ctx5.jobPoll.stop();
    timers.clear();
    ctx5.job.value = { id: 'job-A', planHash: 'hash-A' };
    ctx5.status.value = 'awaiting approval';

    approvePostCount = 0;
    let resolveApproveFail: ((value: { ok: boolean; json: () => Promise<Record<string, unknown>> }) => void) | undefined;
    const failPending = new Promise<{ ok: boolean; json: () => Promise<Record<string, unknown>> }>((resolve) => { resolveApproveFail = resolve; });

    window.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/approve')) { approvePostCount++; return failPending; }
      return { ok: true, json: async () => ({}) };
    };

    const p3 = ctx5.approveJob();
    await flush();
    const p4 = ctx5.approveJob(); // второе нажатие во время висения первого
    await flush();

    assert.equal(approvePostCount, 1, `ошибка+повтор: ожидаем 1 POST до ответа, получено ${approvePostCount}`);

    // Первая попытка завершается ошибкой.
    resolveApproveFail!({ ok: false, json: async () => ({ code: 'INVALID_STATE' }) });
    await Promise.all([p3, p4]);
    await flush();

    assert.equal(ctx5.status.value, 'error', 'ошибка утверждения ставит статус error');
    assert.equal(ctx5.jobPoll.isRunning, false, 'ошибка не запускает опрос');
    assert.equal(timers.size, 0, 'ошибка не создаёт таймеры');

    // Повтор после завершения ошибки — новый POST разрешён.
    approvePostCount = 0;
    let resolveApproveRetry: ((value: { ok: boolean; json: () => Promise<Record<string, unknown>> }) => void) | undefined;
    const retryPending = new Promise<{ ok: boolean; json: () => Promise<Record<string, unknown>> }>((resolve) => { resolveApproveRetry = resolve; });

    window.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/approve')) { approvePostCount++; return retryPending; }
      return { ok: true, json: async () => ({}) };
    };

    ctx5.status.value = 'awaiting approval';
    const p5 = ctx5.approveJob();
    await flush();
    assert.equal(approvePostCount, 1, 'повтор после ошибки отправляет новый POST');

    resolveApproveRetry!({ ok: true, json: async () => ({ jobId: 'job-A', state: 'queued' }) });
    await p5;
    await flush();

    assert.equal(ctx5.status.value, 'queued', 'повтор после ошибки успешно завершается');
    assert.equal(timers.size, 1, 'повтор запускает опрос');

    // (d) Смена задания и unmount не ломаются.
    ctx5.jobPoll.stop();
    timers.clear();
    app5.unmount();
    await flush();

    console.log('OK: двойное нажатие «Утвердить» — один POST, поздний ответ без лишнего таймера, ошибка безопасна для повтора, unmount изолирован');
  }

  // --- Сценарий 6: гонка блокировки при смене задачи A → B -----------------------
  // Review-находка: общий approvingJobId небезопасен при порядке:
  // (1) утверждение A висит (POST отправлен, ответ не пришёл);
  // (2) пользователь создаёт задачу B (job.value заменяется на B);
  // (3) пользователь нажимает "Утвердить" для B — блокировка B сохраняется;
  // (4) ответ A завершается и в finally безусловно обнуляет флаг;
  // (5) второй клик на B отправляет второй POST, хотя утверждение B ещё висит.
  //
  // Критерий: блокировка B должна сохраняться до завершения именно B, даже если
  // A завершится раньше. Второй клик на B во время висения утверждения B не должен
  // отправить второй POST.
  {
    const { createApp, h } = await import('vue');

    let mountedCtx6: ReturnType<typeof mod.default.setup> | null = null;
    const WrappedComponent6 = {
      ...mod.default,
      render: () => h('div'),
      setup(props: Record<string, unknown>, exposeCtx: { expose: () => void }) {
        const result = mod.default.setup(props, exposeCtx);
        mountedCtx6 = result;
        return result;
      },
    };

    // onMounted-запросы.
    window.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/projects')) return { ok: true, json: async () => ({ projects: [] }) };
      if (url.includes('/runtime')) return { ok: true, json: async () => ({ runtimes: [], nodes: [] }) };
      if (url.includes('/jobs')) return { ok: true, json: async () => ({ jobs: [] }) };
      if (url.includes('/assets')) return { ok: true, json: async () => ({ assets: [] }) };
      if (url.includes('/workflow-profiles')) return { ok: true, json: async () => ({ profiles: [] }) };
      return { ok: true, json: async () => ({}) };
    };

    const app6 = createApp(WrappedComponent6);
    app6.mount(makeElement('div'));
    await flush();

    assert.ok(mountedCtx6, 'setup компонента выполнен и bindings перехвачены');
    const ctx6 = mountedCtx6;

    // Сброс таймеров после mount для чистого подсчёта.
    timers.clear();

    // Исходное состояние: задача A awaiting approval.
    ctx6.job.value = { id: 'job-A', planHash: 'hash-A' };
    ctx6.status.value = 'awaiting approval';
    ctx6.result.value = '';
    assert.equal(ctx6.jobPoll.isRunning, false, 'исходно опрос не запущен');

    // Счётчик POST /approve и управляемые ответы для A и B.
    let approvePostCount = 0;
    const approveUrls: string[] = [];

    let resolveApproveA: ((value: { ok: boolean; json: () => Promise<Record<string, unknown>> }) => void) | undefined;
    let resolveApproveB: ((value: { ok: boolean; json: () => Promise<Record<string, unknown>> }) => void) | undefined;
    const approveAPending = new Promise<{ ok: boolean; json: () => Promise<Record<string, unknown>> }>((resolve) => { resolveApproveA = resolve; });
    const approveBPending = new Promise<{ ok: boolean; json: () => Promise<Record<string, unknown>> }>((resolve) => { resolveApproveB = resolve; });

    window.fetch = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/approve')) {
        approvePostCount++;
        approveUrls.push(url);
        console.log(`  POST #${approvePostCount}: ${url}`);
        if (url.includes('job-A')) return approveAPending; // A висит
        if (url.includes('job-B')) return approveBPending; // B висит
      }
      return { ok: true, json: async () => ({}) };
    };

    // (1) Утверждение A запущено и висит.
    const pA = ctx6.approveJob();
    await flush();

    assert.equal(approvePostCount, 1, `После первого клика ожидаем 1 POST, получено ${approvePostCount}`);
    assert.ok(approveUrls[0].includes('job-A'), 'Первый POST для job-A');

    // (2) Пользователь создаёт задачу B — job.value заменяется на B.
    ctx6.jobPoll.invalidate(); // как в createJob: инвалидация сессии опроса при смене задачи
    ctx6.job.value = { id: 'job-B', planHash: 'hash-B' };
    ctx6.status.value = 'awaiting approval';
    await flush();

    // (3) Пользователь нажимает "Утвердить" для B — блокировка B сохраняется.
    const pB = ctx6.approveJob();
    await flush();

    assert.equal(approvePostCount, 2, `После клика на B ожидаем 2 POST, получено ${approvePostCount}`);
    assert.ok(approveUrls[1].includes('job-B'), 'Второй POST для job-B');

    // (4) Ответ A завершается и в finally НЕ должен сбрасывать флаг B.
    resolveApproveA!({ ok: true, json: async () => ({ jobId: 'job-A', state: 'queued' }) });
    await pA;
    await flush();

    // Блокировка B должна сохраняться (флаг указывает на B).
    const postCountAfterA = approvePostCount;

    // (5) Второй клик на B во время висения утверждения B — не должен отправить POST.
    const pB2 = ctx6.approveJob();
    await flush();

    // Критерий: второй клик не отправил POST (блокировка B всё ещё активна).
    assert.equal(approvePostCount, postCountAfterA, `Второй клик на B не должен отправить POST: ожидаем ${postCountAfterA}, получено ${approvePostCount}`);

    // Завершение B.
    resolveApproveB!({ ok: true, json: async () => ({ jobId: 'job-B', state: 'queued' }) });
    await Promise.all([pB, pB2]);
    await flush();

    // После завершения B блокировка сброшена.
    assert.equal(approvePostCount, 2, 'Итого ровно 2 POST (A и B), не больше');

    console.log('OK: гонка блокировки при смене задачи A → B — второй клик на B не отправляет POST во время висения утверждения B');

    app6.unmount();
    await flush();
  }

  console.log('OK: гонка approveJob — ответ A после смены задачи на B изолирован, успешное утверждение опрашивает текущую задачу, unmount изолирует поздний ответ');
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}
