import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, access, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execute } from '../apps/worker/src/executor.ts';
import { ComfyPromptExecutor } from '../packages/workflow-adapters/src/executors.ts';

const originalFetch = globalThis.fetch;
const backendRunId = 'backend-issued-run-id';
const context = { jobId:'job-1', attemptId:'attempt-1', fencingToken:1, planHash:'plan' };
const workflow = { '1':{ class_type:'SaveImage', inputs:{} } };

try {
  // Mode 1: sustained outage — history unreachable for the whole deadline.
  // The backend already accepted the submit under its own run ID, so the
  // outcome is uncertain and must be recorded with that ID, not as a plain timeout.
  let calls = [];
  globalThis.fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    const payload = init?.body ? JSON.parse(init.body) : {};
    calls.push({ pathname, payload });
    if (pathname === '/prompt') return Response.json({ prompt_id: backendRunId });
    if (pathname.startsWith('/history/')) throw new TypeError('simulated dropped history connection');
    if (pathname === '/system_stats') return Response.json({});
    return Response.json({}, { status: 404 });
  };
  const adapter = new ComfyPromptExecutor('http://comfy.invalid', workflow, 200, 5);
  adapter.prepare = async () => {};
  let unknownPayload;
  await assert.rejects(() => execute(context, adapter, {
    async heartbeat() {},
    async commit() { throw new Error('must not commit on uncertain outcome'); },
    async fail() { throw new Error('must not record plain failure on uncertain outcome'); },
    async unknown(_ctx, _error, receipt) { unknownPayload = receipt; },
  }), /COMFY_TIMEOUT/);
  assert.equal(calls.filter((c) => c.pathname === '/prompt').length, 1, 'outage must submit exactly once');
  assert.ok(unknownPayload, 'deadline with unreachable history must route to the unknown hook');
  assert.equal(unknownPayload.externalRunId, backendRunId, 'unknown record must carry the backend-issued run ID');

  // Mode 2: single dropped connection then recovery — the run completes and commits once.
  calls = [];
  let reads = 0;
  globalThis.fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    const payload = init?.body ? JSON.parse(init.body) : {};
    calls.push({ pathname, payload });
    if (pathname === '/prompt') return Response.json({ prompt_id: backendRunId });
    if (pathname.startsWith('/history/')) {
      reads++;
      if (reads === 1) throw new TypeError('simulated dropped history connection');
      return Response.json({ [backendRunId]:{ status:{ status_str:'success', completed:true }, outputs:{} } });
    }
    if (pathname === '/system_stats') return Response.json({});
    return Response.json({}, { status: 404 });
  };
  const adapter2 = new ComfyPromptExecutor('http://comfy.invalid', workflow, 5_000, 5);
  adapter2.prepare = async () => {};
  let committed = false;
  await execute(context, adapter2, {
    async heartbeat() {},
    async commit() { committed = true; },
    async fail() { throw new Error('recovered run must not be recorded as failure'); },
    async unknown() { throw new Error('recovered run must not be recorded as unknown'); },
  });
  assert.equal(calls.filter((c) => c.pathname === '/prompt').length, 1, 'recovery must not resubmit the graph');
  assert.ok(committed, 'one dropped connection followed by success must commit exactly once');

  // Mode 3: unreadable response body — incomplete JSON says nothing about the outcome.
  calls = [];
  globalThis.fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    const payload = init?.body ? JSON.parse(init.body) : {};
    calls.push({ pathname, payload });
    if (pathname === '/prompt') return Response.json({ prompt_id: backendRunId });
    if (pathname.startsWith('/history/')) return new Response('{"incomplete":');
    if (pathname === '/system_stats') return Response.json({});
    return Response.json({}, { status: 404 });
  };
  const adapter3 = new ComfyPromptExecutor('http://comfy.invalid', workflow, 200, 5);
  adapter3.prepare = async () => {};
  let unknownPayload3;
  await assert.rejects(() => execute(context, adapter3, {
    async heartbeat() {},
    async commit() { throw new Error('must not commit on unreadable body'); },
    async fail() { throw new Error('must not record plain failure on unreadable body'); },
    async unknown(_ctx, _error, receipt) { unknownPayload3 = receipt; },
  }), /COMFY_TIMEOUT/);
  assert.equal(calls.filter((c) => c.pathname === '/prompt').length, 1, 'unreadable body must submit exactly once');
  assert.ok(unknownPayload3, 'unreadable history body must route to the unknown hook');
  assert.equal(unknownPayload3.externalRunId, backendRunId, 'unknown record must carry the backend-issued run ID');

  // Mode 4: confirmed execution error — a definitive failure takes the ordinary fail path.
  calls = [];
  globalThis.fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    const payload = init?.body ? JSON.parse(init.body) : {};
    calls.push({ pathname, payload });
    if (pathname === '/prompt') return Response.json({ prompt_id: backendRunId });
    if (pathname.startsWith('/history/')) return Response.json({ [backendRunId]:{ status:{ status_str:'error', messages:[['execution_error',{ exception_message:'confirmed_backend_failure' }]] } } });
    if (pathname === '/system_stats') return Response.json({});
    return Response.json({}, { status: 404 });
  };
  const adapter4 = new ComfyPromptExecutor('http://comfy.invalid', workflow, 5_000, 5);
  adapter4.prepare = async () => {};
  let failedPayload;
  await assert.rejects(() => execute(context, adapter4, {
    async heartbeat() {},
    async commit() { throw new Error('confirmed failure must not commit'); },
    async fail(_ctx, error) { failedPayload = String(error); },
    async unknown() { throw new Error('confirmed failure must not route to the unknown hook'); },
  }), /confirmed_backend_failure/);
  assert.equal(calls.filter((c) => c.pathname === '/prompt').length, 1, 'confirmed failure must submit exactly once');
  assert.ok(failedPayload && failedPayload.includes('confirmed_backend_failure'), 'confirmed failure must reach the fail hook with its message');

  // Mode 5: staged inputs are retained while the outcome is uncertain.
  const root = await mkdtemp(join(tmpdir(), 'qwendirector-run-id-'));
  try {
    const folder = join(root, 'qwendirector_refs', 'attempt-1');
    await mkdir(folder, { recursive: true });
    const file = join(folder, 'input.png');
    await writeFile(file, 'staged input');
    calls = [];
    globalThis.fetch = async (input, init) => {
      const { pathname } = new URL(String(input));
      const payload = init?.body ? JSON.parse(init.body) : {};
      calls.push({ pathname, payload });
      if (pathname === '/prompt') return Response.json({ prompt_id: backendRunId });
      if (pathname.startsWith('/history/')) throw new TypeError('simulated dropped history connection');
      if (pathname === '/system_stats') return Response.json({});
      return Response.json({}, { status: 404 });
    };
    const adapter5 = new ComfyPromptExecutor('http://comfy.invalid', workflow, 200, 5);
    adapter5.prepare = async () => {};
    await assert.rejects(() => execute(context, adapter5, {
      async heartbeat() {},
      async commit() { throw new Error('must not commit on uncertain outcome'); },
      async fail() { throw new Error('must not record plain failure on uncertain outcome'); },
      async unknown() {},
    }), /COMFY_TIMEOUT/);
    const retained = await access(file).then(() => true, () => false);
    assert.ok(retained, 'staged inputs must survive an uncertain outcome for reconciliation');
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  // Mode 6: successful poll with missing outputs property normalizes to empty map.
  // The terminal history entry has completed=true but no outputs field.
  // collect() must reuse the normalized empty map without re-reading /history.
  calls = [];
  let historyReadCount = 0;
  globalThis.fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    const payload = init?.body ? JSON.parse(init.body) : {};
    calls.push({ pathname, payload });
    if (pathname === '/prompt') return Response.json({ prompt_id: backendRunId });
    if (pathname.startsWith('/history/')) {
      historyReadCount++;
      // First read: running. Second read: completed with no outputs property.
      if (historyReadCount === 1) {
        return Response.json({ [backendRunId]: { status: { completed: false, status_str: 'running' } } });
      }
      // Terminal success but missing outputs — this is the boundary case.
      return Response.json({ [backendRunId]: { status: { completed: true, status_str: 'success' } } });
    }
    if (pathname === '/system_stats') return Response.json({});
    return Response.json({}, { status: 404 });
  };
  const adapter6 = new ComfyPromptExecutor('http://comfy.invalid', workflow, 5_000, 5);
  adapter6.prepare = async () => {};
  let committedManifest;
  await execute(context, adapter6, {
    async heartbeat() {},
    async commit(_ctx, output) { committedManifest = output; },
    async fail() { throw new Error('must not fail on successful completion'); },
    async unknown() { throw new Error('must not route to unknown on successful completion'); },
  });
  // Verify collect did not re-read /history (only the two poll reads).
  assert.equal(historyReadCount, 2, 'collect must reuse terminal outputs without re-reading /history');
  assert.ok(committedManifest, 'successful completion must commit a manifest');
  assert.equal(committedManifest.externalRunId, backendRunId, 'manifest must carry the backend run ID');
  assert.deepEqual(committedManifest.outputs, [], 'missing outputs must normalize to an empty array');

  console.log('OK: ComfyUI run ID survives dropped history connections and unreadable bodies');
} finally {
  globalThis.fetch = originalFetch;
}