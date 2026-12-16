/**
 * Shared, reusable Steppe ×2 upscale operation.
 *
 * Pure transformation helpers only: no node APIs, no network, no downloads.
 * The input graph is never mutated — every function works on a structured
 * clone and returns a new graph, so previously saved graphs and their digests
 * stay untouched. The worker additionally verifies that every Steppe weight
 * referenced by a graph exists on local disk before submit (see
 * steppe-weights.ts); nothing here may trigger an automatic download.
 *
 * Families:
 *  - h3-video: MiniMax H3 graphs (MiniMaxH3ReferenceToVideo /
 *    MiniMaxH3ImageToVideo) and the SolarRenderer H3 variant
 *    (SolarRendererConditioning) with a wired minimax_h3_video_vae_*
 *    VAELoader on the single VAEDecode. Two real video-branch shapes:
 *      (a) an existing LTXVSeparateAVLatent — SteppeUpscaleLatent is inserted
 *          between its video slot 0 and VAEDecode; an occupied audio slot 1
 *          (audio decoder) is allowed and stays untouched;
 *      (b) VAEDecode.samples fed directly by SamplerCustomAdvanced output 0
 *          (the real Pika Flex / i2va / Fun ControlNet graphs, where the audio
 *          decoder separately consumes the same AV output) — the clone inserts
 *          LTXVSeparateAVLatent -> Steppe before VAEDecode in the video branch
 *          only; the audio decoder and CreateVideo.audio stay unchanged.
 *    Steppe is spatial-only, so frame count and fps never shift.
 *  - qwen-image: local Qwen Image 2.1 graphs. The 64-channel Qwen VAE is not
 *    compatible with the 16-channel Wan upscaler path, so the chain is:
 *    decoded IMAGE -> VAELoader(wan_2.1_vae.safetensors) -> VAEEncode ->
 *    SteppeLoadUpscaler(steppe_wan_2_1_200M_1step.safetensors) ->
 *    SteppeUpscaleLatent (spatial only) -> VAEDecode with the same Wan VAE ->
 *    saver. A pre-existing base VAEEncode of image-edit graphs (LoadImage ->
 *    KSampler) stays in the graph untouched; the Wan-chain encoder is verified
 *    by links from Steppe, not by the total VAEEncode count.
 */

export const STEPPE_UPSCALE_FACTOR = 2;

/** Pinned Steppe weights per family. Only these two names are accepted. */
export const STEPPE_H3_VIDEO_MODEL = 'steppe_h3_video_259M_4step.safetensors';
export const STEPPE_WAN_2_1_MODEL = 'steppe_wan_2_1_200M_1step.safetensors';
export const WAN_2_1_VAE_NAME = 'wan_2.1_vae.safetensors';
/** Qwen Image 2.1 decoders (64-channel); incompatible with the Wan upscale path. */
export const QWEN_2_1_VAE_NAMES = ['qwen_image_2.1_vae_bf16.safetensors', 'qwen_image_2.1_vae.safetensors'] as const;

export type SteppeUpscaleFamily = 'h3-video' | 'qwen-image';

export type SteppeSizeChange = {
  /** Human-readable location of the size change (node label), in Russian. */
  at: string;
  before: { width: number; height: number } | null;
  after: { width: number; height: number } | null;
  note: string;
};

export type SteppeUpscaleDetection =
  | { status: 'ready'; family: SteppeUpscaleFamily; detail: string; size: SteppeSizeChange | null }
  | { status: 'already-included'; detail: string }
  | { status: 'unsupported'; detail: string };

export type SteppeUpscaleResult = {
  graph: Record<string, any>;
  family: SteppeUpscaleFamily;
  insertedNodeIds: string[];
  size: SteppeSizeChange | null;
};

type Graph = Record<string, any>;

function fail(code: string): never { throw new Error(code); }

function entriesOf(graph: Graph, classType: string): Array<[string, Graph[string]]> {
  return Object.entries(graph).filter(([, node]) => node?.class_type === classType);
}

function linkOf(graph: Graph, nodeId: string, inputName: string): [string, number] | null {
  const value = graph[nodeId]?.inputs?.[inputName];
  if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && Number.isInteger(value[1]) && value[1] >= 0) return [value[0], value[1]];
  return null;
}

function consumersOf(graph: Graph, nodeId: string, slot: number): string[] {
  const consumers: string[] = [];
  for (const [id, node] of Object.entries(graph)) {
    if (id === nodeId) continue;
    for (const value of Object.values(node?.inputs ?? {})) {
      if (Array.isArray(value) && value[0] === nodeId && value[1] === slot) { consumers.push(id); break; }
    }
  }
  return consumers;
}

function nextNodeId(graph: Graph): string {
  let max = 0;
  for (const id of Object.keys(graph)) {
    const numeric = Number(id);
    if (Number.isSafeInteger(numeric) && numeric > max) max = numeric;
  }
  return String(max + 1);
}

function hasSteppeNodes(graph: Graph): boolean {
  return entriesOf(graph, 'SteppeLoadUpscaler').length > 0 || entriesOf(graph, 'SteppeUpscaleLatent').length > 0;
}

/** Real H3 video generation owners: MiniMax H3 nodes and the SolarRenderer
 * conditioning of the solar blocking H3 variant. Foreign AV graphs (e.g. plain
 * LTX) never match these classes. */
const H3_VIDEO_CLASSES = ['MiniMaxH3ReferenceToVideo', 'MiniMaxH3ImageToVideo', 'SolarRendererConditioning'] as const;
/** The H3 video VAE is accepted only when actually wired to VAEDecode and named by the H3 video family. */
const H3_VIDEO_VAE_PREFIX = 'minimax_h3_video_vae_';

function isH3VideoVaeName(name: unknown): boolean {
  return typeof name === 'string' && name.startsWith(H3_VIDEO_VAE_PREFIX);
}

type H3VideoBranch =
  | { kind: 'ltx'; ltxId: string; decodeId: string }
  | { kind: 'sampler'; samplerId: string; decodeId: string };

/**
 * Unambiguous H3 video branch: exactly one VAEDecode wired to a
 * minimax_h3_video_vae_* VAELoader, fed either by the video slot 0 of the
 * single LTXVSeparateAVLatent, or directly by the single
 * SamplerCustomAdvanced whose latent_image comes from the H3 node. Audio
 * slots/decoders are deliberately not part of the branch: they stay untouched.
 */
function findH3VideoBranch(graph: Graph, h3Id: string): H3VideoBranch | null {
  const decodes = entriesOf(graph, 'VAEDecode');
  if (decodes.length !== 1) return null;
  const [decodeId] = decodes[0];
  const vaeId = linkOf(graph, decodeId, 'vae')?.[0];
  const vae = vaeId ? graph[vaeId] : undefined;
  if (vae?.class_type !== 'VAELoader' || !isH3VideoVaeName(vae.inputs?.vae_name)) return null;
  const ltx = entriesOf(graph, 'LTXVSeparateAVLatent');
  if (ltx.length === 1) {
    const [ltxId] = ltx[0];
    const videoConsumers = consumersOf(graph, ltxId, 0);
    if (videoConsumers.length !== 1 || videoConsumers[0] !== decodeId) return null;
    return { kind: 'ltx', ltxId, decodeId };
  }
  if (ltx.length > 1) return null;
  // SamplerCustomAdvanced AV output 0 feeds VAEDecode directly (real graphs).
  const samplesLink = linkOf(graph, decodeId, 'samples');
  if (!samplesLink) return null;
  const [samplerId] = samplesLink;
  const samplers = entriesOf(graph, 'SamplerCustomAdvanced');
  if (samplers.length !== 1 || samplers[0][0] !== samplerId || graph[samplerId]?.class_type !== 'SamplerCustomAdvanced') return null;
  if (linkOf(graph, samplerId, 'latent_image')?.[0] !== h3Id) return null;
  return { kind: 'sampler', samplerId, decodeId };
}

/** Every Steppe weight file name referenced by SteppeLoadUpscaler nodes. */
export function collectSteppeModelNames(graph: Graph): string[] {
  const names: string[] = [];
  for (const [, node] of entriesOf(graph, 'SteppeLoadUpscaler')) {
    const name = node?.inputs?.model_name;
    if (typeof name === 'string' && name) names.push(name);
  }
  return names;
}

/** Read an explicit canvas (width/height) from conditioning nodes when present. */
function explicitCanvas(graph: Graph): { width: number; height: number } | null {
  for (const classType of ['SolarRendererConditioning', 'MiniMaxH3ReferenceToVideo', 'MiniMaxH3ImageToVideo', 'EmptyLatentImage']) {
    for (const [, node] of entriesOf(graph, classType)) {
      const width = Number(node?.inputs?.width);
      const height = Number(node?.inputs?.height);
      if (Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0) return { width, height };
    }
  }
  return null;
}

function sizeChangeDescription(family: SteppeUpscaleFamily, before: { width: number; height: number } | null, at: string): SteppeSizeChange {
  const after = before ? { width: before.width * STEPPE_UPSCALE_FACTOR, height: before.height * STEPPE_UPSCALE_FACTOR } : null;
  const note = family === 'h3-video'
    ? 'Шаг вставляется перед VAEDecode, только spatial: количество кадров и fps не меняются (без сдвига тайминга).'
    : 'Шаг после декодера Qwen VAE через Wan VAE, только spatial; конечный размер кадра удваивается по обеим осям.';
  return { at, before, after, note };
}

/**
 * Classify whether the shared Steppe ×2 operation can be applied to a graph.
 * Ambiguous or already-upscaled graphs are reported instead of guessed at.
 */
export function detectSteppeUpscale(graph: Graph): SteppeUpscaleDetection {
  if (!graph || typeof graph !== 'object') return { status: 'unsupported', detail: 'Граф отсутствует.' };
  if (hasSteppeNodes(graph)) return { status: 'already-included', detail: 'В графе уже есть узлы Steppe — повторный апскейл отклоняется, чтобы не было двойного увеличения.' };
  const canvas = explicitCanvas(graph);

  // H3 video family: exactly one real H3 generation owner (MiniMax H3 node or
  // SolarRendererConditioning), one VAEDecode with a wired
  // minimax_h3_video_vae_* loader and one unambiguous video branch.
  // Foreign AV graphs (LTXVSeparateAVLatent without an H3 owner) never match.
  const h3Nodes = H3_VIDEO_CLASSES.flatMap((classType) => entriesOf(graph, classType));
  if (h3Nodes.length === 1) {
    const [h3Id] = h3Nodes[0];
    const foreignUpscales = entriesOf(graph, 'MMH3UltimateUpscale').length + entriesOf(graph, 'LatentUpscale').length + entriesOf(graph, 'LatentUpscaleBy').length;
    if (foreignUpscales > 0) return { status: 'unsupported', detail: 'В графе уже есть другой апскейл-путь — Steppe ×2 не добавляется поверх чужого апскейла.' };
    const branch = findH3VideoBranch(graph, h3Id);
    if (branch) {
      const detail = branch.kind === 'ltx'
        ? 'H3: LTXVSeparateAVLatent (video 0) → Steppe ×2 → VAEDecode; аудио-ветка остаётся без изменений.'
        : 'H3: SamplerCustomAdvanced (AV 0) → LTXVSeparateAVLatent → Steppe ×2 → VAEDecode; аудиодекодер и CreateVideo.audio без изменений.';
      return { status: 'ready', family: 'h3-video', detail, size: sizeChangeDescription('h3-video', canvas, `SteppeUpscaleLatent перед VAEDecode (нода ${branch.decodeId})`) };
    }
    return { status: 'unsupported', detail: 'H3-граф без однозначной видео-цепочки: нужен единственный VAEDecode с wired minimax_h3_video_vae_* (LTXVSeparateAVLatent video 0 либо прямой выход SamplerCustomAdvanced).' };
  }

  // Qwen Image family: exactly one VAEDecode with a wired Qwen 2.1 VAE
  // feeding every saver.
  const encoders = entriesOf(graph, 'TextEncodeQwenImage21');
  const savers = [...entriesOf(graph, 'SaveImage'), ...entriesOf(graph, 'SaveImageAdvanced')];
  const decodes = entriesOf(graph, 'VAEDecode');
  if (encoders.length === 1 && decodes.length === 1 && savers.length > 0) {
    const [decodeId] = decodes[0];
    const badSavers = savers.filter(([id]) => { const link = linkOf(graph, id, 'images'); return !link || link[0] !== decodeId || link[1] !== 0; });
    const originalVaeId = linkOf(graph, decodeId, 'vae')?.[0];
    const originalVae = originalVaeId ? graph[originalVaeId] : undefined;
    const qwenVaeWired = originalVae?.class_type === 'VAELoader' && (QWEN_2_1_VAE_NAMES as readonly string[]).includes(String(originalVae.inputs?.vae_name));
    if (badSavers.length === 0 && qwenVaeWired) {
      return { status: 'ready', family: 'qwen-image', detail: 'Qwen Image 2.1: декод → Wan VAE → Steppe ×2 → Wan декод → saver.', size: sizeChangeDescription('qwen-image', canvas, `VAEEncode/SteppeUpscaleLatent после VAEDecode (нода ${decodeId})`) };
    }
    if (!qwenVaeWired) return { status: 'unsupported', detail: 'VAEDecode не подключён к Qwen Image 2.1 VAE — чужой декодер не принимается.' };
    return { status: 'unsupported', detail: 'Не все сохранители получают изображение из единственного VAEDecode — двусмысленная цепочка.' };
  }

  return { status: 'unsupported', detail: 'Граф не относится ни к H3 (MiniMax H3 + wired minimax_h3_video_vae_*), ни к Qwen Image 2.1 — Steppe ×2 для него не предусмотрен; чужие типы отклоняются.' };
}

function insertH3Steppe(source: Graph): SteppeUpscaleResult {
  const graph: Graph = structuredClone(source);
  const detection = detectSteppeUpscale(source);
  if (detection.status !== 'ready' || detection.family !== 'h3-video') fail(detection.status === 'already-included' ? 'STEPPE_UPSCALE_ALREADY_PRESENT' : 'STEPPE_UPSCALE_UNSUPPORTED_GRAPH');
  const h3Id = H3_VIDEO_CLASSES.flatMap((classType) => entriesOf(graph, classType))[0][0];
  const branch = findH3VideoBranch(graph, h3Id);
  if (!branch) fail('STEPPE_UPSCALE_UNSUPPORTED_GRAPH');
  const insertedNodeIds: string[] = [];
  let videoLatentSource: [string, number];
  if (branch.kind === 'sampler') {
    // Real graphs (Pika Flex / i2va / Fun ControlNet) feed VAEDecode straight
    // from SamplerCustomAdvanced output 0 while the audio decoder consumes the
    // same AV output separately. Insert LTXVSeparateAVLatent -> Steppe before
    // VAEDecode in the video branch only; the audio branch stays untouched.
    const separateId = nextNodeId(graph);
    graph[separateId] = { class_type: 'LTXVSeparateAVLatent', inputs: { av_latent: [branch.samplerId, 0] } };
    insertedNodeIds.push(separateId);
    videoLatentSource = [separateId, 0];
  } else {
    videoLatentSource = [branch.ltxId, 0];
  }
  const loaderId = nextNodeId(graph);
  graph[loaderId] = { class_type: 'SteppeLoadUpscaler', inputs: { model_name: STEPPE_H3_VIDEO_MODEL, dtype: 'auto', compile: false } };
  insertedNodeIds.push(loaderId);
  const upscaleId = nextNodeId(graph);
  graph[upscaleId] = {
    class_type: 'SteppeUpscaleLatent',
    inputs: { upscaler: [loaderId, 0], latent: videoLatentSource, spatial: true, temporal: false, hff: -1.0, guidance: 1.0, steps: 0, seed: 0 },
  };
  insertedNodeIds.push(upscaleId);
  graph[branch.decodeId] = { ...graph[branch.decodeId], inputs: { ...graph[branch.decodeId].inputs, samples: [upscaleId, 0] } };
  return { graph, family: 'h3-video', insertedNodeIds, size: detection.size };
}

function insertQwenImageSteppe(source: Graph): SteppeUpscaleResult {
  const graph: Graph = structuredClone(source);
  const detection = detectSteppeUpscale(source);
  if (detection.status !== 'ready' || detection.family !== 'qwen-image') fail(detection.status === 'already-included' ? 'STEPPE_UPSCALE_ALREADY_PRESENT' : 'STEPPE_UPSCALE_UNSUPPORTED_GRAPH');
  const [decodeId] = entriesOf(graph, 'VAEDecode')[0];
  // The 64-channel Qwen VAE cannot feed the Wan upscaler: re-encode the
  // decoded IMAGE through the dedicated Wan VAE first.
  const wanVaeId = nextNodeId(graph);
  graph[wanVaeId] = { class_type: 'VAELoader', inputs: { vae_name: WAN_2_1_VAE_NAME } };
  const encodeId = nextNodeId(graph);
  graph[encodeId] = { class_type: 'VAEEncode', inputs: { pixels: [decodeId, 0], vae: [wanVaeId, 0] } };
  const loaderId = nextNodeId(graph);
  graph[loaderId] = { class_type: 'SteppeLoadUpscaler', inputs: { model_name: STEPPE_WAN_2_1_MODEL, dtype: 'auto', compile: false } };
  const upscaleId = nextNodeId(graph);
  graph[upscaleId] = {
    class_type: 'SteppeUpscaleLatent',
    inputs: { upscaler: [loaderId, 0], latent: [encodeId, 0], spatial: true, temporal: false, hff: -1.0, guidance: 1.0, steps: 0, seed: 0 },
  };
  const wanDecodeId = nextNodeId(graph);
  graph[wanDecodeId] = { class_type: 'VAEDecode', inputs: { samples: [upscaleId, 0], vae: [wanVaeId, 0] } };
  for (const [id, node] of [...entriesOf(graph, 'SaveImage'), ...entriesOf(graph, 'SaveImageAdvanced')]) {
    graph[id] = { ...node, inputs: { ...node.inputs, images: [wanDecodeId, 0] } };
  }
  const result: SteppeUpscaleResult = { graph, family: 'qwen-image', insertedNodeIds: [wanVaeId, encodeId, loaderId, upscaleId, wanDecodeId], size: detection.size };
  validateSteppeImageUpscaleChain(graph);
  return result;
}

/**
 * Apply the shared Steppe ×2 operation. Returns a new graph; the source graph
 * is never mutated. Rejects ambiguous graphs, graphs from unsupported
 * families, and double upscale (Steppe nodes already present).
 */
export function applySteppeUpscaleToGraph(source: Graph): SteppeUpscaleResult {
  const detection = detectSteppeUpscale(source);
  if (detection.status === 'already-included') fail('STEPPE_UPSCALE_ALREADY_PRESENT');
  if (detection.status !== 'ready') fail('STEPPE_UPSCALE_UNSUPPORTED_GRAPH');
  return detection.family === 'h3-video' ? insertH3Steppe(source) : insertQwenImageSteppe(source);
}

/**
 * Validate the exact Qwen Image ×2 chain: decoded IMAGE from the original
 * Qwen VAE decode -> Wan VAELoader -> VAEEncode -> Steppe (wan weights,
 * spatial only) -> VAEDecode with the same Wan VAE -> every saver.
 */
export function validateSteppeImageUpscaleChain(graph: Graph): void {
  const loaders = entriesOf(graph, 'SteppeLoadUpscaler');
  const upscales = entriesOf(graph, 'SteppeUpscaleLatent');
  if (loaders.length !== 1 || upscales.length !== 1) fail('STEPPE_UPSCALE_IMAGE_CHAIN_INVALID:loader_or_upscale_count');
  const [loaderId, loader] = loaders[0];
  if (loader.inputs?.model_name !== STEPPE_WAN_2_1_MODEL) fail('STEPPE_UPSCALE_IMAGE_CHAIN_INVALID:upscaler_model');
  const [upscaleId, upscale] = upscales[0];
  if (linkOf(graph, upscaleId, 'upscaler')?.[0] !== loaderId) fail('STEPPE_UPSCALE_IMAGE_CHAIN_INVALID:upscaler_link');
  if (upscale.inputs?.spatial !== true || upscale.inputs?.temporal !== false) fail('STEPPE_UPSCALE_IMAGE_CHAIN_INVALID:spatial_only');
  // The Wan-chain encoder is located by the link from Steppe, not by the total
  // VAEEncode count: image-edit graphs keep their base VAEEncode
  // (LoadImage -> KSampler latent) and it must stay in the graph untouched.
  const encodeLatentLink = linkOf(graph, upscaleId, 'latent');
  if (!encodeLatentLink) fail('STEPPE_UPSCALE_IMAGE_CHAIN_INVALID:encode_link');
  const [encodeId] = encodeLatentLink;
  const encode = graph[encodeId];
  if (encode?.class_type !== 'VAEEncode') fail('STEPPE_UPSCALE_IMAGE_CHAIN_INVALID:encode_link');
  const wanVaeId = linkOf(graph, encodeId, 'vae')?.[0];
  const wanVae = wanVaeId ? graph[wanVaeId] : undefined;
  if (wanVae?.class_type !== 'VAELoader' || wanVae.inputs?.vae_name !== WAN_2_1_VAE_NAME) fail('STEPPE_UPSCALE_IMAGE_CHAIN_INVALID:wan_vae');
  // The original decode must come from the Qwen 64-channel VAE; mixing any
  // other decoder family here is ambiguous and rejected.
  const pixelsLink = linkOf(graph, encodeId, 'pixels');
  if (!pixelsLink) fail('STEPPE_UPSCALE_IMAGE_CHAIN_INVALID:pixels_link');
  const originalDecode = graph[pixelsLink[0]];
  if (originalDecode?.class_type !== 'VAEDecode' || pixelsLink[1] !== 0) fail('STEPPE_UPSCALE_IMAGE_CHAIN_INVALID:original_decode');
  const originalVaeId = linkOf(graph, pixelsLink[0], 'vae')?.[0];
  const originalVae = originalVaeId ? graph[originalVaeId] : undefined;
  if (originalVae?.class_type !== 'VAELoader' || !(QWEN_2_1_VAE_NAMES as readonly string[]).includes(String(originalVae.inputs?.vae_name))) fail('STEPPE_UPSCALE_IMAGE_CHAIN_INVALID:original_vae');
  // Exactly one remaining VAEDecode is the Wan decode; every saver reads from
  // it, and it uses the same Wan VAE as the encoder.
  const wanDecodes = entriesOf(graph, 'VAEDecode').filter(([id]) => id !== pixelsLink[0]);
  if (wanDecodes.length !== 1) fail('STEPPE_UPSCALE_IMAGE_CHAIN_INVALID:wan_decode_count');
  const [wanDecodeId] = wanDecodes[0];
  const samplesLink = linkOf(graph, wanDecodeId, 'samples');
  if (!samplesLink || samplesLink[0] !== upscaleId || samplesLink[1] !== 0) fail('STEPPE_UPSCALE_IMAGE_CHAIN_INVALID:wan_decode_samples');
  if (linkOf(graph, wanDecodeId, 'vae')?.[0] !== wanVaeId) fail('STEPPE_UPSCALE_IMAGE_CHAIN_INVALID:wan_decode_vae');
  for (const [id, node] of [...entriesOf(graph, 'SaveImage'), ...entriesOf(graph, 'SaveImageAdvanced')]) {
    const saverLink = linkOf(graph, id, 'images');
    if (!saverLink || saverLink[0] !== wanDecodeId || saverLink[1] !== 0) fail(`STEPPE_UPSCALE_IMAGE_CHAIN_INVALID:saver_link:${id}`);
  }
  // Double upscale guard: the Steppe upscale may feed only the Wan decode.
  if (consumersOf(graph, upscaleId, 0).filter((id) => id !== wanDecodeId).length > 0) fail('STEPPE_UPSCALE_DOUBLE_UPSCALE');
}