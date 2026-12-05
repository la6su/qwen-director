import assert from 'node:assert/strict';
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
  assert.equal((await request('POST', `/v1/jobs/${second}/cancel`)).statusCode, 200);
  const cancelled = await heartbeat(secondAttempt, 1);
  assert.equal(cancelled.statusCode, 200);
  assert.equal(cancelled.json().state, 'cancelled');
  assert.equal((await request('POST', `/v1/attempts/${secondAttempt.attemptId}/commit`, {
    fencingToken:secondAttempt.fencingToken, manifest:{},
  })).statusCode, 409);
  assert.equal((await request('POST', `/v1/attempts/${firstAttempt.attemptId}/commit`, {
    fencingToken:firstAttempt.fencingToken, manifest:{},
  })).statusCode, 200);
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
  console.log('OK: concurrent memory claims, heartbeat, cancellation and terminal jobs');
} finally {
  await app.close();
}
