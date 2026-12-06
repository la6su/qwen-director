import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { ComfyWorkbenchExecutor } from '@qwendirector/workflow-adapters/executors';
import { readFile } from 'node:fs/promises';
import { startImageBackend } from './lib/qwen-image-worker-fixture.mjs';
import { deriveModelStack } from '@qwendirector/workflow-adapters/h3-profile';
import { prepareWorkbenchGraph, validateWorkbenchGraph } from '@qwendirector/workflow-adapters/workbench-catalog';

{

const graph = JSON.parse(await readFile(new URL('../workflows/qwen_image_21_layout.api.json', import.meta.url), 'utf8'));
const mock = await startImageBackend({ files: {} });
try {
  for (const [kind, slot] of Object.entries({ actor: 'master', scene: 'establishing', prop: 'master', layout: 'layout' })) {
    const executor = new ComfyWorkbenchExecutor(mock.url, graph, kind, { '9': slot });
    await executor.prepare({ planHash: `smoke-${kind}`, jobId: 'job', attemptId: 'attempt', plan: {} });
  }
} finally {
  await mock.close();
}
}
{

// Static generation-path validation must still reject the original
// LoadImage -> SaveImage passthrough fixture (saver node id "2").
const invalidGraph = {
  '1': { class_type: 'LoadImage', inputs: {} },
  '2': { class_type: 'SaveImage', inputs: {} },
};

// A realistic local workbench graph: the saved image is produced by a sampler,
// not by a loaded image bypassing it. Every required socket is linked and typed.
const graph = {
  '1': { class_type: 'LoadImage', inputs: { image: 'workbench_reference.png' } },
  '2': { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_2.1_vae_bf16.safetensors' } },
  '3': { class_type: 'VAEEncode', inputs: { pixels: ['1', 0], vae: ['2', 0] } },
  '4': { class_type: 'UNETLoader', inputs: { unet_name: 'qwen_image_2.1_int8_convrot.safetensors', weight_dtype: 'default' } },
  '5': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3.5_9b_qwen_image_2.1_pe_i2i.int8_convrot.safetensors', type: 'qwen_image' } },
  '6': { class_type: 'CLIPTextEncode', inputs: { clip: ['5', 0], text: 'cinematic actor asset, neutral studio light' } },
  '7': { class_type: 'CLIPTextEncode', inputs: { clip: ['5', 0], text: 'blur, low detail' } },
  '8': {
    class_type: 'KSampler',
    inputs: {
      model: ['4', 0], seed: 27, steps: 20, cfg: 1,
      sampler_name: 'euler', scheduler: 'simple',
      positive: ['6', 0], negative: ['7', 0], latent_image: ['3', 0], denoise: 0.55,
    },
  },
  '9': { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['2', 0] } },
  '10': { class_type: 'SaveImage', inputs: { images: ['9', 0], filename_prefix: 'qwendirector/smoke-workbench' } },
};

// Minimal /object_info stub: enough to type-check the graph without a ComfyUI service.
const objectInfo = {
  LoadImage: { input: { required: { image: ['STRING', {}] } }, output: ['IMAGE'] },
  VAELoader: { input: { required: { vae_name: ['STRING', {}] } }, output: ['VAE'] },
  VAEEncode: { input: { required: { pixels: ['IMAGE', {}], vae: ['VAE', {}] } }, output: ['LATENT'] },
  UNETLoader: { input: { required: { unet_name: ['STRING', {}], weight_dtype: ['STRING', {}] } }, output: ['MODEL'] },
  CLIPLoader: { input: { required: { clip_name: ['STRING', {}], type: ['STRING', {}] } }, output: ['CLIP'] },
  CLIPTextEncode: { input: { required: { clip: ['CLIP', {}], text: ['STRING', {}] } }, output: ['CONDITIONING'] },
  KSampler: {
    input: { required: {
      model: ['MODEL', {}], seed: ['INT', {}], steps: ['INT', {}], cfg: ['FLOAT', {}],
      sampler_name: ['STRING', {}], scheduler: ['STRING', {}],
      positive: ['CONDITIONING', {}], negative: ['CONDITIONING', {}],
      latent_image: ['LATENT', {}], denoise: ['FLOAT', {}],
    } },
    output: ['LATENT'],
  },
  VAEDecode: { input: { required: { samples: ['LATENT', {}], vae: ['VAE', {}] } }, output: ['IMAGE'] },
  SaveImage: { input: { required: { images: ['IMAGE', {}], filename_prefix: ['STRING', {}] } }, output: ['IMAGE'] },
};

let realSchema;
const server = http.createServer((req, res) => {
  if (req.url === '/object_info') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(realSchema ?? objectInfo));
    return;
  }
  res.statusCode = 404;
  res.end();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

try {
  const rejected = new ComfyWorkbenchExecutor(baseUrl, invalidGraph, 'actor');
  await assert.rejects(
    rejected.prepare({ planHash: 'smoke-invalid', jobId: 'job', attemptId: 'attempt', plan: {} }),
    (error) => error instanceof Error && error.message === 'WORKBENCH_GENERATION_PATH_REQUIRED:actor:2',
  );

  for (const kind of ['actor', 'scene', 'prop', 'layout']) {
    const executor = new ComfyWorkbenchExecutor(baseUrl, graph, kind);
    await executor.prepare({ planHash: `smoke-${kind}`, jobId: 'job', attemptId: 'attempt', plan: {} });
  }
  console.log('workbench executor smoke: ok');
} finally {
  server.close();

}

}
