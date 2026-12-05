import './lib/test-database.mjs';
import assert from 'node:assert/strict'; import pg from 'pg'; import { randomUUID } from 'node:crypto'; process.env.QWEN_STORAGE='postgres'; process.env.QWEN_API_AUTOSTART='false'; const {app}=await import('../apps/api/src/index.ts'); const pool=new pg.Pool({ connectionString: process.env.DATABASE_URL }); const [p,s,sh,j,n,a]=Array.from({length:6},randomUUID);
try { await pool.query('insert into projects(id,name) values($1,$2)',[p,'select']); await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)',[s,p,'s']); await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)',[sh,s,'sh']); await pool.query("insert into nodes(id,instance_id,capabilities,status,heartbeat_at) values($1,'select','{}','online',now())",[n]); await pool.query("insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash) values($1,$2,'queued','p','k','r')",[j,sh]); await pool.query("insert into asset_versions(id,sha256,byte_size,mime_type,storage_key,provenance) values($1,$2,1,'video/mp4','cas/smoke',$3)",[a,'a'.repeat(64),{}]); const {PgAttemptRepository}=await import('../apps/api/src/pg-repository.ts'); const repo=new PgAttemptRepository(pool); const attempt=await repo.claim(j,n); await pool.query('insert into attempt_assets(attempt_id,asset_version_id,logical_name) values($1,$2,$3)',[attempt.id,a,'take']); for (const state of ['leased', 'running', 'unknown', 'failed']) {
  await pool.query('update attempts set state=$2 where id=$1', [attempt.id, state]);
  const unconfirmed = await app.inject({method:'POST',url:`/v1/jobs/${j}/select-output`,payload:{assetVersionId:a,actor:'operator'}});
  assert.equal(unconfirmed.statusCode,409,unconfirmed.body);
  const visible = await app.inject({method:'GET',url:`/v1/jobs/${j}/result`});
  assert.equal(visible.statusCode,200,visible.body);
  assert.equal(visible.json().assets[0].id,a);
  assert.equal(visible.json().assets[0].selectable,false);
}
await pool.query("update attempts set state='succeeded' where id=$1", [attempt.id]);
const confirmed=await app.inject({method:'GET',url:`/v1/jobs/${j}/result`});
assert.equal(confirmed.json().assets[0].selectable,true);
const response=await app.inject({method:'POST',url:`/v1/jobs/${j}/select-output`,payload:{assetVersionId:a,actor:'operator'}}); assert.equal(response.statusCode,200); assert.equal(response.json().asset_version_id,a); const excludedId = randomUUID();
try {
  await pool.query("insert into asset_versions(id,sha256,byte_size,mime_type,storage_key,provenance) values($1,$2,1,'video/mp4','cas/other',$3)", [excludedId,'b'.repeat(64),{}]);
  await pool.query('insert into attempt_assets(attempt_id,asset_version_id,logical_name) values($1,$2,$3)', [attempt.id,excludedId,'excluded']);
  const checkSelection = () => app.inject({method:'POST',url:`/v1/jobs/${j}/select-output`,payload:{assetVersionId:excludedId,actor:'operator'}});
  const readResult = async () => (await app.inject({method:'GET',url:`/v1/jobs/${j}/result`})).json();
  await pool.query('insert into attempt_manifests(attempt_id,manifest_hash,manifest) values($1,$2,$3)', [attempt.id,'c'.repeat(64),{outputs:[{assetVersionId:a}]}]);
  assert.equal((await checkSelection()).statusCode,409);
  let result = await readResult();
  assert.equal(result.assets.find(asset => asset.id === excludedId).selectable,false);
  assert.equal(result.selected_asset_version_id,a);
  for (const manifest of [{outputs:[]}, {outputs:{}}, {outputs:[{assetVersionId:'invalid-uuid'}]}]) {
    await pool.query('update attempt_manifests set manifest=$2 where attempt_id=$1', [attempt.id,manifest]);
    assert.equal((await checkSelection()).statusCode,409);
  }
  await pool.query('update attempt_manifests set manifest=$2 where attempt_id=$1', [attempt.id,{}]);
  assert.equal((await checkSelection()).statusCode,200, 'legacy manifests without outputs preserve linked assets');
  result = await readResult();
  assert.equal(result.assets.find(asset => asset.id === excludedId).selectable,true);
} finally {
  await pool.query('delete from job_selected_outputs where job_id=$1', [j]);
  await pool.query('delete from attempt_manifests where attempt_id=$1', [attempt.id]);
  await pool.query('delete from attempt_assets where attempt_id=$1 and asset_version_id=$2', [attempt.id,excludedId]);
  await pool.query('delete from asset_versions where id=$1', [excludedId]);
}
console.log('OK: final take selection follows manifest outputs and preserves legacy assets'); } finally { await pool.query('delete from job_selected_outputs where job_id=$1',[j]); await pool.query('delete from attempt_assets where attempt_id in(select id from attempts where job_id=$1)',[j]); await pool.query('delete from asset_versions where id=$1',[a]); await pool.query('delete from attempts where job_id=$1',[j]); await pool.query('delete from jobs where id=$1',[j]); await pool.query('delete from nodes where id=$1',[n]); await pool.query('delete from shots where id=$1',[sh]); await pool.query('delete from scenes where id=$1',[s]); await pool.query('delete from projects where id=$1',[p]); await pool.end(); await app.close(); }
