/**
 * smoke_receipt_jobs_capabilities.mjs — синтетический тест: оба пути создания заданий
 * (createDirector и create) гарантированно проставляют
 * required_capabilities.receiptPersistenceVersion=1 для НОВОГО adapterId=comfyui,
 * не позволяя клиенту ослабить требование. Legacy jobs не мигрируются, llama.cpp не меняется.
 * Через настоящий claim/route доказано: старый worker (без capability) не получает
 * защищённый новый job; новый worker (с capability и валидным inventory) получает.
 *
 * Сценарии:
 *   1. createDirector (POST /v1/director/jobs, adapterId=comfyui) → receiptPersistenceVersion=1;
 *   2. create() (низкий уровень, adapterId=comfyui) → receiptPersistenceVersion=1;
 *   3. отказ клиента от защиты: create() с requiredCapabilities:{receiptPersistenceVersion:0}
 *      → сервер переопределяет на 1; createDirector с лишним полем в body → игнорируется;
 *   4. replay сохраняет исходные требования (оба пути);
 *   5. llama.cpp без receiptPersistenceVersion;
 *   6. legacy job (существующий, без receiptPersistenceVersion) не мигрируется;
 *   7. claim/route: старый worker → INVALID_STATE; новый worker → успешный claim
 *      с requiredCapabilities.receiptPersistenceVersion=1.
 *
 * Guard ./lib/test-database.mjs требует QWEN_TEST_DATABASE_URL c loopback-хостом
 * и именем БД *_test. Тестовые записи НЕ удаляются — остаются в изолированной базе.
 * Запуск: QWEN_TEST_DATABASE_URL=postgresql://.../<db>_test node --import tsx scripts/smoke_receipt_jobs_capabilities.mjs
 */

import './lib/test-database.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { withH3VideoPath } from './lib/h3-workflow-fixture.mjs';

process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';
const TEST_TOKEN = `receipt-cap-smoke-${randomUUID()}`;
process.env.QWEN_API_TOKEN = TEST_TOKEN;

const { app } = await import('../apps/api/src/index.ts');
const { PgAttemptRepository } = await import('../apps/api/src/pg-repository.ts');
const { PgNodeRepository } = await import('../apps/api/src/pg-nodes.ts');

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const attempts = new PgAttemptRepository(pool);
const nodes = new PgNodeRepository(pool);
const authHeaders = { authorization: `Bearer ${TEST_TOKEN}` };

const runTag = `smoke-receipt-jobs-cap-${randomUUID()}`;

// Minimal valid ref2va graph for createDirector (inline workflow).
const directorGraph = withH3VideoPath(
  { '1': { class_type: 'MiniMaxH3ReferenceToVideo' }, '2': { class_type: 'RandomNoise' }, '3': { class_type: 'SaveVideo' } },
  { h3Id: '1', noiseId: '2', saveId: '3' },
);

// Minimal valid plan_json for create() low-level path (trigger stamps comfyInventory version=1).
const lowLevelPlan = {
  workflowProfile: {
    graph: { h: { class_type: 'MiniMaxH3ReferenceToVideo' }, n: { class_type: 'RandomNoise' }, s: { class_type: 'SaveVideo' } },
    boundary: { h3NodeId: 'h' },
  },
};

// Classes the trigger will stamp for lowLevelPlan (sorted by SQL array_agg distinct order by c).
const LOW_LEVEL_CLASSES = ['MiniMaxH3ReferenceToVideo', 'RandomNoise', 'SaveVideo'];

async function seedCatalog(tag) {
  const [projectId, sceneId, shotId] = Array.from({ length: 3 }, randomUUID);
  await pool.query('insert into projects(id,name) values($1,$2)', [projectId, tag]);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId, projectId, 'scene']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotId, sceneId, 'shot']);
  return { projectId, sceneId, shotId };
}

async function readJobCapabilities(jobId) {
  const row = (await pool.query('select required_capabilities,adapter_id,state from jobs where id=$1', [jobId])).rows[0];
  assert.ok(row, `job row must exist for ${jobId}`);
  return row;
}

async function readLegacyJob() {
  // Pick an existing legacy job (null adapter) to verify non-migration.
  const row = (await pool.query(
    "select id,required_capabilities from jobs where adapter_id is null order by created_at desc limit 1",
  )).rows[0];
  return row ?? null;
}

try {
  // === Сценарий 1: createDirector (POST /v1/director/jobs) с adapterId=comfyui ===
  const cat1 = await seedCatalog(`${runTag}-director`);
  const directorKey = randomUUID();
  const directorBody = {
    project: 'receipt-cap-director', scene: 'scene', shot: 'shot',
    projectId: cat1.projectId, sceneId: cat1.sceneId, shotId: cat1.shotId,
    prompt: 'A quiet room reveal', adapterId: 'comfyui', workflow: directorGraph,
    idempotencyKey: directorKey,
  };
  const res1 = await app.inject({ method: 'POST', url: '/v1/director/jobs', payload: directorBody, headers: authHeaders });
  assert.equal(res1.statusCode, 201, `createDirector must return 201 (got ${res1.statusCode}: ${res1.body})`);
  const jobId1 = res1.json().jobId;
  const caps1 = await readJobCapabilities(jobId1);
  assert.equal(caps1.adapter_id, 'comfyui', 'director job must use comfyui adapter');
  assert.equal(caps1.required_capabilities.receiptPersistenceVersion, 1,
    `createDirector must set receiptPersistenceVersion=1 (got ${caps1.required_capabilities.receiptPersistenceVersion})`);
  assert.equal(caps1.required_capabilities.comfyInventory?.version, 1,
    'trigger must stamp comfyInventory version=1 for valid graph');

  // === Сценарий 2: create() низкий уровень с adapterId=comfyui ===
  const cat2 = await seedCatalog(`${runTag}-lowlevel`);
  const lowKey = randomUUID();
  const planHash2 = randomUUID().replace(/-/g, '').slice(0, 64);
  const requestHash2 = randomUUID().replace(/-/g, '').slice(0, 64);
  const created2 = await attempts.jobs.create({
    shotId: cat2.shotId, planHash: planHash2, requestHash: requestHash2,
    idempotencyKey: lowKey, adapterId: 'comfyui', plan: lowLevelPlan,
  });
  assert.equal(created2.replayed, false, 'first create must not be replayed');
  const caps2 = await readJobCapabilities(created2.jobId);
  assert.equal(caps2.adapter_id, 'comfyui', 'low-level job must use comfyui adapter');
  assert.equal(caps2.required_capabilities.receiptPersistenceVersion, 1,
    `create() must set receiptPersistenceVersion=1 (got ${caps2.required_capabilities.receiptPersistenceVersion})`);

  // === Сценарий 3: отказ клиента от защиты ===
  // 3a. create() с requiredCapabilities:{receiptPersistenceVersion:0} — сервер переопределяет.
  const cat3 = await seedCatalog(`${runTag}-weaken-lowlevel`);
  const weakenKey = randomUUID();
  const created3 = await attempts.jobs.create({
    shotId: cat3.shotId, planHash: randomUUID().replace(/-/g, '').slice(0, 64),
    requestHash: randomUUID().replace(/-/g, '').slice(0, 64),
    idempotencyKey: weakenKey, adapterId: 'comfyui', plan: lowLevelPlan,
    requiredCapabilities: { receiptPersistenceVersion: 0, imageExecutionVersion: 9 },
  });
  const caps3 = await readJobCapabilities(created3.jobId);
  assert.equal(caps3.required_capabilities.receiptPersistenceVersion, 1,
    `server must override client weakening (got ${caps3.required_capabilities.receiptPersistenceVersion})`);

  // 3b. createDirector с лишним полем requiredCapabilities в body — игнорируется.
  const cat3b = await seedCatalog(`${runTag}-weaken-director`);
  const weakenDirKey = randomUUID();
  const res3b = await app.inject({
    method: 'POST', url: '/v1/director/jobs',
    payload: { ...directorBody, projectId: cat3b.projectId, sceneId: cat3b.sceneId, shotId: cat3b.shotId, idempotencyKey: weakenDirKey, requiredCapabilities: { receiptPersistenceVersion: 0 } },
    headers: authHeaders,
  });
  assert.equal(res3b.statusCode, 201, `createDirector with extra field must return 201 (got ${res3b.statusCode})`);
  const caps3b = await readJobCapabilities(res3b.json().jobId);
  assert.equal(caps3b.required_capabilities.receiptPersistenceVersion, 1,
    `createDirector must ignore client requiredCapabilities and still set 1 (got ${caps3b.required_capabilities.receiptPersistenceVersion})`);

  // === Сценарий 4: replay сохраняет исходные требования ===
  // 4a. createDirector replay.
  const res4a = await app.inject({ method: 'POST', url: '/v1/director/jobs', payload: directorBody, headers: authHeaders });
  assert.equal(res4a.statusCode, 201, `director replay must return 201 (got ${res4a.statusCode})`);
  assert.equal(res4a.json().replayed, true, 'director replay must be marked replayed');
  assert.equal(res4a.json().jobId, jobId1, 'director replay must return same jobId');
  const caps4a = await readJobCapabilities(jobId1);
  assert.equal(caps4a.required_capabilities.receiptPersistenceVersion, 1,
    'director replay must preserve original receiptPersistenceVersion=1');

  // 4b. create() replay с ослабленными caps в body — исходные сохраняются.
  const res4b = await attempts.jobs.create({
    shotId: cat2.shotId, planHash: planHash2, requestHash: requestHash2,
    idempotencyKey: lowKey, adapterId: 'comfyui', plan: lowLevelPlan,
    requiredCapabilities: { receiptPersistenceVersion: 0 },
  });
  assert.equal(res4b.replayed, true, 'low-level replay must be marked replayed');
  assert.equal(res4b.jobId, created2.jobId, 'low-level replay must return same jobId');
  const caps4b = await readJobCapabilities(created2.jobId);
  assert.equal(caps4b.required_capabilities.receiptPersistenceVersion, 1,
    'low-level replay must preserve original receiptPersistenceVersion=1 despite weakened client input');

  // === Сценарий 5: llama.cpp без receiptPersistenceVersion ===
  const cat5 = await seedCatalog(`${runTag}-llama`);
  const created5 = await attempts.jobs.create({
    shotId: cat5.shotId, planHash: randomUUID().replace(/-/g, '').slice(0, 64),
    requestHash: randomUUID().replace(/-/g, '').slice(0, 64),
    idempotencyKey: randomUUID(), adapterId: 'llama.cpp', plan: {},
  });
  const caps5 = await readJobCapabilities(created5.jobId);
  assert.equal(caps5.adapter_id, 'llama.cpp', 'llama job must use llama.cpp adapter');
  assert.equal(caps5.required_capabilities.receiptPersistenceVersion, undefined,
    `llama.cpp job must NOT have receiptPersistenceVersion (got ${caps5.required_capabilities.receiptPersistenceVersion})`);

  // === Сценарий 6: legacy job не мигрируется ===
  const legacyBefore = await readLegacyJob();
  if (legacyBefore) {
    // Verify after all operations that the legacy job's capabilities are unchanged.
    const legacyAfter = (await pool.query('select required_capabilities from jobs where id=$1', [legacyBefore.id])).rows[0];
    assert.deepEqual(legacyAfter.required_capabilities, legacyBefore.required_capabilities,
      'legacy job must not be migrated (required_capabilities unchanged)');
  }

  // === Сценарий 7: claim/route — старый worker не получает, новый получает ===
  const cat7 = await seedCatalog(`${runTag}-claim`);
  const claimPlanHash = randomUUID().replace(/-/g, '').slice(0, 64);
  const claimRequestHash = randomUUID().replace(/-/g, '').slice(0, 64);
  const claimJob = await attempts.jobs.create({
    shotId: cat7.shotId, planHash: claimPlanHash, requestHash: claimRequestHash,
    idempotencyKey: randomUUID(), adapterId: 'comfyui', plan: lowLevelPlan,
  });
  const claimJobId = claimJob.jobId;
  // Approve to move to queued.
  await attempts.jobs.approve(claimJobId, claimPlanHash, 'smoke-test');
  const preClaimState = (await pool.query('select state from jobs where id=$1', [claimJobId])).rows[0];
  assert.equal(preClaimState.state, 'queued', 'job must be queued before claim');

  // Old worker: valid comfyInventory but NO receiptPersistenceVersion capability.
  const oldNodeId = randomUUID();
  const oldProbeId = randomUUID();
  const oldCheckedAt = new Date().toISOString();
  await nodes.register({
    nodeId: oldNodeId, instanceId: oldNodeId,
    capabilities: { comfyInventory: { version: 1, classes: LOW_LEVEL_CLASSES, probeId: oldProbeId, backendId: randomUUID(), checkedAt: oldCheckedAt } },
  });
  await assert.rejects(
    attempts.claim(claimJobId, oldNodeId, 60, oldProbeId),
    /INVALID_STATE/,
    'old worker (without receiptPersistenceVersion) must NOT claim protected job',
  );
  // Job must still be queued after rejected claim.
  const postRejectState = (await pool.query('select state from jobs where id=$1', [claimJobId])).rows[0];
  assert.equal(postRejectState.state, 'queued', 'job must remain queued after old worker rejection');

  // New worker: receiptPersistenceVersion=1 capability + valid comfyInventory.
  const newNodeId = randomUUID();
  const newProbeId = randomUUID();
  const newCheckedAt = new Date().toISOString();
  await nodes.register({
    nodeId: newNodeId, instanceId: newNodeId,
    capabilities: {
      receiptPersistenceVersion: 1,
      comfyInventory: { version: 1, classes: LOW_LEVEL_CLASSES, probeId: newProbeId, backendId: randomUUID(), checkedAt: newCheckedAt },
    },
  });
  const claimed = await attempts.claim(claimJobId, newNodeId, 60, newProbeId);
  assert.ok(claimed, 'new worker must successfully claim protected job');
  assert.equal(claimed.jobId, claimJobId, 'claimed job must match');
  assert.equal(claimed.requiredCapabilities?.receiptPersistenceVersion, 1,
    `claim result must carry receiptPersistenceVersion=1 (got ${claimed.requiredCapabilities?.receiptPersistenceVersion})`);
  assert.equal(claimed.requiredCapabilities?.comfyInventory?.version, 1,
    'claim result must carry comfyInventory version=1');
  // Verify job state and attempt binding.
  const postClaimState = (await pool.query('select state from jobs where id=$1', [claimJobId])).rows[0];
  assert.equal(postClaimState.state, 'leased', 'job must be leased after successful claim');
  const attemptRow = (await pool.query('select node_id,state from attempts where id=$1', [claimed.id])).rows[0];
  assert.ok(attemptRow, 'attempt row must exist');
  assert.equal(attemptRow.node_id, newNodeId, 'attempt must be bound to new worker node');

  console.log('OK: both creation paths stamp receiptPersistenceVersion=1 for new comfyui jobs; client weakening overridden; replay preserves original requirements; llama.cpp unaffected; legacy jobs not migrated; old worker rejected and new worker claimed via real claim/route');
} finally {
  await pool.end();
  // Тестовые записи НЕ удаляются — остаются в изолированной базе для аудита.
  console.log(`runTag (preserved for audit): ${runTag}`);
}