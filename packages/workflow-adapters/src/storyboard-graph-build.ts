/**
 * динамическое построение чистого графа H3 Ref2AV для обычного
 * пути Director (без workbenchKind, без SolarRenderer). Число референсов и
 * длительность задают форму графа: ref_image_0..N-1 ← LoadImage напрямую,
 * порядок = ординалам <Picture N>. Steppe ×2 по умолчанию (реальное разделение
 * AV через LTXVSeparateAVLatent); previous_shot — LoadVideo+GetVideoComponents →
 * MiniMaxH3MotionContext (pinned, хвост 22/5) → Trim до CreateVideo.
 *
 * Валидация: граф прогоняется через createH3WorkflowProfile (штатный контур
 * H3), проводка motion context — узким валидатором ниже. Старые контракты
 * не меняются.
 */
import type { ComfyApiWorkflow } from './h3-workflow.js';
import { createH3WorkflowProfile } from './h3-profile.js';
import { composeStoryboardH3Prompt, storyboardH3Length } from './storyboard-graph.js';

/** Фиксированные имена из наших рабочих workflow (solar_blocking v2 / pika-six-step). */
export const STORYBOARD_H3_MODELS = {
  diffusion: 'Minimax-h3_Singularity_ref2va_v2_pruned_int8.safetensors',
  textEncoder: 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
  videoVae: 'minimax_h3_video_vae_fp16.safetensors',
  audioVae: 'minimax_h3_audio_vae_fp32.safetensors',
  pikaFlexLora: 'pika_h3_flex_ref2va_v1_bf16.safetensors',
  steppe: 'steppe_h3_video_259M_4step.safetensors',
} as const;
export const STORYBOARD_H3_SIGMAS = '1.0, 0.972973, 0.923077, 0.8, 0.571429, 0.333333, 0.0';

export type StoryboardPreviousShot = {
  /**
   * Имя-заполнитель предыдущего тейка в графе (узел LoadVideo). Реальный
   * ролик воркер скачивает из хранилища и загружает в каталог входных
   * файлов ComfyUI под именем своей попытки, а injectH3Inputs при submit
   * подменяет это поле фактическим файлом.
   */
  fileName: string;
  /** Фактические размеры предыдущего тейка (ffprobe). */
  width: number;
  height: number;
  /** Хвост предыдущего клипа: 22 (почти шов в шов) или 5. */
  contextLength?: 22 | 5;
};

export type StoryboardGraphInput = {
  sections: Record<string, string>;
  width: number;
  height: number;
  durationSeconds: number;
  /** 1..9 имён референсов; порядок = ординалы <Picture N>. */
  refImageNames: string[];
  seed?: number;
  filenamePrefix?: string;
  /** Steppe ×2 для видео по умолчанию. */
  steppe?: boolean;
  previousShot?: StoryboardPreviousShot | null;
};

export type StoryboardGraphResult = {
  graph: ComfyApiWorkflow;
  referenceBindings: { imageNodeIds: string[]; videoNodeIds?: string[] };
  length: number;
  steppe: boolean;
  motionContext: boolean;
  previousScaled: boolean;
};

const refNodeId = (index: number) => String(10 + index);

export function buildStoryboardH3Ref2AVGraph(input: StoryboardGraphInput): StoryboardGraphResult {
  const refCount = input.refImageNames.length;
  if (!Number.isInteger(refCount) || refCount < 1 || refCount > 9) throw new Error('INVALID_STORYBOARD_REFERENCE_COUNT');
  if (input.refImageNames.some((name) => typeof name !== 'string' || !name.trim())) throw new Error('INVALID_STORYBOARD_REFERENCE_NAME');
  const width = Math.round(input.width); const height = Math.round(input.height);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width % 32 || height % 32 || width < 32 || height < 32 || width > 4096 || height > 4096) throw new Error('INVALID_STORYBOARD_CANVAS');
  const length = storyboardH3Length(input.durationSeconds);
  const steppe = input.steppe !== false;
  const previous = input.previousShot ?? null;
  const motion = Boolean(previous);
  const graph: ComfyApiWorkflow = {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: STORYBOARD_H3_MODELS.diffusion, weight_dtype: 'default' } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: STORYBOARD_H3_MODELS.textEncoder, type: 'minimax', device: 'default' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: STORYBOARD_H3_MODELS.videoVae } },
    '4': { class_type: 'VAELoader', inputs: { vae_name: STORYBOARD_H3_MODELS.audioVae } },
    '5': { class_type: 'LoraLoaderModelOnly', inputs: { model: ['1', 0], lora_name: STORYBOARD_H3_MODELS.pikaFlexLora, strength_model: 1.0 } },
    '20': { class_type: 'MiniMaxH3ReferenceToVideo', inputs: {
      clip: ['2', 0], vae: ['3', 0], audio_vae: ['4', 0],
      prompt: composeStoryboardH3Prompt(input.sections),
      width, height, length, ref_image_size: 'match',
    } },
    '30': { class_type: 'RandomNoise', inputs: { noise_seed: Number.isFinite(input.seed) ? Math.trunc(input.seed as number) : 0 } },
    '31': { class_type: 'KSamplerSelect', inputs: { sampler_name: 'lcm' } },
    '32': { class_type: 'ManualSigmas', inputs: { sigmas: STORYBOARD_H3_SIGMAS } },
    '33': { class_type: 'BasicGuider', inputs: { model: ['5', 0], conditioning: ['20', 0] } },
    '34': { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['30', 0], guider: ['33', 0], sampler: ['31', 0], sigmas: ['32', 0], latent_image: ['20', 1] } },
    '70': { class_type: 'CreateVideo', inputs: { images: ['60', 0], fps: 24, bit_depth: 8, color_space: 'sRGB', codec: 'none' } },
    '71': { class_type: 'SaveVideo', inputs: { video: ['70', 0], filename_prefix: input.filenamePrefix?.trim() || 'qwendirector/storyboard', format: 'auto', 'format.codec': 'auto', codec: 'auto' } },
  };
  for (let index = 0; index < refCount; index += 1) {
    graph[refNodeId(index)] = { class_type: 'LoadImage', inputs: { image: input.refImageNames[index] } };
    graph['20'].inputs![`ref_images.ref_image_${index}`] = [refNodeId(index), 0];
  }
  // ——— предыдущий план: только с реальным готовым видео, явно ———
  let previousScaled = false;
  if (previous) {
    if (typeof previous.fileName !== 'string' || !previous.fileName.trim()) throw new Error('INVALID_STORYBOARD_PREVIOUS_FILE');
    const contextLength = previous.contextLength === 5 ? 5 : 22;
    const doubleCanvas = previous.width === width * 2 && previous.height === height * 2;
    const plainCanvas = previous.width === width && previous.height === height;
    if (!doubleCanvas && !plainCanvas) throw new Error('STORYBOARD_PREVIOUS_SIZE_MISMATCH');
    previousScaled = doubleCanvas;
    graph['40'] = { class_type: 'LoadVideo', inputs: { file: previous.fileName } };
    graph['41'] = { class_type: 'GetVideoComponents', inputs: { video: ['40', 0] } };
    let framesSource: [string, number] = ['41', 0];
    if (doubleCanvas) {
      // Steppe ×2: хвост предыдущего клипа (холст вдвое больше) уменьшаем
      // ImageScale до ТОЧНЫХ width/height этого шота, а не до «четверти
      // нужного размера» через суммарные пиксели.
      graph['42'] = { class_type: 'ImageScale', inputs: { image: ['41', 0], upscale_method: 'lanczos', width, height, crop: 'disabled' } };
      framesSource = ['42', 0];
    }
    graph['43'] = { class_type: 'MiniMaxH3MotionContext', inputs: {
      conditioning: ['20', 0], vae: ['3', 0], latent: ['20', 1],
      context_length: String(contextLength), audio_context_length: 18,
      hold: 'pinned', geiru_drop: false, sound_release: 12,
      context_frames: framesSource, context_audio: ['41', 1], audio_vae: ['4', 0],
    } };
    graph['33'].inputs!.conditioning = ['43', 0];
  }
  // ——— Steppe ×2: реальное разделение AV, видео ветка ×2, аудио нетронуто ———
  if (steppe) {
    graph['50'] = { class_type: 'LTXVSeparateAVLatent', inputs: { av_latent: ['34', 0] } };
    graph['51'] = { class_type: 'SteppeLoadUpscaler', inputs: { model_name: STORYBOARD_H3_MODELS.steppe, dtype: 'auto', compile: false } };
    graph['52'] = { class_type: 'SteppeUpscaleLatent', inputs: { upscaler: ['51', 0], latent: ['50', 0], spatial: true, temporal: false, hff: -1.0, guidance: 1.0, steps: 0, seed: 0 } };
    graph['60'] = { class_type: 'VAEDecode', inputs: { samples: ['52', 0], vae: ['3', 0] } };
    graph['61'] = { class_type: 'VAEDecodeAudio', inputs: { samples: ['50', 1], vae: ['4', 0] } };
  } else {
    graph['60'] = { class_type: 'VAEDecode', inputs: { samples: ['34', 0], vae: ['3', 0] } };
    graph['61'] = { class_type: 'VAEDecodeAudio', inputs: { samples: ['34', 0], vae: ['4', 0] } };
  }
  if (previous) {
    graph['44'] = { class_type: 'MiniMaxH3MotionContextTrim', inputs: {
      images: ['60', 0], trim_frames: ['43', 1], audio: ['61', 0], fps: 24.0,
      match_tail: true, geiru_drop: ['43', 3], last_clip: false,
    } };
    graph['70'].inputs!.images = ['44', 0];
    graph['70'].inputs!.audio = ['44', 1];
  } else {
    graph['70'].inputs!.audio = ['61', 0];
  }
  validateStoryboardMotionContextWiring(graph, Boolean(previous), steppe);
  const imageNodeIds = Array.from({ length: refCount }, (_value, index) => refNodeId(index));
  // previous_shot: единственный видео-вход — LoadVideo 40 через MotionContext;
  // воркер загружает файл предыдущего тейка в каталог входных файлов
  // ComfyUI, и injectH3Inputs подставляет его имя.
  const bindings = previous ? { imageNodeIds, videoNodeIds: ['40'] } : { imageNodeIds };
  const profile = createH3WorkflowProfile('storyboard-h3-ref2av', 'Storyboard H3 Ref2AV', graph, bindings);
  return { graph: profile.graph, referenceBindings: (profile.referenceBindings ?? bindings) as { imageNodeIds: string[]; videoNodeIds?: string[] }, length, steppe, motionContext: Boolean(previous), previousScaled };
}

/** Узкая валидация проводки previous_shot; старые контракты не затрагивает. */
export function validateStoryboardMotionContextWiring(graph: ComfyApiWorkflow, motion: boolean, steppe: boolean): void {
  const link = (nodeId: string, field: string): string | null => {
    const value = graph[nodeId]?.inputs?.[field];
    return Array.isArray(value) && typeof value[0] === 'string' ? value[0] : null;
  };
  if (!motion) {
    if (graph['40'] || graph['43'] || graph['44']) throw new Error('STORYBOARD_MOTION_CONTEXT_UNEXPECTED');
    return;
  }
  const require = (nodeId: string, classType: string) => {
    if (graph[nodeId]?.class_type !== classType) throw new Error(`STORYBOARD_MOTION_CONTEXT_WIRING:${nodeId}`);
  };
  require('40', 'LoadVideo'); require('41', 'GetVideoComponents'); require('43', 'MiniMaxH3MotionContext'); require('44', 'MiniMaxH3MotionContextTrim');
  if (link('41', 'video') !== '40') throw new Error('STORYBOARD_MOTION_CONTEXT_WIRING:video');
  if (link('43', 'conditioning') !== '20' || link('43', 'latent') !== '20') throw new Error('STORYBOARD_MOTION_CONTEXT_WIRING:encode');
  if (link('43', 'context_audio') !== '41') throw new Error('STORYBOARD_MOTION_CONTEXT_WIRING:audio');
  const frames = link('43', 'context_frames');
  if (graph['42']) {
    if (frames !== '42' || link('42', 'image') !== '41') throw new Error('STORYBOARD_MOTION_CONTEXT_WIRING:scale');
  } else if (frames !== '41') throw new Error('STORYBOARD_MOTION_CONTEXT_WIRING:frames');
  if (link('33', 'conditioning') !== '43') throw new Error('STORYBOARD_MOTION_CONTEXT_WIRING:guider');
  if (link('34', 'latent_image') !== '20') throw new Error('STORYBOARD_MOTION_CONTEXT_WIRING:latent');
  if (link('44', 'images') !== '60' || link('44', 'audio') !== '61') throw new Error('STORYBOARD_MOTION_CONTEXT_WIRING:trim');
  if (link('44', 'trim_frames') !== '43' || link('44', 'geiru_drop') !== '43') throw new Error('STORYBOARD_MOTION_CONTEXT_WIRING:trim-control');
  const videoSource = steppe ? '52' : '34';
  if (steppe && link('50', 'av_latent') !== '34') throw new Error('STORYBOARD_MOTION_CONTEXT_WIRING:separate');
  if (link('60', 'samples') !== videoSource) throw new Error('STORYBOARD_MOTION_CONTEXT_WIRING:decode');
  if (link('70', 'images') !== '44' || link('70', 'audio') !== '44') throw new Error('STORYBOARD_MOTION_CONTEXT_WIRING:create');
}
