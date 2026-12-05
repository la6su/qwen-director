import './lib/test-database.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { startImageBackend, startImageWorker, stopWorker } from './lib/qwen-image-worker-fixture.mjs';
import { WORKBENCH_WORKFLOW_SPECS } from '../packages/workflow-adapters/src/workbench-catalog.ts';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = name => Buffer.from(name + '-' + randomUUID());
const input = bytes('composition'), fresh = bytes('generated'), reused = bytes('existing'), other = bytes('other-reference');
const mock = await startImageBackend({ files: { 'existing.png': reused, 'layout.png': fresh } });
const root = await mkdtemp(join(tmpdir(), 'qd-layout-e2e-'));
Object.assign(process.env, {
  QWEN_STORAGE: 'postgres', QWEN_API_AUTOSTART: 'false', QWEN_ASSET_ROOT: root,
  COMFYUI_URL: mock.url, QWEN_LLAMA_URL: mock.url,
});
delete process.env.QWEN_API_TOKEN;
delete process.env.QWEN_TLS_CERT_FILE;
delete process.env.QWEN_TLS_KEY_FILE;
const { app } = await import('../apps/api/src/index.ts');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const profileId = 'layout-e2e-' + randomUUID();
const nodeId = randomUUID();
let worker, job;
try {
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  async function json(path, payload, expected = 200) {
    const response = await fetch(base + path, {
      method: payload === undefined ? 'GET' : 'POST',
      ...(payload === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }),
      signal: AbortSignal.timeout(5000),
    });
    const data = await response.json();
    assert.equal(response.status, expected, path + ' ' + JSON.stringify(data));
    return data;
  }
  async function importAsset(content, logicalName, assetKind, parents = []) {
    const result = await json('/v1/assets/import', { logicalName, sha256: digest(content), mimeType: 'image/png',
      contentBase64: content.toString('base64'), actor: 'smoke', assetKind, derivedFromAssetVersionIds: parents }, 201);
    return result.assetVersionId;
  }
  const inputId = await importAsset(input, 'composition.png', 'reference');
  const otherId = await importAsset(other, 'other.png', 'reference');
  const reusedId = await importAsset(reused, 'existing.png', 'prop', [otherId]);
  const original = await json('/v1/assets/' + reusedId + '/lineage');

  const graph = JSON.parse(await readFile(new URL('../workflows/' + WORKBENCH_WORKFLOW_SPECS.layout.fileName, import.meta.url), 'utf8'));
  const validated = await json('/v1/workbenches/validate', { kind: 'layout', graph });
  assert.equal(validated.accepted, true);
  assert.equal(validated.imageNodeIds.length, 1);
  const [inputNode] = validated.imageNodeIds;
  assert.deepEqual(Object.values(validated.outputBindings), ['layout']);
  const [saver] = Object.keys(validated.outputBindings);
  const profile = await json('/v1/workbenches/profiles', { id: profileId, name: 'Layout smoke', kind: 'layout', graph }, 201);
  assert.equal(profile.graph_hash, validated.digest);
  const active = await json('/v1/workbenches/profiles/' + profileId + '/activate', {});
  assert.equal(active.active, true);
  assert.equal(active.executableGraphHash, validated.digest);
  const prompt = 'Frame the footbridge ' + randomUUID();
  const composition = 'Keep the distant arch in the upper left.';
  const reference = { assetVersionId: inputId, type: 'image', role: 'layout', filename: 'composition.png' };
  const brief = { project: 'Layout smoke', scene: 'Bridge', shot: 'Approach', workflowProfileId: profileId,
    adapterId: 'comfyui', references: [reference], prompt, composition };
  const missing = await json('/v1/director/jobs', { ...brief, references: [] }, 400);
  assert.equal(missing.code, 'WORKBENCH_IMAGE_REFERENCE_COUNT_MISMATCH');
  job = await json('/v1/director/jobs', brief, 201);
  const jobUrl = '/v1/jobs/' + job.jobId;
  const { rows: [{ plan_json: plan }] } = await pool.query('select plan_json from jobs where id=$1', [job.jobId]);
  assert.deepEqual(plan.references, [reference]);
  assert.equal(plan.workflowProfile.boundary.workbenchKind, 'layout');
  assert.equal(plan.workflowProfile.graphHash, validated.digest);
  await json(jobUrl + '/approve', { planHash: job.planHash, actor: 'smoke', retryBudget: 0 });
  let log = '';
  worker = startImageWorker({
    PATH: process.env.PATH, TMPDIR: root, QWEN_API_BASE_URL: base, QWEN_NODE_ID: nodeId,
    QWEN_INSTANCE_ID: profileId, QWEN_WORKER_POLL_MS: '20', QWEN_COMFY_POLL_MS: '10',
    QWEN_COMFY_TIMEOUT_MS: '10000', COMFYUI_URL: mock.url, QWEN_LLAMA_URL: mock.url,
  }, chunk => { log = (log + chunk).slice(-2000); });
  const deadline = performance.now() + 30000;
  for (;;) {
    const status = await json(jobUrl);
    if (status.state === 'succeeded') break;
    assert.ok(['queued', 'leased', 'running'].includes(status.state) && performance.now() < deadline && worker.exitCode === null,
      JSON.stringify(status) + '\n' + log);
    await delay(50);
  }
  assert.equal(mock.submissions.length, 1);
  assert.equal(mock.uploads.length, 1);
  const [upload] = mock.uploads;
  assert.deepEqual(upload.body, input);
  const [{ prompt: submitted, prompt_id: attemptId }] = mock.submissions;
  assert.equal(upload.subfolder, 'qwendirector_refs/' + attemptId);
  assert.equal(submitted[inputNode].inputs.image, upload.subfolder + '/' + upload.filename);
  function source(link, type, output = 0) {
    assert.ok(Array.isArray(link) && link.length === 2);
    assert.equal(link[1], output);
    const node = submitted[link[0]];
    assert.equal(node?.class_type, type);
    return node;
  }
  const decoder = source(submitted[saver].inputs.images, 'VAEDecode');
  const sampler = source(decoder.inputs.samples, 'KSampler');
  const conditioning = source(sampler.inputs.positive, 'TextEncodeQwenImage21');
  assert.equal(source(sampler.inputs.negative, 'TextEncodeQwenImage21', 1), conditioning);
  assert.deepEqual(conditioning.inputs['images.image_1'], [inputNode, 0]);
  assert.ok(conditioning.inputs.prompt.includes(prompt) && conditioning.inputs.prompt.includes(composition), conditioning.inputs.prompt);
  const latent = source(sampler.inputs.latent_image, 'VAEEncode');
  assert.deepEqual(latent.inputs.pixels, [inputNode, 0]);
  assert.equal(source(latent.inputs.vae, 'VAELoader'), source(decoder.inputs.vae, 'VAELoader'));

  const result = await json(jobUrl + '/result');
  assert.equal(result.manifest.executionEvidence.planHash, job.planHash);
  assert.equal(result.manifest.outputs.length, 2);
  const newOutput = result.manifest.outputs.find(output => output.assetVersionId !== reusedId);
  const priorOutput = result.manifest.outputs.find(output => output.assetVersionId === reusedId);
  assert.ok(newOutput && priorOutput, 'Both the new digest and the previously catalogued digest must resolve');
  await json(jobUrl + '/select-output', { assetVersionId: newOutput.assetVersionId, actor: 'smoke' });
  assert.equal((await json(jobUrl + '/result')).selected_asset_version_id, newOutput.assetVersionId);
  const stored = await fetch(base + '/v1/assets/' + newOutput.assetVersionId, { signal: AbortSignal.timeout(5000) });
  assert.equal(stored.status, 200);
  assert.equal(stored.headers.get('x-content-sha256'), digest(fresh));
  assert.deepEqual(Buffer.from(await stored.arrayBuffer()), fresh);
  const lineage = await json('/v1/assets/' + newOutput.assetVersionId + '/lineage');
  assert.equal(lineage.assetKind, 'layout');
  assert.deepEqual(lineage.parents.map(item => item.id), [inputId]);
  assert.equal(original.assetKind, 'prop');
  assert.deepEqual(original.parents.map(item => item.id), [otherId]);
  assert.deepEqual(await json('/v1/assets/' + reusedId + '/lineage'), original);
  for (const output of result.manifest.outputs) {
    assert.equal(output.slot, 'layout');
    assert.equal(output.provenance.workbench, 'layout');
    assert.equal(output.provenance.outputNodeId, saver);
    assert.deepEqual(output.provenance.derivedFromAssetVersionIds, [inputId]);
  }
  console.log('OK: approved layout graph, staged composition, submitted conditioning and base latent, selected CAS output, lineage for new and deduplicated takes');
} finally {
  if (worker) await stopWorker(worker);
  if (job) {
    for (const table of ['attempt_manifests', 'attempt_assets']) {
      await pool.query('delete from ' + table + ' where attempt_id in (select id from attempts where job_id=$1)', [job.jobId]);
    }
    for (const table of ['job_selected_outputs', 'attempts', 'approvals']) await pool.query('delete from ' + table + ' where job_id=$1', [job.jobId]);
    await pool.query('delete from jobs where id=$1', [job.jobId]);
    await pool.query('delete from shots where id=$1', [job.shotId]);
    await pool.query('delete from scenes where id=$1', [job.sceneId]);
    await pool.query('delete from projects where id=$1', [job.projectId]);
  }
  await pool.query('delete from workflow_profiles where id=$1', [profileId]);
  await pool.query('delete from nodes where id=$1', [nodeId]);
  await pool.query('delete from asset_versions where sha256=any($1::text[])', [[input, fresh, reused, other].map(digest)]);
  await pool.end();
  await app.close();
  await mock.close();
  await rm(root, { recursive: true, force: true });
}
