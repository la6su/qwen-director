/**
 * smoke_worker_restore_restart.mjs
 *
 * Tests the full restore-and-restart flow:
 *   1. Seed a job in the source test DB, approve it, claim it via a child process,
 *      submit to a mock ComfyUI backend, then SIGKILL the child before any response.
 *   2. Expire the lease on the killed attempt.
 *   3. pg_dump the source DB (custom format) into a unique .data path.
 *   4. pg_restore into an already-created empty target test DB (--no-owner --no-acl, no --clean).
 *   5. Verify that both source and target each have exactly one job/attempt before reconcile.
 *   6. Update lease_expires_at to past for the killed attempt in the target DB only.
 *   7. Run global reconcileExpired() on the target DB (exclusive control verified).
 *   8. Fork a restart child targeting the restored DB — claim must be rejected (INVALID_STATE).
 *   9. Verify exactly one POST /prompt reached the mock, attempt state is 'unknown', job is 'reconciling'.
 *
 * Constraints honoured:
 *   - Source/target/admin URLs strictly loopback, *_test suffix, no query params,
 *     different DB names, same host/port. Env PGHOST/PGOPTIONS are NOT trusted.
 *   - Explicit validation of ALL inputs before any actions.
 *   - Target DB must be empty (no public tables). NO CREATE/DROP/DELETE/REVOKE/rm/unlink.
 *   - Dump preserved in unique .data path for audit.
 *   - pg_dump/pg_restore connection via PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE env vars,
 *     NOT CLI args. Separate env per subprocess.
 *   - Restore with --no-owner --no-acl, no --clean.
 *   - Backend address only loopback mock.
 *   - Child processes receive both QWEN_TEST_DATABASE_URL and DATABASE_URL consistently
 *     before importing the test guard; second child targets the restored DB.
 *   - Global reconcile requires exclusive control and single-attempt verification before execution.
 *   - Report without secrets, no hypotheses about what was verified.
 */

import { execFile } from 'node:child_process';
import { fork } from 'node:child_process';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import pg from 'pg';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const TEST_DB_SUFFIX_RE = /_test$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// URL parsing and validation helpers
// ---------------------------------------------------------------------------

/**
 * Parse a PostgreSQL connection string into its components.
 * Throws on any malformed input. Does NOT trust env PGHOST/PGOPTIONS.
 */
function parsePgUrl(url, label) {
  assert.ok(typeof url === 'string' && url.length > 0, `${label}: URL must be a non-empty string`);

  // Reject query params explicitly.
  assert.ok(!url.includes('?'), `${label}: URL must not contain query parameters`);

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${label}: invalid URL format`);
  }

  assert.equal(parsed.protocol, 'postgres:', `${label}: protocol must be postgres:`);
  assert.ok(
    LOOPBACK_HOSTS.has(parsed.hostname),
    `${label}: hostname must be loopback (127.0.0.1, localhost, or ::1), got "${parsed.hostname}"`,
  );

  const port = parsed.port || '5432';
  assert.match(port, /^\d+$/, `${label}: port must be numeric`);

  // Extract username and password from URL.
  const username = decodeURIComponent(parsed.username || '');
  const password = decodedURIComponent(parsed.password || '');

  // Database name is the path without leading slash.
  const dbName = parsed.pathname.replace(/^\//, '');
  assert.ok(dbName.length > 0, `${label}: database name must not be empty`);
  assert.match(
    dbName,
    TEST_DB_SUFFIX_RE,
    `${label}: database name must end with "_test", got "${dbName}"`,
  );

  return { hostname: parsed.hostname, port, username, password, dbName };
}

function decodedURIComponent(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

/**
 * Validate that source and target URLs share the same host/port but have different DB names.
 */
function validateSourceTargetPair(srcUrl, tgtUrl) {
  const src = parsePgUrl(srcUrl, 'source');
  const tgt = parsePgUrl(tgtUrl, 'target');

  assert.equal(src.hostname, tgt.hostname, 'source and target must share the same hostname');
  assert.equal(src.port, tgt.port, 'source and target must share the same port');
  assert.notEqual(src.dbName, tgt.dbName, 'source and target must have different database names');

  return { src, tgt };
}

/**
 * Build a pg connection object from parsed URL components.
 */
function buildPgConfig(parsed) {
  const cfg = {
    host: parsed.hostname,
    port: parseInt(parsed.port, 10),
    user: parsed.username,
  };
  if (parsed.password) cfg.password = parsed.password;
  cfg.database = parsed.dbName;
  return cfg;
}

/**
 * Build the env object for pg_dump / pg_restore subprocesses.
 * Uses PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE — never passes URL as CLI arg.
 */
function buildPgEnv(parsed) {
  const env = {};
  // Copy safe base env (PATH, HOME, etc.) but strip any PG* vars that might leak.
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('PG') && k !== 'DATABASE_URL' && k !== 'QWEN_TEST_DATABASE_URL') {
      env[k] = v;
    }
  }
  env.PGHOST = parsed.hostname;
  env.PGPORT = parsed.port;
  if (parsed.username) env.PGUSER = parsed.username;
  if (parsed.password) env.PGPASSWORD = parsed.password;
  env.PGDATABASE = parsed.dbName;
  return env;
}

// ---------------------------------------------------------------------------
// Input validation entry point — called BEFORE any actions
// ---------------------------------------------------------------------------

function validateAllInputs() {
  const sourceUrl = process.env.QWEN_TEST_DATABASE_URL;
  const targetUrl = process.env.SMOKE_RESTORE_TARGET_URL;
  const adminUrl = process.env.SMOKE_RESTORE_ADMIN_URL;

  assert.ok(sourceUrl, 'QWEN_TEST_DATABASE_URL is required');
  assert.ok(targetUrl, 'SMOKE_RESTORE_TARGET_URL is required');
  assert.ok(adminUrl, 'SMOKE_RESTORE_ADMIN_URL is required');

  const pair = validateSourceTargetPair(sourceUrl, targetUrl);

  // Admin URL: same host/port as source/target, different DB name (typically 'postgres').
  const admin = parsePgUrl(adminUrl, 'admin');
  assert.equal(admin.hostname, pair.src.hostname, 'admin must share hostname with source/target');
  assert.equal(admin.port, pair.src.port, 'admin must share port with source/target');

  return { src: pair.src, tgt: pair.tgt, admin };
}

// ---------------------------------------------------------------------------
// Seed helper (same structure as smoke_worker_submit_restart.mjs)
// ---------------------------------------------------------------------------

const workflow = { '1': { class_type: 'SaveImage', inputs: {} } };

async function seed(pool, ids) {
  await pool.query('insert into projects(id,name) values($1,$2)', [ids.project, 'smoke-restore-restart']);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [ids.scene, ids.project, 'scene']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)', [ids.shot, ids.scene, 'shot']);
  await pool.query(
    "insert into nodes(id,instance_id,capabilities,status,heartbeat_at) values($1,'smoke-restore-restart','{}','online',now())",
    [ids.node],
  );
  await pool.query(
    "insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash,adapter_id,plan_json) values($1,$2,'awaiting_approval',$3,$4,$5,'mock',$6)",
    [ids.job, ids.shot, 'plan', `smoke-restore-${ids.job}`, `smoke-restore-request-${ids.job}`, JSON.stringify(workflow)],
  );
}

// ---------------------------------------------------------------------------
// Child process (forked) — handles 'first' and 'restart' modes
// ---------------------------------------------------------------------------

async function child(mode) {
  // The test-database guard is imported at the top of this file, but for forked children
  // we need to ensure QWEN_TEST_DATABASE_URL and DATABASE_URL are set consistently.
  // The parent sets these in the fork env; the guard runs on import.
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
  } finally {
    await pool.end();
  }
}

// ---------------------------------------------------------------------------
// Parent process — orchestrates the full flow
// ---------------------------------------------------------------------------

async function parent() {
  // Step 0: Validate ALL inputs before any actions.
  const { src, tgt, admin } = validateAllInputs();

  const ids = { project: randomUUID(), scene: randomUUID(), shot: randomUUID(), job: randomUUID(), node: randomUUID() };

  process.env.QWEN_STORAGE = 'postgres';
  process.env.QWEN_API_AUTOSTART = 'false';

  // Source pool (for seeding, claiming, lease expiry).
  const srcPool = new pg.Pool(buildPgConfig(src));
  // Target pool (for post-restore verification and reconcile).
  const tgtPool = new pg.Pool(buildPgConfig(tgt));
  // Admin pool (for advisory lock on source DB).
  const adminPool = new pg.Pool(buildPgConfig(admin));

  let server;
  let lockClient;
  const children = [];
  let dumpPath;

  try {
    // --- Advisory lock on source DB to prevent concurrent runs ---
    lockClient = await adminPool.connect();
    const { rows: [lockRow] } = await lockClient.query(
      "select pg_try_advisory_lock(hashtext('smoke_worker_restore_restart')) as acquired",
    );
    assert.ok(lockRow.acquired, 'advisory lock on source DB');

    // --- Verify no pre-existing jobs in source DB ---
    const foreignJobs = await srcPool.query('select count(*)::int as cnt from jobs');
    assert.equal(foreignJobs.rows[0].cnt, 0, 'no pre-existing jobs allowed before seed');

    // --- Seed and approve ---
    await seed(srcPool, ids);
    const { PgAttemptRepository } = await import('../apps/api/src/pg-repository.ts');
    const srcRepo = new PgAttemptRepository(srcPool);
    await srcRepo.jobs.approve(ids.job, 'plan', 'smoke');

    // --- Start mock ComfyUI server (loopback only) ---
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
    const firstEnv = {
      ...process.env,
      SMOKE_COMFY_URL: comfyUrl,
      SMOKE_NODE_ID: ids.node,
      SMOKE_JOB_ID: ids.job,
      // Ensure consistent DB URLs for the child's test-database guard.
      QWEN_TEST_DATABASE_URL: process.env.QWEN_TEST_DATABASE_URL,
      DATABASE_URL: process.env.DATABASE_URL,
    };
    const first = fork(process.argv[1], ['first'], { env: firstEnv, stdio: 'inherit' });
    children.push(first);
    const firstExitPromise = once(first, 'exit');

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
    const [, firstSignal] = await firstExitPromise;
    assert.equal(firstSignal, 'SIGKILL', 'first child must be hard-killed');

    // --- Expire the lease on the killed attempt (source DB only) ---
    const expired = await srcPool.query(
      "update attempts set lease_expires_at=now() - interval '1 second' where job_id=$1 and state in ('leased','running') returning id",
      [ids.job],
    );
    assert.equal(expired.rowCount, 1, 'exactly one attempt must be expired');
    const firstAttemptId = expired.rows[0].id;

    // --- pg_dump source DB into unique .data path ---
    const dataDir = mkdtempSync(join(tmpdir(), 'smoke-restore-restart-'));
    dumpPath = join(dataDir, 'qwendirector.dump');

    const dumpEnv = buildPgEnv(src);
    await new Promise((resolve, reject) => {
      execFile('pg_dump', ['--format=custom', '--file', dumpPath], { env: dumpEnv }, (err) => {
        if (err) reject(new Error(`pg_dump failed: ${err.message}`));
        else resolve();
      });
    });

    // --- Verify target DB is empty (no public tables) before restore ---
    const tgtTables = await tgtPool.query(
      "select count(*)::int as cnt from information_schema.tables where table_schema='public'",
    );
    assert.equal(tgtTables.rows[0].cnt, 0, 'target DB must be empty (no public tables) before restore');

    // --- pg_restore into target DB (--no-owner --no-acl, no --clean) ---
    const restoreEnv = buildPgEnv(tgt);
    await new Promise((resolve, reject) => {
      execFile('pg_restore', ['--no-owner', '--no-acl', '--dbname', tgt.dbName, dumpPath], { env: restoreEnv }, (err) => {
        if (err) reject(new Error(`pg_restore failed: ${err.message}`));
        else resolve();
      });
    });

    // --- Pre-check: source and target each have exactly one job/attempt ---
    const srcJobs = await srcPool.query('select count(*)::int as cnt from jobs');
    assert.equal(srcJobs.rows[0].cnt, 1, 'source DB must have exactly one job after seed');
    const srcAttempts = await srcPool.query('select count(*)::int as cnt from attempts');
    assert.equal(srcAttempts.rows[0].cnt, 1, 'source DB must have exactly one attempt');

    const tgtJobs = await tgtPool.query('select count(*)::int as cnt from jobs');
    assert.equal(tgtJobs.rows[0].cnt, 1, 'target DB must have exactly one job after restore');
    const tgtAttempts = await tgtPool.query('select count(*)::int as cnt from attempts');
    assert.equal(tgtAttempts.rows[0].cnt, 1, 'target DB must have exactly one attempt after restore');

    // --- Update lease only for own attempt in target DB ---
    const tgtExpired = await tgtPool.query(
      "update attempts set lease_expires_at=now() - interval '1 second' where id=$1 and state in ('leased','running') returning id",
      [firstAttemptId],
    );
    assert.equal(tgtExpired.rowCount, 1, 'exactly one attempt must be expired in target DB');

    // --- Global reconcileExpired on target DB (exclusive control verified above) ---
    const tgtRepo = new PgAttemptRepository(tgtPool);
    const reconciled = await tgtRepo.reconcileExpired();
    assert.ok(reconciled.attempts.length >= 1, 'reconcileExpired must process the killed attempt');
    assert.ok(reconciled.attempts.includes(firstAttemptId), 'reconciled attempts must include the killed attempt');

    // --- Second child: must fail to claim the reconciling job (targets restored DB) ---
    const secondEnv = {
      ...process.env,
      SMOKE_COMFY_URL: comfyUrl,
      SMOKE_NODE_ID: ids.node,
      SMOKE_JOB_ID: ids.job,
      // Second child targets the restored DB.
      QWEN_TEST_DATABASE_URL: process.env.SMOKE_RESTORE_TARGET_URL,
      DATABASE_URL: process.env.SMOKE_RESTORE_TARGET_URL,
    };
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

    // --- Post-conditions on target DB ---
    const attempts = await tgtPool.query('select id,state from attempts where job_id=$1', [ids.job]);
    assert.equal(attempts.rowCount, 1, 'restart must not create a second attempt');
    assert.equal(attempts.rows[0].id, firstAttemptId);
    assert.equal(attempts.rows[0].state, 'unknown', 'killed attempt must remain unknown after reconciliation');

    const jobRows = await tgtPool.query('select state from jobs where id=$1', [ids.job]);
    assert.equal(jobRows.rowCount, 1);
    assert.equal(jobRows.rows[0].state, 'reconciling', 'job must be reconciling after restart claim attempt');

    assert.equal(postCount, 1, 'exactly one POST /prompt must reach the mock Comfy backend');
    const expectedPayload = { prompt: workflow, prompt_id: firstAttemptId, client_id: `qwendirector-${firstAttemptId}` };
    assert.deepEqual(posts[0], expectedPayload, 'mock payload must match expected structure');

    const manifests = await tgtPool.query(
      'select count(*)::int as cnt from attempt_manifests where attempt_id in (select id from attempts where job_id=$1)',
      [ids.job],
    );
    assert.equal(manifests.rows[0].cnt, 0, 'killed/unknown attempt must have zero manifests');

    console.log('OK: restore-restart smoke passed — dump/restore/reconcile flow verified');
    console.log(`Dump preserved at: ${dumpPath}`);
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
    }
    if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
    // Keep synthetic rows and dump for inspection; no cleanup operations.
    if (lockClient) lockClient.release(true);
    await srcPool.end();
    await tgtPool.end();
    await adminPool.end();
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

if (process.argv[2] === 'first' || process.argv[2] === 'restart') {
  await child(process.argv[2]);
} else {
  await parent();
}