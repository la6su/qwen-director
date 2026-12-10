// T-006 regression: memory-branch cancel semantics (E7 unknown->409, E8 repeat-cancel->409).
// Isolated, in-memory, no GPU, no production writes. Run: node --import tsx scripts/smoke_cancel_semantics.mjs
process.env.QWEN_STORAGE = 'memory';
process.env.QWEN_API_AUTOSTART = 'false';
const { app } = await import('../apps/api/src/index.ts');
const { randomUUID } = await import('node:crypto');

let failures = 0;
const check = (name, cond, detail = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`); if (!cond) failures++; };

const planHash = 'a'.repeat(64), requestHash = 'b'.repeat(64);
const created = await app.inject({ method: 'POST', url: '/v1/jobs', payload: { shotId: 'shot', planHash, idempotencyKey: `cancel-sem:${randomUUID()}`, requestHash } });
check('create 201', created.statusCode === 201, `got ${created.statusCode}`);
const jobId = created.json().jobId;

const appr = await app.inject({ method: 'POST', url: `/v1/jobs/${jobId}/approve`, payload: { planHash, actor: 'tester' } });
check('approve 200 queued', appr.statusCode === 200 && appr.json().state === 'queued', `got ${appr.statusCode}`);

// E7: cancel unknown ID with non-empty query -> 409 INVALID_STATE (not 404), pathname normalized.
const unk = await app.inject({ method: 'POST', url: '/v1/jobs/does-not-exist/cancel?foo=bar' });
check('E7 unknown+query -> 409 INVALID_STATE', unk.statusCode === 409 && unk.json().code === 'INVALID_STATE', `got ${unk.statusCode} ${unk.json().code}`);
const unkNoQ = await app.inject({ method: 'POST', url: '/v1/jobs/does-not-exist/cancel' });
check('E7 unknown no-query -> 409', unkNoQ.statusCode === 409 && unkNoQ.json().code === 'INVALID_STATE', `got ${unkNoQ.statusCode}`);

// known queued cancel -> 200 cancelled
const c1 = await app.inject({ method: 'POST', url: `/v1/jobs/${jobId}/cancel` });
check('known queued cancel -> 200 cancelled', c1.statusCode === 200 && c1.json().state === 'cancelled', `got ${c1.statusCode}`);

// E8: repeat cancel on already-cancelled job -> 409 INVALID_STATE (not 200)
const c2 = await app.inject({ method: 'POST', url: `/v1/jobs/${jobId}/cancel` });
check('E8 repeat cancel cancelled -> 409', c2.statusCode === 409 && c2.json().code === 'INVALID_STATE', `got ${c2.statusCode} ${c2.json().code}`);

await app.close();
console.log(failures === 0 ? 'ALL PASS' : `FAILURES=${failures}`);
process.exit(failures === 0 ? 0 : 1);
