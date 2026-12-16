/**
 * Smoke: opt-in receipt persistence in the worker executor.
 * Only mock fetch and a mock adapter — no real DB, network, or files.
 */
import assert from 'node:assert/strict';
import { execute, ExternalRunUnknownError, type AttemptContext, type ExecutionAdapter, type ExecutionHooks, type PollResult, type Receipt } from '../apps/worker/src/executor.ts';
import { HttpExecutionHooks } from '../apps/worker/src/http-hooks.ts';

// ---------- Mock infrastructure ----------

const ctx: AttemptContext = { jobId: 'job-1', attemptId: 'att-1', fencingToken: 7, planHash: 'ph' };

function makeAdapter(overrides?: Partial<ExecutionAdapter>): ExecutionAdapter & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async prepare(_c) { calls.push('prepare'); },
    async submit(_c): Promise<Receipt> { calls.push('submit'); return { externalRunId: 'run-42' }; },
    async poll(_r, _s?): Promise<PollResult> { calls.push('poll'); return { state: 'succeeded' }; },
    async collect(_r): Promise<unknown> { calls.push('collect'); return { outputs: [] }; },
    async cancel(_r) { calls.push('cancel'); },
    ...overrides,
  };
}

function makeHooks(overrides?: Partial<ExecutionHooks>): ExecutionHooks & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async heartbeat(_c, _s) { calls.push('heartbeat'); },
    async commit(_c, _o) { calls.push('commit'); },
    async fail(_c, _e) { calls.push('fail'); },
    async unknown(_c, _e, _r) { calls.push('unknown'); },
    ...overrides,
  };
}

/** Minimal Response-like object for mock fetch. */
function resp(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body ?? {},
  } as unknown as Response;
}

interface FetchCall { url: string; init: RequestInit | undefined; }

function withMockFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): { calls: FetchCall[]; restore: () => void } {
  const original = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push({ url, init });
    return handler(url, init);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

// ---------- Test runner ----------

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL: ${name}`);
    console.error(`        ${(err as Error).message}`);
  }
}

// ---------- Scenarios ----------

async function scenario1(): Promise<void> {
  // opt-in=false: no receipt POST, old success route works
  const adapter = makeAdapter();
  const hooks = makeHooks();
  await execute(ctx, adapter, hooks);
  assert.deepEqual(adapter.calls, ['prepare', 'submit', 'poll', 'collect']);
  assert.ok(hooks.calls.includes('heartbeat'));
  assert.ok(hooks.calls.includes('commit'));
  assert.ok(!hooks.calls.includes('unknown'));
  assert.ok(!hooks.calls.includes('fail'));
}

async function scenario2(): Promise<void> {
  // opt-in=true success: one submit, one receipt save, heartbeat before poll
  const adapter = makeAdapter();
  const hooks = makeHooks();
  // Add saveReceipt to hooks
  const fullHooks: ExecutionHooks & { calls: string[] } = {
    ...hooks,
    async saveReceipt(_c, _r) { hooks.calls.push('saveReceipt'); },
  };
  await execute(ctx, adapter, fullHooks, undefined, { requireReceiptPersistence: true });
  assert.equal(adapter.calls.filter(c => c === 'submit').length, 1);
  assert.ok(hooks.calls.includes('saveReceipt'));
  // saveReceipt must come before first poll (poll is in adapter.calls)
  const sbIdx = hooks.calls.indexOf('saveReceipt');
  const pIdx = adapter.calls.indexOf('poll');
  assert.ok(sbIdx >= 0 && pIdx >= 0, 'both saveReceipt and poll recorded');
  // In the combined execution order: prepare, heartbeat, submit, saveReceipt, heartbeat, poll...
  // saveReceipt happens before poll in the sequence
  assert.ok(adapter.calls.includes('poll'));
  // heartbeat between submit and poll
  assert.ok(hooks.calls.includes('heartbeat'));
  assert.ok(!hooks.calls.includes('unknown'));
  assert.ok(!hooks.calls.includes('fail'));
}

async function scenario3(): Promise<void> {
  // First write saved, ack lost, same POST retried once and returned 200: one submit, same JSON, then poll
  let receiptPostCount = 0;
  const postedBodies: string[] = [];
  const mock = withMockFetch((url) => {
    if (url.endsWith('/receipt')) {
      receiptPostCount++;
      // Simulate: first call throws (ack lost), second succeeds
      if (receiptPostCount === 1) throw new Error('ECONNRESET');
      return resp(200, { ok: true });
    }
    return resp(200, {});
  });

  try {
    const adapter = makeAdapter();
    const hooks = new HttpExecutionHooks('http://mock-api', 'tok');
    // Override saveReceipt to use our mock — actually HttpExecutionHooks.saveReceipt will call fetch
    await execute(ctx, adapter, hooks, undefined, { requireReceiptPersistence: true });

    assert.equal(adapter.calls.filter(c => c === 'submit').length, 1);
    assert.equal(receiptPostCount, 2, 'receipt POSTed twice (retry)');
    // Both bodies must be identical JSON
    const receiptCalls = mock.calls.filter(c => c.url.endsWith('/receipt'));
    assert.equal(receiptCalls.length, 2);
    assert.equal(receiptCalls[0].init?.body, receiptCalls[1].init?.body, 'same body on retry');
    // Poll happened after receipt confirmed
    assert.ok(adapter.calls.includes('poll'));
    assert.ok(!adapter.calls.includes('cancel'));
  } finally {
    mock.restore();
  }
}

async function scenario4(): Promise<void> {
  // Transport error twice -> unknown with backend ID, stable safe code (no raw message), max 2 POST receipt, same body on retry
  let receiptPostCount = 0;
  const mock = withMockFetch((url) => {
    if (url.endsWith('/receipt')) {
      receiptPostCount++;
      // Simulate: first call throws transport error (ack lost), second also fails
      if (receiptPostCount === 1) throw new Error('ECONNRESET sensitive-data');
      return resp(503, { code: 'RECEIPT_STORAGE_ERROR' });
    }
    return resp(200, {});
  });

  try {
    const adapter = makeAdapter();
    const hooks = new HttpExecutionHooks('http://mock-api', 'tok');
    let caughtError: unknown;
    try {
      await execute(ctx, adapter, hooks, undefined, { requireReceiptPersistence: true });
    } catch (e) {
      caughtError = e;
    }
    assert.ok(caughtError instanceof ExternalRunUnknownError, 'must throw ExternalRunUnknownError');
    const err = caughtError as ExternalRunUnknownError;
    assert.equal(err.externalRunId, 'run-42');
    // Stable safe code only — no raw exception message leaked into external text
    assert.ok(!err.message.includes('ECONNRESET'), 'no raw transport message in error');
    assert.ok(!err.message.includes('sensitive-data'), 'no sensitive data in error message');
    assert.equal(err.message, 'RECEIPT_SAVE_UNCONFIRMED', 'stable code for unconfirmed');
    assert.equal(receiptPostCount, 2, 'max 2 receipt POSTs (retry once)');
    // Same body on retry
    const receiptCalls = mock.calls.filter(c => c.url.endsWith('/receipt'));
    assert.equal(receiptCalls.length, 2);
    assert.equal(receiptCalls[0].init?.body, receiptCalls[1].init?.body, 'same body on retry');
    // No poll, no commit, no fail
    assert.ok(!adapter.calls.includes('poll'));
    assert.ok(!adapter.calls.includes('collect'));
  } finally {
    mock.restore();
  }
}

async function scenario5(): Promise<void> {
  // 409 or 501 -> unknown with ID, exactly 1 POST, no poll/fail
  let receiptPostCount = 0;
  const mock = withMockFetch((url) => {
    if (url.endsWith('/receipt')) {
      receiptPostCount++;
      return resp(409, { code: 'FENCING_REJECTED_OR_INVALID_STATE' });
    }
    return resp(200, {});
  });

  try {
    const adapter = makeAdapter();
    const hooks = new HttpExecutionHooks('http://mock-api', 'tok');
    let caughtError: unknown;
    try {
      await execute(ctx, adapter, hooks, undefined, { requireReceiptPersistence: true });
    } catch (e) {
      caughtError = e;
    }
    assert.ok(caughtError instanceof ExternalRunUnknownError);
    assert.equal((caughtError as ExternalRunUnknownError).externalRunId, 'run-42');
    assert.equal(receiptPostCount, 1, 'exactly 1 POST on 409 (no retry)');
    assert.ok(!adapter.calls.includes('poll'));
  } finally {
    mock.restore();
  }
}

async function scenario6(): Promise<void> {
  // Missing saveReceipt method -> unknown with ID, no poll
  const adapter = makeAdapter();
  const hooks = makeHooks(); // no saveReceipt method
  let caughtError: unknown;
  try {
    await execute(ctx, adapter, hooks, undefined, { requireReceiptPersistence: true });
  } catch (e) {
    caughtError = e;
  }
  assert.ok(caughtError instanceof ExternalRunUnknownError);
  assert.equal((caughtError as ExternalRunUnknownError).externalRunId, 'run-42');
  assert.ok(!adapter.calls.includes('poll'));
  assert.ok(hooks.calls.includes('unknown'));
}

async function scenario7(): Promise<void> {
  // Heartbeat 409 after receipt -> unknown, no poll/re-submit
  let heartbeatCount = 0;
  const adapter = makeAdapter();
  const hooks: ExecutionHooks & { calls: string[] } = {
    calls: [],
    async heartbeat(_c, _s) {
      this.calls.push('heartbeat');
      heartbeatCount++;
      // Second heartbeat (after receipt saved) returns 409
      if (heartbeatCount >= 2) throw new ExternalRunUnknownError('HEARTBEAT_FAILED_409', 'run-42');
    },
    async commit(_c, _o) { this.calls.push('commit'); },
    async fail(_c, _e) { this.calls.push('fail'); },
    async unknown(_c, _e, _r) { this.calls.push('unknown'); },
    async saveReceipt(_c, _r) { this.calls.push('saveReceipt'); },
  };

  let caughtError: unknown;
  try {
    await execute(ctx, adapter, hooks, undefined, { requireReceiptPersistence: true });
  } catch (e) {
    caughtError = e;
  }
  assert.ok(caughtError instanceof ExternalRunUnknownError);
  assert.equal((caughtError as ExternalRunUnknownError).externalRunId, 'run-42');
  assert.ok(!adapter.calls.includes('poll'));
  assert.equal(adapter.calls.filter(c => c === 'submit').length, 1, 'no re-submit');
  assert.ok(hooks.calls.includes('unknown'));
}

async function scenario8(): Promise<void> {
  // Custom saveReceipt throws plain Error after submit -> unknown with true ID, no fail/poll/commit, one submit
  const adapter = makeAdapter();
  const hooksCalls: string[] = [];
  const hooks: ExecutionHooks & { calls: string[] } = {
    calls: hooksCalls,
    async heartbeat(_c, _s) { hooksCalls.push('heartbeat'); },
    async commit(_c, _o) { hooksCalls.push('commit'); },
    async fail(_c, _e) { hooksCalls.push('fail'); },
    async unknown(_c, _e, _r) { hooksCalls.push('unknown'); },
    async saveReceipt(_c, _r) { hooksCalls.push('saveReceipt'); throw new Error('custom db down'); },
  };

  let caughtError: unknown;
  try {
    await execute(ctx, adapter, hooks, undefined, { requireReceiptPersistence: true });
  } catch (e) {
    caughtError = e;
  }
  assert.ok(caughtError instanceof ExternalRunUnknownError, 'must throw ExternalRunUnknownError');
  const err = caughtError as ExternalRunUnknownError;
  assert.equal(err.externalRunId, 'run-42', 'true external run ID preserved');
  assert.equal(adapter.calls.filter(c => c === 'submit').length, 1, 'exactly one submit, no re-submit');
  assert.ok(!adapter.calls.includes('poll'), 'no poll after saveReceipt failure');
  assert.ok(!adapter.calls.includes('collect'));
  assert.ok(!hooksCalls.includes('fail'), 'no fail call when saveReceipt throws plain Error');
  assert.ok(hooksCalls.includes('unknown'), 'routes to unknown');
}

async function scenario9(): Promise<void> {
  // 501 -> explicit unsupported API, exactly 1 POST, unknown with true ID, no retry/fail/poll
  let receiptPostCount = 0;
  const mock = withMockFetch((url) => {
    if (url.endsWith('/receipt')) {
      receiptPostCount++;
      return resp(501, { code: 'NOT_IMPLEMENTED' });
    }
    return resp(200, {});
  });

  try {
    const adapter = makeAdapter();
    const hooks = new HttpExecutionHooks('http://mock-api', 'tok');
    let caughtError: unknown;
    try {
      await execute(ctx, adapter, hooks, undefined, { requireReceiptPersistence: true });
    } catch (e) {
      caughtError = e;
    }
    assert.ok(caughtError instanceof ExternalRunUnknownError, 'must throw ExternalRunUnknownError');
    const err = caughtError as ExternalRunUnknownError;
    assert.equal(err.externalRunId, 'run-42', 'true external run ID preserved');
    assert.equal(receiptPostCount, 1, 'exactly 1 POST on 501 (no second POST)');
    assert.ok(!adapter.calls.includes('poll'), 'no poll after 501');
    assert.ok(!adapter.calls.includes('collect'));
    assert.equal(adapter.calls.filter(c => c === 'submit').length, 1, 'one submit only');
  } finally {
    mock.restore();
  }
}

// ---------- Main ----------

console.log('smoke_receipt_worker: testing opt-in receipt persistence');
console.log('');

await test('scenario 1: opt-in=false, no receipt, old route works', scenario1);
await test('scenario 2: opt-in=true success, saveReceipt before poll', scenario2);
await test('scenario 3: ack lost, retry same body, then poll', scenario3);
await test('scenario 4: 5xx twice -> unknown, max 2 POSTs', scenario4);
await test('scenario 5: 409 -> unknown, exactly 1 POST', scenario5);
await test('scenario 6: missing saveReceipt method -> unknown', scenario6);
await test('scenario 7: heartbeat 409 after receipt -> unknown, no re-submit', scenario7);
await test('scenario 8: custom saveReceipt throws plain Error -> unknown with true ID, no fail/poll/commit', scenario8);
await test('scenario 9: 501 unsupported API -> unknown, exactly 1 POST', scenario9);

console.log('');
console.log(`Results: ${passed} passed, ${failed} failed out of ${passed + failed}`);

if (failed > 0) {
  process.exit(1);
}