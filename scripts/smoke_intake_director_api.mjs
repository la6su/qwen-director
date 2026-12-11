// smoke_intake_director_api.mjs — минимальный интеграционный тест Director job + intake gate pause.
// POST /v1/director/jobs -> 201, затем pause через POST /v1/admin/intake-gate -> 200,
// повторный payload -> 201 replayed=true, новый payload при паузе -> 503 INTAKE_GATE_PAUSED,
// cancel первого job -> 200. Все записи СОХРАНЯЮТСЯ (никаких DELETE/TRUNCATE/DROP).
import './lib/test-database.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';
const API_TOKEN = `intake-director-api-smoke-${randomUUID()}`;
const GATE_TOKEN = `intake-director-admin-smoke-${randomUUID()}`;
process.env.QWEN_API_TOKEN = API_TOKEN;
process.env.QWEN_CLAIM_GATE_TOKEN = GATE_TOKEN;

const { app } = await import('../apps/api/src/index.ts');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const authHeaders = { authorization: `Bearer ${API_TOKEN}` };
const gateHeaders = { 'x-qwen-gate-token': GATE_TOKEN };

// ── Fail fast: projects, jobs и director_intake_gate_events должны быть пусты ──────
{
  const counts = await pool.query(
    'select (select count(*)::int from public.projects) as projects, (select count(*)::int from public.jobs) as jobs, (select count(*)::int from public.director_intake_gate_events) as events',
  );
  const row = counts.rows[0];
  if (row.projects !== 0 || row.jobs !== 0 || row.events !== 0) {
    console.error(
      'FAIL_FAST: projects, jobs или director_intake_gate_events не пусты — тестовая БД уже использовалась.\n' +
      `  projects=${row.projects}, jobs=${row.jobs}, events=${row.events}. Повторный запуск обязан fail-fast; чужие записи НЕ обновляются и НЕ удаляются.`,
    );
    await pool.end();
    process.exit(1);
  }
}

console.log('PRECONDITIONS_OK: projects, jobs, director_intake_gate_events пусты');

const project = 'intake-director-' + randomUUID();
const key = randomUUID();
const body = { project, scene: 'scene', shot: 'shot', prompt: 'A quiet room', idempotencyKey: key };

try {
  // === Шаг 1: создать Director job -> 201 ===
  const first = await app.inject({ method: 'POST', url: '/v1/director/jobs', headers: authHeaders, payload: body });
  assert.equal(first.statusCode, 201, `first Director job must be 201 (got ${first.statusCode}: ${first.body})`);
  const firstBody = first.json();
  assert.ok(firstBody.jobId, 'jobId must be present');
  assert.equal(firstBody.replayed, false);
  console.log(`STEP1_OK: Director job created jobId=${firstBody.jobId}`);

  // === Шаг 2: pause через POST /v1/admin/intake-gate -> 200 ===
  const pause = await app.inject({
    method: 'POST', url: '/v1/admin/intake-gate',
    headers: { ...authHeaders, ...gateHeaders },
    payload: { paused: true, actor: 'smoke-operator', requestId: randomUUID() },
  });
  assert.equal(pause.statusCode, 200, `pause must be 200 (got ${pause.statusCode}: ${pause.body})`);
  console.log('STEP2_OK: intake gate paused');

  // === Шаг 3: повторить исходный payload -> 201 replayed=true тот же jobId ===
  const replay = await app.inject({ method: 'POST', url: '/v1/director/jobs', headers: authHeaders, payload: body });
  assert.equal(replay.statusCode, 201, `replay must be 201 (got ${replay.statusCode}: ${replay.body})`);
  const replayBody = replay.json();
  assert.equal(replayBody.replayed, true, 'replay must have replayed=true');
  assert.equal(replayBody.jobId, firstBody.jobId, 'replay must return same jobId');
  console.log(`STEP3_OK: replay returned same jobId=${replayBody.jobId} replayed=true`);

  // === Шаг 4: новый payload с другим project и idempotencyKey -> 503 INTAKE_GATE_PAUSED ===
  const newProject = 'intake-director-blocked-' + randomUUID();
  const blockedPayload = { project: newProject, scene: 'scene', shot: 'shot', prompt: 'Blocked by gate', idempotencyKey: randomUUID() };
  const blocked = await app.inject({ method: 'POST', url: '/v1/director/jobs', headers: authHeaders, payload: blockedPayload });
  assert.equal(blocked.statusCode, 503, `blocked create must be 503 (got ${blocked.statusCode}: ${blocked.body})`);
  assert.equal(blocked.json().code, 'INTAKE_GATE_PAUSED');
  console.log('STEP4_OK: new payload during pause -> 503 INTAKE_GATE_PAUSED');

  // === Шаг 5: SELECT count projects=1, jobs=1 ===
  const counts = await pool.query(
    'select (select count(*)::int from public.projects) as projects, (select count(*)::int from public.jobs) as jobs',
  );
  assert.equal(counts.rows[0].projects, 1, `projects must be 1 (got ${counts.rows[0].projects})`);
  assert.equal(counts.rows[0].jobs, 1, `jobs must be 1 (got ${counts.rows[0].jobs})`);
  console.log(`STEP5_OK: projects=1, jobs=1`);

  // === Шаг 6: отменить первый job через POST /v1/jobs/<id>/cancel -> 200 ===
  const cancel = await app.inject({ method: 'POST', url: `/v1/jobs/${firstBody.jobId}/cancel`, headers: authHeaders });
  assert.equal(cancel.statusCode, 200, `cancel must be 200 (got ${cancel.statusCode}: ${cancel.body})`);
  console.log(`STEP6_OK: job ${firstBody.jobId} cancelled`);

  console.log('OK: Director intake-gate smoke passed');
} finally {
  await pool.end();
  await app.close();
  // Все записи сохранены в *_test БД для аудита — никаких DELETE/TRUNCATE/DROP.
}