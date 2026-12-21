#!/usr/bin/env node
/**
 * : общая переиспользуемая операция Steppe ×2.
 *
 * Проверяет чистое преобразование графов (оригинал не мутируется), точную
 * цепочку Qwen VAE(64) -> Wan VAE -> Steppe -> Wan decode -> saver (базовый
 * VAEEncode image-edit графов остаётся нетронутым, проверка цепочки — по
 * links от Steppe), H3-вставку перед VAEDecode для обоих реальных вариантов
 * видео-ветки (LTXVSeparateAVLatent и прямой SamplerCustomAdvanced ->
 * VAEDecode, аудио-ветка неизменна), жёсткие отказы двусмысленных случаев,
 * чужих AV-типов и двойного апскейла, fail-closed проверку локальных весов
 * Steppe и применение по всем реальным графам workflows/*.api.json.
 * GPU, БД и сеть не используются; реальный /object_info подключается только
 * как доступная локальная схема (пропуск, если файл отсутствует).
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  applySteppeUpscaleToGraph, detectSteppeUpscale, collectSteppeModelNames, validateSteppeImageUpscaleChain,
  validateWorkbenchGraph, digestWorkflow, validateSolarBlockingGraph,
  assertSteppeModelWeightsOnDisk, STEPPE_MODEL_WEIGHT_DIR,
  STEPPE_H3_VIDEO_MODEL, STEPPE_WAN_2_1_MODEL, WAN_2_1_VAE_NAME,
} from '@qwendirector/workflow-adapters/workbench-catalog';
import { validateH3Workflow } from '@qwendirector/workflow-adapters/h3-workflow';
import { validateComfyApiWorkflowSchema } from '@qwendirector/workflow-adapters/comfy-schema';

const clone = (value) => JSON.parse(JSON.stringify(value));
const loadWorkflow = async (file) => JSON.parse(await readFile(new URL(`../workflows/${file}`, import.meta.url), 'utf8'));
const entriesOf = (graph, classType) => Object.entries(graph).filter(([, node]) => node?.class_type === classType);
// Envelope сохранённого профиля ({schemaVersion, id, name, graph, ...}) или
// голый граф: реальные файлы workflows/ встречаются в обоих видах.
const graphOf = (raw) => raw.graph ?? raw;

function ok(message) { console.log(`  ok — ${message}`); }
function expectRejection(fn, marker) {
  try { fn(); } catch (error) {
    assert.ok(String(error?.message ?? error).includes(marker), `ожидался ${marker}, получено: ${String(error?.message ?? error)}`);
    return;
  }
  throw new Error(`отклонение с ${marker} не произошло`);
}
async function expectRejectionAsync(fn, marker) {
  try { await fn(); } catch (error) {
    assert.ok(String(error?.message ?? error).includes(marker), `ожидался ${marker}, получено: ${String(error?.message ?? error)}`);
    return;
  }
  throw new Error(`отклонение с ${marker} не произошло`);
}

console.log('steppe profiles smoke: H3 вставка перед VAEDecode (LTXVSeparateAVLatent)');
{
  // Минимальный H3-фрагмент: владелец MiniMaxH3ImageToVideo +
  // LTXVSeparateAVLatent (video 0) -> VAEDecode.
  const source = {
    '1': { class_type: 'VAELoader', inputs: { vae_name: 'minimax_h3_video_vae_fp16.safetensors' } },
    '2': { class_type: 'MiniMaxH3ImageToVideo', inputs: { prompt: 'x', width: 640, height: 1152, length: 158, first_frame: ['7', 0] } },
    '3': { class_type: 'LTXVSeparateAVLatent', inputs: { av_latent: ['9', 0] } },
    '4': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['1', 0] } },
    '7': { class_type: 'LoadImage', inputs: { image: 'first-frame.png' } },
    '9': { class_type: 'SamplerCustomAdvanced', inputs: { latent_image: ['2', 1] } },
  };
  const digestBefore = digestWorkflow(source);
  const result = applySteppeUpscaleToGraph(source);
  assert.equal(digestWorkflow(source), digestBefore, 'оригинальный граф не должен мутироваться');
  const loaders = entriesOf(result.graph, 'SteppeLoadUpscaler');
  const upscales = entriesOf(result.graph, 'SteppeUpscaleLatent');
  assert.equal(loaders.length, 1); assert.equal(upscales.length, 1);
  const [loaderId, loader] = loaders[0]; const [upscaleId, upscale] = upscales[0];
  assert.equal(loader.inputs.model_name, STEPPE_H3_VIDEO_MODEL);
  assert.equal(upscale.inputs.latent[0], '3'); assert.equal(upscale.inputs.latent[1], 0);
  assert.equal(upscale.inputs.upscaler[0], loaderId);
  assert.equal(upscale.inputs.spatial, true); assert.equal(upscale.inputs.temporal, false, 'без сдвига тайминга: только spatial');
  assert.deepEqual(result.graph['4'].inputs.samples, [upscaleId, 0], 'VAEDecode получает апскейлинг перед декодом');
  assert.equal(result.size?.before?.width, 640); assert.equal(result.size?.before?.height, 1152);
  assert.equal(result.size?.after?.width, 1280); assert.equal(result.size?.after?.height, 2304);
  assert.match(result.size.at, /VAEDecode/);
  assert.equal(collectSteppeModelNames(result.graph).length, 1);
  ok('H3: Steppe ×2 вставлен между LTXVSeparateAVLatent (video 0) и VAEDecode, только spatial');
  expectRejection(() => validateSolarBlockingGraph(result.graph), 'SOLAR_BLOCKING_');
}

console.log('steppe profiles smoke: H3 с существующим аудио-слотом LTXVSeparateAVLatent');
{
  // Аудио-слот 1 занят аудиодекодером — это разрешено: Steppe только на
  // video slot 0, аудио-ветка сохраняется неизменной.
  const source = {
    '1': { class_type: 'VAELoader', inputs: { vae_name: 'minimax_h3_video_vae_fp16.safetensors' } },
    '2': { class_type: 'VAELoader', inputs: { vae_name: 'minimax_h3_audio_vae_fp32.safetensors' } },
    '3': { class_type: 'MiniMaxH3ImageToVideo', inputs: { width: 1344, height: 768, length: 124 } },
    '4': { class_type: 'LTXVSeparateAVLatent', inputs: { av_latent: ['6', 0] } },
    '5': { class_type: 'VAEDecode', inputs: { samples: ['4', 0], vae: ['1', 0] } },
    '6': { class_type: 'SamplerCustomAdvanced', inputs: { latent_image: ['3', 1] } },
    '7': { class_type: 'VAEDecodeAudio', inputs: { samples: ['4', 1], vae: ['2', 0] } },
    '8': { class_type: 'CreateVideo', inputs: { images: ['5', 0], audio: ['7', 0] } },
  };
  const detection = detectSteppeUpscale(source);
  assert.equal(detection.status, 'ready'); assert.equal(detection.family, 'h3-video');
  const digestBefore = digestWorkflow(source);
  const result = applySteppeUpscaleToGraph(source);
  assert.equal(digestWorkflow(source), digestBefore, 'оригинальный граф не должен мутироваться');
  const [upscaleId, upscale] = entriesOf(result.graph, 'SteppeUpscaleLatent')[0];
  assert.deepEqual(upscale.inputs.latent, ['4', 0], 'Steppe берёт видео-слот 0');
  assert.deepEqual(result.graph['5'].inputs.samples, [upscaleId, 0]);
  assert.deepEqual(result.graph['7'].inputs, source['7'].inputs, 'аудиодекодер (слот 1) без изменений');
  assert.deepEqual(result.graph['8'].inputs, source['8'].inputs, 'CreateVideo без изменений');
  ok('H3: занятый аудио-слот разрешён, Steppe только в видео-ветке');
}

console.log('steppe profiles smoke: H3 без LTXVSeparateAVLatent (прямой SamplerCustomAdvanced -> VAEDecode)');
{
  // Реальные Pika Flex / i2va / Fun ControlNet: VAEDecode.samples от
  // SamplerCustomAdvanced 0 напрямую, аудиодекодер отдельно получает тот же AV
  // выход. В клоне вставляется LTXVSeparateAVLatent -> Steppe перед
  // VAEDecode только в видео-ветку; аудиодекодер и CreateVideo.audio без
  // изменений.
  const source = {
    '1': { class_type: 'VAELoader', inputs: { vae_name: 'minimax_h3_video_vae_int8_convrot.safetensors' } },
    '2': { class_type: 'VAELoader', inputs: { vae_name: 'minimax_h3_audio_vae_fp32.safetensors' } },
    '3': { class_type: 'MiniMaxH3ReferenceToVideo', inputs: { width: 1344, height: 768, length: 124 } },
    '4': { class_type: 'SamplerCustomAdvanced', inputs: { latent_image: ['3', 1] } },
    '5': { class_type: 'VAEDecode', inputs: { samples: ['4', 0], vae: ['1', 0] } },
    '6': { class_type: 'VAEDecodeAudio', inputs: { samples: ['4', 0], vae: ['2', 0] } },
    '7': { class_type: 'CreateVideo', inputs: { images: ['5', 0], audio: ['6', 0] } },
  };
  const detection = detectSteppeUpscale(source);
  assert.equal(detection.status, 'ready'); assert.equal(detection.family, 'h3-video');
  const digestBefore = digestWorkflow(source);
  const result = applySteppeUpscaleToGraph(source);
  assert.equal(digestWorkflow(source), digestBefore, 'оригинальный граф не должен мутироваться');
  assert.equal(result.insertedNodeIds.length, 3, 'LTXVSeparateAVLatent + loader + upscale');
  const ltxEntries = entriesOf(result.graph, 'LTXVSeparateAVLatent');
  assert.equal(ltxEntries.length, 1, 'новая LTXVSeparateAVLatent только в видео-ветке');
  const [ltxId, ltx] = ltxEntries[0];
  assert.deepEqual(ltx.inputs.av_latent, ['4', 0], 'AV-выход сэмплера feeding новой LTXVSeparateAVLatent');
  const [upscaleId, upscale] = entriesOf(result.graph, 'SteppeUpscaleLatent')[0];
  assert.deepEqual(upscale.inputs.latent, [ltxId, 0], 'Steppe на video slot 0');
  assert.deepEqual(result.graph['5'].inputs.samples, [upscaleId, 0], 'VAEDecode получает видео-ветку через Steppe');
  assert.deepEqual(result.graph['6'].inputs, source['6'].inputs, 'аудиодекодер получает тот же AV выход без изменений');
  assert.deepEqual(result.graph['7'].inputs, source['7'].inputs, 'CreateVideo.audio без изменений');
  ok('H3 (прямой сэмплер): LTXVSeparateAVLatent -> Steppe только в видео-ветке');
}

console.log('steppe profiles smoke: H3-графы с реальным AV-декодом сохраняют H3-границу');
{
  // Вставка Steppe не должна ломать существующую H3-валидацию графа.
  for (const file of [
    'h3_fl2va_pdd8_first_last_candidate.api.json',
    'h3_i2va_motion_v1.api.json',
    'h3_pika_flex_refmod_motion_v1.api.json',
    'h3_pika_flex_refmod_portrait_15mp_v1.api.json',
    'h3_fun_controlnet_union_2_0_ref2va_canny_v1.api.json',
    'h3_fun_controlnet_union_2_0_ref2va_canny_v2.api.json',
    'h3_i2va_portrait_v1.api.json',
    'h3_i2va_detail_v1.api.json',
  ]) {
    const result = applySteppeUpscaleToGraph(graphOf(await loadWorkflow(file)));
    validateH3Workflow(result.graph);
    ok(`${file}: H3-граница после вставки валидна`);
  }
}

console.log('steppe profiles smoke: H3-граф без Steppe — вставка и проверка цепочки');
{
  // Реальный граф solar-пресета: удаляем существующие узлы Steppe и
  // восстанавливаем прямую связь LTXVSeparateAVLatent -> VAEDecode, затем
  // применяем операцию.
  const template = await loadWorkflow('solar_blocking_h3_steppe.api.json');
  const withoutSteppe = clone(template);
  delete withoutSteppe['18'];
  delete withoutSteppe['19'];
  withoutSteppe['20'].inputs.samples = ['17', 0];
  const detection = detectSteppeUpscale(withoutSteppe);
  assert.equal(detection.status, 'ready');
  assert.equal(detection.family, 'h3-video');
  assert.match(detection.detail, /LTXVSeparateAVLatent/);
  const result = applySteppeUpscaleToGraph(withoutSteppe);
  assert.equal(result.insertedNodeIds.length, 2, 'loader + upscale');
  const existingIds = new Set(Object.keys(withoutSteppe));
  for (const insertedId of result.insertedNodeIds) assert.ok(!existingIds.has(insertedId), `новый узел ${insertedId} не пересекается с существующими`);
  validateSolarBlockingGraph(result.graph);
  ok('solar-граф без Steppe → операция → контракт SolarRenderer H3');
}

console.log('steppe profiles smoke: Qwen Image 2.1 → Wan → Steppe → Wan → saver');
{
  const source = await loadWorkflow('qwen_image_2.1_text_to_image.api.json');
  const result = applySteppeUpscaleToGraph(source);
  assert.equal(result.family, 'qwen-image');
  const loaders = entriesOf(result.graph, 'SteppeLoadUpscaler');
  const upscales = entriesOf(result.graph, 'SteppeUpscaleLatent');
  const wanVaes = entriesOf(result.graph, 'VAELoader').filter(([, node]) => node.inputs?.vae_name === WAN_2_1_VAE_NAME);
  const encodes = entriesOf(result.graph, 'VAEEncode');
  assert.equal(loaders.length, 1);
  assert.equal(upscales.length, 1);
  assert.equal(wanVaes.length, 1);
  assert.equal(encodes.length, 1);
  const [loaderId, loader] = loaders[0];
  const [upscaleId, upscale] = upscales[0];
  const [wanVaeId] = wanVaes[0];
  const [encodeId, encode] = encodes[0];
  assert.equal(loader.inputs.model_name, STEPPE_WAN_2_1_MODEL);
  assert.equal(upscale.inputs.upscaler[0], loaderId);
  assert.deepEqual(upscale.inputs.latent, [encodeId, 0]);
  assert.equal(upscale.inputs.spatial, true);
  assert.equal(upscale.inputs.temporal, false);
  assert.deepEqual(encode.inputs.vae, [wanVaeId, 0]);
  assert.deepEqual(encode.inputs.pixels, ['8', 0], 'Wan-кодер читает декодированное изображение');
  const vaes = entriesOf(result.graph, 'VAELoader');
  assert.equal(vaes.length, 2, 'Qwen VAE остаётся, Wan VAE добавлен');
  validateSteppeImageUpscaleChain(result.graph);
  validateWorkbenchGraph('image-generate', result.graph);
  assert.equal(collectSteppeModelNames(result.graph).length, 1);
  ok('Qwen Image 2.1: готовый IMAGE → Wan VAE → Steppe ×2 → Wan VAE → saver');
  validateWorkbenchGraph('image-generate', result.graph, undefined, undefined, undefined, digestWorkflow(result.graph));
  assert.match(detectSteppeUpscale(result.graph).detail, /уже есть узлы Steppe/);
}

console.log('steppe profiles smoke: жёсткие отказы');
{
  const source = await loadWorkflow('qwen_image_2.1_text_to_image.api.json');
  const once = applySteppeUpscaleToGraph(source);
  expectRejection(() => applySteppeUpscaleToGraph(once.graph), 'STEPPE_UPSCALE_ALREADY_PRESENT');
  assert.equal(detectSteppeUpscale(once.graph).status, 'already-included');
  // Двойная Steppe-цепочка в image-generate графе отклоняется контрактом.
  const double = clone(once.graph);
  double['10'] = { class_type: 'SteppeLoadUpscaler', inputs: { model_name: STEPPE_WAN_2_1_MODEL } };
  expectRejection(() => validateWorkbenchGraph('image-generate', double), 'STEPPE_UPSCALE_IMAGE_CHAIN_INVALID:loader_or_upscale_count');
  // Двусмысленный H3-граф: видео-слот ведёт в два декода.
  const ambiguous = {
    '1': { class_type: 'VAELoader', inputs: { vae_name: 'minimax_h3_video_vae_fp16.safetensors' } },
    '2': { class_type: 'MiniMaxH3ImageToVideo', inputs: { width: 640, height: 1152 } },
    '3': { class_type: 'LTXVSeparateAVLatent', inputs: { av_latent: ['5', 0] } },
    '4': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['1', 0] } },
    '10': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['1', 0] } },
    '5': { class_type: 'SamplerCustomAdvanced', inputs: { latent_image: ['2', 1] } },
  };
  assert.equal(detectSteppeUpscale(ambiguous).status, 'unsupported');
  expectRejection(() => applySteppeUpscaleToGraph(ambiguous), 'STEPPE_UPSCALE_UNSUPPORTED_GRAPH');
  // Чужой AV-граф (LTXVSeparateAVLatent без H3-владельца) — отклоняется.
  const audioBusy = {
    '1': { class_type: 'VAELoader', inputs: { vae_name: 'minimax_h3_video_vae_fp16.safetensors' } },
    '2': { class_type: 'LTXVSeparateAVLatent', inputs: { av_latent: ['3', 0] } },
    '3': { class_type: 'VAEDecode', inputs: { samples: ['2', 0], vae: ['1', 0] } },
    '5': { class_type: 'KSampler', inputs: { seed: 0 } },
    '6': { class_type: 'VAEDecodeAudio', inputs: { latent: ['2', 1] } },
  };
  assert.equal(detectSteppeUpscale(audioBusy).status, 'unsupported');
  expectRejection(() => applySteppeUpscaleToGraph(audioBusy), 'STEPPE_UPSCALE_UNSUPPORTED_GRAPH');
  // Чужая семья: обычный граф без H3/Qwen-цепочки.
  expectRejection(() => applySteppeUpscaleToGraph({ '1': { class_type: 'SaveImage', inputs: {} } }), 'STEPPE_UPSCALE_UNSUPPORTED_GRAPH');
  // temporal=true или чужой загрузчик — отказ.
  const onceGraph = once.graph;
  const tampered = clone(onceGraph);
  const upscaleId = entriesOf(onceGraph, 'SteppeUpscaleLatent')[0][0];
  tampered[upscaleId].inputs.temporal = true;
  expectRejection(() => validateSteppeImageUpscaleChain(tampered), 'STEPPE_UPSCALE_IMAGE_CHAIN_INVALID:spatial_only');
  const foreignLoader = clone(onceGraph);
  const loaderId = entriesOf(onceGraph, 'SteppeLoadUpscaler')[0][0];
  foreignLoader[loaderId].inputs.model_name = 'chuzhoy_upscaler.safetensors';
  expectRejection(() => validateSteppeImageUpscaleChain(foreignLoader), 'STEPPE_UPSCALE_IMAGE_CHAIN_INVALID:upscaler_model');
  ok('двойная Steppe, двусмысленный H3, чужой AV-тип, temporal и чужой загрузчик отклоняются');
}

console.log('steppe profiles smoke: локальные веса Steppe (только проверка диска)');
{
  const root = await mkdtemp(join(tmpdir(), 'steppe-weights-'));
  try {
    await expectRejectionAsync(() => assertSteppeModelWeightsOnDisk(root, [STEPPE_H3_VIDEO_MODEL]), 'STEPPE_WEIGHT_MISSING');
    const weightsDir = join(root, STEPPE_MODEL_WEIGHT_DIR);
    await mkdir(weightsDir, { recursive: true });
    await writeFile(join(weightsDir, STEPPE_H3_VIDEO_MODEL), Buffer.alloc(64));
    await writeFile(join(weightsDir, STEPPE_WAN_2_1_MODEL), Buffer.alloc(64));
    // Оба веса на месте — проверка проходит без отказов.
    await assertSteppeModelWeightsOnDisk(root, [STEPPE_H3_VIDEO_MODEL, STEPPE_WAN_2_1_MODEL]);
    await writeFile(join(weightsDir, STEPPE_WAN_2_1_MODEL), Buffer.alloc(0));
    await expectRejectionAsync(() => assertSteppeModelWeightsOnDisk(root, [STEPPE_H3_VIDEO_MODEL, STEPPE_WAN_2_1_MODEL]), 'STEPPE_WEIGHT_EMPTY');
    ok('отсутствующий/пустой вес отклоняется до submit; скачивания нет');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

console.log('steppe profiles smoke: применение по всем реальным графам workflows/*.api.json');
{
  const workflowFiles = readdirSync(new URL('../workflows/', import.meta.url)).filter((file) => file.endsWith('.api.json')).sort();
  const counts = { ready: 0, 'already-included': 0, unsupported: 0 };
  const rejected = [];
  for (const file of workflowFiles) {
    const raw = await loadWorkflow(file);
    const graph = graphOf(raw);
    const digestBefore = digestWorkflow(graph);
    const detection = detectSteppeUpscale(graph);
    counts[detection.status] += 1;
    if (detection.status === 'ready') {
      const result = applySteppeUpscaleToGraph(graph);
      assert.equal(digestWorkflow(graph), digestBefore, `${file}: оригинальный граф не мутируется`);
      const digestAfter = digestWorkflow(result.graph);
      assert.notEqual(digestAfter, digestBefore, `${file}: результат должен отличаться от оригинала`);
      if (result.family === 'qwen-image') validateSteppeImageUpscaleChain(result.graph);
      if (result.family === 'h3-video') validateH3Workflow(result.graph);
      const insertedCount = result.family === 'qwen-image' ? 5 : entriesOf(graph, 'LTXVSeparateAVLatent').length === 1 ? 2 : 3;
      assert.equal(result.insertedNodeIds.length, insertedCount, `${file}: число вставленных узлов`);
      console.log(`  ok — ${file}: ${result.family}, вставлено ${result.insertedNodeIds.length}, digest ${digestBefore.slice(0, 12)}… → ${digestAfter.slice(0, 12)}…`);
    } else if (detection.status === 'already-included') {
      expectRejection(() => applySteppeUpscaleToGraph(graph), 'STEPPE_UPSCALE_ALREADY_PRESENT');
      assert.equal(digestWorkflow(graph), digestBefore, `${file}: оригинальный граф не мутируется`);
      console.log(`  ok — ${file}: уже есть узлы Steppe, повторное применение отклоняется`);
    } else {
      expectRejection(() => applySteppeUpscaleToGraph(graph), 'STEPPE_UPSCALE_UNSUPPORTED_GRAPH');
      assert.equal(digestWorkflow(graph), digestBefore, `${file}: чужой граф не мутируется`);
      rejected.push(file);
      console.log(`  ok — ${file}: отклонён (${detection.detail})`);
    }
  }
  // Точные counts по текущему набору реальных графов (18 файлов: плюс
  // образец раскадровки storyboard_pika_steppe.api.json — уже с Steppe).
  assert.deepEqual(counts, { ready: 13, 'already-included': 2, unsupported: 3 }, `counts ${JSON.stringify(counts)}`);
  // Legacy-обходные пути (UltimateUpscale/DLSS/4k) не модифицируются.
  for (const legacy of [
    'h3_pika_flex_refmod_portrait_4k_latent_refine_v1.api.json',
    'video_enhance_dlss5_natural_4k_v1.api.json',
  ]) assert.ok(rejected.includes(legacy), `${legacy} должен оставаться вне поддержки`);
  // Реальный Pika Flex: аудиодекодер и CreateVideo.audio неизменны.
  {
    const raw = await loadWorkflow('h3_pika_flex_refmod_motion_v1.api.json');
    const result = applySteppeUpscaleToGraph(raw);
    assert.deepEqual(result.graph['121'].inputs, raw['121'].inputs, 'VAEDecodeAudio без изменений');
    assert.deepEqual(result.graph['130'].inputs, raw['130'].inputs, 'CreateVideo.audio без изменений');
    assert.deepEqual(result.graph['122'].inputs.samples[1], 0, 'видео-ветка через Steppe');
    ok('реальный Pika Flex: аудио-ветка и CreateVideo.audio без изменений');
  }
  // Реальный Qwen Image 2.1 image-edit: базовый VAEEncode остаётся нетронутым.
  for (const qwenFile of [
    'qwen_image21_photo_base_v3.api.json',
    'qwen_image21_four_references.api.json',
  ]) {
    const raw = await loadWorkflow(qwenFile);
    const result = applySteppeUpscaleToGraph(raw);
    assert.deepEqual(result.graph['459:501'], raw['459:501'], 'базовый VAEEncode (LoadImage → KSampler) остаётся');
    assert.deepEqual(result.graph['459:458'].inputs.latent_image, raw['459:458'].inputs.latent_image, 'KSampler.latent_image не тронут');
    ok(`реальный Qwen Image 2.1 image-edit (${qwenFile}): базовый VAEEncode сохранён`);
  }
  console.log(`  counts: готово ${counts.ready}, уже включён ${counts['already-included']}, отклонено ${counts.unsupported} (всего файлов ${workflowFiles.length})`);
}

console.log('steppe profiles smoke: реальная схема CPU (если доступна)');
{
  const schemaPath = process.env.QWEN_OBJECT_INFO_SNAPSHOT ?? new URL('../.data/object_info.json', import.meta.url).pathname;
  if (!existsSync(schemaPath)) {
    console.log('  пропуск — локальный /object_info снапшот отсутствует');
  } else {
    const schema = JSON.parse(await readFile(schemaPath, 'utf8'));
    const qwen = applySteppeUpscaleToGraph(await loadWorkflow('qwen_image_2.1_text_to_image.api.json'));
    validateComfyApiWorkflowSchema(qwen.graph, schema, 'STEPPE_SCHEMA_MISMATCH');
    const template = await loadWorkflow('solar_blocking_h3_steppe.api.json');
    validateComfyApiWorkflowSchema(template, schema, 'STEPPE_SCHEMA_MISMATCH');
    ok('преобразованный Qwen-граф и solar-пресет проходят реальную схему /object_info');
  }
}

console.log('OK: shared Steppe ×2 operation contracts');
