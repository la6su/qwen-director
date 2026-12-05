import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

process.env.QWEN_STORAGE = 'memory';
process.env.QWEN_API_AUTOSTART = 'false';
process.env.QWEN_API_TOKEN = 'synthetic-memory-test-token';
const { app } = await import('../apps/api/src/index.ts');

const requests = [];
let heldResponse;
let dropCommit = false;
let droppedCommits = 0;
let manifestProofReads = 0;
let proofDelivered = false;
let claimsAfterProof = 0;
let failureReportsAfterProof = 0;
const model = http.createServer(async (req, res) => {
  if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
    res.writeHead(404).end();
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  requests.push(body);
  const prompt = body.messages[0].content;
  if (prompt.includes('SCENARIO_CANCEL')) {
    heldResponse = res;
    return;
  }
  if (prompt.includes('SCENARIO_FAILURE')) {
    res.writeHead(503, {'content-type':'application/json'}).end('{}');
    return;
  }
  res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({
    choices:[{message:{content:'synthetic completion'}}],
  }));
});
await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
const api = await app.listen({host:'127.0.0.1',port:0});
const proxy = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const headers = {};
    if (req.headers.authorization) headers.authorization = req.headers.authorization;
    if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
    const isManifestProof = droppedCommits > 0 && req.method === 'GET' && req.url.endsWith('/manifest');
    if (isManifestProof) manifestProofReads++;
    if (proofDelivered && req.method === 'POST' && req.url === '/v1/worker/claim') claimsAfterProof++;
    if (proofDelivered && req.method === 'POST' && /\/attempts\/[^/]+\/(unknown|cancel)$/.test(req.url)) failureReportsAfterProof++;
    const upstream = await fetch(api + req.url, {
      method:req.method, headers, ...(req.method === 'POST' ? {body:Buffer.concat(chunks)} : {}),
    });
    const data = Buffer.from(await upstream.arrayBuffer());
    if (dropCommit && req.method === 'POST' && req.url.endsWith('/commit') && upstream.ok) {
      dropCommit = false;
      droppedCommits++;
      res.destroy();
      return;
    }
    res.writeHead(upstream.status, {'content-type':upstream.headers.get('content-type') ?? 'application/json'}).end(data);
    if (isManifestProof && upstream.ok) proofDelivered = true;
  } catch {
    res.writeHead(502).end();
  }
});
await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
const workerUrl = `http://127.0.0.1:${proxy.address().port}`;
const modelUrl = `http://127.0.0.1:${model.address().port}`;
const worker = spawn(process.execPath, ['--import','tsx','apps/worker/src/main.ts'], {
  cwd:process.cwd(),
  env:{
    PATH:process.env.PATH,
    QWEN_API_BASE_URL:workerUrl,
    QWEN_API_TOKEN:process.env.QWEN_API_TOKEN,
    QWEN_NODE_ID:'memory-worker-test',
    QWEN_INSTANCE_ID:'memory-worker-instance',
    QWEN_WORKER_POLL_MS:'30',
    QWEN_LLAMA_URL:modelUrl,
    COMFYUI_URL:modelUrl,
  },
  stdio:['ignore','pipe','pipe'],
});
let workerLog = '';
for (const stream of [worker.stdout, worker.stderr]) stream.on('data', chunk => { workerLog = (workerLog + chunk).slice(-6000); });
const headers = {'content-type':'application/json', authorization:`Bearer ${process.env.QWEN_API_TOKEN}`};
async function json(path, method = 'GET', body) {
  const response = await fetch(api + path, { method, headers, ...(body === undefined ? {} : {body:JSON.stringify(body)}) });
  const result = await response.json();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(result)}`);
  return result;
}
async function waitFor(predicate, message) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    assert.equal(worker.exitCode, null, workerLog);
    await delay(30);
  }
  throw new Error(`${message}\nworker: ${workerLog}`);
}
async function createJob(prompt) {
  const created = await json('/v1/director/jobs', 'POST', {
    project:'synthetic', scene:'scene', shot:'shot', prompt, action:'Preserve the intended action.',
    adapterId:'llama.cpp', idempotencyKey:randomUUID(),
  });
  assert.match(created.planHash, /^[a-f0-9]{64}$/);
  await json(`/v1/jobs/${created.jobId}/approve`, 'POST', {planHash:created.planHash, actor:'smoke'});
  return created.jobId;
}
async function waitState(id, state) {
  return waitFor(async () => {
    const job = await json(`/v1/jobs/${id}`);
    return job.state === state ? job : null;
  }, `job ${id} did not reach ${state}`);
}

try {
  const success = await createJob('SCENARIO_SUCCESS');
  await waitState(success, 'succeeded');
  const result = await json(`/v1/jobs/${success}/result`);
  assert.equal(result.attempt_state, 'succeeded');
  assert.equal(result.assets.length, 1);
  assert.equal(result.assets[0].logicalName, 'completion.txt');
  assert.equal(result.manifest.outputs[0].assetVersionId, result.assets[0].id);
  assert.ok(result.assets[0].selectable);
  const downloaded = await fetch(api + `/v1/assets/${result.assets[0].id}`, {headers});
  assert.equal(downloaded.status, 200);
  const content = Buffer.from(await downloaded.arrayBuffer());
  assert.equal(content.toString(), 'synthetic completion');
  assert.equal(createHash('sha256').update(content).digest('hex'), result.assets[0].sha256);
  const successPrompt = requests.find(request => request.messages[0].content.includes('SCENARIO_SUCCESS')).messages[0].content;
  assert.ok(successPrompt.includes('Preserve the intended action.'));
  const manifest = await json(`/v1/attempts/${result.attempt_id}/manifest`);
  assert.deepEqual(manifest.manifest, result.manifest);
  await json(`/v1/jobs/${success}/select-output`, 'POST', {assetVersionId:result.assets[0].id, actor:'smoke'});

  const sound = await json('/v1/director/jobs', 'POST', {
    project:'synthetic', scene:'scene', shot:'sound-only', sound:'SCENARIO_SOUND distant wind',
    adapterId:'llama.cpp', idempotencyKey:randomUUID(),
  });
  await json(`/v1/jobs/${sound.jobId}/approve`, 'POST', {planHash:sound.planHash, actor:'smoke'});
  await waitState(sound.jobId, 'succeeded');
  assert.ok(requests.some(request => request.messages[0].content.includes('SCENARIO_SOUND distant wind')));
  const invalidEvent = await fetch(api + '/v1/director/jobs', {
    method:'POST', headers, body:JSON.stringify({
      project:'synthetic',scene:'scene',shot:'invalid',prompt:'hello',eventPlan:{schemaVersion:'bad'},
    }),
  });
  assert.equal(invalidEvent.status,400);
  assert.equal((await invalidEvent.json()).code,'H3_EVENT_PLAN_VERSION_INVALID');
  const invalidSoundEvent = await fetch(api + '/v1/director/jobs', {
    method:'POST', headers, body:JSON.stringify({
      project:'synthetic',scene:'scene',shot:'invalid-sound',sound:'wind',eventPlan:{schemaVersion:'bad'},
    }),
  });
  assert.equal(invalidSoundEvent.status,400);
  assert.equal((await invalidSoundEvent.json()).code,'H3_EVENT_PLAN_VERSION_INVALID');

  const soundEvent = await json('/v1/director/jobs', 'POST', {
    project:'synthetic', scene:'scene', shot:'sound-events', sound:'SCENARIO_SOUND_EVENTS wind',
    adapterId:'llama.cpp', idempotencyKey:randomUUID(),
    eventPlan:{schemaVersion:'qwendirector-h3-event-plan/v1',frameRate:24,frameCount:124,
      events:[{id:'one',startFrame:0,endFrame:124,action:'A bell rings.',endState:'The bell is still.'}]},
  });
  await json(`/v1/jobs/${soundEvent.jobId}/approve`, 'POST', {planHash:soundEvent.planHash,actor:'smoke'});
  await waitState(soundEvent.jobId, 'succeeded');
  assert.ok(requests.some(request => request.messages[0].content.includes('SCENARIO_SOUND_EVENTS wind') &&
    request.messages[0].content.includes('A bell rings.')));



  const failure = await createJob('SCENARIO_FAILURE');
  await waitState(failure, 'failed');
  const failedResult = await json(`/v1/jobs/${failure}/result`);
  assert.equal(failedResult.attempt_state, 'failed');
  assert.match(failedResult.error_detail, /LLAMA_SUBMIT_503/);
  assert.equal(failedResult.assets.length, 0);

  const cancelled = await createJob('SCENARIO_CANCEL');
  await waitFor(() => heldResponse, 'model request was not held');
  await json(`/v1/jobs/${cancelled}/cancel`, 'POST', {});
  heldResponse.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({choices:[{message:{content:'not accepted'}}]}));
  heldResponse = undefined;
  const cancelledResult = await waitFor(async () => {
    const attempt = await json(`/v1/jobs/${cancelled}/result`);
    return attempt.attempt_state === 'cancelled' ? attempt : null;
  }, 'cancelled attempt did not finish');
  assert.equal(cancelledResult.manifest, null);
  assert.equal(cancelledResult.assets.length, 0);

  dropCommit = true;
  const lostAck = await createJob('SCENARIO_LOST_ACK');
  await waitState(lostAck, 'succeeded');
  await waitFor(() => droppedCommits === 1, 'commit response was not dropped');
  await waitFor(() => manifestProofReads === 1, 'worker did not verify the committed manifest');
  const proved = await json(`/v1/jobs/${lostAck}/result`);
  assert.equal(proved.assets.length, 1);
  const provedManifest = await json(`/v1/attempts/${proved.attempt_id}/manifest`);
  assert.deepEqual(provedManifest.manifest, proved.manifest);
  await waitFor(() => claimsAfterProof > 0, 'worker did not continue polling after manifest proof');
  assert.equal(failureReportsAfterProof,0);
  assert.equal(requests.filter(request => request.messages[0].content.includes('SCENARIO_LOST_ACK')).length, 1);

  const low = await json('/v1/jobs', 'POST', {
    shotId:'low-level-shot', planHash:'low-level-plan-hash', idempotencyKey:randomUUID(),
    requestHash:randomUUID(), adapterId:'llama.cpp', plan:{prompt:'SCENARIO_LOW_LEVEL'},
  });
  await json(`/v1/jobs/${low.jobId}/approve`, 'POST', {planHash:'low-level-plan-hash',actor:'smoke'});
  await waitState(low.jobId, 'succeeded');
  const lowResult = await json(`/v1/jobs/${low.jobId}/result`);
  assert.equal(lowResult.assets.length,1);
  assert.ok(requests.some(request => request.messages[0].content === 'SCENARIO_LOW_LEVEL'));
  console.log('OK: real memory worker success, failure, cancellation and lost commit ACK');
} finally {
  heldResponse?.destroy();
  const exited = worker.exitCode === null && worker.signalCode === null ? once(worker, 'exit') : null;
  if (exited) {
    worker.kill('SIGINT');
    const force = setTimeout(() => worker.kill('SIGKILL'), 3000);
    try { await exited; } finally { clearTimeout(force); }
  }
  await app.close();
  await Promise.all([
    new Promise(resolve => {proxy.close(resolve); proxy.closeAllConnections();}),
    new Promise(resolve => {model.close(resolve); model.closeAllConnections();}),
  ]);
}
