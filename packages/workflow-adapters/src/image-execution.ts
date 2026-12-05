type Graph = Record<string, { class_type?: string; inputs?: Record<string, unknown> }>;
type ImageKind = 'image-generate' | 'image-edit';
type Overrides = { seed?: number; width?: number; height?: number };

export interface ImageExecution {
  version: 1;
  samplerId: string;
  seed: number | null;
  seedSource: 'override' | 'profile' | 'linked' | 'unknown';
  canvas: { source: 'latent' | 'input-image' | 'unknown'; nodeId?: string; width?: number; height?: number; overrideIgnored?: true };
  promptSource: 'direct' | 'enhancer' | 'unknown';
}

function link(value: unknown): value is [string, number] {
  return Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && Number.isInteger(value[1]) && value[1] >= 0;
}

// Follow transparent wiring only when the selected branch is statically known.
function source(graph: Graph, value: unknown) {
  const seen = new Set<string>();
  while (link(value)) {
    const [id, slot] = value;
    const node = Object.hasOwn(graph, id) ? graph[id] : undefined;
    if (!node || seen.has(id)) return;
    seen.add(id);
    const inputs = node.inputs ?? {};
    if (slot === 0 && node.class_type === 'PreviewAny') value = inputs.source;
    else if (slot === 0 && node.class_type === 'ComfySwitchNode') {
      if (typeof inputs.switch !== 'boolean') return;
      value = inputs[inputs.switch ? 'on_true' : 'on_false'];
    } else return { id, slot, kind: node.class_type, inputs };
  }
}

function activeSampler(graph: Graph) {
  const pending = Object.values(graph).filter(n => n.class_type === 'SaveImageAdvanced' || n.class_type === 'SaveImage')
    .map(n => n.inputs?.images ?? n.inputs?.image);
  const seen = new Set<string>();
  const samplers = [];
  while (pending.length) {
    const value = pending.pop();
    if (!link(value)) continue;
    const node = source(graph, value);
    if (!node) throw new Error('IMAGE_EXECUTION_AMBIGUOUS_SAMPLER');
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    if (['KSampler', 'KSamplerAdvanced', 'SamplerCustom', 'SamplerCustomAdvanced'].includes(node.kind ?? '')) {
      samplers.push(node);
      pending.push(node.inputs.latent_image);
    } else if (node.kind === 'VAEDecode') pending.push(node.inputs.samples);
    else if (node.kind === 'VAEEncode' || node.kind === 'VAEEncodeForInpaint') pending.push(node.inputs.pixels);
    else if (node.kind !== 'EmptyLatentImage' && node.kind !== 'LoadImage') pending.push(...Object.values(node.inputs));
  }
  if (samplers.length !== 1 || samplers[0].kind !== 'KSampler') throw new Error('IMAGE_EXECUTION_AMBIGUOUS_SAMPLER');
  return samplers[0];
}

function unsigned(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function dimension(override: unknown, configured: unknown) {
  if (override !== undefined) {
    if (!unsigned(override) || override === 0) throw new Error('IMAGE_EXECUTION_INVALID_SIZE');
    if (link(configured)) throw new Error('IMAGE_EXECUTION_LINKED_SIZE');
    return override;
  }
  return unsigned(configured) && configured > 0 ? configured : undefined;
}

export function resolveImageExecution(kind: ImageKind, graph: Graph, input: Overrides): ImageExecution {
  const sampler = activeSampler(graph);
  const configured = sampler.inputs.seed;
  if (input.seed !== undefined) {
    if (!unsigned(input.seed)) throw new Error('IMAGE_EXECUTION_INVALID_SEED');
    if (link(configured)) throw new Error('IMAGE_EXECUTION_LINKED_SEED');
  }
  const seed = input.seed ?? (unsigned(configured) ? configured : null);
  const seedSource = input.seed !== undefined ? 'override' : link(configured) ? 'linked' : seed === null ? 'unknown' : 'profile';
  const encoder = source(graph, sampler.inputs.positive);
  const prompt = encoder?.kind === 'TextEncodeQwenImage21' && encoder.slot === 0 ? encoder.inputs.prompt : undefined;
  const enhancer = source(graph, prompt);
  const promptSource = typeof prompt === 'string' ? 'direct' : enhancer?.kind === 'TextGenerate' && enhancer.slot === 0 ? 'enhancer' : 'unknown';

  const latent = source(graph, sampler.inputs.latent_image);
  let canvas: ImageExecution['canvas'] = {source: 'unknown'};
  if (kind === 'image-generate') {
    if (latent?.kind === 'EmptyLatentImage' && latent.slot === 0) {
      canvas = { source: 'latent', nodeId: latent.id, width: dimension(input.width, latent.inputs.width), height: dimension(input.height, latent.inputs.height) };
    } else if (input.width !== undefined || input.height !== undefined) throw new Error('IMAGE_EXECUTION_UNKNOWN_CANVAS');
  } else if (latent?.slot === 0 && (latent.kind === 'VAEEncode' || latent.kind === 'VAEEncodeForInpaint')) {
    const image = source(graph, latent.inputs.pixels);
    if (image?.kind === 'LoadImage' && image.slot === 0) canvas = {source: 'input-image', nodeId: image.id};
  }
  if (kind === 'image-edit' && (input.width !== undefined || input.height !== undefined)) canvas.overrideIgnored = true;
  return {version: 1, samplerId: sampler.id, seed, seedSource, canvas, promptSource};
}

export function applyImageExecution(graph: Graph, execution: ImageExecution): void {
  if (execution?.version !== 1) throw new Error('IMAGE_EXECUTION_UNKNOWN_VERSION');
  const sampler = graph[execution.samplerId];
  if (sampler?.class_type !== 'KSampler' || !sampler.inputs) throw new Error('IMAGE_EXECUTION_SAMPLER_MISMATCH');
  if (execution.seedSource === 'override') {
    if (!unsigned(execution.seed) || link(sampler.inputs.seed)) throw new Error('IMAGE_EXECUTION_INVALID_SEED');
    sampler.inputs.seed = execution.seed;
  }
  const canvas = execution.canvas;
  if (canvas.source !== 'latent') return;
  const latent = canvas.nodeId && graph[canvas.nodeId];
  if (!latent || latent.class_type !== 'EmptyLatentImage' || !latent.inputs) throw new Error('IMAGE_EXECUTION_UNKNOWN_CANVAS');
  for (const axis of ['width', 'height'] as const) {
    if (canvas[axis] !== undefined) latent.inputs[axis] = dimension(canvas[axis], latent.inputs[axis]);
  }
}
