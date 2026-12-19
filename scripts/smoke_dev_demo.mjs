#!/usr/bin/env node
/**
 * smoke_dev_demo.mjs — smoke-проверка демо-режима ().
 *
 * Поднимает `scripts/dev_demo.mjs` на изолированном порту (по умолчанию
 * 5199, переопределение: QWEN_DEMO_SMOKE_PORT), проверяет контракты
 * демо-каталога (структура, DEMO_READ_ONLY на мутации и неизвестные
 * маршруты, отсутствие .env, маркировка «Демо») и корректную остановку.
 *
 * Запуск: npm run smoke:dev-demo  (или node scripts/smoke_dev_demo.mjs).
 * Сеть наружу не используется; все запросы — на 127.0.0.1.
 */

import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..');
const demoScript = resolve(scriptDir, 'dev_demo.mjs');

const PORT = Number(process.env.QWEN_DEMO_SMOKE_PORT ?? 5199);
const BASE = `http://127.0.0.1:${PORT}`;
const READY_TIMEOUT_MS = 120_000;
// Требование приватности публичного экспорта: имя демо-проекта сверяется
// ТОЧНО с синтетическим «Demo Car Scene»; дополнительно в именах не
// допускается e-mail и пути. В этом файле нет строк и фрагментов (даже
// отдельных букв) личных имён — сравнивать нечего.
const EXPECTED_DEMO_PROJECT_NAME = 'Demo Car Scene';

const results = [];
let checkIndex = 0;

function record(name, ok, detail = '') {
  checkIndex += 1;
  results.push({ name, ok, detail });
  const mark = ok ? 'ok' : 'FAIL';
  console.log(`  [${mark}] ${String(checkIndex).padStart(2, '0')} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function getJson(path, method = 'GET') {
  const response = await fetch(`${BASE}${path}`, { method });
  let payload = null;
  try { payload = await response.json(); } catch { /* не-JSON */ }
  return { status: response.status, payload, headers: response.headers };
}

async function getText(path) {
  const response = await fetch(`${BASE}${path}`);
  return { status: response.status, text: await response.text(), headers: response.headers };
}

function syntheticNameOk(name) {
  const value = String(name ?? '');
  if (value !== EXPECTED_DEMO_PROJECT_NAME) return false;
  if (value.includes('@')) return false;                          // e-mail-адреса
  if (value.includes('/') || value.includes('\\')) return false;  // пути
  return true;
}

async function waitUntilReady(child) {
  return new Promise((resolvePromise, rejectPromise) => {
    let buffer = '';
    const timer = setTimeout(() => {
      cleanup();
      rejectPromise(new Error(`READY_TIMEOUT: демо-сервер не ответил за ${READY_TIMEOUT_MS} мс`));
    }, READY_TIMEOUT_MS);
    const onData = (chunk) => {
      buffer += chunk.toString();
      if (buffer.includes('READY http://127.0.0.1:')) {
        cleanup();
        resolvePromise();
      }
    };
    const onError = (chunk) => { buffer += chunk.toString(); };
    const onExit = (code) => {
      cleanup();
      rejectPromise(new Error(`DEMO_EXIT_EARLY (код ${code}):\n${buffer.trim()}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.stderr.off('data', onError);
      child.off('exit', onExit);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onError);
    child.on('exit', onExit);
  });
}

function waitForExit(child) {
  return new Promise((resolvePromise) => {
    child.on('exit', (code, signal) => resolvePromise({ code, signal }));
  });
}

async function runChecks() {
  // 1–2. health/ready
  {
    const { status, payload } = await getJson('/health');
    record('GET /health → 200 {status:ok, demo:true}', status === 200 && payload?.status === 'ok' && payload?.demo === true, `HTTP ${status}`);
  }
  {
    const { status, payload } = await getJson('/ready');
    const comfy = payload?.checks?.find((item) => item.id === 'comfyui');
    record('GET /ready → 503 not_ready (честно: ComfyUI в демо нет)', status === 503 && payload?.status === 'not_ready' && comfy?.ok === false && comfy?.required === true, `HTTP ${status}`);
  }

  // 3. проекты
  {
    const { status, payload } = await getJson('/v1/projects');
    const project = payload?.projects?.[0];
    record('GET /v1/projects → синтетическое имя «Demo Car Scene», без e-mail/путей', status === 200 && payload?.projects?.length === 1 && project?.id === 'demo-car-scene' && syntheticNameOk(project?.name), project ? `name=${project.name}` : 'пусто');
  }

  // 4. timeline
  {
    const { status, payload } = await getJson('/v1/projects/demo-car-scene/timeline');
    const scenes = payload?.scenes ?? [];
    const shots = scenes[0]?.shots ?? [];
    const shotsOk = shots.length === 3 && shots.every((shot) => shot.shotId && shot.title && Number(shot.durationSeconds) > 0 && shot.assets?.[0]?.id && shot.prompt?.prompt);
    record('GET /v1/projects/:id/timeline → 1 сцена, 3 шота с превью', status === 200 && scenes.length === 1 && shotsOk, `scenes=${scenes.length} shots=${shots.length}`);
  }

  // 5–6. jobs и результаты
  {
    const { status, payload } = await getJson('/v1/jobs');
    const jobs = payload?.jobs ?? [];
    const jobsOk = jobs.length === 3 && jobs.every((job) => job.state === 'succeeded' && job.shot_id && job.plan_hash);
    record('GET /v1/jobs → 3 готовые задачи с shot_id', status === 200 && jobsOk, `jobs=${jobs.length}`);
  }
  {
    const { status, payload } = await getJson('/v1/jobs/demo-job-shot-top/result');
    const asset = payload?.assets?.[0];
    record('GET /v1/jobs/:id/result → ассет просмотра', status === 200 && asset?.id === 'demo-asset-shot-top' && asset?.mimeType === 'image/png', `HTTP ${status}`);
  }
  {
    const { status, payload } = await getJson('/v1/jobs/demo-job-shot-top/attempts');
    record('GET /v1/jobs/:id/attempts → список попыток', status === 200 && Array.isArray(payload?.attempts), `HTTP ${status}`);
  }

  // 7–8. ассеты
  {
    const { status, payload } = await getJson('/v1/assets');
    record('GET /v1/assets → 3 превью-ассета', status === 200 && (payload?.assets ?? []).length === 3, `HTTP ${status}`);
  }
  {
    const response = await fetch(`${BASE}/v1/assets/demo-asset-shot-top`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const pngMagic = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    record('GET /v1/assets/:id → PNG-байты (синтетическое превью)', response.status === 200 && pngMagic && bytes.length > 64, `${bytes.length} байт`);
  }

  // 9–11. runtime/nodes/schema
  {
    const { status, payload } = await getJson('/v1/runtime');
    const comfy = payload?.runtimes?.find((item) => item.id === 'comfyui');
    record('GET /v1/runtime → comfyui ok:false (рендер отключён)', status === 200 && comfy?.ok === false && Array.isArray(payload?.nodes) && payload.nodes.length === 0, `HTTP ${status}`);
  }
  {
    const { status, payload } = await getJson('/v1/runtime/comfy-schema');
    record('GET /v1/runtime/comfy-schema → пустые классы (честно)', status === 200 && payload?.classes && Object.keys(payload.classes).length === 0, `HTTP ${status}`);
  }
  {
    const { status, payload } = await getJson('/v1/nodes');
    record('GET /v1/nodes → пустой список', status === 200 && Array.isArray(payload?.nodes) && payload.nodes.length === 0, `HTTP ${status}`);
  }

  // 12–14. workflow profiles
  {
    const { status, payload } = await getJson('/v1/workflow-profiles');
    const profiles = payload?.profiles ?? [];
    const solar = profiles.find((item) => item.id === 'solar-h3-steppe-v1');
    record('GET /v1/workflow-profiles → демо-профили', status === 200 && profiles.length >= 2 && solar?.active === true, `profiles=${profiles.length}`);
  }
  {
    const { status, payload } = await getJson('/v1/workflow-profiles/catalog');
    record('GET /v1/workflow-profiles/catalog → кандидаты', status === 200 && Array.isArray(payload?.profiles), `HTTP ${status}`);
  }
  {
    const { status, payload } = await getJson('/v1/workflow-profiles/solar-h3-steppe-v1/revisions');
    record('GET /v1/workflow-profiles/:id/revisions → ревизия 1', status === 200 && (payload?.revisions ?? []).length >= 1, `HTTP ${status}`);
  }

  // 15. storyboard disabled
  {
    const { status, payload } = await getJson('/v1/storyboard/status');
    record('GET /v1/storyboard/status → disabled', status === 200 && payload?.enabled === false && payload?.reason === 'STORYBOARD_DISABLED', `HTTP ${status}`);
  }

  // 16–18. мутации → DEMO_READ_ONLY
  for (const [method, path] of [['POST', '/v1/projects'], ['PATCH', '/v1/shots/demo-shot/prompt'], ['DELETE', '/v1/jobs/demo-job-shot-top'], ['PUT', '/v1/workflow-profiles/x']]) {
    const { status, payload } = await getJson(path, method);
    record(`${method} ${path} → 405 DEMO_READ_ONLY`, status === 405 && payload?.code === 'DEMO_READ_ONLY', `HTTP ${status}`);
  }

  // 19. неизвестный маршрут → честный DEMO_READ_ONLY
  {
    const { status, payload } = await getJson('/v1/definitely-unknown-route');
    record('GET /v1/unknown → 404 DEMO_READ_ONLY (честно)', status === 404 && payload?.code === 'DEMO_READ_ONLY', `HTTP ${status}`);
  }

  // 20–21. UI и deep link, маркировка «Демо»
  {
    const { status, text } = await getText('/');
    record('GET / → HTML приложения + бейдж «Демо»', status === 200 && text.includes('id="app"') && text.includes('qwendirector-demo-badge'), `HTTP ${status}`);
    record('Кодировка русской подписи демо объявлена в начале HTML', /<meta charset="utf-8">/i.test(text.slice(0, 1024)));
  }
  {
    const { status, text } = await getText('/?project=demo-car-scene&view=animatic');
    record('GET /?project=…&view=animatic → 200 (прямая ссылка)', status === 200 && text.includes('id="app"'), `HTTP ${status}`);
  }

  // 22. .env не выдаётся
  {
    const response = await fetch(`${BASE}/.env`);
    await response.arrayBuffer().catch(() => {});
    record('GET /.env → не 200 (.env не читается и не выдаётся)', response.status !== 200, `HTTP ${response.status}`);
  }
}

async function main() {
  console.log(`SMOKE dev_demo: порт ${PORT}, база ${BASE}`);
  const child = spawn(process.execPath, [demoScript], {
    cwd: repoRoot,
    env: { ...process.env, QWEN_DEMO_PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let childOutput = '';
  child.stdout.on('data', (chunk) => { childOutput += chunk.toString(); });
  child.stderr.on('data', (chunk) => { childOutput += chunk.toString(); });

  try {
    await waitUntilReady(child);
  } catch (error) {
    const message = String((error && error.message) ?? error);
    if (/DEMO_LISTEN_FAILED|EADDRINUSE|EPERM|EACCES/.test(message) || /DEMO_EXIT_EARLY/.test(message)) {
      console.error('SMOKE_NOT_RUN: демо-сервер не стартовал (порт может быть занят или sandbox запрещает listen).');
      console.error(message);
      try { child.kill('SIGKILL'); } catch { /* уже мёртв */ }
      process.exit(3);
    }
    console.error(message);
    try { child.kill('SIGKILL'); } catch { /* уже мёртв */ }
    process.exit(1);
  }

  let checksFailed = false;
  try {
    await runChecks();
    checksFailed = results.some((item) => !item.ok);
  } catch (error) {
    record('исключение во время проверок', false, String((error && error.message) ?? error));
    checksFailed = true;
  }

  // Корректная остановка: SIGTERM → exit 0.
  child.kill('SIGTERM');
  const exitInfo = await Promise.race([
    waitForExit(child),
    new Promise((resolvePromise) => setTimeout(() => resolvePromise({ code: null, signal: 'TIMEOUT' }), 15_000)),
  ]);
  record('SIGTERM → корректная остановка (exit 0)', exitInfo.code === 0, `код=${exitInfo.code} сигнал=${exitInfo.signal}`);

  const failed = results.filter((item) => !item.ok);
  console.log('');
  console.log(`SMOKE dev_demo: ${results.length - failed.length}/${results.length} проверок пройдено.`);
  if (failed.length || checksFailed) {
    console.error('SMOKE dev_demo: FAIL');
    process.exit(1);
  }
  console.log('SMOKE dev_demo: OK');
  process.exit(0);
}

main();
