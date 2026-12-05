import './lib/test-database.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { execute } from '../apps/worker/src/executor.ts';
import { HttpExecutionHooks } from '../apps/worker/src/http-hooks.ts';
import { PgAttemptRepository } from '../apps/api/src/pg-repository.ts';

process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';
const { app } = await import('../apps/api/src/index.ts');
const pool = new pg.Pool({connectionString: process.env.DATABASE_URL});
const [project, scene, shot, job, node] = Array.from({length: 5}, () => randomUUID());
const jobs = [job];
const nodes = [node];
try {
  await pool.query('insert into projects(id,name) values($1,$2)', [project,'reconcile']);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [scene,project,'scene']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)', [shot,scene,'shot']);
  await pool.query("insert into nodes(id,instance_id,capabilities,status,heartbeat_at) values($1,$2,'{}','online',now())", [node,node]);
  await pool.query("insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash) values($1,$2,'queued','p','k','r')", [job,shot]);
  const repo = new PgAttemptRepository(pool);
  const attempt = await repo.claim(job,node,10);
  const pulse = (sequence, fencingToken = attempt.fencingToken) => app.inject({
    method:'POST', url:'/v1/attempts/' + attempt.id + '/heartbeat', payload:{fencingToken, sequence},
  });
  const readAttempt = async () => (await pool.query(
    'select state, heartbeat_seq, lease_expires_at::text as deadline from attempts where id=$1', [attempt.id],
  )).rows[0];

  const original = await readAttempt();
  const simultaneous = await Promise.all([pulse(1), pulse(1)]);
  assert.deepEqual(simultaneous.map(r => r.statusCode).sort(), [200,409]);
  const live = await readAttempt();
  assert.ok(Date.parse(live.deadline) > Date.parse(original.deadline));
  assert.equal(live.state,'running');
  assert.equal(Number(live.heartbeat_seq),1);
  assert.equal((await pulse(2, attempt.fencingToken + 1)).statusCode,409);
  assert.deepEqual(await readAttempt(),live);

  // The competing transaction only locks the row. A predicate checked before
  // the wait can therefore become stale without the row version changing.
  const blocker = await pool.connect();
  let pending;
  let before;
  try {
    await pool.query("update attempts set lease_expires_at=clock_timestamp()+interval '2 seconds' where id=$1", [attempt.id]);
    await blocker.query('begin');
    await blocker.query('select id from attempts where id=$1 for update', [attempt.id]);
    before = await readAttempt();
    const {pid} = (await blocker.query('select pg_backend_pid() as pid')).rows[0];
    pending = Promise.resolve(pulse(2));
    let blocked = false;
    for (let i=0; i<100 && !blocked; i++) {
      blocked = (await pool.query(
        'select exists(select from pg_stat_activity where $1=any(pg_blocking_pids(pid))) as blocked', [pid],
      )).rows[0].blocked;
      if (!blocked) await delay(10);
    }
    assert.ok(blocked, 'heartbeat must reach the row lock before expiry');
    const {remaining} = (await blocker.query(
      'select extract(epoch from lease_expires_at-clock_timestamp())::float8 as remaining from attempts where id=$1', [attempt.id],
    )).rows[0];
    assert.ok(remaining > 0, 'heartbeat was still eligible while waiting');
    await blocker.query('select pg_sleep($1)', [remaining]);
  } finally {
    await blocker.query('rollback');
    blocker.release();
  }
  for (const response of [await pending, await pulse(3)]) {
    assert.equal(response.statusCode,409);
    assert.equal(response.json().code,'FENCING_REJECTED_OR_STALE_HEARTBEAT');
  }
  assert.deepEqual(await readAttempt(),before, 'rejected heartbeats must preserve the expired attempt');
  const staleFailure = await app.inject({method:'POST',url:'/v1/attempts/'+attempt.id+'/cancel',payload:{
    fencingToken:attempt.fencingToken,error:'HEARTBEAT_FAILED_409',
  }});
  assert.equal(staleFailure.statusCode,409);
  assert.deepEqual(await readAttempt(),before);
  const reconciled = await app.inject({method:'POST', url:'/v1/admin/reconcile'});
  assert.equal(reconciled.statusCode,200);
  assert.equal(reconciled.json().reconciled,1);
  assert.equal((await readAttempt()).state,'unknown');
  assert.equal((await pool.query('select state from jobs where id=$1',[job])).rows[0].state,'reconciling');
  assert.equal((await pulse(4)).statusCode,409);
  // Run the real worker executor and HTTP hooks around the submission boundary.
  const apiUrl = await app.listen({host:'127.0.0.1',port:0});
  for (const stage of ['prepare','heartbeat','failure-report']) {
    const jobId = randomUUID(), nodeId = randomUUID(), runId = randomUUID();
    jobs.push(jobId);
    nodes.push(nodeId);
    await pool.query("insert into nodes(id,instance_id,capabilities,status,heartbeat_at) values($1,$2,'{}','online',now())",[nodeId,nodeId]);
    await pool.query("insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash) values($1,$2,'queued','p',$3,'r')",[jobId,shot,jobId]);
    const lease = await repo.claim(jobId,nodeId);
    const ctx = {jobId,attemptId:lease.id,planHash:lease.planHash,fencingToken:lease.fencingToken};
    const expire = () => pool.query("update attempts set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",[lease.id]);
    let submissions = 0;
    const adapter = {
      async prepare() { if (stage === 'prepare') await expire(); },
      async submit() {
        submissions++;
        if (stage === 'heartbeat') {
          await expire();
          await repo.reconcileExpired(); // The sweep wins before the receipt reaches the worker.
        }
        return {externalRunId:runId};
      },
      async poll() {
        assert.equal(stage,'failure-report');
        await expire(); // The previous heartbeat was live when the poll started.
        return {state:'failed',error:'fixture backend error'};
      },
      async collect() { assert.fail('uncertain attempts cannot deliver a result'); },
    };
    await assert.rejects(execute(ctx,adapter,new HttpExecutionHooks(apiUrl)),{code:'EXTERNAL_SUBMIT_UNKNOWN'});
    assert.equal(submissions,stage === 'prepare' ? 0 : 1);
    const {rows:[outcome]} = await pool.query(
      'select a.state,a.error_detail,j.state as job_state from attempts a join jobs j on j.id=a.job_id where a.id=$1',[lease.id]);
    assert.deepEqual([outcome.state,outcome.job_state],['unknown','reconciling']);
    if (stage === 'prepare') assert.doesNotMatch(outcome.error_detail,/externalRunId=/);
    else assert.ok(outcome.error_detail.endsWith('externalRunId='+runId));
    await assert.rejects(repo.markUnknown(lease.id,lease.fencingToken,'late duplicate','other-run'),/FENCING_REJECTED/);
  }
  const commitJob = randomUUID();
  jobs.push(commitJob);
  await pool.query("insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash) values($1,$2,'queued','p',$3,'r')", [commitJob,shot,commitJob]);
  const commitNode = randomUUID();
  nodes.push(commitNode);
  await pool.query("insert into nodes(id,instance_id,capabilities,status,heartbeat_at) values($1,$2,'{}','online',now())", [commitNode,commitNode]);
  const commitAttempt = await repo.claim(commitJob,commitNode,10);
  await pool.query("update attempts set lease_expires_at=clock_timestamp()+interval '2 seconds' where id=$1", [commitAttempt.id]);
  const commitBlocker = await pool.connect();
  let pendingCommit;
  try {
    await commitBlocker.query('begin');
    await commitBlocker.query('select id from attempts where id=$1 for update', [commitAttempt.id]);
    const {pid} = (await commitBlocker.query('select pg_backend_pid() as pid')).rows[0];
    pendingCommit = app.inject({method:'POST',url:'/v1/attempts/'+commitAttempt.id+'/commit',payload:{
      fencingToken:commitAttempt.fencingToken,manifest:{outputs:[]},
    }});
    let blocked = false;
    for (let i=0; i<100 && !blocked; i++) {
      blocked = (await pool.query('select exists(select from pg_stat_activity where $1=any(pg_blocking_pids(pid))) as blocked', [pid])).rows[0].blocked;
      if (!blocked) await delay(10);
    }
    assert.ok(blocked, 'commit must wait for the attempt lock before expiry');
    const {remaining} = (await commitBlocker.query(
      'select extract(epoch from lease_expires_at-clock_timestamp())::float8 as remaining from attempts where id=$1', [commitAttempt.id],
    )).rows[0];
    assert.ok(remaining > 0, 'commit started while the lease was valid');
    await commitBlocker.query('select pg_sleep($1)', [remaining + 0.1]);
  } finally {
    await commitBlocker.query('rollback');
    commitBlocker.release();
  }
  const rejectedCommit = await pendingCommit;
  assert.equal(rejectedCommit.statusCode,409,rejectedCommit.body);
  const commitState = await pool.query(
    'select a.state as attempt_state,j.state as job_state,(select count(*)::int from attempt_manifests where attempt_id=a.id) as manifests from attempts a join jobs j on j.id=a.job_id where a.id=$1', [commitAttempt.id],
  );
  assert.deepEqual(commitState.rows[0], {attempt_state:'leased',job_state:'leased',manifests:0});
  console.log('OK: lease expiry across row locks, delayed failure and reconciliation with the original backend receipt');
} finally {
  await pool.query('delete from attempts where job_id=any($1::uuid[])',[jobs]);
  await pool.query('delete from jobs where id=any($1::uuid[])',[jobs]);
  await pool.query('delete from nodes where id=any($1::uuid[])',[nodes]);
  await pool.query('delete from shots where id=$1',[shot]);
  await pool.query('delete from scenes where id=$1',[scene]);
  await pool.query('delete from projects where id=$1',[project]);
  await pool.end();
  await app.close();
}
