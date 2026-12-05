import './lib/test-database.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import pg from 'pg';

const root = await mkdtemp(join(tmpdir(), 'qwendirector-recover-cas-'));
process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';
process.env.QWEN_ASSET_ROOT = root;
process.env.QWEN_MAX_OUTPUT_BYTES = '65536';
const { app } = await import('../apps/api/src/index.ts');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const recoveredIds = [];
const [projectId, sceneId, shotId, jobId, nodeId] = Array.from({length:5}, randomUUID);
let attemptId;

const bytes = Buffer.from('synthetic unregistered output ' + randomUUID());
const sha256 = createHash('sha256').update(bytes).digest('hex');
const key = `cas/${sha256.slice(0, 2)}/${sha256}`;
const blob = join(root, key);
const payload = { logicalName:'recovered.png', sha256, mimeType:'image/png', actor:'operator' };
const recover = value => app.inject({ method:'POST', url:'/v1/assets/recover-cas', payload:value });

try {
  assert.equal((await recover({...payload, sha256:'../invalid'})).statusCode, 400);
  const missing = await recover(payload);
  assert.equal(missing.statusCode, 404, missing.body);
  assert.equal(missing.json().code, 'ASSET_BLOB_MISSING');

  await mkdir(dirname(blob), { recursive:true });
  await writeFile(blob, Buffer.from('corrupt bytes'));
  const corrupt = await recover(payload);
  assert.equal(corrupt.statusCode, 409, corrupt.body);
  assert.equal(corrupt.json().code, 'ASSET_BLOB_HASH_MISMATCH');
  assert.equal((await pool.query('select count(*)::int as count from asset_versions where sha256=$1', [sha256])).rows[0].count, 0);

  await writeFile(blob, bytes);
  const registered = await recover(payload);
  assert.equal(registered.statusCode, 201, registered.body);
  const asset = registered.json();
  recoveredIds.push(asset.assetVersionId);
  assert.equal(asset.sha256, sha256);
  assert.equal(asset.byteSize, bytes.length);
  assert.equal(asset.mimeType, 'image/png');
  const stored = await pool.query('select provenance from asset_versions where id=$1', [asset.assetVersionId]);
  assert.equal(stored.rows[0].provenance.source, 'operator-cas-recovery');
  assert.equal((await pool.query('select count(*)::int as count from attempt_assets where asset_version_id=$1', [asset.assetVersionId])).rows[0].count, 0);

  await pool.query('insert into projects(id,name) values($1,$2)', [projectId,'cas-recovery']);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId,projectId,'scene']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotId,sceneId,'shot']);
  await pool.query("insert into nodes(id,instance_id,capabilities,status,heartbeat_at) values($1,$2,'{}','online',now())", [nodeId,nodeId]);
  await pool.query("insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash) values($1,$2,'queued','p',$3,'r')", [jobId,shotId,jobId]);
  const { PgAttemptRepository } = await import('../apps/api/src/pg-repository.ts');
  const attempt = await new PgAttemptRepository(pool).claim(jobId,nodeId);
  attemptId = attempt.id;
  const unknown = await app.inject({method:'POST',url:`/v1/attempts/${attemptId}/unknown`,payload:{
    fencingToken:attempt.fencingToken,error:'synthetic uncertain run',externalRunId:'synthetic-backend-id',
  }});
  assert.equal(unknown.statusCode,200,unknown.body);
  const selection = () => app.inject({method:'POST',url:`/v1/jobs/${jobId}/select-output`,payload:{assetVersionId:asset.assetVersionId,actor:'operator'}});
  assert.equal((await selection()).statusCode,409);
  const resolved = await app.inject({method:'POST',url:`/v1/attempts/${attemptId}/reconcile`,payload:{
    decision:'success',actor:'operator',manifest:{externalRunId:'synthetic-backend-id',outputs:[
      {logicalName:payload.logicalName,assetVersionId:asset.assetVersionId,sha256,mimeType:asset.mimeType},
    ]},
  }});
  assert.equal(resolved.statusCode,200,resolved.body);
  assert.equal((await selection()).statusCode,200);

  const repeated = await recover({...payload, mimeType:'application/octet-stream'});
  assert.equal(repeated.statusCode, 201, repeated.body);
  assert.equal(repeated.json().assetVersionId, asset.assetVersionId);
  assert.equal(repeated.json().mimeType, 'image/png');
  const read = await app.inject({method:'GET', url:`/v1/assets/${asset.assetVersionId}`});
  assert.equal(read.statusCode, 200);
  assert.deepEqual(Buffer.from(read.rawPayload), bytes);

  const oversized = Buffer.alloc(65537, 7);
  const oversizedSha = createHash('sha256').update(oversized).digest('hex');
  const oversizedPath = join(root, 'cas', oversizedSha.slice(0, 2), oversizedSha);
  await mkdir(dirname(oversizedPath), { recursive:true });
  await writeFile(oversizedPath, oversized);
  const limited = await recover({...payload, sha256:oversizedSha});
  assert.equal(limited.statusCode, 400, limited.body);
  assert.equal(limited.json().code, 'ASSET_OUTPUT_TOO_LARGE');
  assert.equal((await pool.query('select count(*)::int as count from asset_versions where sha256=$1', [oversizedSha])).rows[0].count, 0);

  const directorySha = 'f'.repeat(64);
  await mkdir(join(root, 'cas', 'ff', directorySha), { recursive:true });
  const unreadable = await recover({...payload, sha256:directorySha});
  assert.equal(unreadable.statusCode, 500, unreadable.body);
  assert.deepEqual(unreadable.json(), { code:'ASSET_RECOVERY_FAILED' });

  console.log('OK: operator registers verified CAS bytes without linking an attempt');
} finally {
  await pool.query('delete from job_selected_outputs where job_id=$1', [jobId]);
  if (attemptId) {
    await pool.query('delete from attempt_manifests where attempt_id=$1', [attemptId]);
    await pool.query('delete from attempt_assets where attempt_id=$1', [attemptId]);
    await pool.query('delete from attempts where id=$1', [attemptId]);
  }
  await pool.query('delete from jobs where id=$1', [jobId]);
  await pool.query('delete from nodes where id=$1', [nodeId]);
  await pool.query('delete from shots where id=$1', [shotId]);
  await pool.query('delete from scenes where id=$1', [sceneId]);
  await pool.query('delete from projects where id=$1', [projectId]);
  if (recoveredIds.length) await pool.query('delete from asset_versions where id=any($1::uuid[])', [recoveredIds]);
  await pool.end();
  await app.close();
  await rm(root, { recursive:true, force:true });
}
