// scripts/lib/solar_mock_comfy.mjs — общий mock-сервер ComfyUI для хомелаб-скриптов
// пути workbench 'solar-blocking'.
//
//compact-версия mock'а из scripts/smoke_solar_blocking.mjs (тот намеренно
// самодостаточен): тот же object_info-контракт, который проходит
// validateSolarBlockingRuntimeSchema для настоящего графа
// workflows/solar_blocking_h3_steppe.api.json, и тот же /prompt → /history →
// /view цикл. Smoke-скрипт не импортируется: он выполняет ассерты при загрузке.
//
// Mock фиксирует состояние на момент submit (существование staged-файлов в
// общем input root), потому что после успеха worker очищает attempt-папку.

import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { SOLAR_BLOCKING_MODELS } from '@qwendirector/workflow-adapters/workbench-catalog';

/** object_info-контракт, достаточный для solar-графов: все классы графа + пины. */
export function solarMockSchema() {
  return {
    UNETLoader: { input: { required: { unet_name: [[SOLAR_BLOCKING_MODELS.unet], {}], weight_dtype: [['default', 'fp8_e4m3fn', 'fp8_e4m3fn_fast', 'fp8_e5m2'], {}] } }, output: ['MODEL'] },
    SolarRendererLoraLoader: { input: { required: { model: ['MODEL', {}], lora_name: [[SOLAR_BLOCKING_MODELS.solarLora], {}], strength: ['FLOAT', {}] } }, output: ['MODEL'] },
    LoraLoaderModelOnly: { input: { required: { model: ['MODEL', {}], lora_name: [[SOLAR_BLOCKING_MODELS.pikaLora], {}], strength_model: ['FLOAT', {}] } }, output: ['MODEL'] },
    ModelAttentionBackend: { input: { required: { model: ['MODEL', {}], attention: [['pytorch attention', 'comfy kitchen attention'], {}] } }, output: ['MODEL'] },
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
    SteppeLoadUpscaler: { input: { required: { model_name: [[SOLAR_BLOCKING_MODELS.steppe], {}], dtype: [['auto', 'bfloat16', 'float32'], {}], compile: ['BOOLEAN', {}] }, optional: { h3_tiling: [['auto', 'tiled', 'full'], {}] } }, output: ['STEPPE_UPSCALER'] },
    SteppeUpscaleLatent: { input: { required: { upscaler: ['STEPPE_UPSCALER', {}], latent: ['LATENT', {}], spatial: ['BOOLEAN', {}], temporal: ['BOOLEAN', {}], hff: ['FLOAT', {}], guidance: ['FLOAT', {}], steps: ['INT', {}], seed: ['INT', {}] } }, output: ['LATENT'] },
    VAEDecode: { input: { required: { samples: ['LATENT', {}], vae: ['VAE', {}] } }, output: ['IMAGE'] },
    CreateVideo: { input: { required: { images: ['IMAGE', {}], fps: ['FLOAT', {}] }, optional: { audio: ['AUDIO', {}], bit_depth: [['auto', 8, 10], {}], color_space: [['sRGB', 'HDR', 'HDR PQ'], {}], chroma_subsampling: [['auto', '444', '422', '420'], {}], codec: [['none', 'auto', 'h264'], {}] } }, output: ['VIDEO'] },
    SaveVideo: { input: { required: { video: ['VIDEO', {}], filename_prefix: ['STRING', {}], format: [['auto', 'mp4', 'mkv', 'webm', 'mov'], {}], 'format.codec': [['auto', 'h264', 'av1', 'prores'], {}] }, optional: { codec: [['auto', 'h264', 'av1', 'prores'], {}] } }, output: ['VIDEO'] },
  };
}

/**
 * Mock ComfyUI для solar-пути.
 * @param {object} options
 * @param {Buffer} options.outputBytes — байты «отрендеренного» видео для /view.
 * @param {string} options.inputRoot — общий input root ComfyUI (для проверки staged-файлов).
 */
export function startSolarMockComfy({ outputBytes, inputRoot }) {
  const state = { prompts: [], submits: 0, submitStaging: null };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const url = new URL(req.url, 'http://localhost');
    const json = (code, data) => { res.setHeader('content-type', 'application/json'); res.writeHead(code); res.end(JSON.stringify(data)); };
    if (req.method === 'GET' && url.pathname === '/object_info') return json(200, solarMockSchema());
    if (req.method === 'GET' && url.pathname === '/system_stats') return json(200, { system: { comfyui_version: 'solar-mock' }, devices: [] });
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

/** Слушаем на случайном loopback-порту; возвращаем baseUrl. */
export async function listenSolarMock(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}