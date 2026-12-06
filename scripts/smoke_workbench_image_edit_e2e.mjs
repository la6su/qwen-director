import './lib/test-database.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { schema, startImageBackend, startImageWorker, stopWorker } from './lib/qwen-image-worker-fixture.mjs';
import pg from 'pg';
import { canonicalJson } from '../apps/api/src/pg-jobs.ts';
import { comfyReferenceUploadTarget } from '../packages/workflow-adapters/src/comfy-upload.ts';

const tamperPlan = process.argv.includes('--tamper-plan');
const tamperPlanAndHash = process.argv.includes('--tamper-plan-and-hash');
const missingApproval = process.argv.includes('--missing-approval');
const legacyPlanHash = process.argv.includes('--legacy-plan-hash');
const rejectPlan = tamperPlan || tamperPlanAndHash || missingApproval;
const restartAfterSubmit = process.argv.includes('--restart-after-submit');
const naturalLease = process.argv.includes('--natural-lease');
if (naturalLease && !restartAfterSubmit) throw new Error('--natural-lease requires --restart-after-submit');
const expireAfterSubmit = process.argv.includes('--expire-after-submit');
const slowUpload = process.argv.includes('--slow-upload');
if (restartAfterSubmit && (expireAfterSubmit || slowUpload)) throw new Error('--restart-after-submit is incompatible with --expire-after-submit and --slow-upload');

process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';
const root = await mkdtemp(join(tmpdir(), 'qwendirector-qwen-edit-e2e-'));
process.env.QWEN_ASSET_ROOT = root;

const assetA = Buffer.from(`base-image-${randomUUID()}`);
const assetB = Buffer.from(`reference-image-${randomUUID()}`);
const outputBytes = Buffer.from(`qwen-edit-output-${randomUUID()}`);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const inputRoot = join(root, 'comfy-input');
let stagedInputs = [];
const mock = await startImageBackend({ files: { 'edited.png': outputBytes }, holdHistory: restartAfterSubmit, onSubmit: async ({ prompt }) => {
  stagedInputs = await Promise.all(['1', '2'].map(id => readFile(join(inputRoot, prompt[id].inputs.image))));
} });
const comfyUrl = mock.url;
process.env.COMFYUI_URL = comfyUrl;
process.env.QWEN_LLAMA_URL = comfyUrl;
delete process.env.QWEN_TLS_CERT_FILE;
delete process.env.QWEN_TLS_KEY_FILE;
delete process.env.QWEN_API_TOKEN;
const { app } = await import('../apps/api/src/index.ts');
const pool = new pg.Pool({ connectionString:process.env.DATABASE_URL });
let inputMarker;
let heartbeatRejected = false;
let claimedAgain = false;
let firstBootId;
let firstProbeId;
let replacementProbeId;
let replacementClaimedEmpty = false;
if (restartAfterSubmit) {
  app.addHook('onResponse', async (request, reply) => {
    if (request.body?.nodeId !== ids.node) return;
    if (request.routeOptions.url === '/v1/nodes/register' && reply.statusCode === 200) {
      const { bootId, comfyInventory } = request.body.capabilities;
      const probeId = comfyInventory?.probeId;
      if (!firstBootId) {
        firstBootId = bootId;
        firstProbeId = probeId;
      } else if (bootId && bootId !== firstBootId && probeId && probeId !== firstProbeId) {
        replacementProbeId = probeId;
      }
    }
    if (request.routeOptions.url === '/v1/worker/claim' && reply.statusCode === 204 &&
        replacementProbeId && request.body.comfyProbeId === replacementProbeId) replacementClaimedEmpty = true;
  });
}
if (expireAfterSubmit) {
  app.addHook('preHandler', async (request) => {
    if (request.routeOptions.url !== '/v1/attempts/:attemptId/heartbeat' ||
        !mock.submittedAttemptId || request.params.attemptId !== mock.submittedAttemptId || inputMarker) return;
    const directory = join(inputRoot, 'qwendirector_refs', mock.submittedAttemptId);
    await mkdir(directory, { recursive:true });
    inputMarker = join(directory, 'fixture.txt');
    await writeFile(inputMarker, 'submitted input');
    const expired = await pool.query(
      "update attempts set lease_expires_at = clock_timestamp() - interval '1 second' where id=$1 and job_id=$2 and node_id=$3",
      [mock.submittedAttemptId, ids.job, ids.node],
    );
    assert.equal(expired.rowCount, 1);
  });
  // This worker issues its next claim only after the attempt's finally block.
  app.addHook('onResponse', async (request, reply) => {
    if (inputMarker && request.routeOptions.url === '/v1/attempts/:attemptId/heartbeat' &&
        request.params.attemptId === mock.submittedAttemptId && reply.statusCode === 409) heartbeatRejected = true;
    if (heartbeatRejected && request.routeOptions.url === '/v1/worker/claim' &&
        request.body.nodeId === ids.node && reply.statusCode === 204) claimedAgain = true;
  });
}
let delayedUploads = 0;
if (slowUpload) {
  app.addHook('preHandler', async (request) => {
    if (request.routeOptions.url !== '/v1/attempts/:attemptId/assets') return;
    delayedUploads++;
    await new Promise((resolve) => setTimeout(resolve, 62500));
  });
}
const apiUrl = await app.listen({ host:'127.0.0.1', port:0 });
const ids = { project:randomUUID(), scene:randomUUID(), shot:randomUUID(), inputA:undefined, inputB:undefined, output:undefined, job:undefined, profile:`qwen-edit-e2e-${randomUUID()}`, node:randomUUID() };
const workers = [];
let workerLogs = '';

function startWorker(env) {
  const child = startImageWorker(env, chunk => { workerLogs=(workerLogs+chunk.toString()).slice(-5000); });
  workers.push(child);
  return child;
}

async function waitFor(predicate, message, timeoutMs = 30000, pollMs = 50) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  throw new Error(`${message}${workerLogs ? `\nworker: ${workerLogs.slice(-3000)}` : ''}`);
}

try {
  await pool.query('insert into projects(id,name) values($1,$2)',[ids.project,'qwen-edit-worker-e2e']);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)',[ids.scene,ids.project,'scene']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)',[ids.shot,ids.scene,'shot']);
  const importAsset = async (logicalName, bytes) => {
    const response = await app.inject({ method:'POST', url:'/v1/assets/import', payload:{ logicalName, sha256:digest(bytes), mimeType:'image/png', contentBase64:bytes.toString('base64'), actor:'smoke-test', assetKind:'reference' } });
    assert.equal(response.statusCode,201,response.body);
    return response.json().assetVersionId;
  };
  ids.inputA = await importAsset('base.png',assetA);
  ids.inputB = await importAsset('reference.png',assetB);

  // IDs are intentionally opposite numeric/node enumeration order. Binding must follow image_1/image_2 semantics.
  const graph = {
    '1':{ class_type:'LoadImage', inputs:{ image:'placeholder-second.png' } },
    '2':{ class_type:'LoadImage', inputs:{ image:'placeholder-first.png' } },
    '3':{ class_type:'TextEncodeQwenImage21', inputs:{ clip:['5',0], prompt:'template prompt', negative_prompt:'', resolution:1024, 'images.image_1':['2',0], 'images.image_2':['1',0], vae:['4',0] } },
    '4':{ class_type:'VAELoader', inputs:{ vae_name:'qwen_image_2.1_vae_bf16.safetensors' } },
    '5':{ class_type:'CLIPLoader', inputs:{ clip_name:'qwen3.5_9b_qwen_image_2.1_pe_i2i.int8_convrot.safetensors', type:'qwen_image' } },
    '6':{ class_type:'UNETLoader', inputs:{ unet_name:'qwen_image_2.1_int8_convrot.safetensors', weight_dtype:'default' } },
    '10':{ class_type:'VAEEncode', inputs:{ pixels:['2',0], vae:['4',0] } },
    '7':{ class_type:'KSampler', inputs:{ model:['6',0], seed:27, steps:30, cfg:1, sampler_name:'euler', scheduler:'simple', positive:['3',0], negative:['3',1], latent_image:['10',0], denoise:0.52 } },
    '8':{ class_type:'VAEDecode', inputs:{ samples:['7',0], vae:['4',0] } },
    '9':{ class_type:'SaveImageAdvanced', inputs:{ images:['8',0], filename_prefix:'template', format:'png', 'format.bit_depth':'8-bit', 'format.input_color_space':'sRGB' } },
  };
  const saved = await app.inject({ method:'POST', url:'/v1/workbenches/profiles', payload:{ id:ids.profile, name:'Qwen image edit worker E2E', kind:'image-edit', graph, imageNodeIds:['2','1'], outputBindings:{ '9':'image' } } });
  assert.equal(saved.statusCode,201,saved.body);
  assert.deepEqual(saved.json().reference_bindings.imageNodeIds,['2','1']);
  const activated = await app.inject({ method:'POST', url:`/v1/workbenches/profiles/${ids.profile}/activate` });
  assert.equal(activated.statusCode,200,activated.body);

  const request = {
    project:'qwen-edit-worker-e2e', scene:'scene', shot:'shot', projectId:ids.project, sceneId:ids.scene, shotId:ids.shot,
    idempotencyKey:`qwen-edit-e2e-${randomUUID()}`, prompt:'Preserve the room layout and edit the monitor contents into a coherent digital world.',
    action:'Replace only the active display image with an immersive 3D world.', composition:'Keep the room composition from Picture 1.',
    adapterId:'comfyui', workflowProfileId:ids.profile, seed:42, width:768, height:512,
    references:[{ assetVersionId:ids.inputA, filename:'base.png', type:'image', role:'picture' },{ assetVersionId:ids.inputB, filename:'reference.png', type:'image', role:'layout' }],
  };
  const submit = payload => app.inject({method:'POST',url:'/v1/director/jobs',payload});
  const created = await submit(request);
  assert.equal(created.statusCode,201,created.body);
  ids.job = created.json().jobId;
  const plan = (await pool.query('select plan_json from jobs where id=$1',[ids.job])).rows[0].plan_json;
  assert.deepEqual(plan.workflowProfile.referenceBindings.imageNodeIds,['2','1']);
  assert.equal(digest(Buffer.from(canonicalJson(plan))),created.json().planHash);
  assert.deepEqual(created.json().imageExecution,plan.imageExecution);
  assert.equal(plan.imageExecution.seed,42);
  assert.equal(plan.imageExecution.canvas.source,'input-image');
  assert.equal(plan.imageExecution.canvas.overrideIgnored,true);
  assert.equal(plan.imageExecution.promptSource,'direct');
  assert.equal(plan.workflowProfile.graph['7'].inputs.seed,27);
  const queued = await app.inject({method:'GET',url:'/v1/jobs'});
  assert.deepEqual(queued.json().jobs.find(j=>j.id===ids.job).image_execution,plan.imageExecution);
  const invalid = await submit({...request,idempotencyKey:randomUUID(),seed:'42'});
  assert.equal(invalid.statusCode,400);
  assert.equal(invalid.json().code,'IMAGE_EXECUTION_INVALID_SEED');
  // Exercise rejection through the public HTTP endpoint before any worker submission.
  const base = JSON.parse(await readFile(new URL('../workflows/qwen_image_2.1_text_to_image.api.json', import.meta.url), 'utf8'));
  const linked = structuredClone(base);
  linked.seedInput = {class_type:'PrimitiveInt', inputs:{value:27}};
  linked['7'].inputs.seed = ['seedInput',0];
  const twoSamplers = structuredClone(base);
  twoSamplers.second = structuredClone(base['7']);
  twoSamplers.second.inputs.latent_image = ['7',0];
  twoSamplers['8'].inputs.samples = ['second',0];
  for (const [workflow, code] of [[linked,'IMAGE_EXECUTION_LINKED_SEED'],[twoSamplers,'IMAGE_EXECUTION_AMBIGUOUS_SAMPLER']]) {
    const rejected = await fetch(apiUrl + '/v1/director/jobs', {
      method:'POST', headers:{'content-type':'application/json'},
      body:JSON.stringify({...request, workflowProfileId:undefined, workflow, workflowReferenceBindings:{workbenchKind:'image-generate'},
        references:[], composition:'', idempotencyKey:randomUUID()}),
    });
    const error = await rejected.json();
    assert.equal(rejected.status,400,JSON.stringify(error));
    assert.equal(error.code,code);
  }
  assert.equal((await pool.query('select count(*)::int as n from jobs where shot_id=$1',[ids.shot])).rows[0].n,1);
  assert.equal(mock.submissions.length,0);
  const revision = structuredClone(graph);
  revision['7'].inputs.steps = 9;
  const reimport = await app.inject({method:'POST',url:'/v1/workbenches/profiles',payload:{id:ids.profile,name:'updated',kind:'image-edit',graph:revision,imageNodeIds:['2','1'],outputBindings:{'9':'image'}}});
  assert.equal(reimport.statusCode,201,reimport.body);
  const replay = await submit(request);
  assert.equal(replay.json().replayed,true);
  assert.deepEqual(replay.json().imageExecution,plan.imageExecution);
  assert.equal(replay.json().planHash,created.json().planHash);
  assert.match(plan.prompt,/Use Picture 1 as the base image to edit/);
  const approval = await app.inject({ method:'POST', url:`/v1/jobs/${ids.job}/approve`, payload:{ planHash:created.json().planHash, actor:'smoke-test', retryBudget:0 } });
  assert.equal(approval.statusCode,200,approval.body);
  assert.equal(approval.json().state,'queued');
  if (tamperPlan) await pool.query("update jobs set plan_json=jsonb_set(plan_json, '{workflowProfile,graph,7,inputs,steps}', '31'::jsonb) where id=$1", [ids.job]);
  if (tamperPlanAndHash) {
    const changed = structuredClone(plan); changed.workflowProfile.graph['7'].inputs.steps = 31;
    await pool.query('update jobs set plan_json=$2, plan_hash=$3 where id=$1', [ids.job, changed, digest(Buffer.from(canonicalJson(changed)))]);
  }
  if (missingApproval) await pool.query('delete from approvals where job_id=$1', [ids.job]);
  if (legacyPlanHash) await pool.query("update jobs set plan_hash='legacy-opaque', required_capabilities=required_capabilities-'planIntegrityVersion' where id=$1", [ids.job]);

  // A worker with the right node classes but without snapshot support must wait.
  const oldNode = randomUUID();
  const probeId = randomUUID();
  try {
    const registered = await app.inject({method:'POST',url:'/v1/nodes/register',payload:{nodeId:oldNode,instanceId:'old-image-worker',capabilities:{comfyInventory:{version:1,probeId,backendId:'f'.repeat(64),checkedAt:new Date().toISOString(),classes:Object.keys(schema).sort()}}}});
    assert.equal(registered.statusCode,200,registered.body);
    const routing = await app.inject({url:`/v1/jobs/${ids.job}/routing`});
    assert.equal(routing.json().nodes.find(n=>n.nodeId===oldNode || n.instanceId==='old-image-worker')?.reason,'missing_capabilities',routing.body);
    const claimed = await app.inject({method:'POST',url:'/v1/worker/claim',payload:{nodeId:oldNode,comfyProbeId:probeId}});
    assert.equal(claimed.statusCode,204,claimed.body);
  } finally { await pool.query('delete from nodes where id=$1',[oldNode]); }
  await mkdir(inputRoot);
  const workerEnv = {
    PATH:process.env.PATH, TMPDIR:root, QWEN_API_BASE_URL:apiUrl,
    QWEN_NODE_ID:ids.node, QWEN_INSTANCE_ID:'qwen-edit-worker-e2e', QWEN_WORKER_POLL_MS:'20',
    QWEN_COMFY_POLL_MS:'10', QWEN_COMFY_TIMEOUT_MS:'10000', QWEN_ASSET_ROOT:root,
    QWEN_COMFY_INPUT_ROOT:inputRoot, QWEN_API_AUTOSTART:'false', COMFYUI_URL:comfyUrl, QWEN_LLAMA_URL:comfyUrl,
  };
  const worker = startWorker(workerEnv);

  if (rejectPlan) {
    await waitFor(async () => (await pool.query('select state from jobs where id=$1',[ids.job])).rows[0]?.state === 'failed', 'tampered plan was not rejected');
    assert.equal(mock.submissions.length,0);
    const attempt = (await pool.query('select error_detail from attempts where job_id=$1',[ids.job])).rows[0];
    assert.match(JSON.stringify(attempt.error_detail),/IMAGE_EXECUTION_PLAN_HASH_MISMATCH/);
    console.log('OK: changed approved image plan rejected before ComfyUI submit');
  } else if (restartAfterSubmit) {
    await waitFor(() => mock.heldHistoryResponse && !mock.heldHistoryResponse.destroyed, 'worker A did not poll the submitted backend run');
    assert.ok(firstBootId);
    assert.ok(firstProbeId);
    assert.equal(mock.submissions.length, 1);
    const exited = once(worker, 'exit');
    assert.ok(worker.kill('SIGKILL'));
    assert.deepEqual(await exited, [null, 'SIGKILL']);
    mock.heldHistoryResponse.destroy();

    if (naturalLease) {
      const remainingLeaseMs = async () => {
        const { rows } = await pool.query(`
          select extract(epoch from (lease_expires_at - clock_timestamp()))::float8 * 1000 as remaining_ms
          from attempts where id=$1 and job_id=$2 and node_id=$3 and state in ('leased','running')
        `, [mock.submittedAttemptId, ids.job, ids.node]);
        assert.equal(rows.length, 1, 'expected a live attempt belonging to worker A');
        assert.ok(Number.isFinite(rows[0].remaining_ms));
        return rows[0].remaining_ms;
      };
      const remaining = await remainingLeaseMs();
      assert.ok(remaining > 30000, `expected over half of the 60s lease after SIGKILL, got ${remaining}ms`);
      const early = await app.inject({ method:'POST', url:'/v1/admin/reconcile' });
      assert.equal(early.statusCode, 200, early.body);
      assert.ok(!early.json().attempts.includes(mock.submittedAttemptId), early.body);
      await waitFor(async () => (await remainingLeaseMs()) < 0,
        'worker A lease remained active for 90s after SIGKILL', 90000, 1000);
    } else {
      const expired = await pool.query(
        "update attempts set lease_expires_at = clock_timestamp() - interval '1 second' where id=$1 and job_id=$2 and node_id=$3 and state in ('leased','running')",
        [mock.submittedAttemptId, ids.job, ids.node],
      );
      assert.equal(expired.rowCount, 1);
    }
    const reconciled = await app.inject({ method:'POST', url:'/v1/admin/reconcile' });
    assert.equal(reconciled.statusCode, 200, reconciled.body);
    assert.ok(reconciled.json().attempts.includes(mock.submittedAttemptId), reconciled.body);
    startWorker(workerEnv);
    await waitFor(() => replacementClaimedEmpty, 'worker B did not register a new boot and receive an empty claim with its probe');
    assert.equal(mock.outputRequests, 0);
  } else if (expireAfterSubmit) {
    await waitFor(() => claimedAgain, 'worker did not return to claim after lease loss');
  }
  if (!rejectPlan) {
  if (expireAfterSubmit || restartAfterSubmit) {
    const { rows } = await pool.query(`
      select a.id, a.state, a.error_detail, j.state as job_state,
        (select count(*)::int from attempt_manifests where attempt_id=a.id) as manifests
      from attempts a join jobs j on j.id=a.job_id where j.id=$1
    `, [ids.job]);
    assert.equal(rows.length, 1);
    const [attempt] = rows;
    assert.equal(attempt.id, mock.submittedAttemptId);
    assert.deepEqual([attempt.state, attempt.job_state, attempt.manifests], ['unknown', 'reconciling', 0]);
    if (expireAfterSubmit) {
      assert.match(attempt.error_detail, /externalRunId=mock-qwen-edit-run$/);
      assert.equal(await readFile(inputMarker, 'utf8'), 'submitted input');
    }
  } else {
    const finalState = await waitFor(async()=>{
      const row=(await pool.query('select state from jobs where id=$1',[ids.job])).rows[0];
      return ['succeeded','failed','cancelled'].includes(row?.state) ? row.state : undefined;
    },'Qwen image-edit worker did not reach a terminal job state', slowUpload ? 95000 : 30000);
    if (finalState !== 'succeeded') throw new Error(`QWEN_IMAGE_EDIT_E2E_${finalState}${workerLogs ? `\nworker: ${workerLogs}` : ''}`);
  }

  const targetA = comfyReferenceUploadTarget({ attemptId:(await pool.query('select id from attempts where job_id=$1',[ids.job])).rows[0].id, assetVersionId:ids.inputA, role:'picture', index:0, filename:'base.png' });
  const targetB = comfyReferenceUploadTarget({ attemptId:(await pool.query('select id from attempts where job_id=$1',[ids.job])).rows[0].id, assetVersionId:ids.inputB, role:'layout', index:1, filename:'reference.png' });
  assert.equal(mock.submissions.length, 1);
  const submittedWorkflow = mock.submissions[0].prompt;
  assert.equal(submittedWorkflow['7'].inputs.seed,42);
  assert.equal(submittedWorkflow['7'].inputs.steps,30);
  assert.deepEqual(submittedWorkflow['7'].inputs.latent_image,['10',0]);
  assert.deepEqual(submittedWorkflow['10'].inputs.pixels,['2',0]);
  if (slowUpload) assert.equal(delayedUploads, 1);
  assert.equal(mock.uploads.length,0);
  assert.ok(stagedInputs.some((item)=>item.equals(assetA)),'worker stages the selected base AssetVersion bytes');
  assert.ok(stagedInputs.some((item)=>item.equals(assetB)),'worker stages the additional reference AssetVersion bytes');
  assert.equal(submittedWorkflow['2'].inputs.image,`${targetA.subfolder}/${targetA.filename}`,'first selected image reaches the node wired to encoder image_1');
  assert.equal(submittedWorkflow['1'].inputs.image,`${targetB.subfolder}/${targetB.filename}`,'second selected image reaches the node wired to encoder image_2');
  assert.match(submittedWorkflow['3'].inputs.prompt,/Use Picture 1 as the base image to edit/);
  assert.match(submittedWorkflow['3'].inputs.prompt,/room layout and edit the monitor contents/);
  assert.deepEqual(submittedWorkflow['3'].inputs['images.image_1'],['2',0]);
  assert.deepEqual(submittedWorkflow['3'].inputs['images.image_2'],['1',0]);
  assert.equal(submittedWorkflow['9'].inputs.filename_prefix,`qwendirector/${ids.job}`);

  if (restartAfterSubmit) {
    // A crash before a durable receipt write leaves the backend-assigned ID unproven.
    const leaseMode = naturalLease ? 'natural lease expiry' : 'forced lease expiry';
    console.log(`OK: worker killed after submit; ${leaseMode}; replacement registered and claimed idle; one submit, one unknown attempt, job reconciling, zero manifests`);
  } else if (expireAfterSubmit) {
    console.log('OK: expired lease after one ComfyUI submit preserves the backend receipt and staged inputs through worker cleanup');
  } else {
    const result = await app.inject({ method:'GET', url:`/v1/jobs/${ids.job}/result` });
    assert.equal(result.statusCode,200,result.body);
    assert.deepEqual(result.json().manifest.executionEvidence.settings,{seed:42});
    const output = result.json().manifest.outputs[0];
    ids.output = output.assetVersionId;
    assert.equal(output.mimeType,'image/png');
    assert.equal(output.slot,'image');
    assert.equal(output.provenance.outputNodeId,'9');
    const stored = await app.inject({ method:'GET', url:`/v1/assets/${ids.output}` });
    assert.equal(stored.statusCode,200);
    assert.deepEqual(Buffer.from(stored.rawPayload),outputBytes);
    console.log('OK: approved Qwen image-edit job → ordered AssetVersion injection → mocked ComfyUI → durable CAS image manifest');
  }
  }
} finally {
  await Promise.all(workers.map(stopWorker));
  if (ids.job) {
    await pool.query('delete from attempt_manifests where attempt_id in(select id from attempts where job_id=$1)',[ids.job]);
    await pool.query('delete from attempt_assets where attempt_id in(select id from attempts where job_id=$1)',[ids.job]);
    await pool.query('delete from attempts where job_id=$1',[ids.job]);
    await pool.query('delete from approvals where job_id=$1',[ids.job]);
    await pool.query('delete from jobs where id=$1',[ids.job]);
  }
  await pool.query('delete from workflow_profiles where id=$1',[ids.profile]);
  await pool.query('delete from nodes where id=$1',[ids.node]);
  await pool.query('delete from shots where id=$1',[ids.shot]);
  await pool.query('delete from scenes where id=$1',[ids.scene]);
  await pool.query('delete from projects where id=$1',[ids.project]);
  const assetIds=[ids.inputA,ids.inputB,ids.output].filter(Boolean);
  if (assetIds.length) await pool.query('delete from asset_versions where id=any($1::uuid[])',[assetIds]);
  await pool.end();
  await app.close();
  await mock.close();
  await rm(root,{recursive:true,force:true});
}
