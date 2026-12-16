#!/usr/bin/env node
/**
 * dev_demo.mjs — переносимый демо-режим UI QwenDirector ().
 *
 * `npm run demo` поднимает ТЕКУЩИЙ локальный Vue-апп (apps/web) через Vite JS
 * API (configFile:false, envFile:false, HMR, strict fs, прокси выключены) на
 * 127.0.0.1:5174 и отвечает синтетическим read-only каталогом:
 *
 *   - один нейтральный автомобильный демо-проект (без имён пользователей и
 *     проектов), одна короткая сцена, три шота с готовыми к просмотру
 *     превью-кадрами (синтетические PNG, генерируются на месте);
 *   - GET /v1/projects, /v1/projects/:id/timeline, /v1/jobs, /v1/assets,
 *     /v1/assets/:id, /v1/runtime, /v1/runtime/comfy-schema, /v1/nodes,
 *     /v1/workflow-profiles (+ /catalog, /:id/revisions),
 *     /v1/jobs/:id[/result|/attempts|/export], /v1/projects/:id/export,
 *     /health, /ready, /v1/storyboard/status (всегда disabled);
 *   - ЛЮБАЯ мутация (не-GET) и неизвестный API-маршрут честно отвечают
 *     405/404 с кодом DEMO_READ_ONLY — демо ничего не создаёт и не меняет;
 *   - никаких GPU, БД, токенов, ComfyUI, .env и запросов к реальным API;
 *     все ответы строго локальны.
 *
 * Порт: по умолчанию 5174; для QA переопределяется переменной окружения
 * QWEN_DEMO_PORT (целое 1024–65535; strictPort — занятый порт не «плывёт»).
 *
 * Остановка: Ctrl+C (SIGINT/SIGTERM) — корректное закрытие сервера.
 * Smoke-проверка контрактов: scripts/smoke_dev_demo.mjs (npm run smoke:dev-demo).
 */

import { createHash } from 'node:crypto';
import { writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..');
const webRoot = resolve(repoRoot, 'apps', 'web');
const packagesRoot = resolve(repoRoot, 'packages');

// ——— Порт (единственная переменная окружения, которую читает демо) ———

const DEFAULT_PORT = 5174;

function resolvePort() {
  const raw = process.env.QWEN_DEMO_PORT;
  if (raw === undefined || raw === '') return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    console.error(`DEMO_PORT_INVALID: QWEN_DEMO_PORT должен быть целым числом 1024–65535, получено: ${raw}`);
    process.exit(2);
  }
  return port;
}

const port = resolvePort();

// ——— Синтетический демо-каталог (согласован с типами UI и App.vue) ———
// Нейтральная автомобильная сцена: ни имён пользователей, ни имён проектов,
// ни брендов. Превью-кадры — синтетические PNG (заглушки просмотра), а не
// результаты генерации; на UI это прикрыто явной маркировкой «Демо».

const DEMO_PROJECT = { id: 'demo-car-scene', name: 'Demo Car Scene' };
const DEMO_SCENE_ID = 'demo-scene-01';

const DEMO_SHOTS = [
  {
    shotId: 'shot-top',
    title: 'Передние ¾',
    camera: 'Статичная камера перед автомобилем, медленный наезд.',
    action: 'Автомобиль стоит; включаются фары, лёгкое движение подвески.',
    composition: 'Передние три четверти, автомобиль по центру кадра.',
    lighting: 'Мягкий рассеянный свет, лёгкий контровой блик по кузову.',
    sound: 'Тихий гул помещения, щелчок реле фар.',
    music: 'Спокойный фоновый пульс.',
    transition: 'Монтажная склейка.',
  },
  {
    shotId: 'shot-mid',
    title: 'Задний фонарь',
    camera: 'Камера сзади под небольшим углом, медленный панорамный сдвиг.',
    action: 'Автомобиль трогается с места, стоп-сигналы гаснут.',
    composition: 'Задняя панель и фонари в фокусе, кузов уходит в перспективу.',
    lighting: 'Тёплый свет стоп-сигналов, холодный заполняющий.',
    sound: 'Ровный низкий гул двигателя, нарастающий с ускорением.',
    music: 'Пульс усиливается.',
    transition: 'Динамичная склейка.',
  },
  {
    shotId: 'shot-low',
    title: 'Боковой проезд',
    camera: 'Нижняя боковая камера, проезд мимо неподвижной камеры.',
    action: 'Автомобиль проезжает по площадке слева направо.',
    composition: 'Полный силуэт автомобиля в боковом виде, чистый фон.',
    lighting: 'Ровный дневной свет, мягкие отражения по кузову.',
    sound: 'Шины по покрытию, лёгкий элетрический гул.',
    music: 'Ровный ритм.',
    transition: 'Затемнение.',
  },
];

const SHOT_DURATION_SECONDS = 5;

// ——— Синтетические PNG-превью (честные заглушки просмотра) ———

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

/**
 * Минимальный PNG-энкодер (RGBA, фильтр строки 0): детерминированная
 * диагональная полоса + рамка, различимые между шотами по оттенку.
 */
function encodeDemoPng(width, height, hue) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  let offset = 0;
  for (let y = 0; y < height; y += 1) {
    raw[offset] = 0;
    offset += 1;
    for (let x = 0; x < width; x += 1) {
      const stripe = (x + y * 2) % 24 < 12 ? 1 : 0;
      const border = x < 2 || y < 2 || x >= width - 2 || y >= height - 2;
      const shade = border ? 0.85 : 0.35 + 0.25 * stripe;
      raw[offset] = Math.round(255 * shade * (0.55 + 0.45 * Math.cos(hue)));
      raw[offset + 1] = Math.round(255 * shade * (0.55 + 0.45 * Math.cos(hue + 2.1)));
      raw[offset + 2] = Math.round(255 * shade * (0.55 + 0.45 * Math.cos(hue + 4.2)));
      raw[offset + 3] = 255;
      offset += 4;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const DEMO_ASSETS = DEMO_SHOTS.map((shot, index) => {
  const bytes = encodeDemoPng(96, 54, (index * 2.1) + 0.6);
  return {
    id: `demo-asset-${shot.shotId}`,
    logicalName: `demo-${shot.shotId}-preview.png`,
    mimeType: 'image/png',
    sha256: createHash('sha256').update(bytes).digest('hex'),
    sizeBytes: bytes.length,
    kind: 'reference',
    assetKind: 'reference',
    tags: ['demo'],
    bytes,
  };
});

const DEMO_JOBS = DEMO_SHOTS.map((shot, index) => ({
  id: `demo-job-${shot.shotId}`,
  state: 'succeeded',
  project_id: DEMO_PROJECT.id,
  project_name: DEMO_PROJECT.name,
  scene_id: DEMO_SCENE_ID,
  scene_title: 'Сцена 01',
  shot_id: shot.shotId,
  shot_title: shot.title,
  adapter_id: 'comfyui',
  plan_hash: `demo-plan-hash-${shot.shotId}`,
  attempt_id: `demo-attempt-${shot.shotId}`,
  attempt_state: 'succeeded',
  created_at: new Date(Date.now() - (3 - index) * 60_000).toISOString(),
}));

// Профили workflow — минимальные демо-графы; model_stack повторяет реальные
// имена моделей соответствующих графов репозитория (публичные названия).
const DEMO_PROFILES = [
  {
    id: 'solar-h3-steppe-v1',
    name: 'Solar H3 Steppe · демо',
    active: true,
    revision: 1,
    graphHash: 'demo-solar-h3-steppe-graph-hash',
    graph_hash: 'demo-solar-h3-steppe-graph-hash',
    quality_hint: 'solar-blocking',
    qualityHint: 'solar-blocking',
    sampling_steps: undefined,
    reference_bindings: { workbenchKind: 'solar-blocking' },
    model_stack: [
      { role: 'diffusion', nodeClass: 'UNETLoader', name: 'Minimax-h3_Singularity_ref2va_v2_pruned_int8.safetensors' },
      { role: 'lora', nodeClass: 'SolarRendererLoraLoader', name: 'solarrenderer_control_lora.safetensors' },
      { role: 'lora', nodeClass: 'LoraLoaderModelOnly', name: 'pika_h3_flex_ref2va_v1_bf16.safetensors' },
      { role: 'clip', nodeClass: 'CLIPLoader', name: 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors' },
      { role: 'vae', nodeClass: 'VAELoader', name: 'minimax_h3_video_vae_fp16.safetensors' },
      { role: 'upscale', nodeClass: 'SteppeLoadUpscaler', name: 'steppe_h3_video_259M_4step.safetensors' },
    ],
    graph: {
      '1': { class_type: 'UNETLoader', inputs: { unet_name: 'Minimax-h3_Singularity_ref2va_v2_pruned_int8.safetensors', weight_dtype: 'default' } },
      '2': { class_type: 'SolarRendererLoraLoader', inputs: { lora_name: 'solarrenderer_control_lora.safetensors', strength: 1.0 } },
      '3': { class_type: 'LoraLoaderModelOnly', inputs: { lora_name: 'pika_h3_flex_ref2va_v1_bf16.safetensors', strength_model: 1.0 } },
      '6': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors', type: 'minimax', device: 'default' } },
      '7': { class_type: 'VAELoader', inputs: { vae_name: 'minimax_h3_video_vae_fp16.safetensors' } },
      '5': { class_type: 'SolarRendererModel', inputs: { seed: 0 } },
      '18': { class_type: 'SteppeLoadUpscaler', inputs: { model_name: 'steppe_h3_video_259M_4step.safetensors', dtype: 'auto', compile: false } },
      '19': { class_type: 'SteppeUpscaleLatent', inputs: { spatial: true, temporal: false, steps: 0, seed: 0 } },
    },
  },
  {
    id: 'qwen-image-21-t2i-demo',
    name: 'Qwen Image 2.1 · T2I · демо',
    active: false,
    revision: 1,
    graphHash: 'demo-qwen-image-21-t2i-graph-hash',
    graph_hash: 'demo-qwen-image-21-t2i-graph-hash',
    quality_hint: 'quality-8step',
    qualityHint: 'quality-8step',
    reference_bindings: { workbenchKind: 'image-generate' },
    model_stack: [
      { role: 'diffusion', nodeClass: 'UNETLoader', name: 'qwen_image_2.1_int8_convrot.safetensors' },
      { role: 'clip', nodeClass: 'CLIPLoader', name: 'qwen3vl_8b_int8_convrot.safetensors' },
      { role: 'vae', nodeClass: 'VAELoader', name: 'qwen_image_2.1_vae_bf16.safetensors' },
    ],
    graph: {
      '1': { class_type: 'UNETLoader', inputs: { unet_name: 'qwen_image_2.1_int8_convrot.safetensors', weight_dtype: 'default' } },
      '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3vl_8b_int8_convrot.safetensors', type: 'qwen_image', device: 'default' } },
      '3': { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_2.1_vae_bf16.safetensors' } },
      '4': { class_type: 'TextEncodeQwenImage21', inputs: { prompt: '' } },
      '5': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
      '6': { class_type: 'KSampler', inputs: { seed: 0, steps: 8, cfg: 1.0, sampler_name: 'euler', scheduler: 'simple' } },
      '8': { class_type: 'VAEDecode', inputs: {} },
      '9': { class_type: 'SaveImageAdvanced', inputs: { filename_prefix: 'qwendirector/demo' } },
    },
  },
];

function demoTimeline() {
  return {
    scenes: [
      {
        sceneId: DEMO_SCENE_ID,
        title: 'Сцена 01',
        shots: DEMO_SHOTS.map((shot) => ({
          shotId: shot.shotId,
          title: shot.title,
          durationSeconds: SHOT_DURATION_SECONDS,
          position: DEMO_SHOTS.indexOf(shot),
          prompt: {
            prompt: `Нейтральный автомобильный клип: ${shot.title.toLowerCase()} — ${shot.action.toLowerCase()}`,
            camera: shot.camera,
            action: shot.action,
            composition: shot.composition,
            lighting: shot.lighting,
            sound: shot.sound,
            music: shot.music,
            transition: shot.transition,
          },
          sourceMetadata: {},
          references: [],
          assets: DEMO_ASSETS.filter((asset) => asset.id === `demo-asset-${shot.shotId}`).map(({ bytes, ...meta }) => meta),
        })),
      },
    ],
    directorTimeline: null,
  };
}

// ——— HTTP-обработчик демо-API ———

const DEMO_READ_ONLY_MESSAGE = 'Демо-сервер работает в режиме только чтения (GET). Мутации и неизвестные маршруты не выполняются; это честный ответ демо-режима, а не ошибка реального API.';

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders });
  res.end(body);
}

function demoReadOnly(res, method, status) {
  sendJson(res, status, {
    code: 'DEMO_READ_ONLY',
    error: { code: 'DEMO_READ_ONLY', message: DEMO_READ_ONLY_MESSAGE },
    method,
  }, status === 405 ? { allow: 'GET' } : {});
}

function handleDemoApi(req, res) {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const path = url.pathname;
  // Скрытые файлы (/.env, /.git/…): демо не читает и не выдаёт их; SPA
  // fallback Vite не должен превращать такой запрос в index.html.
  // Исключение — кэш оптимизированных зависимостей Vite (node_modules/.vite).
  if (path.split('/').some((segment) => segment.startsWith('.') && segment !== '.' && segment !== '..' && segment !== '.vite')) {
    sendJson(res, 404, { code: 'NOT_FOUND', error: { code: 'NOT_FOUND', message: 'Скрытые файлы не обслуживаются демо-сервером.' } });
    return true;
  }
  const isApiPath = path === '/health' || path === '/ready' || path === '/metrics' || path.startsWith('/v1/');
  if (!isApiPath) return false; // всё остальное — зона Vite (UI, HMR, модули)

  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'GET') {
    demoReadOnly(res, method, 405);
    return true;
  }

  // /health, /ready, /metrics — без /v1
  if (path === '/health') {
    sendJson(res, 200, { status: 'ok', service: 'qwendirector-demo', demo: true });
    return true;
  }
  if (path === '/ready') {
    // Честно: генерационный путь демо не готов — ComfyUI в демо нет.
    sendJson(res, 503, {
      status: 'not_ready',
      degraded: true,
      demo: true,
      checkedAt: new Date().toISOString(),
      checks: [
        { id: 'comfyui', ok: false, status: null, required: true },
        { id: 'llama.cpp', ok: false, status: null, required: false },
        { id: 'storage', ok: true, status: 200, required: true },
      ],
    });
    return true;
  }
  if (path === '/metrics') {
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4', 'cache-control': 'no-store' });
    res.end('qwendirector_demo 1\n');
    return true;
  }

  const segments = path.split('/').filter(Boolean); // ['v1', ...]

  // ——— /v1/storyboard/status — всегда disabled ———
  if (path === '/v1/storyboard/status') {
    sendJson(res, 200, {
      enabled: false,
      reason: 'STORYBOARD_DISABLED',
      configured: { root: false, python: false, data: false, baseUrl: false, model: false },
      queue: { depth: 0, running: false },
      issues: [],
      demo: true,
    });
    return true;
  }

  // ——— /v1/projects ———
  if (path === '/v1/projects') {
    sendJson(res, 200, { projects: [DEMO_PROJECT], demo: true });
    return true;
  }
  if (segments[1] === 'projects' && segments[2] === DEMO_PROJECT.id && segments[3] === 'timeline') {
    sendJson(res, 200, demoTimeline());
    return true;
  }
  if (segments[1] === 'projects' && segments[2] === DEMO_PROJECT.id && segments[3] === 'export') {
    sendJson(res, 200, {
      schema: 'qwendirector-demo-project-manifest/v1',
      project: DEMO_PROJECT,
      scenes: demoTimeline().scenes,
      exportedAt: new Date().toISOString(),
      demo: true,
    }, { 'content-disposition': `attachment; filename="qwendirector-project-${DEMO_PROJECT.id}.manifest.json"` });
    return true;
  }
  if (segments[1] === 'projects' && segments[2] === DEMO_PROJECT.id && segments[3] === 'assets') {
    // POST-импорт в демо не выполняется; GET — список пула проекта.
    sendJson(res, 200, { assets: DEMO_ASSETS.map(({ bytes, ...meta }) => meta) });
    return true;
  }

  // ——— /v1/jobs ———
  if (path === '/v1/jobs') {
    sendJson(res, 200, { jobs: DEMO_JOBS });
    return true;
  }
  if (segments[1] === 'jobs' && segments[2]) {
    const job = DEMO_JOBS.find((item) => item.id === segments[2]);
    if (!job) {
      sendJson(res, 404, { code: 'DEMO_READ_ONLY', error: { code: 'DEMO_READ_ONLY', message: `Задача ${segments[2]} неизвестна демо-каталогу.` } });
      return true;
    }
    if (segments.length === 3) {
      sendJson(res, 200, job);
      return true;
    }
    if (segments[3] === 'result') {
      const asset = DEMO_ASSETS.find((item) => item.id === `demo-asset-${job.shot_id}`);
      sendJson(res, 200, {
        job_id: job.id,
        attempt_id: job.attempt_id,
        state: job.state,
        assets: asset ? [{ id: asset.id, logicalName: asset.logicalName, mimeType: asset.mimeType, sha256: asset.sha256, sizeBytes: asset.sizeBytes }] : [],
        demo: true,
      });
      return true;
    }
    if (segments[3] === 'attempts') {
      sendJson(res, 200, { attempts: [{ attempt_id: job.attempt_id, state: 'succeeded', job_id: job.id, demo: true }] });
      return true;
    }
    if (segments[3] === 'export') {
      sendJson(res, 200, { schema: 'qwendirector-demo-job-manifest/v1', job, demo: true },
        { 'content-disposition': `attachment; filename="qwendirector-${job.id}.manifest.json"` });
      return true;
    }
    sendJson(res, 404, { code: 'DEMO_READ_ONLY', error: { code: 'DEMO_READ_ONLY', message: `Маршрут /v1/jobs/${segments[2]}/${segments[3]} не реализован в демо.` } });
    return true;
  }

  // ——— /v1/assets ———
  if (path === '/v1/assets') {
    sendJson(res, 200, { assets: DEMO_ASSETS.map(({ bytes, ...meta }) => meta) });
    return true;
  }
  if (segments[1] === 'assets' && segments[2]) {
    const asset = DEMO_ASSETS.find((item) => item.id === segments[2]);
    if (!asset) {
      sendJson(res, 404, { code: 'DEMO_READ_ONLY', error: { code: 'DEMO_READ_ONLY', message: `Ассет ${segments[2]} неизвестен демо-каталогу.` } });
      return true;
    }
    res.writeHead(200, {
      'content-type': asset.mimeType,
      'content-length': String(asset.bytes.length),
      'cache-control': 'no-store',
      'content-disposition': `inline; filename="${asset.logicalName}"`,
    });
    res.end(asset.bytes);
    return true;
  }

  // ——— /v1/runtime, /v1/nodes ———
  if (path === '/v1/runtime') {
    sendJson(res, 200, {
      runtimes: [
        { id: 'comfyui', ok: false, latencyMs: 0, capabilities: { h3: false, classes: [] }, resources: { vramDevices: [] } },
        { id: 'llama.cpp', ok: false, latencyMs: 0, capabilities: {}, resources: { vramDevices: [] } },
      ],
      nodes: [],
      demo: true,
    });
    return true;
  }
  if (path === '/v1/runtime/comfy-schema') {
    // Честно: схема ComfyUI в демо не опрашивается.
    sendJson(res, 200, { classes: {}, demo: true });
    return true;
  }
  if (path === '/v1/nodes') {
    sendJson(res, 200, { nodes: [] });
    return true;
  }

  // ——— /v1/workflow-profiles ———
  if (path === '/v1/workflow-profiles') {
    sendJson(res, 200, { profiles: DEMO_PROFILES });
    return true;
  }
  if (path === '/v1/workflow-profiles/catalog') {
    sendJson(res, 200, {
      profiles: DEMO_PROFILES.map(({ graph, ...profile }) => profile),
    });
    return true;
  }
  if (segments[1] === 'workflow-profiles' && segments[2] && segments[3] === 'revisions') {
    const profile = DEMO_PROFILES.find((item) => item.id === segments[2]);
    if (!profile) {
      sendJson(res, 404, { code: 'DEMO_READ_ONLY', error: { code: 'DEMO_READ_ONLY', message: `Профиль ${segments[2]} неизвестен демо-каталогу.` } });
      return true;
    }
    sendJson(res, 200, {
      revisions: [{ revision: 1, graph_hash: profile.graphHash, created_at: new Date().toISOString(), boundary: null }],
    });
    return true;
  }

  // Неизвестный API-маршрут — честный DEMO_READ_ONLY (демо не притворяется).
  sendJson(res, 404, { code: 'DEMO_READ_ONLY', error: { code: 'DEMO_READ_ONLY', message: DEMO_READ_ONLY_MESSAGE }, path });
  return true;
}

// ——— Vite-сервер ———

async function loadVite() {
  const require = createRequire(resolve(repoRoot, 'package.json'));
  const vitePath = require.resolve('vite');
  const vuePluginPath = require.resolve('@vitejs/plugin-vue');
  const vite = await import(vitePath);
  const vueModule = await import(vuePluginPath);
  return { createServer: vite.createServer, vue: vueModule.default };
}

/** Небольшая ненавязчивая маркировка «Демо» — вне App.vue, только в демо. */
function demoBadgePlugin() {
  const badge = `<style>.qwendirector-demo-badge{position:fixed;right:10px;bottom:10px;z-index:9999;pointer-events:none;background:rgba(18,22,28,.82);color:#a9bdd2;border:1px solid rgba(169,189,210,.35);border-radius:6px;font:11px/1.5 system-ui,sans-serif;padding:3px 9px;letter-spacing:.02em}</style>
<script>document.addEventListener('DOMContentLoaded',function(){var el=document.createElement('div');el.className='qwendirector-demo-badge';el.textContent='Демо · только чтение (GET) · без GPU и БД';document.body.appendChild(el);});<\/script>`;
  return {
    name: 'qwendirector-demo-badge',
    transformIndexHtml(html) {
      // В демо-index.html может не быть </body>: дописываем в конец.
      return html.includes('</body>') ? html.replace('</body>', `${badge}</body>`) : `${html}${badge}`;
    },
  };
}

function demoApiPlugin() {
  return {
    name: 'qwendirector-demo-api',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        try {
          if (handleDemoApi(req, res)) return;
        } catch (error) {
          try {
            sendJson(res, 500, { code: 'DEMO_INTERNAL', error: { code: 'DEMO_INTERNAL', message: String((error && error.message) ?? error) } });
          } catch { /* ответ уже не отправить */ }
          return;
        }
        next();
      });
    },
  };
}

async function main() {
  const { createServer, vue } = await loadVite();
  const server = await createServer({
    configFile: false,
    envFile: false,
    root: webRoot,
    clearScreen: false,
    logLevel: 'info',
    plugins: [vue(), demoBadgePlugin(), demoApiPlugin()],
    server: {
      host: '127.0.0.1',
      port,
      strictPort: true,
      open: false,
      proxy: {}, // прокси выключены: демо не ходит в реальный API
      fs: {
        // Строгая файловая система: только UI-приложение и исходники пакетов
        // монорепозитория. .env не читается (envFile:false) и не выдаётся.
        strict: true,
        allow: [webRoot, packagesRoot],
      },
      hmr: { host: '127.0.0.1', protocol: 'ws' },
    },
  });

  try {
    await server.listen();
  } catch (error) {
    const message = String((error && error.message) ?? error);
    console.error(`DEMO_LISTEN_FAILED: не удалось занять порт ${port}: ${message}`);
    console.error('Проверьте, не занят ли порт, или задайте свой: QWEN_DEMO_PORT=<порт> npm run demo');
    process.exit(1);
  }

  const animaticUrl = `http://127.0.0.1:${port}/?project=${DEMO_PROJECT.id}&view=animatic`;
  const studioUrl = `http://127.0.0.1:${port}/`;
  console.log('');
  console.log('QwenDirector демо-сервер (read-only; без GPU, БД, токенов и сети)');
  console.log('');
  console.log(`  Аниматик (открывается сразу): ${animaticUrl}`);
  console.log(`  Студия:                       ${studioUrl}`);
  console.log('');
  console.log('  Инструкции:');
  console.log('   - откройте первую ссылку — UI стартует сразу в редакторе Аниматик');
  console.log('     с нейтральной автомобильной демо-сценой и тремя шотами;');
  console.log('   - закрытие аниматика возвращает в студию; студию можно открыть');
  console.log('     по второй ссылке и переключаться обратно (кнопка «Аниматик»);');
  console.log('   - все GET-маршруты демо-каталога: /v1/projects, /v1/jobs,');
  console.log('     /v1/assets, /v1/runtime, /v1/workflow-profiles, /health,');
  console.log('     /ready, /v1/storyboard/status (disabled);');
  console.log('   - мутации и неизвестные маршруты честно отвечают DEMO_READ_ONLY;');
  console.log('   - превью-кадры шотов — синтетические заглушки просмотра,');
  console.log('     не результаты генерации; маркировка «Демо» видна внизу справа.');
  console.log('');
  console.log(`  Порт: ${port} (переопределение для QA: QWEN_DEMO_PORT=<порт>)`);
  console.log('  Остановка: Ctrl+C');
  console.log('READY ' + studioUrl);

  let closing = false;
  // Синхронная запись: process.exit() может обрезать асинхронный буфер stdout.
  const logSync = (message) => { try { writeSync(process.stdout.fd, `${message}\n`); } catch { /* поток закрыт */ } };
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    logSync(`\nОстановка демо-сервера (${signal})...`);
    // Graceful-close с принудительным пределом: даже если закрытие Vite
    // зависнет (оптимизация зависимостей, watcher), процесс не оставит
    // висящих дескрипторов и выйдет с кодом 0.
    const closed = server.close().then(() => 'resolved', () => 'rejected');
    const timeout = new Promise((resolvePromise) => setTimeout(() => resolvePromise('timeout'), 4000));
    const outcome = await Promise.race([closed, timeout]);
    logSync(`Демо-сервер остановлен (${outcome}). Порт освобождён.`);
    process.exit(0);
  };
  // Vite ставит собственный SIGTERM-обработчик (закрытие + exit 128+15=143).
  // Для предсказуемой остановки (exit 0 + сообщение) заменяем его своим.
  process.removeAllListeners('SIGTERM');
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
}

main().catch((error) => {
  console.error('DEMO_START_FAILED:', error);
  process.exit(1);
});