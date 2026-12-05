import './lib/test-database.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';
const { app } = await import('../apps/api/src/index.ts');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const project = 'idempotency-' + randomUUID();
const key = randomUUID();
const body = { project, scene: 'scene', shot: 'shot', prompt: 'A quiet room', idempotencyKey: key };
const submit = (payload) => app.inject({ method: 'POST', url: '/v1/director/jobs', payload });
const originalQuota = process.env.QWEN_MAX_PENDING_JOBS;

async function simultaneousCreates(payload) {
  const responses = await Promise.all(Array.from({ length: 5 }, () => submit(payload)));
  for (const response of responses) assert.equal(response.statusCode, 201, response.body);
  const jobs = responses.map(response => response.json());
  assert.equal(jobs.filter(job => !job.replayed).length, 1);
  for (const field of ['projectId', 'sceneId', 'shotId', 'jobId', 'planHash']) {
    assert.ok(jobs[0][field], field);
    assert.ok(jobs.every(job => job[field] === jobs[0][field]), field);
  }
  return jobs[0];
}

try {
  process.env.QWEN_MAX_PENDING_JOBS = '0';
  const first = await simultaneousCreates(body);
  const selected = { ...body, projectId: first.projectId, sceneId: first.sceneId, shotId: first.shotId, idempotencyKey: randomUUID() };
  const existingShotJob = await simultaneousCreates(selected);
  assert.notEqual(existingShotJob.jobId, first.jobId);

  process.env.QWEN_MAX_PENDING_JOBS = '1';
  for (const [payload, original] of [[body, first], [selected, existingShotJob]]) {
    const replay = await submit(payload);
    assert.equal(replay.statusCode, 201, replay.body);
    assert.equal(replay.json().replayed, true);
    assert.equal(replay.json().jobId, original.jobId);
    const conflict = await submit({ ...payload, camera: 'close-up' });
    assert.equal(conflict.statusCode, 409, conflict.body);
    assert.equal(conflict.json().code, 'IDEMPOTENCY_CONFLICT');
  }
  const rejected = await submit({ ...body, idempotencyKey: randomUUID() });
  assert.equal(rejected.statusCode, 429, rejected.body);
  const rows = await pool.query(`select p.id project, s.id scene, sh.id shot, j.id job
    from projects p left join scenes s on s.project_id=p.id left join shots sh on sh.scene_id=s.id
    left join jobs j on j.shot_id=sh.id where p.name=$1`, [project]);
  assert.equal(rows.rowCount, 2);
  assert.ok(rows.rows.every(row => row.project === first.projectId && row.scene === first.sceneId && row.shot === first.shotId));
  process.env.QWEN_MAX_PENDING_JOBS = '0';
  const contentSubmit = (payload) => app.inject({
    method: 'POST', url: '/v1/director/jobs', headers: { 'x-director-idempotency': 'content' }, payload,
  });
  const { idempotencyKey: _key, ...form } = selected;
  // A real workflow can carry much more text than a PostgreSQL index entry.
  form.prompt = Array.from({ length: 200 }, () => randomUUID()).join(' ');
  const original = await contentSubmit(form);
  assert.equal(original.statusCode, 201, original.body);
  const reorder = await contentSubmit(Object.fromEntries(Object.entries(form).reverse()));
  assert.equal(reorder.json().jobId, original.json().jobId);
  assert.equal(reorder.json().replayed, true);
  const distinct = new Set([original.json().jobId]);
  for (const field of ['camera', 'lighting', 'sound']) {
    const changed = await contentSubmit({ ...form, [field]: 'revised' });
    assert.equal(changed.statusCode, 201, changed.body);
    assert.equal(changed.json().state, 'awaiting_approval');
    distinct.add(changed.json().jobId);
  }
  assert.equal(distinct.size, 4);
  console.log('OK: Director retries, conflicts, quota and form edits');
} finally {
  if (originalQuota === undefined) delete process.env.QWEN_MAX_PENDING_JOBS;
  else process.env.QWEN_MAX_PENDING_JOBS = originalQuota;
  const scenes = 'select s.id from scenes s join projects p on p.id=s.project_id where p.name=$1';
  const shots = `select id from shots where scene_id in (${scenes})`;
  try {
    await pool.query(`delete from jobs where shot_id in (${shots})`, [project]);
    await pool.query(`delete from shots where id in (${shots})`, [project]);
    await pool.query(`delete from scenes where id in (${scenes})`, [project]);
    await pool.query('delete from projects where name=$1', [project]);
  } finally { await pool.end(); await app.close(); }
}
