import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

export const schema = {
  LoadImage: { input:{ required:{ image:['STRING',{}] } }, output:['IMAGE'] },
  TextEncodeQwenImage21: { input:{ required:{ clip:['CLIP',{}], prompt:['STRING',{}], negative_prompt:['STRING',{}], resolution:['INT',{}], images:['COMFY_AUTOGROW_V3',{ template:{ input:{ required:{ image:['IMAGE',{}] } }, names:['image_1','image_2'], min:0 } }] }, optional:{ vae:['VAE',{}] } }, output:['CONDITIONING','CONDITIONING','LATENT'] },
  CLIPLoader: { input:{ required:{ clip_name:['STRING',{}], type:['STRING',{}] }, optional:{ device:['STRING',{}] } }, output:['CLIP'] },
  VAELoader: { input:{ required:{ vae_name:['STRING',{}] } }, output:['VAE'] },
  VAEEncode: { input:{ required:{ pixels:['IMAGE',{}], vae:['VAE',{}] } }, output:['LATENT'] },
  UNETLoader: { input:{ required:{ unet_name:['STRING',{}], weight_dtype:['STRING',{}] } }, output:['MODEL'] },
  KSampler: { input:{ required:{ model:['MODEL',{}], seed:['INT',{}], steps:['INT',{}], cfg:['FLOAT',{}], sampler_name:['STRING',{}], scheduler:['STRING',{}], positive:['CONDITIONING',{}], negative:['CONDITIONING',{}], latent_image:['LATENT',{}], denoise:['FLOAT',{}] } }, output:['LATENT'] },
  VAEDecode: { input:{ required:{ samples:['LATENT',{}], vae:['VAE',{}] } }, output:['IMAGE'] },
  SaveImage: { input:{ required:{ images:['IMAGE',{}], filename_prefix:['STRING',{}] } }, output:[] },
  SaveImageAdvanced: { input:{ required:{ images:['IMAGE',{}], filename_prefix:['STRING',{}], format:['COMFY_DYNAMICCOMBO_V3',{ options:[{ key:'png', inputs:{ required:{ bit_depth:['COMBO',{ options:['8-bit','16-bit'] }], input_color_space:['COMBO',{ options:['sRGB'] }] } } }] }] } }, output:['IMAGE'] },
};

// Each filename has its own bytes, including when a saver returns multiple takes.
export async function startImageBackend({ files, outputNodeId = '9', holdHistory = false, onSubmit }) {
  const mock = { uploads: [], submissions: [], outputRequests: 0, get submittedAttemptId() { return this.submissions[0]?.prompt_id; } };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (url.pathname === '/object_info') return json(200, schema);
    if (url.pathname === '/upload/image' && req.method === 'POST') {
      const form = await new Request(url, { method: 'POST', headers: req.headers, body: req, duplex: 'half' }).formData();
      const image = form.get('image');
      const filename = image.name;
      const subfolder = form.get('subfolder') ?? '';
      mock.uploads.push({ filename, subfolder, body: Buffer.from(await image.arrayBuffer()) });
      return json(200, { name: filename, subfolder, type: 'input' });
    }
    if (url.pathname === '/prompt' && req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const submission = JSON.parse(Buffer.concat(chunks).toString());
      if (onSubmit) await onSubmit(submission);
      mock.submissions.push(submission);
      return json(200, { prompt_id: 'mock-qwen-edit-run' });
    }
    if (url.pathname === '/history/mock-qwen-edit-run') {
      if (holdHistory) {
        mock.heldHistoryResponse = res;
        return;
      }
      const images = Object.keys(files).map(filename => ({ filename, subfolder: '', type: 'output' }));
      return json(200, { 'mock-qwen-edit-run': { status: { status_str: 'success', completed: true }, outputs: { [outputNodeId]: { images } } } });
    }
    const filename = url.searchParams.get('filename');
    if (url.pathname === '/view' && Object.hasOwn(files, filename)) {
      mock.outputRequests++;
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(files[filename]);
    }
    if (url.pathname === '/interrupt') return json(200, {});
    return json(404, { error: 'not found' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return Object.assign(mock, {
    url: 'http://127.0.0.1:' + server.address().port,
    async close() {
      mock.heldHistoryResponse?.destroy();
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    },
  });
}

export function startImageWorker(env, onLog) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'apps/worker/src/main.ts'], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', onLog);
  child.stderr.on('data', onLog);
  return child;
}

export async function stopWorker(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGINT');
  const forceStop = setTimeout(() => child.kill('SIGKILL'), 2000);
  try { await exited; } finally { clearTimeout(forceStop); }
}
