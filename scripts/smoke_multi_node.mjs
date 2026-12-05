import './lib/test-database.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { PgAttemptRepository } from '../apps/api/src/pg-repository.ts';
import { PgNodeRepository } from '../apps/api/src/pg-nodes.ts';
import { probeComfyInventory } from '../apps/worker/src/comfy-inventory.ts';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const attempts = new PgAttemptRepository(pool);
const nodes = new PgNodeRepository(pool);
const [project, scene, shot, a, b] = Array.from({length:5}, () => randomUUID());
const video = 'MiniMaxH3ImageToVideo';
const other = 'MiniMaxH3ReferenceToVideo';
const extra = 'MiniMaxH3MemoryEfficientSageAttentionPatch';
const graph = {H:{class_type:video},S:{class_type:extra}};
const plan = {workflowProfile:{graph,boundary:{mode:'i2va-i2v',h3NodeId:'H'}}};
const servers = [];
async function backend(classes) {
  let status = 200;
  const server = createServer((req, res) => {
    assert.equal(req.url, '/object_info');
    assert.equal(req.headers.authorization, undefined);
    res.writeHead(status);
    res.end(JSON.stringify(Object.fromEntries(classes.map(c => [c,{}]))));
  });
  servers.push(server);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return {url:'http://127.0.0.1:'+server.address().port, fail:() => { status=401; }};
}
async function inventory(service) {
  const {ok,...probe} = await probeComfyInventory(service.url);
  assert.equal(ok,true);
  return {version:1,...probe};
}
async function job(snapshot, adapterId='comfyui') {
  return (await attempts.jobs.create({shotId:shot,idempotencyKey:randomUUID(),planHash:'p',requestHash:'r',plan:snapshot,adapterId})).jobId;
}
async function claim(id,node,proof) {
  return attempts.claim(id,node,60,proof);
}
try {
  await pool.query('insert into projects(id,name) values($1,$2)',[project,'multi-node routing']);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)',[scene,project,'scene']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)',[shot,scene,'shot']);
  const limited = await backend([other,video]);
  const complete = await backend([video,extra]);
  const first = await inventory(limited), second = await inventory(complete);
  assert.notEqual(first.backendId,second.backendId);
  const register = (id,inv) => nodes.register({nodeId:id,instanceId:id,capabilities:{comfyInventory:inv}});
  await register(a,first);
  await register(b,second);
  const id = await job(plan);
  await assert.rejects(attempts.jobs.approve(await job({workflowProfile:{graph:{H:{class_type:video},bad:null}}}),'p','qa'));
  await assert.rejects(attempts.jobs.approve(await job({workflowProfile:{graph:{a:{class_type:'LoadImage'},b:{class_type:'SaveImage'}}}}),'p','qa'));
  const requirements = (await pool.query('select required_capabilities from jobs where id=$1',[id])).rows[0].required_capabilities;
  assert.deepEqual(requirements.comfyInventory.classes,[video,extra].sort());
  await attempts.jobs.approve(id,'p','qa');
  await assert.rejects(claim(id,a,first.probeId),/INVALID_STATE/);
  await assert.rejects(claim(id,b,undefined),/INVALID_STATE/);
  for (const checkedAt of ['broken', new Date(Date.now()-120_000).toISOString(), new Date(Date.now()+120_000).toISOString()]) {
    await register(b,{...second,checkedAt});
    await assert.rejects(claim(id,b,second.probeId),/INVALID_STATE/);
  }
  complete.fail();
  assert.equal((await probeComfyInventory(complete.url)).ok,false);
  await nodes.heartbeat(b,b,{h3:false});
  await assert.rejects(claim(id,b,second.probeId),/INVALID_STATE/);
  const replacement = await backend([video,extra]);
  const next = await inventory(replacement);
  await register(b,{...next,version:'broken'});
  await assert.rejects(claim(id,b,next.probeId),/INVALID_STATE/);
  // Hold a replacement registration open until an old claim is demonstrably
  // waiting on its node lock. Once released, the queued claim must see the
  // replacement, even when both processes use the same logical instance name.
  await register(b,second);
  const newBoot = randomUUID();
  const replacementTx = await pool.connect();
  try {
    await replacementTx.query('begin');
    await replacementTx.query('update nodes set capabilities=$2 where id=$1',[b,{bootId:newBoot,comfyInventory:next}]);
    const pid=(await replacementTx.query('select pg_backend_pid() as pid')).rows[0].pid;
    const pending=assert.rejects(claim(id,b,second.probeId),/INVALID_STATE/);
    let waiting=false;
    for(let i=0;i<100 && !waiting;i++) {
      waiting=(await pool.query('select exists(select 1 from pg_stat_activity where $1=any(pg_blocking_pids(pid))) as waiting',[pid])).rows[0].waiting;
      if(!waiting) await new Promise(resolve=>setTimeout(resolve,10));
    }
    await replacementTx.query('commit');
    await pending;
    assert.ok(waiting,'old claim waited on the replacement transaction');
  } finally { await replacementTx.query('rollback'); replacementTx.release(); }
  await assert.rejects(nodes.heartbeat(b,b,{bootId:randomUUID(),comfyInventory:second}));
  await nodes.heartbeat(b,b,{bootId:newBoot,comfyInventory:next});
  // The old process might have lost its first registration response. Its
  // retry may refresh its own boot but cannot displace the replacement.
  await assert.rejects(nodes.register({nodeId:b,instanceId:b,resumeOnly:true,
    capabilities:{bootId:randomUUID(),comfyInventory:second}}),/NODE_INSTANCE_MISMATCH/);
  await nodes.register({nodeId:b,instanceId:b,resumeOnly:true,
    capabilities:{bootId:newBoot,comfyInventory:next}});
  const granted = await claim(id,b,next.probeId);
  assert.equal(granted.jobId,id);
  await assert.rejects(claim(id,b,next.probeId),/INVALID_STATE/);
  const active = await job(plan);
  await attempts.jobs.approve(active,'p','qa');
  await assert.rejects(claim(active,b,next.probeId),/INVALID_STATE/);
  for (const snapshot of [{},{workflowProfile:{graph:{H:{class_type:video},R:{class_type:other}}}}]) {
    const held = await job(snapshot);
    await assert.rejects(attempts.jobs.approve(held,'p','qa'));
    assert.equal((await pool.query('select count(*)::int as count from attempts where job_id=$1',[held])).rows[0].count,0);
  }
  const text = await job({},'llama.cpp');
  await attempts.jobs.approve(text,'p','qa');
  assert.equal((await attempts.claimNext(a,first.probeId)).jobId,text);
  console.log('OK: isolated inventories, missing variant, malformed/stale/future proof, probe failure, replacement, quarantine, busy node, single delivery, text control');
} finally {
  for (const server of servers) { server.closeAllConnections(); await new Promise(resolve=>server.close(resolve)); }
  for(const table of ['attempts','approvals']) await pool.query('delete from '+table+' where job_id in(select id from jobs where shot_id=$1)',[shot]);
  await pool.query('delete from jobs where shot_id=$1',[shot]);
  await pool.query('delete from nodes where id in ($1,$2)',[a,b]);
  await pool.query('delete from shots where id=$1',[shot]);
  await pool.query('delete from scenes where id=$1',[scene]);
  await pool.query('delete from projects where id=$1',[project]);
  await pool.end();
}
