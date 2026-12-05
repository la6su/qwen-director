import assert from 'node:assert/strict';
import http from 'node:http';
import { ComfyWorkbenchExecutor } from '@qwendirector/workflow-adapters/executors';

const graph = {
  ref: {class_type:'LoadImage', inputs:{}},
  vae: {class_type:'VAELoader', inputs:{}},
  encode: {class_type:'VAEEncode', inputs:{pixels:['ref',0], vae:['vae',0]}},
  sample: {class_type:'KSampler', inputs:{latent_image:['encode',0]}},
  decode: {class_type:'VAEDecode', inputs:{samples:['sample',0], vae:['vae',0]}},
  viewA: {class_type:'SaveImage', inputs:{images:['decode',0], filename_prefix:'front'}},
  viewB: {class_type:'SaveImage', inputs:{images:['decode',0], filename_prefix:'side'}},
};
const schema = {
  LoadImage: {output:['IMAGE'], input:{required:{}}},
  VAELoader: {output:['VAE'], input:{required:{}}},
  VAEEncode: {output:['LATENT'], input:{required:{pixels:['IMAGE'], vae:['VAE']}}},
  KSampler: {output:['LATENT'], input:{required:{latent_image:['LATENT']}}},
  VAEDecode: {output:['IMAGE'], input:{required:{samples:['LATENT'], vae:['VAE']}}},
  SaveImage: {output:[], input:{required:{images:['IMAGE'], filename_prefix:['STRING']}}},
};
const submissions = [];
let order = ['viewB','viewA'];
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const json = data => { res.setHeader('content-type','application/json'); res.end(JSON.stringify(data)); };
  if (url.pathname === '/object_info') return json(schema);
  if (url.pathname === '/prompt' && req.method === 'POST') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    submissions.push(JSON.parse(Buffer.concat(chunks).toString()).prompt);
    return json({prompt_id:'wb-e2e'});
  }
  if (url.pathname === '/history/wb-e2e') {
    const outputs = Object.fromEntries(order.map(id => [id, {images:[{
      filename:submissions[0][id].inputs.filename_prefix + '.png', subfolder:'', type:'output',
    }]}]));
    return json({'wb-e2e':{status:{status_str:'success',completed:true}, outputs}});
  }
  if (url.pathname === '/view') {
    res.setHeader('content-type','image/png');
    return res.end('fixture:' + url.searchParams.get('filename'));
  }
  res.writeHead(404); res.end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  const executor = new ComfyWorkbenchExecutor('http://127.0.0.1:' + server.address().port, graph, 'actor', {viewA:'master', viewB:'turnaround'});
  const ctx = {planHash:'plan', jobId:'job', attemptId:'attempt', plan:{}};
  await executor.prepare(ctx);
  const receipt = await executor.submit(ctx);
  assert.deepEqual(submissions,[graph]);
  assert.equal((await executor.poll(receipt)).state,'succeeded');
  // Exercise both the cached poll result and direct collect with the opposite history order.
  for (const read of [receipt, {externalRunId:receipt.externalRunId}]) {
    const result = await executor.collect(read);
    assert.deepEqual(Object.fromEntries(result.outputs.map(item => [item.slot, [
      item.outputNodeId, item.provenance.workbench, Buffer.from(item.contentBase64,'base64').toString(),
    ]])), {
      master:['viewA','actor','fixture:front.png'],
      turnaround:['viewB','actor','fixture:side.png'],
    });
    order = ['viewA','viewB'];
  }
  assert.equal(submissions.length,1);
  console.log('OK: one submitted graph, two saver IDs, both history orders preserve slot, bytes and provenance');
} finally { server.closeAllConnections(); server.close(); }
