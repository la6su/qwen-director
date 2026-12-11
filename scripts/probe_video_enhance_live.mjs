import { readFile } from 'node:fs/promises';
import { bindWorkbenchVideos, validateWorkbenchGraph, validateWorkbenchRuntimeSchema } from '@qwendirector/workflow-adapters/workbench-catalog';

const graph = JSON.parse(await readFile(new URL('../workflows/last_record_video_enhance_dlss5_natural_4k_v1.api.json', import.meta.url), 'utf8'));
const validation = validateWorkbenchGraph('video-enhance', graph, undefined, { '4': 'video' }, undefined, ['1']);
if (validation.videoNodeIds.join(',') !== '1' || validation.outputBindings['4'] !== 'video') throw new Error('video enhancement bindings invalid');
const bound = structuredClone(graph);
bindWorkbenchVideos(bound, ['1'], [{ name: 'source.mp4', subfolder: 'qwendirector_refs/attempt', path: '/comfy/input/qwendirector_refs/attempt/source.mp4' }]);
if (bound['1'].inputs.video !== '/comfy/input/qwendirector_refs/attempt/source.mp4') throw new Error('video path binding invalid');

const comfyUrl = process.env.COMFYUI_URL ?? 'http://127.0.0.1:8188';
const response = await fetch(`${comfyUrl}/object_info`);
if (!response.ok) throw new Error(`Comfy schema unavailable: ${response.status}`);
validateWorkbenchRuntimeSchema(graph, await response.json());
console.log(`video-enhance workbench smoke: ok (${validation.digest}, DLSS5 natural, video input -> SaveVideo)`);
