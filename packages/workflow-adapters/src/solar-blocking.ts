import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { validateComfyApiWorkflowSchema } from './comfy-schema.js';

/**
 * Solar blocking workbench path: MiniMax H3 Ref2VA (SolarRenderer) driven by a
 * Blender structure video plus one first-frame image, upscaled spatially with a
 * Steppe H3 video upscaler. The graph contract follows the Oxhil lesson:
 * dense attention on the base model, VSA only on compatible FastH3 weights,
 * spatial-only Steppe upscale, fixed 640x1152 at 158 frames / 24 fps.
 *
 * Everything here is validation and binding only: no weight is downloaded or
 * auto-loaded by QwenDirector, and the backend resolves local model files.
 */

export const SOLAR_BLOCKING_WORKFLOW_FILE = 'solar_blocking_h3_steppe.api.json';

/** Canonical local weight file names pinned by the workbench contract. */
export const SOLAR_BLOCKING_MODELS = {
  unet: 'Minimax-h3_Singularity_ref2va_v2_pruned_int8.safetensors',
  solarLora: 'solarrenderer_control_lora.safetensors',
  pikaLora: 'pika_h3_flex_ref2va_v1_bf16.safetensors',
  clip: 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
  vae: 'minimax_h3_video_vae_fp16.safetensors',
  steppe: 'steppe_h3_video_259M_4step.safetensors',
} as const;

/** Fixed canvas and cadence of the workbench; the structure video must match it exactly. */
export const SOLAR_BLOCKING_CANVAS = { width: 640, height: 1152, length: 158, fps: 24 } as const;

/** Sampling configuration from the Oxhil lesson graph: Euler / BasicScheduler beta / 6 steps. */
export const SOLAR_BLOCKING_SAMPLING = { sampler: 'euler', scheduler: 'beta', steps: 6, denoise: 1.0 } as const;

export const SOLAR_BLOCKING_REQUIRED_CLASSES = [
  'UNETLoader', 'SolarRendererLoraLoader', 'LoraLoaderModelOnly', 'ModelAttentionBackend', 'SolarRendererModel',
  'CLIPLoader', 'VAELoader', 'LoadVideo', 'GetVideoComponents', 'LoadImage', 'SolarRendererConditioning',
  'RandomNoise', 'KSamplerSelect', 'BasicScheduler', 'BasicGuider', 'SamplerCustomAdvanced',
  'LTXVSeparateAVLatent', 'SteppeLoadUpscaler', 'SteppeUpscaleLatent', 'VAEDecode', 'CreateVideo', 'SaveVideo',
] as const;

/** Classes that must never appear on this path: H3 native generation or foreign savers. */
const SOLAR_BLOCKING_FORBIDDEN_CLASSES = ['MiniMaxH3ReferenceToVideo', 'MiniMaxH3ImageToVideo', 'SaveImage', 'SaveImageAdvanced', 'VHS_VideoCombine'];

export type SolarBlockingBoundary = { imageNodeIds: string[]; videoNodeIds: string[]; saveNodeId: string };

const execFileAsync = promisify(execFile);
const FFPROBE_TIMEOUT_MS = 30_000;
const FFPROBE_MAX_BUFFER = 10 * 1024 * 1024;

type Graph = Record<string, any>;

function fail(code: string): never { throw new Error(code); }

function requireSingleClass(graph: Graph, classType: string): [string, Graph[string]] {
  const entries = Object.entries(graph).filter(([, node]) => node?.class_type === classType);
  if (entries.length !== 1) fail('SOLAR_BLOCKING_BOUNDARY_INVALID');
  return entries[0];
}

function expectLink(graph: Graph, fromId: string, fromSlot: number, toId: string, inputName: string): void {
  const link = graph[toId]?.inputs?.[inputName];
  if (!Array.isArray(link) || link[0] !== fromId || link[1] !== fromSlot) fail(`SOLAR_BLOCKING_WIRING_INVALID:${toId}.${inputName}`);
}

function expectNoConsumers(graph: Graph, fromId: string, fromSlot: number, allowedId?: string): void {
  for (const [id, node] of Object.entries(graph)) {
    if (id === fromId || id === allowedId) continue;
    for (const value of Object.values(node?.inputs ?? {})) {
      if (Array.isArray(value) && value[0] === fromId && value[1] === fromSlot) fail(`SOLAR_BLOCKING_UNEXPECTED_CONSUMER:${id}`);
    }
  }
}

function expectInteger(value: unknown, min = 0): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) fail('SOLAR_BLOCKING_INTEGER_INPUT_INVALID');
}

function expectNumberInRange(value: unknown, min: number, max: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) fail('SOLAR_BLOCKING_FLOAT_INPUT_INVALID');
}

/** FastH3-style weights are the only models compatible with VSA sparse attention. */
export function isSolarCompatibleUnet(unetName: unknown): boolean {
  return typeof unetName === 'string' && /fast[_-]?h3/i.test(unetName);
}

/** Steppe is a shared function for compatible H3 video releases; other latent spaces are rejected. */
export function isSolarCompatibleSteppeModel(modelName: unknown): boolean {
  return typeof modelName === 'string' && /^steppe_h3_video_[a-z0-9][a-z0-9_.-]*$/i.test(modelName);
}

function assertSafeInputRelativePath(value: unknown, nodeId: string, key: string): void {
  if (typeof value !== 'string' || !value.length || value.length > 512) fail(`SOLAR_BLOCKING_INPUT_PATH_INVALID:${nodeId}.${key}`);
  if (value.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(value) || value.includes('\\') || value.split('/').includes('..') || !/^[A-Za-z0-9._\/-]+$/.test(value)) {
    fail(`SOLAR_BLOCKING_INPUT_PATH_UNSAFE:${nodeId}.${key}`);
  }
}

/**
 * Strict wiring validation of the solar-blocking graph: exact node multiplicity,
 * exact model chain, conditioning/sampling/upscale/decode/output wiring, the
 * fixed canvas and cadence, dense attention rules and the Steppe compatibility
 * rule. Class presence alone is never sufficient.
 */
export function validateSolarBlockingGraph(graph: Graph, options: { imageNodeIds?: string[]; videoNodeIds?: string[]; outputBindings?: Record<string, string> } = {}): SolarBlockingBoundary {
  for (const classType of SOLAR_BLOCKING_FORBIDDEN_CLASSES) {
    if (Object.values(graph).some((node) => node?.class_type === classType)) fail(`SOLAR_BLOCKING_FORBIDDEN_NODE:${classType}`);
  }
  for (const classType of SOLAR_BLOCKING_REQUIRED_CLASSES) requireSingleClass(graph, classType);

  const [unetId, unet] = requireSingleClass(graph, 'UNETLoader');
  const [solarLoraId, solarLora] = requireSingleClass(graph, 'SolarRendererLoraLoader');
  const [pikaLoraId, pikaLora] = requireSingleClass(graph, 'LoraLoaderModelOnly');
  const [attentionId, attention] = requireSingleClass(graph, 'ModelAttentionBackend');
  const [solarModelId, solarModel] = requireSingleClass(graph, 'SolarRendererModel');
  const [clipId, clip] = requireSingleClass(graph, 'CLIPLoader');
  const [vaeId, vae] = requireSingleClass(graph, 'VAELoader');
  const [videoLoaderId, videoLoader] = requireSingleClass(graph, 'LoadVideo');
  const [componentsId, components] = requireSingleClass(graph, 'GetVideoComponents');
  const [imageLoaderId, imageLoader] = requireSingleClass(graph, 'LoadImage');
  const [conditioningId, conditioning] = requireSingleClass(graph, 'SolarRendererConditioning');
  const [noiseId, noise] = requireSingleClass(graph, 'RandomNoise');
  const [samplerSelectId, samplerSelect] = requireSingleClass(graph, 'KSamplerSelect');
  const [schedulerId, scheduler] = requireSingleClass(graph, 'BasicScheduler');
  const [guiderId, guider] = requireSingleClass(graph, 'BasicGuider');
  const [samplerId, sampler] = requireSingleClass(graph, 'SamplerCustomAdvanced');
  const [separateId, separate] = requireSingleClass(graph, 'LTXVSeparateAVLatent');
  const [upscalerLoadId, upscalerLoad] = requireSingleClass(graph, 'SteppeLoadUpscaler');
  const [upscalerId, upscaler] = requireSingleClass(graph, 'SteppeUpscaleLatent');
  const [decodeId, decode] = requireSingleClass(graph, 'VAEDecode');
  const [createVideoId, createVideo] = requireSingleClass(graph, 'CreateVideo');
  const [saveId, save] = requireSingleClass(graph, 'SaveVideo');

  // Model chain: UNETLoader -> Solar LoRA -> Pika LoRA -> attention backend -> SolarRendererModel.
  if (typeof unet.inputs?.unet_name !== 'string' || !unet.inputs.unet_name) fail('SOLAR_BLOCKING_MODEL_CHAIN_INVALID:unet_name');
  expectLink(graph, unetId, 0, solarLoraId, 'model');
  if (solarLora.inputs?.lora_name !== SOLAR_BLOCKING_MODELS.solarLora || solarLora.inputs?.strength !== 1) fail('SOLAR_BLOCKING_MODEL_CHAIN_INVALID:solar_lora');
  expectLink(graph, solarLoraId, 0, pikaLoraId, 'model');
  if (pikaLora.inputs?.lora_name !== SOLAR_BLOCKING_MODELS.pikaLora || pikaLora.inputs?.strength_model !== 1) fail('SOLAR_BLOCKING_MODEL_CHAIN_INVALID:pika_lora');
  expectLink(graph, pikaLoraId, 0, attentionId, 'model');
  // Dense attention is the rule on this path; sparse attention is optional only for compatible models.
  if (attention.inputs?.attention !== 'pytorch attention') fail('SOLAR_BLOCKING_ATTENTION_BACKEND_INVALID');
  const sparseNodes = Object.entries(graph).filter(([, node]) => node?.class_type === 'BlockSparseAttention');
  if (sparseNodes.length > 1) fail('SOLAR_BLOCKING_BOUNDARY_INVALID');
  if (sparseNodes.length === 1) {
    const [sparseId, sparse] = sparseNodes[0];
    if (!isSolarCompatibleUnet(unet.inputs?.unet_name)) fail('SOLAR_BLOCKING_VSA_MODEL_INCOMPATIBLE');
    const selection = sparse.inputs?.selection;
    const method = typeof selection === 'string' ? selection : selection?.selection;
    if (method !== 'vsa') fail('SOLAR_BLOCKING_SPARSE_ATTENTION_UNSUPPORTED');
    expectLink(graph, attentionId, 0, sparseId, 'model');
    const keepPercent = sparse.inputs?.['selection.keep_percent'] ?? selection?.keep_percent;
    const startPercent = sparse.inputs?.start_percent;
    if (keepPercent !== 10 || startPercent !== 0.2) fail('SOLAR_BLOCKING_VSA_PARAMETERS_INVALID');
    expectLink(graph, sparseId, 0, solarModelId, 'model');
  } else {
    expectLink(graph, attentionId, 0, solarModelId, 'model');
  }
  expectInteger(solarModel.inputs?.seed);

  // Loaders: pinned local names, minimax text encoder.
  if (clip.inputs?.clip_name !== SOLAR_BLOCKING_MODELS.clip || clip.inputs?.type !== 'minimax') fail('SOLAR_BLOCKING_MODEL_CHAIN_INVALID:clip');
  if (vae.inputs?.vae_name !== SOLAR_BLOCKING_MODELS.vae) fail('SOLAR_BLOCKING_MODEL_CHAIN_INVALID:vae');

  // Structure video and first frame feed the conditioning; the structure comes from components slot 0.
  expectLink(graph, videoLoaderId, 0, componentsId, 'video');
  expectLink(graph, componentsId, 0, conditioningId, 'structure');
  expectNoConsumers(graph, videoLoaderId, 0, componentsId);
  expectLink(graph, imageLoaderId, 0, conditioningId, 'first_frame');
  if (typeof conditioning.inputs?.prompt !== 'string') fail('SOLAR_BLOCKING_CONDITIONING_WIRING_INVALID:prompt');
  if (conditioning.inputs?.width !== SOLAR_BLOCKING_CANVAS.width || conditioning.inputs?.height !== SOLAR_BLOCKING_CANVAS.height || conditioning.inputs?.length !== SOLAR_BLOCKING_CANVAS.length) fail('SOLAR_BLOCKING_CANVAS_INVALID');
  if (conditioning.inputs?.structure_vae !== undefined) fail('SOLAR_BLOCKING_CONDITIONING_WIRING_INVALID:structure_vae');
  expectLink(graph, clipId, 0, conditioningId, 'clip');
  expectLink(graph, vaeId, 0, conditioningId, 'vae');

  // Sampling: RandomNoise seed from the job, Euler / BasicScheduler beta / 6 steps, BasicGuider.
  expectInteger(noise.inputs?.noise_seed);
  if (samplerSelect.inputs?.sampler_name !== SOLAR_BLOCKING_SAMPLING.sampler) fail('SOLAR_BLOCKING_SAMPLING_CONFIG_INVALID:sampler');
  expectLink(graph, solarModelId, 0, schedulerId, 'model');
  if (scheduler.inputs?.scheduler !== SOLAR_BLOCKING_SAMPLING.scheduler || scheduler.inputs?.steps !== SOLAR_BLOCKING_SAMPLING.steps || scheduler.inputs?.denoise !== SOLAR_BLOCKING_SAMPLING.denoise) fail('SOLAR_BLOCKING_SAMPLING_CONFIG_INVALID:scheduler');
  expectLink(graph, solarModelId, 0, guiderId, 'model');
  expectLink(graph, conditioningId, 0, guiderId, 'conditioning');
  expectLink(graph, noiseId, 0, samplerId, 'noise');
  expectLink(graph, guiderId, 0, samplerId, 'guider');
  expectLink(graph, samplerSelectId, 0, samplerId, 'sampler');
  expectLink(graph, schedulerId, 0, samplerId, 'sigmas');
  expectLink(graph, conditioningId, 1, samplerId, 'latent_image');

  // AV split: only the video latent continues; the audio latent stays unused.
  expectLink(graph, samplerId, 0, separateId, 'av_latent');
  expectNoConsumers(graph, separateId, 1);
  expectLink(graph, separateId, 0, upscalerId, 'latent');

  // Steppe: spatial x2 only. The local extension lists released catalog entries
  // in object_info even when the weight file is absent on disk, so COMBO
  // membership alone is not proof; the contract pins one exact 4step basename.
  if (!isSolarCompatibleSteppeModel(upscalerLoad.inputs?.model_name)) fail('SOLAR_BLOCKING_UPSCALER_INCOMPATIBLE');
  if (upscalerLoad.inputs?.model_name !== SOLAR_BLOCKING_MODELS.steppe) fail('SOLAR_BLOCKING_UPSCALER_MODEL_NOT_PINNED');
  if (upscalerLoad.inputs?.dtype !== undefined && !['auto', 'bfloat16', 'float32'].includes(upscalerLoad.inputs.dtype)) fail('SOLAR_BLOCKING_UPSCALER_INVALID:dtype');
  if (upscalerLoad.inputs?.compile !== undefined && typeof upscalerLoad.inputs.compile !== 'boolean') fail('SOLAR_BLOCKING_UPSCALER_INVALID:compile');
  if (upscalerLoad.inputs?.h3_tiling !== undefined && !['auto', 'tiled', 'full'].includes(upscalerLoad.inputs.h3_tiling)) fail('SOLAR_BLOCKING_UPSCALER_INVALID:h3_tiling');
  expectLink(graph, upscalerLoadId, 0, upscalerId, 'upscaler');
  if (upscaler.inputs?.spatial !== true) fail('SOLAR_BLOCKING_UPSCALER_MODE_INVALID:spatial');
  if (upscaler.inputs?.temporal !== false) fail('SOLAR_BLOCKING_TEMPORAL_FORBIDDEN');
  expectNumberInRange(upscaler.inputs?.hff, -1, 1);
  expectNumberInRange(upscaler.inputs?.guidance, 1, 30);
  expectInteger(upscaler.inputs?.steps);
  if ((upscaler.inputs?.steps as number) < 0 || (upscaler.inputs?.steps as number) > 200) fail('SOLAR_BLOCKING_UPSCALER_INVALID:steps');
  expectInteger(upscaler.inputs?.seed);

  // Decode with the same VAE, 24 fps video without audio, single SaveVideo output.
  expectLink(graph, upscalerId, 0, decodeId, 'samples');
  expectLink(graph, vaeId, 0, decodeId, 'vae');
  expectLink(graph, decodeId, 0, createVideoId, 'images');
  if (createVideo.inputs?.fps !== SOLAR_BLOCKING_CANVAS.fps) fail('SOLAR_BLOCKING_FPS_INVALID');
  if (createVideo.inputs?.audio !== undefined) fail('SOLAR_BLOCKING_AUDIO_FORBIDDEN');
  expectLink(graph, createVideoId, 0, saveId, 'video');
  if (typeof save.inputs?.filename_prefix !== 'string' || !save.inputs.filename_prefix) fail('SOLAR_BLOCKING_OUTPUT_INVALID:filename_prefix');
  expectNoConsumers(graph, saveId, 0);

  // Reference file bindings: empty in the template, safe relative paths once staged.
  for (const [nodeId, key] of [[videoLoaderId, 'file'], [imageLoaderId, 'image']] as const) {
    const value = graph[nodeId]?.inputs?.[key];
    if (value !== undefined && value !== '') assertSafeInputRelativePath(value, nodeId, key);
  }

  // Caller-provided reference bindings must match the discovered nodes exactly.
  const imageNodeIds = options.imageNodeIds ?? [imageLoaderId];
  const videoNodeIds = options.videoNodeIds ?? [videoLoaderId];
  if (imageNodeIds.length !== 1 || imageNodeIds[0] !== imageLoaderId) fail('SOLAR_BLOCKING_REFERENCE_BINDINGS_INVALID:image');
  if (videoNodeIds.length !== 1 || videoNodeIds[0] !== videoLoaderId) fail('SOLAR_BLOCKING_REFERENCE_BINDINGS_INVALID:video');
  if (options.outputBindings) {
    const boundSavers = Object.entries(options.outputBindings).filter(([, slot]) => slot === 'video');
    if (boundSavers.length !== 1 || boundSavers[0][0] !== saveId) fail('SOLAR_BLOCKING_REFERENCE_BINDINGS_INVALID:output');
  }
  return { imageNodeIds: [imageLoaderId], videoNodeIds: [videoLoaderId], saveNodeId: saveId };
}

/** Bind the staged structure video and first frame into the graph's loaders. */
export function bindSolarBlockingInputs(graph: Graph, targets: { videoNodeId: string; videoFile: string; imageNodeId: string; imageFile: string }): void {
  if (graph[targets.videoNodeId]?.class_type !== 'LoadVideo') fail('SOLAR_BLOCKING_BINDING_INVALID:video_class');
  if (graph[targets.imageNodeId]?.class_type !== 'LoadImage') fail('SOLAR_BLOCKING_BINDING_INVALID:image_class');
  assertSafeInputRelativePath(targets.videoFile, targets.videoNodeId, 'file');
  assertSafeInputRelativePath(targets.imageFile, targets.imageNodeId, 'image');
  graph[targets.videoNodeId].inputs.file = targets.videoFile;
  graph[targets.imageNodeId].inputs.image = targets.imageFile;
}

export type SolarVideoProbe = { frames: number; fps: number; width?: number; height?: number; codec?: string; durationSeconds: number };

function parseFrameRate(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const [numerator, denominator] = value.split('/');
  const num = Number(numerator);
  const den = Number(denominator ?? '1');
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return undefined;
  return num / den;
}

/**
 * Read the real frame count and frame rate of a staged video with ffprobe.
 * Arguments are passed as an array without a shell; nothing is re-encoded or
 * stretched to fit the workbench contract.
 */
export async function probeSolarBlockingVideo(path: string, ffprobePath?: string): Promise<SolarVideoProbe> {
  const binary = ffprobePath?.trim() || process.env.QWEN_FFPROBE_PATH?.trim() || 'ffprobe';
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(binary, [
      '-v', 'error', '-count_frames', '-select_streams', 'v:0',
      '-show_entries', 'stream=nb_read_frames,avg_frame_rate,r_frame_rate,width,height,codec_name',
      '-of', 'json', path,
    ], { timeout: FFPROBE_TIMEOUT_MS, maxBuffer: FFPROBE_MAX_BUFFER, windowsHide: true }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') fail('SOLAR_BLOCKING_FFPROBE_UNAVAILABLE');
    fail('SOLAR_BLOCKING_VIDEO_PROBE_FAILED');
  }
  let parsed: any;
  try { parsed = JSON.parse(stdout); } catch { fail('SOLAR_BLOCKING_VIDEO_PROBE_FAILED'); }
  const stream = Array.isArray(parsed?.streams) ? parsed.streams[0] : undefined;
  const frames = Number(stream?.nb_read_frames);
  const fps = parseFrameRate(stream?.avg_frame_rate) ?? parseFrameRate(stream?.r_frame_rate);
  if (!stream || !Number.isSafeInteger(frames) || frames <= 0 || fps === undefined || !Number.isFinite(fps) || fps <= 0) fail('SOLAR_BLOCKING_VIDEO_PROBE_FAILED');
  return {
    frames,
    fps,
    ...(typeof stream.width === 'number' ? { width: stream.width } : {}),
    ...(typeof stream.height === 'number' ? { height: stream.height } : {}),
    ...(typeof stream.codec_name === 'string' ? { codec: stream.codec_name } : {}),
    durationSeconds: frames / fps,
  };
}

/** Enforce the real structure video contract before submit: 158 frames at 24 fps. */
export function assertSolarBlockingVideoProbe(probe: SolarVideoProbe, expected: { frames: number; fps: number } = { frames: SOLAR_BLOCKING_CANVAS.length, fps: SOLAR_BLOCKING_CANVAS.fps }): void {
  if (probe.frames !== expected.frames) fail(`SOLAR_BLOCKING_VIDEO_LENGTH_MISMATCH:${probe.frames}`);
  if (Math.abs(probe.fps - expected.fps) > 0.01) fail(`SOLAR_BLOCKING_VIDEO_FPS_MISMATCH:${probe.fps}`);
}

/** ComfyUI folder that hosts Steppe latent upscaler weights (models/latent_upscale_models). */
export const SOLAR_BLOCKING_STEPPE_WEIGHT_DIR = 'latent_upscale_models';

/**
 * Prove on disk that the pinned Steppe weight exists before submit. The local
 * Steppe extension declares released catalog entries in object_info even when
 * the file is missing, and a missing released model would trigger a download,
 * so QwenDirector never trusts the COMBO list: it stats the exact pinned
 * basename under <modelsRoot>/latent_upscale_models and requires a non-empty
 * regular file. No weight is downloaded or auto-loaded by QwenDirector.
 */
export async function assertSolarBlockingSteppeWeightOnDisk(modelsRoot: string, modelName: unknown): Promise<void> {
  if (typeof modelsRoot !== 'string' || !modelsRoot.trim() || !isAbsolute(modelsRoot.trim())) fail('SOLAR_BLOCKING_STEPPE_MODELS_ROOT_INVALID');
  if (modelName !== SOLAR_BLOCKING_MODELS.steppe) fail('SOLAR_BLOCKING_UPSCALER_MODEL_NOT_PINNED');
  const weightPath = join(modelsRoot.trim(), SOLAR_BLOCKING_STEPPE_WEIGHT_DIR, SOLAR_BLOCKING_MODELS.steppe);
  let info;
  try { info = await stat(weightPath); } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') fail(`SOLAR_BLOCKING_STEPPE_WEIGHT_MISSING:${SOLAR_BLOCKING_MODELS.steppe}`);
    fail(`SOLAR_BLOCKING_STEPPE_WEIGHT_UNREADABLE:${SOLAR_BLOCKING_MODELS.steppe}`);
  }
  if (!info.isFile()) fail(`SOLAR_BLOCKING_STEPPE_WEIGHT_NOT_A_FILE:${SOLAR_BLOCKING_MODELS.steppe}`);
  if (info.size <= 0) fail(`SOLAR_BLOCKING_STEPPE_WEIGHT_EMPTY:${SOLAR_BLOCKING_MODELS.steppe}`);
}

/**
 * Prove the bound references were really staged and loaded before submit: both
 * ComfyUI input paths must exist inside the shared input root as non-empty
 * regular files. A video that was never uploaded, or a binding pointing at a
 * foreign/missing file, is rejected here — before any POST /prompt.
 */
export async function assertSolarBlockingStagedFiles(inputRoot: string, relativeFiles: readonly string[]): Promise<void> {
  if (typeof inputRoot !== 'string' || !inputRoot.trim() || !isAbsolute(inputRoot.trim())) fail('SOLAR_BLOCKING_STAGED_INPUT_ROOT_INVALID');
  const root = inputRoot.trim();
  for (const relativeFile of relativeFiles) {
    if (typeof relativeFile !== 'string' || !relativeFile || relativeFile.length > 512
      || relativeFile.startsWith('/') || relativeFile.includes('\\') || relativeFile.split('/').some((part) => !part || part === '.' || part === '..')
      || !/^[A-Za-z0-9._/-]+$/.test(relativeFile)) fail(`SOLAR_BLOCKING_STAGED_INPUT_PATH_UNSAFE:${String(relativeFile).slice(0, 120)}`);
    const target = join(root, relativeFile);
    let info;
    try { info = await stat(target); } catch { fail(`SOLAR_BLOCKING_STAGED_INPUT_MISSING:${relativeFile.slice(0, 180)}`); }
    if (!info.isFile()) fail(`SOLAR_BLOCKING_STAGED_INPUT_NOT_A_FILE:${relativeFile.slice(0, 180)}`);
    if (info.size <= 0) fail(`SOLAR_BLOCKING_STAGED_INPUT_EMPTY:${relativeFile.slice(0, 180)}`);
  }
}

function resolveInputSpec(schema: any, key: string): any {
  const required = schema?.input?.required ?? {};
  const optional = schema?.input?.optional ?? {};
  return Object.hasOwn(required, key) ? required[key] : optional[key];
}

const SOLAR_WEIGHT_INPUTS: ReadonlyArray<readonly [string, string]> = [
  ['UNETLoader', 'unet_name'],
  ['SolarRendererLoraLoader', 'lora_name'],
  ['LoraLoaderModelOnly', 'lora_name'],
  ['CLIPLoader', 'clip_name'],
  ['VAELoader', 'vae_name'],
  ['SteppeLoadUpscaler', 'model_name'],
];

/**
 * Standard runtime preflight against the backend /object_info payload: class
 * presence, schema wiring, local model catalog membership and staged reference
 * path safety. Never downloads or triggers a weight load.
 */
export function validateSolarBlockingRuntimeSchema(info: Record<string, any>, graph: Graph): void {
  for (const classType of SOLAR_BLOCKING_REQUIRED_CLASSES) {
    if (!info?.[classType]) fail(`SOLAR_BLOCKING_MISSING_NODE:${classType}`);
  }
  validateComfyApiWorkflowSchema(graph, info, 'SOLAR_BLOCKING_RUNTIME_SCHEMA_MISMATCH');
  for (const [classType, key] of SOLAR_WEIGHT_INPUTS) {
    const entries = Object.entries(graph).filter(([, node]) => node?.class_type === classType);
    if (entries.length !== 1) continue; // structural validation reports multiplicity problems
    const value = entries[0][1]?.inputs?.[key];
    if (typeof value !== 'string' || !value) continue;
    const spec = resolveInputSpec(info[classType], key);
    const options = Array.isArray(spec?.[0]) ? spec[0] : undefined;
    if (!options) fail(`SOLAR_BLOCKING_MODEL_CATALOG_UNAVAILABLE:${classType}:${key}`);
    if (!options.includes(value)) fail(`SOLAR_BLOCKING_MODEL_MISSING:${classType}:${key}:${value}`);
  }
  for (const [classType, key] of [['LoadVideo', 'file'], ['LoadImage', 'image']] as const) {
    const entries = Object.entries(graph).filter(([, node]) => node?.class_type === classType);
    if (entries.length !== 1) continue;
    const value = entries[0][1]?.inputs?.[key];
    if (typeof value === 'string' && value) assertSafeInputRelativePath(value, entries[0][0], key);
  }
}

/** Fetch the backend inventory and run the standard solar-blocking runtime preflight. */
export async function preflightSolarBlockingRuntime(baseUrl: string, graph: Graph): Promise<void> {
  const response = await fetch(`${baseUrl.replace(/\/$/, '')}/object_info`, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) fail(`SOLAR_BLOCKING_RUNTIME_PREFLIGHT_FAILED_${response.status}`);
  const info = await response.json() as Record<string, any>;
  validateSolarBlockingRuntimeSchema(info, graph);
}