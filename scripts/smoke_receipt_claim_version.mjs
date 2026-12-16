/**
 * smoke_receipt_claim_version.mjs — проверка capability-маркера receiptPersistenceVersion
 * в ответе POST /v1/worker/claim.
 *
 * Контракт (apps/api/src/index.ts, маршрут /v1/worker/claim):
 *   - успешный claim через Postgres-хранилище (PgAttemptRepository.claimNext), которое
 *     действительно поддерживает recordExternalRunId -> тело содержит
 *     receiptPersistenceVersion: 1; остальные поля ответа не изменены;
 *   - пустая очередь (claimNext вернул null) -> 204 без тела и без маркера;
 *   - in-memory хранилище (InMemoryAttemptRepository, без claimNext и без
 *     recordExternalRunId) -> успешный claim НЕ содержит receiptPersistenceVersion.
 * Маркер — возможность конкретного ответа API, а не включение сохранения или защиты.
 *
 * По образцу scripts/smoke_receipt_api.mjs: guard ./lib/test-database.mjs требует
 * QWEN_TEST_DATABASE_URL c loopback-хостом и именем БД *_test; синтетические seed
 * project/scene/shot/job/node с уникальными UUID и runTag для аудита; только
 * app.inject — без сетевых слушателей, реальных backend/сервисов/ComfyUI.
 * Тестовые записи НЕ удаляются (без rm/DELETE) — остаются в изолированной базе для аудита.
 * Запуск: QWEN_TEST_DATABASE_URL=postgresql://.../<db>_test node --import tsx scripts/smoke_receipt_claim_version.mjs
 */

import './lib/test-database.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';
// Локальный synthetic token: preHandler проверяет его без реальных секретов.
const TEST_TOKEN = `claim-version-smoke-${randomUUID()}`;
process.env.QWEN_API_TOKEN = TEST_TOKEN;

const { app } = await import('../apps/api/src/index.ts');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const runTag = `smoke-claim-version-${randomUUID()}`;
const authHeaders = { authorization: `Bearer ${TEST_TOKEN}` };

// Seed: project/scene/shot/job/node с уникальными ID и тегом для аудита.
async function seedScenario(tag) {
  const [projectId, sceneId, shotId, jobId, nodeId] = Array.from({ length: 5 }, randomUUID);
  await pool.query('insert into projects(id,name) values($1,$2)', [projectId, tag]);
  await pool.query('insert into scenes(id,project_id,title,position) values($1,$2,$3,1)', [sceneId, projectId, 'claim-version']);
  await pool.query('insert into shots(id,scene_id,title,position) values($1,$2,$3,1)', [shotId, sceneId, 'shot']);
  await pool.query("insert into nodes(id,instance_id,capabilities,status,heartbeat_at) values($1,$2,'{}','online',now())", [nodeId, tag]);
  await pool.query("insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash) values($1,$2,'queued','p',$3,$4)", [jobId, shotId, randomUUID(), randomUUID()]);
  return { projectId, sceneId, shotId, jobId, nodeId };
}

const claim = (payload, headers = authHeaders) =>
  app.inject({ method: 'POST', url: '/v1/worker/claim', payload, headers });

try {
  // === Сценарий 1: успешный Postgres-claim содержит receiptPersistenceVersion: 1 ===
  // claimNext выбирает старейшую queued-задачу, совместимую с узлом (глобальный
  // порядок), поэтому в изолированной базе могут остаться чужие queued-строки.
  // Проверяем маркер и согласованность всех полей с фактически выданной записью БД.
  const s1 = await seedScenario(`${runTag}-1`);
  const successful = await claim({ nodeId: s1.nodeId });
  assert.equal(successful.statusCode, 200, `successful claim must return 200 (got ${successful.statusCode}: ${successful.body})`);
  const body1 = successful.json();
  assert.equal(body1.receiptPersistenceVersion, 1, 'Postgres claim with recordExternalRunId support must carry receiptPersistenceVersion: 1');

  // Остальные поля ответа согласованы с фактически выданной записью в БД.
  assert.ok(typeof body1.jobId === 'string' && body1.jobId.length > 0, 'jobId must be present');
  assert.ok(typeof body1.attemptId === 'string' && body1.attemptId.length > 0, 'attemptId must be present');
  const jobRow = (await pool.query('select plan_hash,adapter_id,plan_json,required_capabilities,state from jobs where id=$1', [body1.jobId])).rows[0];
  assert.ok(jobRow, `claimed job row must exist for ${body1.jobId}`);
  assert.equal(jobRow.state, 'leased', 'claim must move the job to leased');
  const attemptRow = (await pool.query('select state,external_run_id,fencing_token,node_id from attempts where id=$1', [body1.attemptId])).rows[0];
  assert.ok(attemptRow, `attempt row must exist for ${body1.attemptId}`);
  assert.equal(Number(body1.fencingToken), Number(attemptRow.fencing_token), 'fencingToken must match the stored attempt token');
  assert.equal(attemptRow.node_id, s1.nodeId, 'attempt must be bound to the requesting node');
  assert.equal(body1.planHash, jobRow.plan_hash, 'planHash must match the jobs row');
  assert.equal(body1.adapterId, jobRow.adapter_id, 'adapterId must match the jobs row');
  assert.deepEqual(body1.plan, jobRow.plan_json, 'plan must match the stored plan_json');
  assert.deepEqual(body1.requiredCapabilities, jobRow.required_capabilities, 'requiredCapabilities must match the stored value');
  // approvedPlanHash: undefined только когда нет строки approvals для задачи.
  const approvalRow = (await pool.query('select plan_hash from approvals where job_id=$1 order by approved_at desc, id desc limit 1', [body1.jobId])).rows[0];
  assert.equal(body1.approvedPlanHash ?? null, approvalRow?.plan_hash ?? null, 'approvedPlanHash must match the latest approval or stay null');

  // Ровно ожидаемый набор полей: существующие + маркер, ничего лишнего.
  // approvedPlanHash отсутствует в JSON, когда нет строки approvals (undefined
  // отбрасывается сериализацией) — это существующее поведение маршрута.
  const expectedKeys = ['jobId', 'attemptId', 'fencingToken', 'planHash', 'adapterId', 'plan', 'requiredCapabilities', 'receiptPersistenceVersion'];
  if (body1.approvedPlanHash !== undefined) expectedKeys.push('approvedPlanHash');
  assert.deepEqual(Object.keys(body1).sort(), expectedKeys.sort(), `claim response keys must be exactly ${expectedKeys.join(', ')}`);

  // Маркер не меняет сохранённое состояние: attemptleased, external_run_id пуст.
  assert.equal(attemptRow.state, 'leased', 'claim must leave the attempt leased');
  assert.equal(attemptRow.external_run_id, null, 'claim itself must not write external_run_id');

  console.log('SCENARIO_1_RESULT', JSON.stringify({
    runTag: `${runTag}-1`,
    ids: { seededJobId: s1.jobId, claimedJobId: body1.jobId, attemptId: body1.attemptId },
    status: successful.statusCode,
    receiptPersistenceVersion: body1.receiptPersistenceVersion,
    keys: Object.keys(body1).sort(),
  }));

  // === Сценарий 2: пустая очередь -> 204 без тела и без маркера ===
  // Пустая очередь гарантируется узлом с активной попыткой: claimNext отклоняет
  // узлы, где уже есть leased/running/unknown попытка (not exists в запросе).
  const busyNode = randomUUID();
  await pool.query("insert into nodes(id,instance_id,capabilities,status,heartbeat_at) values($1,$2,'{}','online',now())", [busyNode, `${runTag}-busy`]);
  await pool.query("insert into jobs(id,shot_id,state,plan_hash,idempotency_key,request_hash) values($1,$2,'queued','p',$3,$4)", [randomUUID(), (await pool.query('select id from shots limit 1')).rows[0].id, randomUUID(), randomUUID()]);
  const firstBusy = await claim({ nodeId: busyNode });
  assert.equal(firstBusy.statusCode, 200, `first claim on fresh node must succeed (got ${firstBusy.statusCode})`);
  const empty = await claim({ nodeId: busyNode });
  assert.equal(empty.statusCode, 204, `busy node must return 204 (got ${empty.statusCode})`);
  assert.equal(empty.body, '', '204 must not carry a body');

  console.log('SCENARIO_2_RESULT', JSON.stringify({ status: empty.statusCode, bodyEmpty: empty.body === '' }));

  // === Сценарий 3: in-memory хранилище — успешный claim без ложного маркера ===
  // Отдельный процесс с QWEN_STORAGE=memory: InMemoryAttemptRepository не имеет
  // claimNext и recordExternalRunId, маршрут обязан вернуть claim без маркера.
  // QWEN_LOG_LEVEL='silent' подавляет Fastify request logs в дочернем процессе.
  const { execFileSync } = await import('node:child_process');
  const memoryProbe = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { randomUUID } from 'node:crypto';
    process.env.QWEN_STORAGE='memory';
    process.env.QWEN_API_AUTOSTART='false';
    process.env.QWEN_API_TOKEN='${TEST_TOKEN}';
    process.env.QWEN_LOG_LEVEL='silent';
    const { app } = await import('./apps/api/src/index.ts');
    const headers = { authorization: 'Bearer ${TEST_TOKEN}' };
    // 204 при пустой очереди.
    const emptyClaim = await app.inject({ method: 'POST', url: '/v1/worker/claim', payload: {}, headers });
    // Успешный in-memory claim: job -> approve -> claim.
    const created = await app.inject({ method: 'POST', url: '/v1/jobs', payload: { shotId: 'shot-cv', planHash: 'plan-cv', idempotencyKey: randomUUID(), requestHash: randomUUID() }, headers });
    const jobId = created.json().jobId;
    await app.inject({ method: 'POST', url: \`/v1/jobs/\${jobId}/approve\`, payload: { planHash: 'plan-cv', actor: 'smoke' }, headers });
    const claimed = await app.inject({ method: 'POST', url: '/v1/worker/claim', payload: {}, headers });
    console.log(JSON.stringify({
      emptyStatus: emptyClaim.statusCode,
      emptyBody: emptyClaim.body,
      claimStatus: claimed.statusCode,
      claimKeys: Object.keys(claimed.json()),
      hasMarker: 'receiptPersistenceVersion' in claimed.json(),
    }));
    await app.close();
  `], { cwd: process.cwd(), encoding: 'utf8', env: process.env });
  const memoryResult = JSON.parse(memoryProbe.trim());

  assert.equal(memoryResult.emptyStatus, 204, `in-memory empty queue must return 204 (got ${memoryResult.emptyStatus})`);
  assert.equal(memoryResult.emptyBody, '', 'in-memory 204 must not carry a body');
  assert.equal(memoryResult.claimStatus, 200, `in-memory successful claim must return 200 (got ${memoryResult.claimStatus})`);
  assert.equal(memoryResult.hasMarker, false, 'in-memory claim must NOT claim receiptPersistenceVersion support');

  console.log('SCENARIO_3_RESULT', JSON.stringify({ memoryProbe: memoryResult }));

  console.log('OK: POST /v1/worker/claim — успешный Postgres-claim содержит receiptPersistenceVersion: 1 при поддержке recordExternalRunId, остальные поля не изменены; 204 без тела и без маркера; in-memory claim без ложного маркера');
} finally {
  await pool.end();
  await app.close();
  // Тестовые записи НЕ удаляются — остаются в изолированной базе для аудита координатора.
  console.log(`runTag (preserved for audit): ${runTag}`);
}