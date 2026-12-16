#!/usr/bin/env node
// scripts/probe_steppe_image.mjs — прямая GPU-проверка шага Steppe ×2 для
// готовых изображений (Qwen Image 2.1 → Wan-цепочка) против РЕАЛЬНОГО
// локального ComfyUI. В графе пробы нет ни одной Qwen-модели: в цепочку
// вместо узла-источника готового IMAGE (декод Qwen VAE) подаётся локальная
// PNG из аргумента.
//
// Что делает:
//   1. Строит цепочку реальной общей функцией applySteppeUpscaleToGraph
//      (семья qwen-image графа workflows/qwen_image_2.1_text_to_image.api.json):
//      Wan VAE → VAEEncode → SteppeLoadUpscaler/SteppeUpscaleLatent (только
//      spatial) → Wan VAEDecode → штатные сохранители графа. Остальные узлы
//      Qwen-графы (KSampler, TextEncodeQwenImage21, Qwen VAE и пр.)
//      выбрасываются, а pixels Wan-энкодера переподключаются на LoadImage с
//      локальной PNG — так в промпт не попадает ни одна Qwen-модель.
//   2. Копирует PNG в изолированный подкаталог QWEN_COMFY_INPUT_ROOT
//      (исходник не меняется, ничего не удаляется).
//   3. Fail-closed проверяет локальный вес Steppe на диске до записи
//      (QWEN_COMFY_MODELS_ROOT/latent_upscale_models, общая функция
//      assertSteppeModelWeightsOnDisk; скачиваний нет).
//   4. Работает только при LOCAL_REAL_COMFY=1 и только против loopback
//      127.0.0.1:8188; требует пустую очередь ComfyUI; делает ровно один
//      POST /prompt, ждёт появления истории и печатает имя/размер PNG;
//      по таймауту — отказ.
//
// Запуск (только loopback, без БД и без сети наружу):
//   LOCAL_REAL_COMFY=1 QWEN_COMFY_INPUT_ROOT=/abs/comfy/input \
//   QWEN_COMFY_MODELS_ROOT=/abs/comfy/models \
//   node --import tsx scripts/probe_steppe_image.mjs /abs/path/to/frame.png
//
// Опции: LOCAL_PROBE_TIMEOUT_MS (по умолчанию 600000),
//        LOCAL_PROBE_POLL_MS (по умолчанию 2000).
//
// Данные не удаляются: изолированный staged-файл и исходная PNG остаются;
// вывод печатает пути. Network: только 127.0.0.1:8188.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applySteppeUpscaleToGraph, assertSteppeModelWeightsOnDisk, STEPPE_MODEL_WEIGHT_DIR,
  STEPPE_WAN_2_1_MODEL, WAN_2_1_VAE_NAME,
} from '@qwendirector/workflow-adapters/workbench-catalog';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..');
const COMFY_URL = 'http://127.0.0.1:8188'; // только loopback, без исключений

function fail(code) { console.error(code); process.exit(1); }
const entriesOf = (graph, classType) => Object.entries(graph).filter(([, node]) => node?.class_type === classType);

// ── Аргумент: локальная PNG ─────────────────────────────────────────────────
const pngArg = process.argv[2];
if (!pngArg || pngArg.startsWith('--')) fail('PROBE_USAGE: node --import tsx scripts/probe_steppe_image.mjs /abs/path/to/frame.png');
const pngPath = resolve(pngArg);
if (!existsSync(pngPath) || !statSync(pngPath).isFile()) fail(`PROBE_INPUT_NOT_FOUND:${pngPath}`);
const pngBytes = await readFile(pngPath);
if (!(pngBytes[0] === 0x89 && pngBytes[1] === 0x50 && pngBytes[2] === 0x4e && pngBytes[3] === 0x47)) fail(`PROBE_INPUT_NOT_PNG:${pngPath}`);

// ── Флаг и окружение ────────────────────────────────────────────────────────
if (process.env.LOCAL_REAL_COMFY !== '1') {
  console.error('Probe выполняет реальный POST в ComfyUI только при LOCAL_REAL_COMFY=1.');
  console.error('Пример: LOCAL_REAL_COMFY=1 QWEN_COMFY_INPUT_ROOT=/abs/input QWEN_COMFY_MODELS_ROOT=/abs/models node --import tsx scripts/probe_steppe_image.mjs /abs/frame.png');
  process.exit(2);
}
const inputRoot = process.env.QWEN_COMFY_INPUT_ROOT?.trim() || '';
if (!inputRoot || !isAbsolute(inputRoot) || !existsSync(inputRoot) || !statSync(inputRoot).isDirectory()) {
  fail(`PROBE_INPUT_ROOT_REQUIRED: QWEN_COMFY_INPUT_ROOT — абсолютный существующий input-каталог, общий с ComfyUI (${inputRoot || '<пусто>'}).`);
}
const modelsRoot = process.env.QWEN_COMFY_MODELS_ROOT?.trim() || '';
if (!modelsRoot || !isAbsolute(modelsRoot) || !existsSync(modelsRoot) || !statSync(modelsRoot).isDirectory()) {
  fail(`PROBE_MODELS_ROOT_REQUIRED: QWEN_COMFY_MODELS_ROOT — абсолютный существующий каталог моделей (${modelsRoot || '<пусто>'}).`);
}
const timeoutMs = Number.parseInt(process.env.LOCAL_PROBE_TIMEOUT_MS ?? '600000', 10);
const pollMs = Number.parseInt(process.env.LOCAL_PROBE_POLL_MS ?? '2000', 10);
if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) fail('PROBE_TIMEOUT_INVALID');
if (!Number.isSafeInteger(pollMs) || pollMs <= 0) fail('PROBE_POLL_INVALID');

// ── Веса на месте: fail-closed до записи, без скачиваний ────────────────────
const weightPath = join(modelsRoot, STEPPE_MODEL_WEIGHT_DIR, STEPPE_WAN_2_1_MODEL);
try {
  await assertSteppeModelWeightsOnDisk(modelsRoot, [STEPPE_WAN_2_1_MODEL]);
} catch (error) {
  fail(`PROBE_STEPPE_WEIGHTS:${String(error?.message ?? error)} — ожидаем ${weightPath}`);
}
console.log(`веса на месте: ${weightPath} (${statSync(weightPath).size} байт)`);

// ── Изолированный staged-файл в input-каталоге (ничего не удаляем) ──────────
const runId = randomUUID();
const subfolder = `qwendirector-probe-${runId}`;
const stagedName = `steppe-probe-${runId}.png`;
const stagedDir = join(inputRoot, subfolder);
const stagedPath = join(stagedDir, stagedName);
await mkdir(stagedDir, { recursive: true });
await writeFile(stagedPath, pngBytes);
console.log(`staged: ${stagedPath} (исходник ${pngPath} не изменён; файл остаётся на диске)`);

// ── Граф: реальная общая функция Steppe + локальная PNG вместо готового IMAGE ─
const baseWorkflow = JSON.parse(await readFile(join(repoRoot, 'workflows', 'qwen_image_2.1_text_to_image.api.json'), 'utf8'));
const applied = applySteppeUpscaleToGraph(baseWorkflow);
assert.equal(applied.family, 'qwen-image');
const [wanVaeId, wanEncodeId, loaderId, upscaleId, wanDecodeId] = applied.insertedNodeIds;
const loadImageId = '900';
// Штатные сохранители реального графа (у apply уже переведены на Wan-декод):
// меняем только filename_prefix, остальной их вид не трогаем.
const savers = [...entriesOf(applied.graph, 'SaveImage'), ...entriesOf(applied.graph, 'SaveImageAdvanced')];
assert.ok(savers.length > 0, 'PROBE_NO_SAVER: в реальном графе нет сохранителя');
const probeGraph = {
  [loadImageId]: { class_type: 'LoadImage', inputs: { image: `${subfolder}/${stagedName}` } },
  [wanVaeId]: applied.graph[wanVaeId],
  // Вместо узла-источника готового IMAGE (декод Qwen VAE) — локальная PNG.
  [wanEncodeId]: { ...applied.graph[wanEncodeId], inputs: { ...applied.graph[wanEncodeId].inputs, pixels: [loadImageId, 0] } },
  [loaderId]: applied.graph[loaderId],
  [upscaleId]: applied.graph[upscaleId],
  [wanDecodeId]: applied.graph[wanDecodeId],
};
for (const [id, saver] of savers) {
  probeGraph[id] = { ...saver, inputs: { ...saver.inputs, filename_prefix: `qwendirector/steppe-probe/${runId.slice(0, 8)}` } };
}
// Цепочка проверяется локально: validateSteppeImageUpscaleChain предполагает
// источник-декод Qwen VAE, а здесь источник — локальная PNG.
const link = (nodeId, input) => probeGraph[nodeId]?.inputs?.[input];
assert.deepEqual(link(wanEncodeId, 'vae'), [wanVaeId, 0], 'PROBE_CHAIN: wan encode vae');
assert.deepEqual(link(wanEncodeId, 'pixels'), [loadImageId, 0], 'PROBE_CHAIN: wan encode pixels ← локальная PNG');
assert.equal(probeGraph[loaderId]?.inputs?.model_name, STEPPE_WAN_2_1_MODEL, 'PROBE_CHAIN: steppe model');
assert.deepEqual(link(upscaleId, 'latent'), [wanEncodeId, 0], 'PROBE_CHAIN: upscale latent');
assert.deepEqual(link(upscaleId, 'upscaler'), [loaderId, 0], 'PROBE_CHAIN: upscale loader');
assert.equal(probeGraph[upscaleId]?.inputs?.spatial, true, 'PROBE_CHAIN: только spatial');
assert.equal(probeGraph[upscaleId]?.inputs?.temporal, false, 'PROBE_CHAIN: без сдвига тайминга');
assert.deepEqual(link(wanDecodeId, 'samples'), [upscaleId, 0], 'PROBE_CHAIN: wan decode samples');
assert.deepEqual(link(wanDecodeId, 'vae'), [wanVaeId, 0], 'PROBE_CHAIN: wan decode vae');
for (const [id] of savers) assert.deepEqual(link(id, 'images'), [wanDecodeId, 0], `PROBE_CHAIN: saver ${id} images`);
// Никаких Qwen-моделей в графе пробы.
for (const [id, node] of Object.entries(probeGraph)) {
  assert.ok(!/Qwen|KSampler|UNET|CLIP|EmptyLatent/.test(String(node?.class_type ?? '')), `PROBE_NO_QWEN_MODEL: узел ${id} ${node?.class_type}`);
}
console.log(`граф: LoadImage → Wan VAE → VAEEncode → Steppe ×2 (${STEPPE_WAN_2_1_MODEL}) → Wan VAEDecode → ${savers.map(([id]) => id).join(', ')}; Qwen-моделей нет`);

// ── ComfyUI: только loopback, пустая очередь, один POST ─────────────────────
const clientId = randomUUID();
let queue;
let info;
try {
  queue = await (await fetch(`${COMFY_URL}/queue`)).json();
  info = await (await fetch(`${COMFY_URL}/object_info`)).json();
} catch (error) {
  fail(`PROBE_COMFY_UNREACHABLE:${COMFY_URL} — ${String(error?.message ?? error)}; staged-файл ${stagedPath} сохранён`);
}
const queueRunning = queue?.queue_running?.length ?? 0;
const queuePending = queue?.queue_pending?.length ?? 0;
if (queueRunning > 0 || queuePending > 0) {
  fail(`PROBE_QUEUE_NOT_EMPTY: очередь ComfyUI ${COMFY_URL} не пуста (running=${queueRunning}, pending=${queuePending}).`);
}
for (const required of ['LoadImage', 'VAELoader', 'VAEEncode', 'SteppeLoadUpscaler', 'SteppeUpscaleLatent', 'VAEDecode', ...savers.map(([, node]) => node.class_type)]) {
  if (!info?.[required]) fail(`PROBE_MISSING_NODE:${required}`);
}
console.log(`очередь пуста, классы на месте: ${COMFY_URL}`);

const post = await fetch(`${COMFY_URL}/prompt`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ prompt: probeGraph, client_id: clientId }),
});
if (!post.ok) fail(`PROBE_POST_FAILED:${post.status} ${(await post.text()).slice(0, 2000)}`);
const posted = await post.json();
if (!posted?.prompt_id) fail('PROBE_POST_NO_PROMPT_ID');
console.log(`POST /prompt ровно один раз: prompt_id=${posted.prompt_id}`);

// ── Ожидание истории ─────────────────────────────────────────────────────────
const deadline = Date.now() + timeoutMs;
let historyEntry = null;
while (Date.now() < deadline) {
  try {
    const history = await (await fetch(`${COMFY_URL}/history/${posted.prompt_id}`)).json();
    historyEntry = history?.[posted.prompt_id] ?? null;
  } catch {
    historyEntry = null; // сетлевая ошибка опроса — продолжаем до дедлайна
  }
  if (historyEntry) break;
  await new Promise((r) => setTimeout(r, pollMs));
}
if (!historyEntry) fail(`PROBE_TIMEOUT:${timeoutMs} мс — история ${posted.prompt_id} не появилась; staged-файл ${stagedPath} сохранён`);
const statusStr = historyEntry.status?.status_str ?? 'unknown';
if (statusStr !== 'success') {
  const messages = JSON.stringify(historyEntry.status?.messages ?? []).slice(0, 2000);
  fail(`PROBE_RUN_FAILED:${statusStr} ${messages}`);
}

// ── Вывод: имя и размер PNG ──────────────────────────────────────────────────
const outputs = historyEntry.outputs ?? {};
let reported = 0;
for (const [nodeId, nodeOutput] of Object.entries(outputs)) {
  for (const image of [...(nodeOutput?.images ?? []), ...(nodeOutput?.gifs ?? [])]) {
    const name = image.subfolder ? `${image.subfolder}/${image.filename}` : String(image.filename);
    const viewUrl = `${COMFY_URL}/view?filename=${encodeURIComponent(image.filename)}&subfolder=${encodeURIComponent(image.subfolder ?? '')}&type=${encodeURIComponent(image.type ?? 'output')}`;
    let size = -1;
    let viewStatus = 0;
    try {
      const viewResponse = await fetch(viewUrl);
      viewStatus = viewResponse.status;
      if (viewResponse.ok) size = (await viewResponse.arrayBuffer()).byteLength;
    } catch { /* размер недоступен — имя уже напечатано ниже */ }
    console.log(`output[${nodeId}]: ${name} — ${size} байт${size < 0 ? ` (GET /view ${viewStatus || 'ошибка'})` : ''}`);
    reported += 1;
  }
}
if (reported === 0) fail(`PROBE_NO_OUTPUTS: история без изображений: ${JSON.stringify(outputs).slice(0, 500)}`);
console.log(`OK: Steppe ×2 probe завершён; staged-файл ${stagedPath} не удалён (данные не удаляются)`);
