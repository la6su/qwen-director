import './lib/test-database.mjs'; // TEST DB guard must be the first import.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const workflow = { '1': { class_type: 'SaveImage', inputs: {} } };

async function seed(pool, ids) {
  await pool.query('insert into projects(id,name) values($1,$2)', [ids.project, 'smoke-restart']);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [ids.scene, ids.project, 'scene']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)', [ids.shot, ids.scene, 'shot']);
  await pool.query("insert into nodes(id,instance_id,capabilities,status,heartbeat_at) values($1,'smoke-restart','{}','online',now())", [ids.node]);
  await pool.query("insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,adapter_id,plan_json) values($1,$2,'awaiting_approval',$3,$4,$5,'mock',$6)", [ids.job, ids.shot, 'plan', `smoke-restart-${ids.job}`, `smoke-restart-request-${ids.job}`, JSON.stringify(workflow)]);
}

async function cleanup(pool, ids) {
  await pool.query('delete from attempt_manifests where attempt_id in (select id from attempts where job_id=$1)', [ids.job]);
  await pool.query('delete from attempt_assets where attempt_id in (select id from attempts where job_id=$1)', [ids.job]);
  await pool.query('delete from attempts where job_id=$1', [ids.job]);
  await pool.query('delete from approvals where job_id=$1', [ids.job]);
  await pool.query('delete from jobs where id=$1', [ids.job]);
  await pool.query('delete from nodes where id=$1', [ids.node]);
  await pool.query('delete from shots where id=$1', [ids.shot]);
  await pool.query('delete from scenes where id=$1', [ids.scene]);
  await pool.query('delete from projects where id=$1', [ids.project]);
}

async function parent() {
  const ids = { project: randomUUID(), scene: randomUUID(), shot: randomUUID(), job: randomUUID(), node: randomUUID() };
  process.env.QWEN_STORAGE = 'postgres';
  process.env.QWEN_API_AUTOSTART = 'false';
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  let server;
  let lockClient;
  const children = [];
  let seedStarted = false;

  try {
    // Verify we are on the dedicated test database and no foreign jobs exist.
    const dbName = await pool.query('select current_database() as name');
    assert.equal(dbName.rows[0].name, 'director_restart_test', 'must run against director_restart_test');
    lockClient = await pool.connect();
    const { rows: [lockRow] } = await lockClient.query(
      "select pg_try_advisory_lock(hashtext('smoke_worker_submit_restart')) as acquired"
    );
    assert.ok(lockRow.acquired, 'advisory lock');
    const foreignJobs = await pool.query('select count(*)::int as cnt from jobs');
    assert.equal(foreignJobs.rows[0].cnt, 0, 'no pre-existing jobs allowed before seed');

    seedStarted = true;
    await seed(pool, ids);
    const { PgAttemptRepository } = await import('../apps/api/src/pg-repository.ts');
    const repo = new PgAttemptRepository(pool);
    await repo.jobs.approve(ids.job, 'plan', 'smoke');

    let comfyUrl;
    let postCount = 0;
    const posts = [];
    let resolvePostReceived;
    const postReceived = new Promise((resolve) => { resolvePostReceived = resolve; });

    server = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/prompt') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          postCount++;
          let body;
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { res.writeHead(400); res.end(); return; }
          posts.push(body);
          resolvePostReceived();
        });
        req.on('error', () => undefined);
        return;
      }
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(`UNEXPECTED:${req.method} ${req.url}`);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    comfyUrl = `http://127.0.0.1:${server.address().port}`;

    // --- First child: claims job, submits to mock, gets SIGKILLed before response ---
    const firstEnv = { ...process.env, SMOKE_COMFY_URL: comfyUrl, SMOKE_NODE_ID: ids.node, SMOKE_JOB_ID: ids.job };
    const first = fork(process.argv[1], ['first'], { env: firstEnv, stdio: 'inherit' });
    const firstExitPromise = once(first, 'exit');
    children.push(first);

    // Wait for mock to receive the real POST /prompt.
    await Promise.race([
      postReceived,
      new Promise((_, reject) => {
        const t = setTimeout(() => reject(new Error('TIMEOUT: mock never received POST /prompt')), 30_000);
        t.unref();
      }),
    ]);

    assert.equal(postCount, 1, 'mock must receive exactly one graph before kill');

    // Hard-kill the worker after it sent the graph but before any response.
    first.kill('SIGKILL');
    const [firstCode, firstSignal] = await firstExitPromise;
    assert.equal(firstSignal, 'SIGKILL', 'first child must be hard-killed');

    // --- Expire the lease and reconcile ---
    const expired = await pool.query(
      "update attempts set lease_expires_at=now() - interval '1 second' where job_id=$1 and state in ('leased','running') returning id",
      [ids.job],
    );
    assert.equal(expired.rowCount, 1, 'exactly one attempt must be expired');
    const firstAttemptId = expired.rows[0].id;

    const reconciled = await repo.reconcileExpired();
    assert.ok(reconciled.attempts.length >= 1, 'reconcileExpired must process the killed attempt');
    assert.ok(reconciled.attempts.includes(firstAttemptId), 'reconciled attempts must include the killed attempt');

    // --- Second child: must fail to claim the reconciling job ---
    const secondEnv = { ...process.env, SMOKE_COMFY_URL: comfyUrl, SMOKE_NODE_ID: ids.node, SMOKE_JOB_ID: ids.job };
    const second = fork(process.argv[1], ['restart'], { env: secondEnv, stdio: 'inherit' });
    children.push(second);
    const secondExitPromise = once(second, 'exit');
    const timeout = setTimeout(() => second.kill('SIGKILL'), 10_000);
    timeout.unref();
    let secondResult;
    try {
      secondResult = await secondExitPromise;
    } finally {
      clearTimeout(timeout);
    }
    const [secondCode] = secondResult;
    assert.equal(secondCode, 0, 'second child must exit successfully after asserting claim rejection');

    // --- Post-conditions ---
    const attempts = await pool.query('select id,state from attempts where job_id=$1', [ids.job]);
    assert.equal(attempts.rowCount, 1, 'restart must not create a second attempt');
    assert.equal(attempts.rows[0].id, firstAttemptId);
    assert.equal(attempts.rows[0].state, 'unknown', 'killed attempt must remain unknown after reconciliation');

    const jobRows = await pool.query('select state from jobs where id=$1', [ids.job]);
    assert.equal(jobRows.rowCount, 1);
    assert.equal(jobRows.rows[0].state, 'reconciling', 'job must be reconciling after restart claim attempt');

    assert.equal(postCount, 1, 'exactly one POST /prompt must reach the mock Comfy backend');
    const expectedPayload = { prompt: workflow, prompt_id: firstAttemptId, client_id: `qwendirector-${firstAttemptId}` };
    assert.deepEqual(posts[0], expectedPayload, 'mock payload must match expected structure');

    const manifests = await pool.query(
      'select count(*)::int as cnt from attempt_manifests where attempt_id in (select id from attempts where job_id=$1)',
      [ids.job],
    );
    assert.equal(manifests.rows[0].cnt, 0, 'killed/unknown attempt must have zero manifests');

    console.log('OK: worker SIGKILL after Comfy submit leaves one unknown attempt; restart claim is rejected and no resubmit occurs');
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
    }
    if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
    try {
      if (seedStarted) await cleanup(pool, ids);
    } finally {
      if (lockClient) lockClient.release(true);
      await pool.end();
    }
  }
}

async function child(mode) {
  const comfyUrl = process.env.SMOKE_COMFY_URL;
  const nodeId = process.env.SMOKE_NODE_ID;
  const jobId = process.env.SMOKE_JOB_ID;
  assert.ok(comfyUrl, 'child requires SMOKE_COMFY_URL');
  assert.ok(nodeId, 'child requires SMOKE_NODE_ID');
  assert.ok(jobId, 'child requires SMOKE_JOB_ID');

  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const { PgAttemptRepository } = await import('../apps/api/src/pg-repository.ts');
    const { ComfyPromptExecutor } = await import('../packages/workflow-adapters/src/executors.ts');
    const { execute } = await import('../apps/worker/src/executor.ts');
    const repo = new PgAttemptRepository(pool);

    if (mode === 'first') {
      const attempt = await repo.claim(jobId, nodeId);
      const ctx = { jobId, attemptId: attempt.id, fencingToken: Number(attempt.fencingToken), planHash: 'plan', plan: workflow };
      const executor = new ComfyPromptExecutor(comfyUrl, workflow);
      await execute(ctx, {
        prepare: async () => {},
        submit: (attemptCtx) => executor.submit(attemptCtx),
        poll: async () => ({ state: 'running' }),
        collect: async () => ({}),
      }, {
        heartbeat: async () => {},
        commit: async () => {},
        fail: async () => {},
        unknown: async () => {},
      });
      throw new Error('CHILD_SHOULD_NOT_REACH_AFTER_SUBMIT');
    }

    if (mode === 'restart') {
      await assert.rejects(repo.claim(jobId, nodeId), /INVALID_STATE/);
      console.log('OK: restart child could not claim reconciling job');
      return;
    }

    throw new Error(`UNKNOWN_CHILD_MODE:${mode}`);
  } finally { await pool.end(); }
}

if (process.argv[2] === 'first' || process.argv[2] === 'restart') await child(process.argv[2]);
else await parent();
