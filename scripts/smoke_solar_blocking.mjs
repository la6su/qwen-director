/**
 * smoke_solar_blocking.mjs — тикет Max : путь workbench 'solar-blocking'.
 *
 * Реальные функции против mock-серверов и локальных фикстур, без реальной БД,
 * без реального ComfyUI, без сети и без скачивания весов:
 *
 *  1. Каталог/валидация: настоящий workflows/solar_blocking_h3_steppe.api.json
 *     проходит строгую проводку (validateWorkbenchGraph + solar-ветка) и
 *     runtime-schema; отказы: подмена/лишние рендер-ноды, неверная проводка
 *     structure/first_frame, несовместимый апскейлер, temporal-апскейл, VSA на
 *     несовместимой модели, чужой сэмплер/планировщик, чужой fps, аудио, чужой
 *     VAE, небезопасные пути, чужой digest; строгий пин Steppe: принимается
 *     только точный basename 4step из контракта, произвольные имена каталога
 *     (локальный Steppe-загрузчик объявляет и отсутствующие веса) отклоняются.
 *  1b. Дисковые проверки до submit: assertSolarBlockingSteppeWeightOnDisk требует
 *     реальный файл пиннутого basename в <modelsRoot>/latent_upscale_models;
 *     assertSolarBlockingStagedFiles требует реально загруженные видео и кадр.
 *  2. Промпт: 6-частный SolarRenderer prompt из полей job, метки <Video 1>/<Video 2>
 *     в любом порядке ссылок; инспекция ловит порчу секций и чужие метки.
 *  3. API-слой: ровно 1 video + 1 first-frame image (любой порядок), подмена и
 *     лишнее отклоняются; параметры холста не могут противоречить графу.
 *  4. Штатная approval: PgJobRepository.approve на fake pool — тот же самый
 *     код утверждения, что и у других workbench'ов (никакого solar-спец-пути).
 *  5. ffprobe: реальные фикстуры ffmpeg — 158 кадров @24 проходит; 30 fps и
 *     100 кадров отклоняются до submit; растяжение не применяется.
 *  6. Worker E2E: настоящий apps/worker/src/main.ts против mock API + mock
 *     ComfyUI: один claim → staging в общий input root → привязки → дисковая
 *     проверка весов и staged-файлов → ffprobe → ровно один POST /prompt →
 *     commit видео с provenance; после успеха attempt-папка чистится.
 *  7. Worker-отказы до submit: неверный binding, нет кадра, чужой fps, чужая
 *     длина, несовместимый/незапиненный апскейлер, отсутствующий файл весов,
 *     подмена prompt/seed ссылкой — ни одного POST /prompt, ошибка в fail.
 *
 * Запуск: node --import tsx scripts/smoke_solar_blocking.mjs
 */

import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';

import {
  validateWorkbenchGraph, digestWorkflow, validateSolarBlockingGraph, bindSolarBlockingInputs,
  probeSolarBlockingVideo, assertSolarBlockingVideoProbe, validateSolarBlockingRuntimeSchema,
  isSolarCompatibleSteppeModel, isSolarCompatibleUnet,
  assertSolarBlockingSteppeWeightOnDisk, assertSolarBlockingStagedFiles, SOLAR_BLOCKING_STEPPE_WEIGHT_DIR,
  SOLAR_BLOCKING_MODELS, SOLAR_BLOCKING_CANVAS, SOLAR_BLOCKING_SAMPLING,
} from '@qwendirector/workflow-adapters/workbench-catalog';
import { compileSolarBlockingPrompt, inspectSolarBlockingPrompt } from '@qwendirector/contracts/prompt';
import { PgJobRepository } from '../apps/api/src/pg-jobs.ts';
import { validateSolarBlockingReferences, validateSolarBlockingParameters } from '../apps/api/src/solar-blocking.ts';

const execFileAsync = promisify(execFile);
const repoRoot = resolve(import.meta.dirname, '..');
const workflowFile = join(repoRoot, 'workflows', 'solar_blocking_h3_steppe.api.json');
const graphTemplate = JSON.parse(await readFile(workflowFile, 'utf8'));
const clone = (value) => structuredClone(value);

let checks = 0;
function ok(message) { checks += 1; console.log(`  ok ${checks} — ${message}`); }

function expectRejection(fn, marker) {
  try { fn(); } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes(marker)) throw new Error(`unexpected rejection for ${marker}: ${message}`);
    return message;
  }
  throw new Error(`expected rejection: ${marker}`);
}

async function expectRejectionAsync(fn, marker) {
  try { await fn(); } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes(marker)) throw new Error(`unexpected rejection for ${marker}: ${message}`);
    return message;
  }
  throw new Error(`expected rejection: ${marker}`);
}

// ─── Синтетический /object_info по реальным определениям нод ─────────────────
// Solar/Steppe: results/20261216-solar.0vQLJgWr/{solar,steppe}-schema.py;
// стандартные ноды: <COMFYUI_DIR>/app/comfy_extras и nodes.py.
// Файловые входы LoadVideo/LoadImage — STRING (динамический список input-каталога),
// как в существующих worker-фикстурах; весовые входы — реальные COMBO-массивы.
function solarSchema() {
  return {
    UNETLoader: { input: { required: { unet_name: [[SOLAR_BLOCKING_MODELS.unet, 'Minimax-h3_Other_local_release.safetensors'], {}], weight_dtype: [['default', 'fp8_e4m3fn', 'fp8_e4m3fn_fast', 'fp8_e5m2'], {}] } }, output: ['MODEL'] },
    SolarRendererLoraLoader: { input: { required: { model: ['MODEL', {}], lora_name: [[SOLAR_BLOCKING_MODELS.solarLora, 'solarrenderer_4step_lora.safetensors'], {}], strength: ['FLOAT', {}] } }, output: ['MODEL'] },
    LoraLoaderModelOnly: { input: { required: { model: ['MODEL', {}], lora_name: [[SOLAR_BLOCKING_MODELS.pikaLora], {}], strength_model: ['FLOAT', {}] } }, output: ['MODEL'] },
    ModelAttentionBackend: { input: { required: { model: ['MODEL', {}], attention: [['pytorch attention', 'comfy kitchen attention'], {}] } }, output: ['MODEL'] },
    BlockSparseAttention: { input: { required: { model: ['MODEL', {}], selection: [['sol-attn', 'sla', 'vsa'], {}], start_percent: ['FLOAT', {}], end_percent: ['FLOAT', {}] }, optional: { 'selection.keep_percent': ['FLOAT', {}], dense_blocks: ['STRING', {}], min_tokens: ['INT', {}], extra_tokens: ['INT', {}], sink_conditioning: [['exact_kv', 'exact_kv_and_rows', 'off'], {}], verbose: ['BOOLEAN', {}] } }, output: ['MODEL'] },
    SolarRendererModel: { input: { required: { model: ['MODEL', {}], seed: ['INT', {}] } }, output: ['MODEL'] },
    CLIPLoader: { input: { required: { clip_name: [[SOLAR_BLOCKING_MODELS.clip], {}], type: [['minimax', 'wan', 'ltxv'], {}] }, optional: { device: [['default', 'cpu'], {}] } }, output: ['CLIP'] },
    VAELoader: { input: { required: { vae_name: [[SOLAR_BLOCKING_MODELS.vae], {}] } }, output: ['VAE'] },
    LoadVideo: { input: { required: { file: ['STRING', {}] } }, output: ['VIDEO'] },
    GetVideoComponents: { input: { required: { video: ['VIDEO', {}] } }, output: ['IMAGE', 'AUDIO', 'FLOAT', 'STRING', 'STRING'] },
    LoadImage: { input: { required: { image: ['STRING', {}] } }, output: ['IMAGE', 'MASK'] },
    SolarRendererConditioning: { input: { required: { clip: ['CLIP', {}], vae: ['VAE', {}], structure: ['IMAGE', {}], prompt: ['STRING', {}], width: ['INT', {}], height: ['INT', {}], length: ['INT', {}] }, optional: { first_frame: ['IMAGE', {}], structure_vae: ['VAE', {}] } }, output: ['CONDITIONING', 'LATENT'] },
    RandomNoise: { input: { required: { noise_seed: ['INT', {}] } }, output: ['NOISE'] },
    KSamplerSelect: { input: { required: { sampler_name: [['euler', 'lcm', 'dpm_2', 'ddim'], {}] } }, output: ['SAMPLER'] },
    BasicScheduler: { input: { required: { model: ['MODEL', {}], scheduler: [['normal', 'karras', 'beta', 'simple', 'exponential'], {}], steps: ['INT', {}], denoise: ['FLOAT', {}] } }, output: ['SIGMAS'] },
    BasicGuider: { input: { required: { model: ['MODEL', {}], conditioning: ['CONDITIONING', {}] } }, output: ['GUIDER'] },
    SamplerCustomAdvanced: { input: { required: { noise: ['NOISE', {}], guider: ['GUIDER', {}], sampler: ['SAMPLER', {}], sigmas: ['SIGMAS', {}], latent_image: ['LATENT', {}] } }, output: ['LATENT', 'LATENT'] },
    LTXVSeparateAVLatent: { input: { required: { av_latent: ['LATENT', {}] } }, output: ['LATENT', 'LATENT'] },
    SteppeLoadUpscaler: { input: { required: { model_name: [[SOLAR_BLOCKING_MODELS.steppe, 'steppe_h3_video_512M_4step.safetensors', 'steppe_wan_2_1_t2v_480p.safetensors'], {}], dtype: [['auto', 'bfloat16', 'float32'], {}], compile: ['BOOLEAN', {}] }, optional: { h3_tiling: [['auto', 'tiled', 'full'], {}] } }, output: ['STEPPE_UPSCALER'] },
    SteppeUpscaleLatent: { input: { required: { upscaler: ['STEPPE_UPSCALER', {}], latent: ['LATENT', {}], spatial: ['BOOLEAN', {}], temporal: ['BOOLEAN', {}], hff: ['FLOAT', {}], guidance: ['FLOAT', {}], steps: ['INT', {}], seed: ['INT', {}] } }, output: ['LATENT'] },
    VAEDecode: { input: { required: { samples: ['LATENT', {}], vae: ['VAE', {}] } }, output: ['IMAGE'] },
    CreateVideo: { input: { required: { images: ['IMAGE', {}], fps: ['FLOAT', {}] }, optional: { audio: ['AUDIO', {}], bit_depth: [['auto', 8, 10], {}], color_space: [['sRGB', 'HDR', 'HDR PQ'], {}], chroma_subsampling: [['auto', '444', '422', '420'], {}], codec: [['none', 'auto', 'h264'], {}] } }, output: ['VIDEO'] },
    SaveVideo: { input: { required: { video: ['VIDEO', {}], filename_prefix: ['STRING', {}], format: [['auto', 'mp4', 'mkv', 'webm', 'mov'], {}], 'format.codec': [['auto', 'h264', 'av1', 'prores'], {}] }, optional: { codec: [['auto', 'h264', 'av1', 'prores'], {}] } }, output: ['VIDEO'] },
  };
}

const schema = solarSchema();
const stagedVideoRel = 'qwendirector_refs/smoke-attempt-1/qd-0-smokevid-video-blocking.mp4';
const stagedImageRel = 'qwendirector_refs/smoke-attempt-1/qd-1-smokeimg-first-frame-frame0.png';

function boundGraph() {
  const graph = clone(graphTemplate);
  bindSolarBlockingInputs(graph, { videoNodeId: '8', videoFile: stagedVideoRel, imageNodeId: '10', imageFile: stagedImageRel });
  return graph;
}

// ─── 1. Каталог и строгая проводка ───────────────────────────────────────────

console.log('solar-blocking smoke: catalog + strict wiring');
{
  const validation = validateWorkbenchGraph('solar-blocking', graphTemplate);
  assert.deepEqual(validation.imageNodeIds, ['10']);
  assert.deepEqual(validation.videoNodeIds, ['8']);
  assert.equal(validation.outputBindings['22'], 'video');
  assert.equal(validation.digest, digestWorkflow(graphTemplate));
  ok('канонический граф проходит строгую валидацию проводки, slot video, детерминированный digest');

  const withBindings = validateWorkbenchGraph('solar-blocking', clone(graphTemplate), undefined, { '22': 'video' }, ['10'], ['8']);
  assert.equal(withBindings.outputBindings['22'], 'video');
  ok('явные bindings image/video/output принимаются');

  // Отказы проводки: подмена и лишние ноды.
  const swapped = clone(graphTemplate);
  swapped['11'].inputs.structure = ['10', 0]; // structure из LoadImage вместо компонентов видео
  expectRejection(() => validateSolarBlockingGraph(swapped), 'SOLAR_BLOCKING_WIRING_INVALID:11.structure');
  const noFrame = clone(graphTemplate);
  delete noFrame['11'].inputs.first_frame;
  expectRejection(() => validateSolarBlockingGraph(noFrame), 'SOLAR_BLOCKING_WIRING_INVALID:11.first_frame');
  const swappedVideoClass = clone(graphTemplate);
  swappedVideoClass['8'].class_type = 'LoadImage';
  expectRejection(() => validateSolarBlockingGraph(swappedVideoClass), 'SOLAR_BLOCKING_BOUNDARY_INVALID');
  const extraImage = clone(graphTemplate);
  extraImage['23'] = { class_type: 'LoadImage', inputs: { image: 'x.png' } };
  expectRejection(() => validateSolarBlockingGraph(extraImage), 'SOLAR_BLOCKING_BOUNDARY_INVALID');
  const extraSaver = clone(graphTemplate);
  extraSaver['23'] = { class_type: 'SaveImage', inputs: { images: ['20', 0] } };
  expectRejection(() => validateSolarBlockingGraph(extraSaver), 'SOLAR_BLOCKING_FORBIDDEN_NODE:SaveImage');
  const h3Node = clone(graphTemplate);
  h3Node['23'] = { class_type: 'MiniMaxH3ImageToVideo', inputs: {} };
  expectRejection(() => validateSolarBlockingGraph(h3Node), 'SOLAR_BLOCKING_FORBIDDEN_NODE:MiniMaxH3ImageToVideo');
  const missingSaver = clone(graphTemplate);
  delete missingSaver['22'];
  expectRejection(() => validateSolarBlockingGraph(missingSaver), 'SOLAR_BLOCKING_BOUNDARY_INVALID');
  const secondVae = clone(graphTemplate);
  secondVae['24'] = { class_type: 'VAELoader', inputs: { vae_name: 'other_vae.safetensors' } };
  secondVae['20'].inputs.vae = ['24', 0];
  expectRejection(() => validateSolarBlockingGraph(secondVae), 'SOLAR_BLOCKING_BOUNDARY_INVALID');
  ok('подмена structure/кадра, лишние и чужие ноды, второй VAE отклоняются');

  // Steppe: общая функция для совместимых H3 video-релизов, несовместимые запрещены.
  assert.equal(isSolarCompatibleSteppeModel('steppe_h3_video_512M_4step.safetensors'), true);
  assert.equal(isSolarCompatibleSteppeModel('steppe_h3_video_259M_4step.safetensors'), true);
  assert.equal(isSolarCompatibleSteppeModel('steppe_wan_2_1_t2v_480p.safetensors'), false);
  assert.equal(isSolarCompatibleSteppeModel('steppe_flux_2_dev.safetensors'), false);
  assert.equal(isSolarCompatibleSteppeModel('steppe_h3_to_flux_2_x.safetensors'), false);
  const wanUpscale = clone(graphTemplate);
  wanUpscale['18'].inputs.model_name = 'steppe_wan_2_1_t2v_480p.safetensors';
  expectRejection(() => validateSolarBlockingGraph(wanUpscale), 'SOLAR_BLOCKING_UPSCALER_INCOMPATIBLE');
  const temporalUpscale = clone(graphTemplate);
  temporalUpscale['19'].inputs.temporal = true;
  expectRejection(() => validateSolarBlockingGraph(temporalUpscale), 'SOLAR_BLOCKING_TEMPORAL_FORBIDDEN');
  const noSpatial = clone(graphTemplate);
  noSpatial['19'].inputs.spatial = false;
  expectRejection(() => validateSolarBlockingGraph(noSpatial), 'SOLAR_BLOCKING_UPSCALER_MODE_INVALID:spatial');
  // COMBO-списка каталога — не доказательство: локальный Steppe-загрузчик
  // объявляет в object_info и отсутствующие на диске веса, поэтому граф
  // принимает только точный пиннутый basename 4step из контракта.
  const pinned = clone(graphTemplate);
  pinned['18'].inputs.model_name = SOLAR_BLOCKING_MODELS.steppe;
  validateSolarBlockingGraph(pinned);
  const notPinned = clone(graphTemplate);
  notPinned['18'].inputs.model_name = 'steppe_h3_video_512M_4step.safetensors';
  expectRejection(() => validateSolarBlockingGraph(notPinned), 'SOLAR_BLOCKING_UPSCALER_MODEL_NOT_PINNED');
  const baseVariant = clone(graphTemplate);
  baseVariant['18'].inputs.model_name = 'steppe_h3_video_259M_base.safetensors';
  //_BASE — семейство H3 совместимо, но это не пиннутый 4step-релиз.
  expectRejection(() => validateSolarBlockingGraph(baseVariant), 'SOLAR_BLOCKING_UPSCALER_MODEL_NOT_PINNED');
  ok('Steppe: только точный пиннутый basename 4step; прочие имена каталога отклоняются');

  // Attention: dense — правило; VSA только для совместимой модели.
  assert.equal(isSolarCompatibleUnet('FastH3-Singularity_ref2va_v1.safetensors'), true);
  assert.equal(isSolarCompatibleUnet(SOLAR_BLOCKING_MODELS.unet), false);
  const vsaOnBase = clone(graphTemplate);
  vsaOnBase['23'] = { class_type: 'BlockSparseAttention', inputs: { model: ['4', 0], selection: 'vsa', 'selection.keep_percent': 10, start_percent: 0.2, end_percent: 1.0 } };
  vsaOnBase['5'].inputs.model = ['23', 0];
  expectRejection(() => validateSolarBlockingGraph(vsaOnBase), 'SOLAR_BLOCKING_VSA_MODEL_INCOMPATIBLE');
  const vsaCompatible = clone(graphTemplate);
  vsaCompatible['1'].inputs.unet_name = 'FastH3-Singularity_ref2va_v1.safetensors';
  vsaCompatible['23'] = { class_type: 'BlockSparseAttention', inputs: { model: ['4', 0], selection: 'vsa', 'selection.keep_percent': 10, start_percent: 0.2, end_percent: 1.0 } };
  vsaCompatible['5'].inputs.model = ['23', 0];
  validateSolarBlockingGraph(vsaCompatible);
  const vsaWrongPercent = clone(vsaCompatible);
  vsaWrongPercent['23'].inputs['selection.keep_percent'] = 20;
  expectRejection(() => validateSolarBlockingGraph(vsaWrongPercent), 'SOLAR_BLOCKING_VSA_PARAMETERS_INVALID');
  const slaOnBase = clone(vsaCompatible);
  slaOnBase['23'].inputs.selection = 'sla';
  expectRejection(() => validateSolarBlockingGraph(slaOnBase), 'SOLAR_BLOCKING_SPARSE_ATTENTION_UNSUPPORTED');
  ok('dense обязателен; VSA 10% c 0.2 только на совместимой модели, остальные sparse запрещены');

  // Сэмплинг, холст, fps, аудио.
  const wrongSampler = clone(graphTemplate);
  wrongSampler['13'].inputs.sampler_name = 'dpm_2';
  expectRejection(() => validateSolarBlockingGraph(wrongSampler), 'SOLAR_BLOCKING_SAMPLING_CONFIG_INVALID:sampler');
  const wrongScheduler = clone(graphTemplate);
  wrongScheduler['14'].inputs.scheduler = 'normal';
  expectRejection(() => validateSolarBlockingGraph(wrongScheduler), 'SOLAR_BLOCKING_SAMPLING_CONFIG_INVALID:scheduler');
  const wrongSteps = clone(graphTemplate);
  wrongSteps['14'].inputs.steps = 4;
  expectRejection(() => validateSolarBlockingGraph(wrongSteps), 'SOLAR_BLOCKING_SAMPLING_CONFIG_INVALID:scheduler');
  const wrongCanvas = clone(graphTemplate);
  wrongCanvas['11'].inputs.length = 157;
  expectRejection(() => validateSolarBlockingGraph(wrongCanvas), 'SOLAR_BLOCKING_CANVAS_INVALID');
  const wrongFps = clone(graphTemplate);
  wrongFps['21'].inputs.fps = 30;
  expectRejection(() => validateSolarBlockingGraph(wrongFps), 'SOLAR_BLOCKING_FPS_INVALID');
  const withAudio = clone(graphTemplate);
  withAudio['21'].inputs.audio = ['9', 1];
  expectRejection(() => validateSolarBlockingGraph(withAudio), 'SOLAR_BLOCKING_AUDIO_FORBIDDEN');
  const audioLatentLeak = clone(graphTemplate);
  audioLatentLeak['25'] = { class_type: 'PreviewAny', inputs: { source: ['17', 1] } }; // аудио-латент не должен никуда уходить
  expectRejection(() => validateSolarBlockingGraph(audioLatentLeak), 'SOLAR_BLOCKING_UNEXPECTED_CONSUMER:25');
  ok('Euler/BasicScheduler beta/6, 640×1152×158, 24 fps без аудио — отклонения ловятся');

  // Digest и небезопасные пути.
  expectRejection(() => validateWorkbenchGraph('solar-blocking', clone(graphTemplate), 'f'.repeat(64)), 'WORKBENCH_WORKFLOW_DIGEST_MISMATCH');
  expectRejection(() => bindSolarBlockingInputs(clone(graphTemplate), { videoNodeId: '8', videoFile: '../evil.mp4', imageNodeId: '10', imageFile: stagedImageRel }), 'SOLAR_BLOCKING_INPUT_PATH_UNSAFE:8.file');
  expectRejection(() => bindSolarBlockingInputs(clone(graphTemplate), { videoNodeId: '8', videoFile: '/etc/passwd', imageNodeId: '10', imageFile: stagedImageRel }), 'SOLAR_BLOCKING_INPUT_PATH_UNSAFE:8.file');
  expectRejection(() => bindSolarBlockingInputs(clone(graphTemplate), { videoNodeId: '10', videoFile: stagedVideoRel, imageNodeId: '10', imageFile: stagedImageRel }), 'SOLAR_BLOCKING_BINDING_INVALID:video_class');
  ok('digest и небезопасные пути/классы биндинга отклоняются');
}

// ─── 1b. Дисковые проверки до submit (веса Steppe и staged-файлы) ────────────

console.log('solar-blocking smoke: on-disk weight and staged input checks');
{
  const modelsRoot = await mkdtemp(join(tmpdir(), 'solar-models-'));
  const weightDir = join(modelsRoot, SOLAR_BLOCKING_STEPPE_WEIGHT_DIR);
  await mkdir(weightDir, { recursive: true });
  const weightPath = join(weightDir, SOLAR_BLOCKING_MODELS.steppe);
  await expectRejectionAsync(() => assertSolarBlockingSteppeWeightOnDisk(modelsRoot, SOLAR_BLOCKING_MODELS.steppe), 'SOLAR_BLOCKING_STEPPE_WEIGHT_MISSING');
  await writeFile(weightPath, Buffer.from('steppe-weights-fixture'));
  await assertSolarBlockingSteppeWeightOnDisk(modelsRoot, SOLAR_BLOCKING_MODELS.steppe);
  await expectRejectionAsync(() => assertSolarBlockingSteppeWeightOnDisk(modelsRoot, 'steppe_h3_video_512M_4step.safetensors'), 'SOLAR_BLOCKING_UPSCALER_MODEL_NOT_PINNED');
  await expectRejectionAsync(() => assertSolarBlockingSteppeWeightOnDisk('relative/root', SOLAR_BLOCKING_MODELS.steppe), 'SOLAR_BLOCKING_STEPPE_MODELS_ROOT_INVALID');
  await rm(weightPath);
  await writeFile(weightPath, Buffer.alloc(0));
  await expectRejectionAsync(() => assertSolarBlockingSteppeWeightOnDisk(modelsRoot, SOLAR_BLOCKING_MODELS.steppe), 'SOLAR_BLOCKING_STEPPE_WEIGHT_EMPTY');
  await rm(modelsRoot, { recursive: true, force: true });
  ok('вес Steppe: fs.stat пиннутого basename в latent_upscale_models; отсутствующий и пустой файлы отклонены');
}
{
  const stagedRoot = await mkdtemp(join(tmpdir(), 'solar-staged-'));
  await mkdir(join(stagedRoot, 'refs-attempt'), { recursive: true });
  await writeFile(join(stagedRoot, 'refs-attempt', 'structure.mp4'), Buffer.from('video-bytes'));
  await writeFile(join(stagedRoot, 'refs-attempt', 'frame.png'), Buffer.from('png-bytes'));
  await assertSolarBlockingStagedFiles(stagedRoot, ['refs-attempt/structure.mp4', 'refs-attempt/frame.png']);
  await expectRejectionAsync(() => assertSolarBlockingStagedFiles(stagedRoot, ['refs-attempt/missing.mp4']), 'SOLAR_BLOCKING_STAGED_INPUT_MISSING');
  await expectRejectionAsync(() => assertSolarBlockingStagedFiles(stagedRoot, ['../escape.mp4']), 'SOLAR_BLOCKING_STAGED_INPUT_PATH_UNSAFE');
  await expectRejectionAsync(() => assertSolarBlockingStagedFiles(stagedRoot, ['refs-attempt']), 'SOLAR_BLOCKING_STAGED_INPUT_NOT_A_FILE');
  await writeFile(join(stagedRoot, 'empty.png'), Buffer.alloc(0));
  await expectRejectionAsync(() => assertSolarBlockingStagedFiles(stagedRoot, ['empty.png']), 'SOLAR_BLOCKING_STAGED_INPUT_EMPTY');
  await rm(stagedRoot, { recursive: true, force: true });
  ok('staged-файлы: видео и первый кадр реально загружены в input root до submit');
}

// ─── 2. Runtime preflight (синтетический /object_info) ───────────────────────

console.log('solar-blocking smoke: runtime preflight');
{
  const bound = boundGraph();
  validateSolarBlockingRuntimeSchema(schema, bound);
  assert.equal(Object.keys(bound).length, 22);
  ok('штатный runtime preflight принимает привязанный граф против синтетической схемы');

  const missingModel = clone(bound);
  missingModel['1'].inputs.unet_name = 'Minimax-h3_Unknown_release.safetensors';
  expectRejection(() => validateSolarBlockingRuntimeSchema(schema, missingModel), 'SOLAR_BLOCKING_MODEL_MISSING:UNETLoader:unet_name');
  const missingSteppe = clone(bound);
  missingSteppe['18'].inputs.model_name = 'steppe_h3_video_unreleased.safetensors';
  expectRejection(() => validateSolarBlockingRuntimeSchema(schema, missingSteppe), 'SOLAR_BLOCKING_MODEL_MISSING:SteppeLoadUpscaler:model_name');
  const withoutClass = solarSchema();
  delete withoutClass.SteppeLoadUpscaler;
  expectRejection(() => validateSolarBlockingRuntimeSchema(withoutClass, bound), 'SOLAR_BLOCKING_MISSING_NODE:SteppeLoadUpscaler');
  const badLink = clone(bound);
  badLink['22'].inputs.video = ['10', 0]; // VIDEO ожидается, IMAGE приходит
  expectRejection(() => validateSolarBlockingRuntimeSchema(schema, badLink), 'SOLAR_BLOCKING_RUNTIME_SCHEMA_MISMATCH');
  const unsafePath = clone(bound);
  unsafePath['8'].inputs.file = '../outside.mp4';
  expectRejection(() => validateSolarBlockingRuntimeSchema(schema, unsafePath), 'SOLAR_BLOCKING_INPUT_PATH_UNSAFE:8.file');
  ok('отказы: чужие веса в каталоге, отсутствующий класс, чужой тип линка, небезопасный путь');
}

// ─── 3. Промпт ────────────────────────────────────────────────────────────────

console.log('solar-blocking smoke: six-part prompt');
{
  const fields = { prompt: 'Одинокий путешественник выходит на вулканический хребет на рассвете', camera: 'медленный push-in', action: 'путешественник уверенно идёт по гребню', composition: 'центральная композиция, хребет по диагонали', lighting: 'холодный рассветный свет', sound: 'ветер и шаги по туфу', music: '', transition: '' };
  const refsVideoFirst = [{ type: 'video', role: 'video' }, { type: 'image', role: 'first-frame' }];
  const promptA = compileSolarBlockingPrompt(fields, refsVideoFirst, 158);
  const promptB = compileSolarBlockingPrompt(fields, [...refsVideoFirst].reverse(), 158);
  assert.equal(promptA, promptB);
  const sectionOrder = ['subject_definitions', 'summary', 'retention_analysis', 'detailed_description', 'overall_soundscape', 'non_diegetic_music'];
  let cursor = -1;
  for (const section of sectionOrder) {
    const index = promptA.indexOf(`${section}:`);
    assert.ok(index > cursor, `порядок секций нарушен: ${section}`);
    cursor = index;
  }
  assert.ok(promptA.includes('<Video 1>') && promptA.includes('<Video 2>'));
  assert.deepEqual(inspectSolarBlockingPrompt(promptA, { frameCount: 158 }), []);
  ok('6-частный prompt компилируется из job, метки <Video 1>/<Video 2>, порядок не зависит от порядка ссылок');

  expectRejection(() => compileSolarBlockingPrompt({ ...fields, prompt: '  ' }, refsVideoFirst, 158), 'EMPTY_DIRECTOR_PROMPT');
  expectRejection(() => compileSolarBlockingPrompt(fields, [{ type: 'video', role: 'video' }, { type: 'video', role: 'video' }], 158), 'SOLAR_BLOCKING_PROMPT_REFERENCE_SET_INVALID');
  expectRejection(() => compileSolarBlockingPrompt(fields, [{ type: 'video', role: 'video' }, { type: 'image', role: 'picture' }], 158), 'SOLAR_BLOCKING_PROMPT_FIRST_FRAME_REQUIRED');
  expectRejection(() => compileSolarBlockingPrompt(fields, refsVideoFirst, 157), 'SOLAR_BLOCKING_PROMPT_FRAME_COUNT_INVALID');
  const tampered = promptA.replace('summary:', 'synopsis:');
  assert.ok(inspectSolarBlockingPrompt(tampered).some((finding) => finding.code === 'SOLAR_BLOCKING_PROMPT_SCHEMA' && finding.severity === 'error'));
  const foreign = promptA.replace('<Video 2>', '<Picture 2>');
  assert.ok(inspectSolarBlockingPrompt(foreign).some((finding) => finding.code === 'SOLAR_BLOCKING_PROMPT_FOREIGN_LABEL' && finding.severity === 'error'));
  ok('инспекция ловит пустой промпт, чужие наборы ссылок, порчу секций и чужие метки');
}

// ─── 4. API-слой: рендер-сеты и параметры ────────────────────────────────────

console.log('solar-blocking smoke: api reference rules');
{
  const video = { assetVersionId: randomUUID(), filename: 'blocking.mp4', type: 'video', role: 'video' };
  const frame = { assetVersionId: randomUUID(), filename: 'frame.png', type: 'image', role: 'first-frame' };
  validateSolarBlockingReferences([video, frame]);
  validateSolarBlockingReferences([frame, video]);
  ok('ровно 1 video + 1 first-frame image принимаются в любом порядке');
  expectRejection(() => validateSolarBlockingReferences([video, { ...video, assetVersionId: randomUUID() }]), 'WORKBENCH_REFERENCE_MEDIA_UNSUPPORTED');
  expectRejection(() => validateSolarBlockingReferences([frame, { ...frame, assetVersionId: randomUUID() }]), 'WORKBENCH_REFERENCE_MEDIA_UNSUPPORTED');
  expectRejection(() => validateSolarBlockingReferences([video, frame, { assetVersionId: randomUUID(), filename: 'x.wav', type: 'audio', role: 'audio' }]), 'WORKBENCH_REFERENCE_MEDIA_UNSUPPORTED');
  expectRejection(() => validateSolarBlockingReferences([video]), 'WORKBENCH_REFERENCE_MEDIA_UNSUPPORTED');
  expectRejection(() => validateSolarBlockingReferences(undefined), 'WORKBENCH_REFERENCE_MEDIA_UNSUPPORTED');
  expectRejection(() => validateSolarBlockingReferences([video, { ...frame, role: 'picture' }]), 'WORKBENCH_IMAGE_BINDINGS_SOLAR_FIRST_FRAME_REQUIRED');
  expectRejection(() => validateSolarBlockingReferences([{ ...video, role: 'picture' }, frame]), 'INVALID_REFERENCE_ROLE');
  ok('подмена, лишнее и отсутствие кадра отклоняются');
  validateSolarBlockingParameters({});
  validateSolarBlockingParameters({ width: 640, height: 1152, length: 158 });
  expectRejection(() => validateSolarBlockingParameters({ length: 200 }), 'INVALID_WORKFLOW_PLAN');
  expectRejection(() => validateSolarBlockingParameters({ width: 1280 }), 'INVALID_WORKFLOW_PLAN');
  ok('параметры job не могут противоречить каноне графа 640×1152×158');
}

// ─── 5. Штатная approval на fake pool ────────────────────────────────────────

console.log('solar-blocking smoke: standard approval');
{
  function fakePool(row) {
    const queries = [];
    const client = {
      query: async (sql, params) => {
        queries.push(sql);
        if (sql.includes('select * from jobs')) return { rows: row ? [clone(row)] : [] };
        return { rows: [], rowCount: 0 };
      },
      release: () => undefined,
    };
    return { queries, connect: async () => client };
  }
  const jobId = randomUUID();
  const planHash = randomUUID().replaceAll('-', '');
  const baseRow = { id: jobId, state: 'awaiting_approval', plan_hash: planHash, adapter_id: 'comfyui', required_capabilities: { receiptPersistenceVersion: 1, comfyInventory: { version: 1 } } };
  const happyPool = fakePool(baseRow);
  const approved = await new PgJobRepository(happyPool).approve(jobId, planHash, 'artist', 0);
  assert.equal(approved.state, 'queued');
  assert.ok(happyPool.queries.some((sql) => sql.includes('insert into approvals')), 'запись утверждения должна быть штатной');
  assert.ok(happyPool.queries.some((sql) => sql.includes("state='queued'")), 'переход в queued должен выполняться');
  assert.equal(happyPool.queries[happyPool.queries.length - 1], 'COMMIT');
  ok('штатная approval: awaiting_approval → queued с записью в approvals (тот же код, что у всех workbench)');

  const wrongHash = new PgJobRepository(fakePool(baseRow));
  await expectRejectionAsync(() => wrongHash.approve(jobId, randomUUID().replaceAll('-', ''), 'artist', 0), 'APPROVAL_REQUIRED');
  const wrongState = new PgJobRepository(fakePool({ ...baseRow, state: 'queued' }));
  await expectRejectionAsync(() => wrongState.approve(jobId, planHash, 'artist', 0), 'INVALID_STATE');
  const noInventory = new PgJobRepository(fakePool({ ...baseRow, required_capabilities: { receiptPersistenceVersion: 1 } }));
  await expectRejectionAsync(() => noInventory.approve(jobId, planHash, 'artist', 0), 'COMFY_REQUIREMENTS_UNKNOWN');
  const missing = new PgJobRepository(fakePool(null));
  await expectRejectionAsync(() => missing.approve(jobId, planHash, 'artist', 0), 'NOT_FOUND');
  ok('отказы approval: чужой planHash, чужое состояние, отсутствие comfy inventory, нет jobа');
}

// ─── 6. ffprobe: реальные фикстуры ───────────────────────────────────────────

console.log('solar-blocking smoke: ffprobe contract');
const fixtureRoot = await mkdtemp(join(tmpdir(), 'qwendirector-solar-smoke-'));
const ffmpeg = process.env.QWEN_FFMPEG_PATH?.trim() || 'ffmpeg';
const ffprobe = process.env.QWEN_FFPROBE_PATH?.trim() || 'ffprobe';
try {
  await execFileAsync(ffmpeg, ['-version'], { timeout: 10_000 });
} catch {
  console.error('ffmpeg недоступен: фикстуры видео создать нечем. Установите ffmpeg или укажите QWEN_FFMPEG_PATH/QWEN_FFPROBE_PATH.');
  process.exit(1);
}
async function makeVideo(name, rate, frames) {
  const out = join(fixtureRoot, name);
  await execFileAsync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=128x224:rate=${rate}`, '-frames:v', String(frames), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', out], { timeout: 120_000 });
  return out;
}
const videoGood = await makeVideo('blocking-158-24.mp4', 24, 158);
const videoFast = await makeVideo('blocking-158-30.mp4', 30, 158);
const videoShort = await makeVideo('blocking-100-24.mp4', 24, 100);
const imageFrame = join(fixtureRoot, 'frame.png');
await execFileAsync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=64x64', '-frames:v', '1', imageFrame], { timeout: 60_000 });
{
  const probe = await probeSolarBlockingVideo(videoGood, ffprobe);
  assert.equal(probe.frames, 158);
  assert.ok(Math.abs(probe.fps - 24) < 0.01);
  assert.ok(Math.abs(probe.durationSeconds - 158 / 24) < 0.001);
  assertSolarBlockingVideoProbe(probe);
  ok('реальное видео 158 кадров @24 проходит проверку без растяжения');
  const fast = await probeSolarBlockingVideo(videoFast, ffprobe);
  const fpsMessage = await expectRejectionAsync(async () => { assertSolarBlockingVideoProbe(fast); }, 'SOLAR_BLOCKING_VIDEO_FPS_MISMATCH');
  assert.ok(fpsMessage.includes('30'));
  const short = await probeSolarBlockingVideo(videoShort, ffprobe);
  const lengthMessage = await expectRejectionAsync(async () => { assertSolarBlockingVideoProbe(short); }, 'SOLAR_BLOCKING_VIDEO_LENGTH_MISMATCH');
  assert.ok(lengthMessage.includes('100'));
  await expectRejectionAsync(() => probeSolarBlockingVideo(join(fixtureRoot, 'missing.mp4'), ffprobe), 'SOLAR_BLOCKING_VIDEO_PROBE_FAILED');
  ok('30 fps, 100 кадров и битый файл отклоняются до submit');
}

// ─── 7. Worker E2E против mock API + mock ComfyUI ────────────────────────────

console.log('solar-blocking smoke: worker e2e');
const videoBytes = await readFile(videoGood);
const imageBytes = await readFile(imageFrame);
const outputVideoBytes = Buffer.from('smoke-solar-output-video');

function startMockApi(job, assets) {
  const state = { claims: 0, commits: [], fails: [], uploads: [], events: [] };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const url = new URL(req.url, 'http://localhost');
    const json = (code, data) => { res.setHeader('content-type', 'application/json'); res.writeHead(code); res.end(JSON.stringify(data)); };
    state.events.push(`${req.method} ${url.pathname}`);
    if (req.method === 'POST' && url.pathname === '/v1/nodes/register') return json(200, { ok: true });
    if (req.method === 'POST' && url.pathname === '/v1/worker/claim') {
      state.claims += 1;
      if (state.claims === 1 && job) return json(200, job);
      res.writeHead(204); return res.end();
    }
    const attempt = /^\/v1\/attempts\/([^/]+)\/(heartbeat|receipt|assets|commit|cancel)$/.exec(url.pathname);
    if (attempt) {
      const [, attemptId, action] = attempt;
      if (action === 'heartbeat') return json(200, { state: 'running' });
      if (action === 'receipt') return json(200, { ok: true });
      if (action === 'assets') {
        state.uploads.push({ attemptId, logicalName: body.logicalName, mimeType: body.mimeType });
        return json(200, { assetVersionId: randomUUID() });
      }
      if (action === 'commit') { state.commits.push({ attemptId, manifest: body.manifest }); return json(200, { state: 'succeeded' }); }
      if (action === 'cancel') { state.fails.push({ attemptId, error: String(body.error ?? '') }); return json(200, { state: 'failed' }); }
    }
    const asset = /^\/v1\/assets\/([^/]+)$/.exec(url.pathname);
    if (asset && req.method === 'GET') {
      const bytes = assets.get(asset[1]);
      if (!bytes) { res.writeHead(404); return res.end(); }
      res.setHeader('content-type', 'application/octet-stream');
      return res.end(bytes);
    }
    res.writeHead(404); res.end();
  });
  return { server, state };
}

function startMockComfy(schemaPayload, outputBytes, inputRoot) {
  const state = { prompts: [], submits: 0, submitStaging: null };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const url = new URL(req.url, 'http://localhost');
    const json = (code, data) => { res.setHeader('content-type', 'application/json'); res.writeHead(code); res.end(JSON.stringify(data)); };
    if (req.method === 'GET' && url.pathname === '/object_info') return json(200, schemaPayload);
    if (req.method === 'GET' && url.pathname === '/system_stats') return json(200, { system: { comfyui_version: 'smoke' }, devices: [] });
    if (req.method === 'POST' && url.pathname === '/prompt') {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      state.submits += 1;
      const graph = body.prompt;
      // Фиксируем наличие staged-файлов в общем input root в момент submit:
      // после успеха worker очищает attempt-папку, поэтому позже проверить нечего.
      const videoFile = graph['8']?.inputs?.file;
      const imageFile = graph['10']?.inputs?.image;
      state.submitStaging = {
        videoFile, imageFile,
        videoExists: typeof videoFile === 'string' && videoFile !== '' && existsSync(join(inputRoot, videoFile)),
        imageExists: typeof imageFile === 'string' && imageFile !== '' && existsSync(join(inputRoot, imageFile)),
      };
      state.prompts.push({ promptId: body.prompt_id, graph });
      return json(200, { prompt_id: body.prompt_id });
    }
    const history = /^\/history\/([^/]+)$/.exec(url.pathname);
    if (history && req.method === 'GET') {
      return json(200, { [history[1]]: { status: { status_str: 'success', completed: true }, outputs: { '22': { videos: [{ filename: 'video_00001.mp4', subfolder: '', type: 'output' }] } } } });
    }
    if (req.method === 'GET' && url.pathname === '/view') {
      res.setHeader('content-type', 'video/mp4');
      return res.end(outputBytes);
    }
    res.writeHead(404); res.end();
  });
  return { server, state };
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

function solarJob({ references, graph, seed = 424242 }) {
  const jobId = randomUUID();
  const attemptId = randomUUID();
  return {
    jobId, attemptId, fencingToken: 3,
    planHash: randomUUID().replaceAll('-', ''),
    adapterId: 'comfyui',
    requiredCapabilities: { receiptPersistenceVersion: 1 },
    receiptPersistenceVersion: 1,
    approvedPlanHash: undefined,
    plan: {
      prompt: compileSolarBlockingPrompt({ prompt: 'Тестовый шот: блогер снимает вулкан', camera: 'статичная', action: 'шаг вперёд', composition: 'центр', lighting: 'день', sound: 'ветер', music: '', transition: '' }, [{ type: 'video', role: 'video' }, { type: 'image', role: 'first-frame' }], 158),
      width: 640, height: 1152, length: 158, seed,
      references,
      workflowProfile: {
        schemaVersion: '1.0', id: 'solar-blocking-custom', name: 'solar-blocking workbench',
        graph: graph ?? clone(graphTemplate),
        graphHash: digestWorkflow(graph ?? graphTemplate),
        boundary: { workbenchKind: 'solar-blocking', outputBindings: { '22': 'video' } },
        referenceBindings: { imageNodeIds: ['10'], videoNodeIds: ['8'] },
        modelStack: [], qualityHint: 'unknown', loras: [],
      },
    },
  };
}

async function runWorkerScenario({ name, job, assets, inputRoot, expect, comfySchema = solarSchema(), timeoutMs = 60_000, extraEnv = {} }) {
  const api = startMockApi(job, assets);
  const comfy = startMockComfy(comfySchema, outputVideoBytes, inputRoot);
  const apiBase = await listen(api.server);
  const comfyBase = await listen(comfy.server);
  const env = {
    ...process.env,
    QWEN_API_BASE_URL: apiBase,
    COMFYUI_URL: comfyBase,
    QWEN_COMFY_INPUT_ROOT: inputRoot,
    QWEN_WORKER_POLL_MS: '120',
    QWEN_INSTANCE_ID: `smoke-solar-${name}`,
    ...extraEnv,
  };
  delete env.QWEN_API_TOKEN;
  const child = spawn(process.execPath, ['--import', 'tsx', 'apps/worker/src/main.ts'], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk; });
  child.stderr.on('data', (chunk) => { logs += chunk; });
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      if (expect(api.state, comfy.state)) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!expect(api.state, comfy.state)) {
      throw new Error(`worker scenario '${name}' timed out; fails=${JSON.stringify(api.state.fails)} commits=${api.state.commits.length} prompts=${comfy.state.submits}\nlogs:\n${logs.slice(-4000)}`);
    }
    // Дать worker'у завершить finally-блок (очистка staged inputs) перед остановкой.
    await new Promise((r) => setTimeout(r, 800));
    return { api, comfy, logs, child };
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  } finally {
    if (child.exitCode === null) { child.kill('SIGTERM'); await once(child, 'exit').catch(() => undefined); }
    api.server.closeAllConnections(); api.server.close();
    comfy.server.closeAllConnections(); comfy.server.close();
  }
}

{
  // Happy path: один submit → видео с provenance, штатный commit, очистка staged inputs.
  const inputRoot = await mkdtemp(join(fixtureRoot, 'input-'));
  // Фиктивный models root с реально лежащим пиннутым файлом весов: worker
  // обязан проверить его до submit (локальный Steppe-загрузчик объявляет
  // даже отсутствующие веса, поэтому доверять можно только диску).
  const modelsRoot = await mkdtemp(join(fixtureRoot, 'models-'));
  await mkdir(join(modelsRoot, SOLAR_BLOCKING_STEPPE_WEIGHT_DIR), { recursive: true });
  await writeFile(join(modelsRoot, SOLAR_BLOCKING_STEPPE_WEIGHT_DIR, SOLAR_BLOCKING_MODELS.steppe), Buffer.from('steppe-weights-fixture'));
  const videoAssetId = randomUUID();
  const imageAssetId = randomUUID();
  const references = [
    { assetVersionId: videoAssetId, filename: 'blocking.mp4', type: 'video', role: 'video' },
    { assetVersionId: imageAssetId, filename: 'frame.png', type: 'image', role: 'first-frame' },
  ];
  const job = solarJob({ references, seed: 424242 });
  const assets = new Map([[videoAssetId, videoBytes], [imageAssetId, imageBytes]]);
  const scenario = await runWorkerScenario({
    name: 'happy', job, assets, inputRoot,
    extraEnv: { QWEN_COMFY_MODELS_ROOT: modelsRoot },
    expect: (apiState) => apiState.commits.length === 1,
  });
  try {
    const { api, comfy, logs } = scenario;
    assert.equal(comfy.state.submits, 1, `один submit ожидался, получено ${comfy.state.submits}`);
    const submitted = comfy.state.prompts[0].graph;
    // Привязки: реальные staged-пути в общем input root, безопасные относительные.
    const videoFile = submitted['8'].inputs.file;
    const imageFile = submitted['10'].inputs.image;
    assert.ok(videoFile.startsWith('qwendirector_refs/') && !videoFile.startsWith('/') && !videoFile.includes('..'));
    assert.ok(imageFile.startsWith('qwendirector_refs/'));
    assert.equal(comfy.state.submitStaging.videoExists, true, 'staged видео должно лежать в общем input root на момент submit');
    assert.equal(comfy.state.submitStaging.imageExists, true, 'staged кадр должен лежать в общем input root на момент submit');
    assert.equal(comfy.state.submitStaging.videoFile, videoFile);
    assert.equal(comfy.state.submitStaging.imageFile, imageFile);
    // Seed из job во все узлы с seed (RandomNoise, SolarRendererModel, Steppe);
    // prompt из job в conditioning.
    assert.equal(submitted['12'].inputs.noise_seed, 424242);
    assert.equal(submitted['5'].inputs.seed, 424242);
    assert.equal(submitted['19'].inputs.seed, 424242);
    assert.ok(submitted['11'].inputs.prompt.includes('<Video 1>') && submitted['11'].inputs.prompt.includes('Тестовый шот'));
    // Прокси-константы графа не тронуты воркером.
    assert.equal(submitted['11'].inputs.width, 640);
    assert.equal(submitted['11'].inputs.height, 1152);
    assert.equal(submitted['11'].inputs.length, 158);
    assert.equal(submitted['14'].inputs.scheduler, 'beta');
    assert.equal(submitted['14'].inputs.steps, 6);
    assert.equal(submitted['13'].inputs.sampler_name, 'euler');
    assert.equal(submitted['19'].inputs.spatial, true);
    assert.equal(submitted['19'].inputs.temporal, false);
    assert.equal(submitted['21'].inputs.fps, 24);
    assert.equal(submitted['21'].inputs.audio, undefined);
    assert.ok(submitted['22'].inputs.filename_prefix.startsWith('qwendirector/'));
    // Commit: один video-выход с provenance workbench solar-blocking.
    const commit = api.state.commits[0];
    const outputs = commit.manifest.outputs;
    assert.equal(outputs.length, 1);
    assert.equal(outputs[0].slot, 'video');
    assert.equal(outputs[0].mimeType, 'video/mp4');
    assert.equal(outputs[0].provenance.workbench, 'solar-blocking');
    assert.equal(outputs[0].provenance.outputNodeId, '22');
    assert.equal(outputs[0].provenance.slot, 'video');
    assert.ok(outputs[0].assetVersionId, 'CAS-загрузка результата должна состояться');
    assert.equal(api.state.uploads.length, 1);
    // Очистка attempt-папки после успеха.
    const attemptFolder = join(inputRoot, 'qwendirector_refs', job.attemptId);
    assert.ok(!existsSync(attemptFolder), `attempt-папка должна быть очищена: ${attemptFolder}`);
    ok('E2E: один claim → один submit → видео с provenance, prompt/seed из job во всех узлах, проверка весов, очистка inputs');
  } finally {
    scenario.child.kill('SIGKILL');
  }

  // Отказы до submit: каждый сценарий не должен получить ни одного POST /prompt.
  const negativeScenarios = [
    {
      name: 'wrong-binding',
      marker: 'SOLAR_BLOCKING_BINDING_INVALID:video_class',
      job: () => { const job = solarJob({ references: [
        { assetVersionId: randomUUID(), filename: 'blocking.mp4', type: 'video', role: 'video' },
        { assetVersionId: randomUUID(), filename: 'frame.png', type: 'image', role: 'first-frame' },
      ] }); job.plan.workflowProfile.referenceBindings.videoNodeIds = ['10']; return job; },
      video: videoGood,
    },
    {
      name: 'no-frame',
      marker: 'SOLAR_BLOCKING_REFERENCE_SET_INVALID',
      job: () => solarJob({ references: [{ assetVersionId: randomUUID(), filename: 'blocking.mp4', type: 'video', role: 'video' }] }),
      video: videoGood,
    },
    {
      name: 'fps-mismatch',
      marker: 'SOLAR_BLOCKING_VIDEO_FPS_MISMATCH',
      job: () => solarJob({ references: [
        { assetVersionId: randomUUID(), filename: 'blocking.mp4', type: 'video', role: 'video' },
        { assetVersionId: randomUUID(), filename: 'frame.png', type: 'image', role: 'first-frame' },
      ] }),
      video: videoFast,
    },
    {
      name: 'length-mismatch',
      marker: 'SOLAR_BLOCKING_VIDEO_LENGTH_MISMATCH',
      job: () => solarJob({ references: [
        { assetVersionId: randomUUID(), filename: 'blocking.mp4', type: 'video', role: 'video' },
        { assetVersionId: randomUUID(), filename: 'frame.png', type: 'image', role: 'first-frame' },
      ] }),
      video: videoShort,
    },
    {
      name: 'incompatible-upscaler',
      marker: 'SOLAR_BLOCKING_UPSCALER_INCOMPATIBLE',
      job: () => {
        const graph = clone(graphTemplate);
        graph['18'].inputs.model_name = 'steppe_wan_2_1_t2v_480p.safetensors';
        return solarJob({ references: [
          { assetVersionId: randomUUID(), filename: 'blocking.mp4', type: 'video', role: 'video' },
          { assetVersionId: randomUUID(), filename: 'frame.png', type: 'image', role: 'first-frame' },
        ], graph });
      },
      video: videoGood,
    },
    {
      name: 'steppe-not-pinned',
      marker: 'SOLAR_BLOCKING_UPSCALER_MODEL_NOT_PINNED',
      job: () => {
        const graph = clone(graphTemplate);
        graph['18'].inputs.model_name = 'steppe_h3_video_512M_4step.safetensors';
        return solarJob({ references: [
          { assetVersionId: randomUUID(), filename: 'blocking.mp4', type: 'video', role: 'video' },
          { assetVersionId: randomUUID(), filename: 'frame.png', type: 'image', role: 'first-frame' },
        ], graph });
      },
      video: videoGood,
    },
    {
      name: 'steppe-weight-missing-on-disk',
      marker: 'SOLAR_BLOCKING_STEPPE_WEIGHT_MISSING',
      job: () => solarJob({ references: [
        { assetVersionId: randomUUID(), filename: 'blocking.mp4', type: 'video', role: 'video' },
        { assetVersionId: randomUUID(), filename: 'frame.png', type: 'image', role: 'first-frame' },
      ] }),
      video: videoGood,
      extraEnv: async () => {
        const emptyModelsRoot = await mkdtemp(join(fixtureRoot, 'models-empty-'));
        return { QWEN_COMFY_MODELS_ROOT: emptyModelsRoot };
      },
    },
    {
      name: 'seed-substitution-link',
      marker: 'SOLAR_BLOCKING_PROMPT_SEED_SUBSTITUTION:noise_seed',
      job: () => {
        const graph = clone(graphTemplate);
        graph['12'].inputs.noise_seed = ['5', 0]; // подмена значения job-семени ссылкой
        return solarJob({ references: [
          { assetVersionId: randomUUID(), filename: 'blocking.mp4', type: 'video', role: 'video' },
          { assetVersionId: randomUUID(), filename: 'frame.png', type: 'image', role: 'first-frame' },
        ], graph });
      },
      video: videoGood,
    },
  ];
  for (const scenario of negativeScenarios) {
    const inputRoot = await mkdtemp(join(fixtureRoot, 'input-'));
    const job = scenario.job();
    const assets = new Map();
    for (const reference of job.plan.references) {
      assets.set(reference.assetVersionId, reference.type === 'video' ? await readFile(scenario.video) : imageBytes);
    }
    const extraEnv = scenario.extraEnv ? await scenario.extraEnv() : {};
    const run = await runWorkerScenario({
      name: scenario.name, job, assets, inputRoot, extraEnv,
      expect: (apiState) => apiState.fails.length === 1,
    });
    try {
      assert.equal(run.comfy.state.submits, 0, `'${scenario.name}': submit до отказа запрещён`);
      assert.ok(run.api.state.fails[0].error.includes(scenario.marker), `'${scenario.name}': ожидался ${scenario.marker}, получено ${run.api.state.fails[0].error}`);
      ok(`отказ до submit: ${scenario.name} (${scenario.marker})`);
    } finally {
      run.child.kill('SIGKILL');
    }
  }
}

await rm(fixtureRoot, { recursive: true, force: true });
console.log(`solar-blocking smoke: ok (${checks} проверок, реальные функции + mock, без реальной БД/ComfyUI/сети)`);