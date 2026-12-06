// Self-contained smoke for the video-enhance workbench: synthetic graph,
// synthetic /object_info schema passed directly to validateWorkbenchRuntimeSchema.
// No local workflow files, no ComfyUI, no network — reproducible in a clean clone.
import { bindWorkbenchVideos, validateWorkbenchGraph, validateWorkbenchRuntimeSchema } from '@qwendirector/workflow-adapters/workbench-catalog';

const graph = {
  '1': { class_type: 'VHS_LoadVideoPath', inputs: { video: '', force_rate: 0, custom_width: 0, custom_height: 0, frame_load_cap: 0, skip_first_frames: 0, select_every_nth: 1 } },
  '2': { class_type: 'CreateVideo', inputs: { images: ['1', 0], fps: 24, audio: ['1', 2], codec: 'none', bit_depth: 8, color_space: 'sRGB' } },
  '3': { class_type: 'RH_DLSS5Enhance', inputs: { video: ['2', 0], upscaling_mode: '4K', style: 'natural', preset: 0, intensity: 0.65, tone: 0.65, structure: 1.25, skin: 0.35, auto_mask: 'on', motion: 'auto', scene_change_threshold: 0.24, batch_mode: 'temporal sequence', warmup_frames: 0, keep_audio: 'on', backend: 'auto', channel_order: 'auto', hdr: 'off', global_tone: 0, detail: 0.65, color: 0.6, runtime_dir: '', wine_prefix: '' } },
  '4': { class_type: 'SaveVideo', inputs: { codec: 'auto', video: ['3', 1], format: 'auto', 'format.codec': 'auto', filename_prefix: 'qwendirector/smoke-video-enhance' } },
};

const validation = validateWorkbenchGraph('video-enhance', graph, undefined, { '4': 'video' }, undefined, ['1']);
if (validation.videoNodeIds.join(',') !== '1' || validation.outputBindings['4'] !== 'video') throw new Error('video enhancement bindings invalid');

const bound = structuredClone(graph);
bindWorkbenchVideos(bound, ['1'], [{ name: 'source.mp4', subfolder: 'qwendirector_refs/attempt', path: '/comfy/input/qwendirector_refs/attempt/source.mp4' }]);
if (bound['1'].inputs.video !== '/comfy/input/qwendirector_refs/attempt/source.mp4') throw new Error('video path binding invalid');

// Synthetic /object_info schema mirroring the chain's socket contract.
const schema = {
  VHS_LoadVideoPath: { input: { required: { video: ['STRING', {}], force_rate: ['INT', {}], custom_width: ['INT', {}], custom_height: ['INT', {}], frame_load_cap: ['INT', {}], skip_first_frames: ['INT', {}], select_every_nth: ['INT', {}] } }, output: ['IMAGE', 'INT', 'AUDIO'] },
  CreateVideo: { input: { required: { images: ['IMAGE', {}], fps: ['FLOAT', {}], audio: ['AUDIO', {}], codec: ['STRING', {}], bit_depth: ['INT', {}], color_space: ['STRING', {}] } }, output: ['VIDEO'] },
  RH_DLSS5Enhance: { input: { required: { video: ['VIDEO', {}], upscaling_mode: ['STRING', {}], style: ['STRING', {}], preset: ['INT', {}], intensity: ['FLOAT', {}], tone: ['FLOAT', {}], structure: ['FLOAT', {}], skin: ['FLOAT', {}], auto_mask: ['STRING', {}], motion: ['STRING', {}], scene_change_threshold: ['FLOAT', {}], batch_mode: ['STRING', {}], warmup_frames: ['INT', {}], keep_audio: ['STRING', {}], backend: ['STRING', {}], channel_order: ['STRING', {}], hdr: ['STRING', {}], global_tone: ['FLOAT', {}], detail: ['FLOAT', {}], color: ['FLOAT', {}], runtime_dir: ['STRING', {}], wine_prefix: ['STRING', {}] } }, output: ['IMAGE', 'VIDEO'] },
  SaveVideo: { input: { required: { codec: ['STRING', {}], video: ['VIDEO', {}], format: ['STRING', {}], 'format.codec': ['STRING', {}], filename_prefix: ['STRING', {}] } }, output: [] },
};

const runtime = validateWorkbenchRuntimeSchema(bound, schema);
if (runtime.nodes !== 4) throw new Error('runtime node count mismatch');

function expectRejection(candidateGraph, candidateSchema, marker) {
  try { validateWorkbenchRuntimeSchema(candidateGraph, candidateSchema); } catch (error) { if (!error.message.includes(marker)) throw error; return; }
  throw new Error(`expected runtime schema rejection: ${marker}`);
}

// Negative: incompatible socket type — SaveVideo.video expects VIDEO but is
// wired to the loader's IMAGE output slot.
expectRejection(
  { ...bound, '4': { class_type: 'SaveVideo', inputs: { ...bound['4'].inputs, video: ['1', 0] } } },
  schema,
  'LINK_TYPE_MISMATCH',
);

// Negative: missing required node class in the schema.
expectRejection(
  { ...bound, '3': { class_type: 'RH_DLSS5EnhanceUnknown', inputs: bound['3'].inputs } },
  schema,
  'CLASS_MISSING',
);

console.log(`video-enhance workbench smoke: ok (${validation.digest}, synthetic schema, video input -> SaveVideo)`);
