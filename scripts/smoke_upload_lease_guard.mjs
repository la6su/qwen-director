// T-008 regression: upload after lease expiry before reconcile must reject binding (409),
// preserve CAS blob for recovery; live upload unaffected. Isolated PostgreSQL, no GPU.
// Run: QWEN_TEST_DATABASE_URL=postgresql://demo@127.0.0.1/qwendirector_test node --import tsx scripts/smoke_upload_lease_guard.mjs
import './lib/test-database.mjs';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import pg from 'pg';
process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';
process.env.QWEN_ASSET_ROOT = process.env.QWEN_ASSET_ROOT ?? '.data/assets-t008';
const { app } = await import('../apps/api/src/index.ts');
const { PgAttemptRepository } = await import('../apps/api/src/pg-repository.ts');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const [project, scene, shot, node] = Array.from({ length: 4 }, () => randomUUID());
const post = (url, payload) => app.inject({ method: 'POST', url, payload });
const upload = (attemptId, fencingToken, logicalName, bytes) => {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return post(`/v1/attempts/${attemptId}/assets`, { fencingToken, logicalName, sha256, mimeType: 'image/png', contentBase64: Buffer.from(bytes).toString('base64') });
};
let failures = 0;
const check = (name, cond, detail = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); if (!cond) failures++; };
try {
  await pool.query('insert into projects(id,name) values($1,$2)', [project, 'T-008 upload lease guard']);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [scene, project, 's']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)', [shot, scene, 's']);
  await pool.query("insert into nodes(id,instance_id,capabilities,status,heartbeat_at) values($1,'t008','{}','online',now())", [node]);
  const body = { shotId: shot, planHash: 'a'.repeat(64), requestHash: 'b'.repeat(64), idempotencyKey: `t008:${randomUUID()}`, adapterId: 'llama.cpp', plan: { prompt: 'x' }, requiredCapabilities: {} };
  const created = await post('/v1/jobs', body);
  const id = created.json().jobId;
  await post(`/v1/jobs/${id}/approve`, { planHash: body.planHash, actor: 't008' });
  const repo = new PgAttemptRepository(pool);
  const attempt = await repo.claim(id, node);
  await post(`/v1/attempts/${attempt.id}/heartbeat`, { fencingToken: attempt.fencingToken, sequence: 1 });

  // 1. live upload (lease valid) -> 201, binding created
  const live = await upload(attempt.id, attempt.fencingToken, 'live.png', Buffer.from('live-bytes'));
  check('live upload -> 201', live.statusCode === 201, `got ${live.statusCode} ${live.body}`);
  const liveBind = (await pool.query('select count(*)::int c from attempt_assets where attempt_id=$1 and logical_name=$2', [attempt.id, 'live.png'])).rows[0].c;
  check('live binding created', liveBind === 1);

  // 2. force lease expiry (before reconcile), state still running
  await pool.query("update attempts set lease_expires_at = clock_timestamp() - interval '1 second' where id=$1", [attempt.id]);
  const st = (await pool.query('select state from attempts where id=$1', [attempt.id])).rows[0].state;
  check('state still running pre-reconcile', st === 'running' || st === 'leased', `state=${st}`);

  // 3. late upload after expiry -> 409, no binding, blob preserved in CAS
  const late = await upload(attempt.id, attempt.fencingToken, 'late.png', Buffer.from('late-bytes'));
  check('late upload after expiry -> 409', late.statusCode === 409, `got ${late.statusCode} ${late.body}`);
  const lateBind = (await pool.query('select count(*)::int c from attempt_assets where attempt_id=$1 and logical_name=$2', [attempt.id, 'late.png'])).rows[0].c;
  check('late binding NOT created', lateBind === 0);
  const lateSha = createHash('sha256').update(Buffer.from('late-bytes')).digest('hex');
  const recover = await post('/v1/assets/recover-cas', { logicalName: 'late-recovered.png', sha256: lateSha, mimeType: 'image/png', actor: 't008' });
  check('late blob recoverable via recover-cas', recover.statusCode === 200 || recover.statusCode === 201, `got ${recover.statusCode} ${recover.body}`);

  // 4. after reconcile (state unknown) upload -> 409
  await pool.query("update attempts set state='unknown' where id=$1", [attempt.id]);
  const postRec = await upload(attempt.id, attempt.fencingToken, 'postrec.png', Buffer.from('postrec-bytes'));
  check('upload after reconcile (unknown) -> 409', postRec.statusCode === 409, `got ${postRec.statusCode}`);

  console.log(failures === 0 ? 'ALL PASS' : `FAILURES=${failures}`);
  process.exitCode = failures === 0 ? 0 : 1;
} finally {
  await pool.end();
  await app.close();
}
