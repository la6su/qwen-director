import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
process.env.QWEN_STORAGE = 'memory';
process.env.QWEN_API_AUTOSTART = 'false';
const { app } = await import('../apps/api/src/index.ts');

const request = (method, url, payload) => app.inject({ method, url, payload });
async function createJob(key) {
  const created = await request('POST', '/v1/jobs', {
    shotId: key, planHash: 'plan', idempotencyKey: key, requestHash: key,
  });
  assert.equal(created.statusCode, 201);
  const id = created.json().jobId;
  assert.equal((await request('POST', `/v1/jobs/${id}/approve`, {planHash:'plan', actor:'test'})).statusCode, 200);
  return id;
}
try {
  const first = await createJob('first');
  const second = await createJob('second');
  const [a, b] = await Promise.all([
    request('POST', '/v1/worker/claim', {nodeId:'worker-a'}),
    request('POST', '/v1/worker/claim', {nodeId:'worker-b'}),
  ]);
  assert.deepEqual([a.statusCode, b.statusCode], [200, 200]);
  assert.deepEqual(new Set([a.json().jobId, b.json().jobId]), new Set([first, second]));
  assert.equal((await request('POST', '/v1/worker/claim', {})).statusCode, 204);
  const byJob = new Map([a, b].map(response => [response.json().jobId, response.json()]));
  const firstAttempt = byJob.get(first);
  const secondAttempt = byJob.get(second);
  const heartbeat = (attempt, sequence, fencingToken = attempt.fencingToken) => request(
    'POST', `/v1/attempts/${attempt.attemptId}/heartbeat`, {fencingToken, sequence},
  );
  assert.equal((await heartbeat(firstAttempt, 1, firstAttempt.fencingToken + 1)).statusCode, 409);
  for (const sequence of [undefined, 'bad', 1.5, 0, -1, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await heartbeat(firstAttempt, sequence)).statusCode, 409);
  }
  const running = await heartbeat(firstAttempt, 1);
  assert.equal(running.statusCode, 200);
  assert.equal(running.json().state, 'running');
  assert.equal((await heartbeat(firstAttempt, 1)).statusCode, 409);
  const bytes = Buffer.from('synthetic memory output');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const uploadPayload = {fencingToken:firstAttempt.fencingToken,logicalName:'output.txt',mimeType:'text/plain',sha256,contentBase64:bytes.toString('base64')};
  const upload = (body) => request('POST', `/v1/attempts/${firstAttempt.attemptId}/assets`, body);
  assert.equal((await upload({...uploadPayload, fencingToken:firstAttempt.fencingToken + 1})).statusCode,409);
  assert.equal((await upload({...uploadPayload, sha256:'0'.repeat(64)})).statusCode,400);
  const stored = await upload(uploadPayload);
  assert.equal(stored.statusCode,201,stored.body);
  const assetId = stored.json().assetVersionId;
  assert.equal((await upload(uploadPayload)).json().assetVersionId,assetId);
  assert.equal((await upload({...uploadPayload, logicalName:'other.txt'})).statusCode,409);
  assert.equal((await upload({...uploadPayload, mimeType:'application/octet-stream'})).statusCode,409);
  const otherBytes = Buffer.from('different output');
  assert.equal((await upload({...uploadPayload, sha256:createHash('sha256').update(otherBytes).digest('hex'), contentBase64:otherBytes.toString('base64')})).statusCode,409);

  assert.equal((await request('POST', `/v1/jobs/${second}/cancel`)).statusCode, 200);
  const cancelled = await heartbeat(secondAttempt, 1);
  assert.equal(cancelled.statusCode, 200);
  assert.equal(cancelled.json().state, 'cancelled');
  assert.equal((await request('POST', `/v1/attempts/${secondAttempt.attemptId}/commit`, {
    fencingToken:secondAttempt.fencingToken, manifest:{},
  })).statusCode, 409);
  const legacyManifest = {outputs:[{logicalName:'output.txt',sha256,mimeType:'text/plain'}]};
  assert.equal((await request('POST', `/v1/attempts/${firstAttempt.attemptId}/commit`, {
    fencingToken:firstAttempt.fencingToken, manifest:legacyManifest,
  })).statusCode, 200);
  const enriched = (await request('GET', `/v1/attempts/${firstAttempt.attemptId}/manifest`)).json().manifest;
  assert.deepEqual(enriched,{outputs:[{...legacyManifest.outputs[0],assetVersionId:assetId}]});
  const result = await request('GET', `/v1/jobs/${first}/result`);
  assert.equal(result.json().assets[0].selectable,true);
  const downloaded = await request('GET', `/v1/assets/${assetId}`);
  assert.equal(downloaded.statusCode,200);
  assert.deepEqual(Buffer.from(downloaded.rawPayload),bytes);
  assert.equal((await heartbeat(firstAttempt, 2)).statusCode, 409);
  assert.equal((await request('POST', `/v1/attempts/${firstAttempt.attemptId}/unknown`, {
    fencingToken:firstAttempt.fencingToken,
  })).statusCode, 409);
  assert.equal((await request('POST', `/v1/attempts/${secondAttempt.attemptId}/unknown`, {
    fencingToken:secondAttempt.fencingToken,
  })).statusCode, 409);
  assert.equal((await request('POST', `/v1/jobs/${first}/cancel`)).statusCode, 409);
  assert.equal((await request('POST', `/v1/jobs/${first}/approve`, {planHash:'plan', actor:'test'})).statusCode, 409);
  assert.equal((await request('POST', '/v1/worker/claim', {})).statusCode, 204);

  const legacy = await createJob('legacy');
  const legacyClaim = await request('POST', '/v1/worker/claim', {nodeId:'legacy-worker'});
  assert.equal(legacyClaim.statusCode,200);
  const legacyAttempt = legacyClaim.json();
  const legacyUpload = await request('POST', `/v1/attempts/${legacyAttempt.attemptId}/assets`, {
    ...uploadPayload,fencingToken:legacyAttempt.fencingToken,
  });
  assert.equal(legacyUpload.statusCode,201,legacyUpload.body);
  assert.equal((await request('POST', `/v1/attempts/${legacyAttempt.attemptId}/commit`, {
    fencingToken:legacyAttempt.fencingToken,manifest:{},
  })).statusCode,200);
  const legacyResult = await request('GET', `/v1/jobs/${legacy}/result`);
  assert.equal(legacyResult.json().assets[0].selectable,true);
  assert.equal((await request('POST', `/v1/jobs/${legacy}/select-output`, {
    assetVersionId:legacyUpload.json().assetVersionId,actor:'test',
  })).statusCode,200);

  const lowPlan = {prompt:'explicit low-level prompt'};
  const lowBody = {shotId:'low-level',planHash:'low-plan',idempotencyKey:'low-key',requestHash:'low-hash',adapterId:'llama.cpp',plan:lowPlan};
  const low = await request('POST','/v1/jobs',lowBody);
  assert.equal(low.statusCode,201,low.body);
  assert.equal((await request('POST','/v1/jobs',{...lowBody,planHash:'different'})).statusCode,409);
  lowPlan.prompt = 'changed after submission';
  const lowId = low.json().jobId;
  assert.equal((await request('POST',`/v1/jobs/${lowId}/approve`,{planHash:'low-plan',actor:'test'})).statusCode,200);
  const lowClaim = await request('POST','/v1/worker/claim',{nodeId:'low-worker'});
  assert.equal(lowClaim.statusCode,200,lowClaim.body);
  assert.equal(lowClaim.json().adapterId,'llama.cpp');
  assert.equal(lowClaim.json().plan.prompt,'explicit low-level prompt');
  console.log('OK: concurrent memory claims, heartbeat, cancellation and terminal jobs');
} finally {
  await app.close();
}
