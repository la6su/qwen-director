/**
 * smoke_gate_security_e2e.mjs — test-only HTTP smoke для gate security attestation.
 * 
 * Проверяет полный flow через app.inject: GET claim-gate, POST claim-gate (idempotent),
 * GET intake-gate, POST intake-gate (idempotent), snapshot, и SQL verification event counts.
 * 
 * НЕ создаёт/удаляет БД или роли — только использует существующие env URL с одинаковой *_test DB.
 * Тест оставляет gates paused и синтетические события (не cleanup/delete).
 */

import './lib/test-database.mjs'; // guard: loopback *_test
import { requireGateTestRoles } from './lib/gate-test-roles.mjs';
import crypto from 'node:crypto';
import pg from 'pg';

// Валидация трёх URL до любых операций
const { adminUrl, operatorUrl } = requireGateTestRoles();

// Синтетические токены (никогда не печатаются)
const apiToken = crypto.randomBytes(32).toString('hex');
const gateToken = crypto.randomBytes(32).toString('hex');

process.env.QWEN_STORAGE = 'postgres';
process.env.QWEN_API_AUTOSTART = 'false';
process.env.QWEN_API_TOKEN = apiToken;
process.env.QWEN_CLAIM_GATE_TOKEN = gateToken;

let app = null;
let adminPool = null;

try {
  // Step 1: Import app AFTER env setup
  const { app: importedApp } = await import('../apps/api/src/index.ts');
  app = importedApp;
  await app.ready();

  // Step 2: Admin pool для preconditions и SQL verification
  adminPool = new pg.Pool({ connectionString: adminUrl, max: 2 });

  // Step 3: Fail-fast preconditions (no writes before this check)
  const client = await adminPool.connect();
  try {
    // Check jobs and attempts are empty
    const jobsCount = await client.query('SELECT COUNT(*)::text AS count FROM public.jobs');
    if (parseInt(jobsCount.rows[0].count) !== 0) {
      throw new Error('PRECONDITION_FAILED_jobs_not_empty');
    }

    const attemptsCount = await client.query('SELECT COUNT(*)::text AS count FROM public.attempts');
    if (parseInt(attemptsCount.rows[0].count) !== 0) {
      throw new Error('PRECONDITION_FAILED_attempts_not_empty');
    }

    // Check claim gate singleton paused=false
    const claimGate = await client.query('SELECT paused FROM public.director_claim_gate WHERE id = 1');
    if (claimGate.rows.length !== 1 || claimGate.rows[0].paused !== false) {
      throw new Error('PRECONDITION_FAILED_claim_gate_not_singleton_paused_false');
    }

    // Check intake gate singleton paused=false
    const intakeGate = await client.query('SELECT paused FROM public.director_intake_gate WHERE id = 1');
    if (intakeGate.rows.length !== 1 || intakeGate.rows[0].paused !== false) {
      throw new Error('PRECONDITION_FAILED_intake_gate_not_singleton_paused_false');
    }

    // Check event logs are empty
    const claimEventsCount = await client.query('SELECT COUNT(*)::text AS count FROM public.director_claim_gate_events');
    if (parseInt(claimEventsCount.rows[0].count) !== 0) {
      throw new Error('PRECONDITION_FAILED_claim_events_not_empty');
    }

    const intakeEventsCount = await client.query('SELECT COUNT(*)::text AS count FROM public.director_intake_gate_events');
    if (parseInt(intakeEventsCount.rows[0].count) !== 0) {
      throw new Error('PRECONDITION_FAILED_intake_events_not_empty');
    }

    console.log('✓ Preconditions passed: empty tables, singleton gates paused=false');
  } finally {
    client.release();
  }

  // Step 4: GET claim-gate (expect 200 paused=false initially)
  const getClaimResponse = await app.inject({
    method: 'GET',
    url: '/v1/admin/claim-gate',
    headers: { authorization: `Bearer ${apiToken}`, 'x-qwen-gate-token': gateToken },
  });

  if (getClaimResponse.statusCode !== 200) {
    throw new Error(`UNEXPECTED_STATUS_GET_CLAIM_${getClaimResponse.statusCode}`);
  }

  const getClaimBody = JSON.parse(getClaimResponse.body);
  if (getClaimBody.paused !== false) {
    throw new Error('UNEXPECTED_STATE_claim_gate_not_paused_false');
  }
  console.log('✓ GET /v1/admin/claim-gate: paused=false');

  // Step 5: POST claim-gate with valid payload
  const requestId = crypto.randomUUID();
  const postClaimResponse = await app.inject({
    method: 'POST',
    url: '/v1/admin/claim-gate',
    headers: { authorization: `Bearer ${apiToken}`, 'x-qwen-gate-token': gateToken, 'content-type': 'application/json' },
    payload: { paused: true, actor: 'synthetic', requestId },
  });

  if (postClaimResponse.statusCode !== 200) {
    throw new Error(`UNEXPECTED_STATUS_POST_CLAIM_${postClaimResponse.statusCode}`);
  }
  console.log('✓ POST /v1/admin/claim-gate passed');

  // Step 6: Verify claim gate state after POST
  const verifyClaimResponse = await app.inject({
    method: 'GET',
    url: '/v1/admin/claim-gate',
    headers: { authorization: `Bearer ${apiToken}`, 'x-qwen-gate-token': gateToken },
  });

  if (verifyClaimResponse.statusCode !== 200) {
    throw new Error(`UNEXPECTED_STATUS_VERIFY_CLAIM_${verifyClaimResponse.statusCode}`);
  }

  const verifyClaimBody = JSON.parse(verifyClaimResponse.body);
  if (verifyClaimBody.paused !== true) {
    throw new Error('UNEXPECTED_STATE_claim_gate_not_paused_true');
  }
  console.log('✓ Claim gate verified: paused=true');

  // Step 7: Idempotent POST claim-gate (same requestId, should be replayed=true)
  const repeatClaimResponse = await app.inject({
    method: 'POST',
    url: '/v1/admin/claim-gate',
    headers: { authorization: `Bearer ${apiToken}`, 'x-qwen-gate-token': gateToken, 'content-type': 'application/json' },
    payload: { paused: true, actor: 'synthetic', requestId }, // Same requestId
  });

  if (repeatClaimResponse.statusCode !== 200) {
    throw new Error(`UNEXPECTED_STATUS_REPEAT_CLAIM_${repeatClaimResponse.statusCode}`);
  }

  const repeatClaimBody = JSON.parse(repeatClaimResponse.body);
  if (!repeatClaimBody.replayed) {
    throw new Error('UNEXPECTED_REPLAY_FLAG_claim_repeat_not_replayed');
  }
  console.log('✓ Idempotent claim POST: replayed=true');

  // Step 8: GET intake-gate (expect 200 paused=false initially)
  const getIntakeResponse = await app.inject({
    method: 'GET',
    url: '/v1/admin/intake-gate',
    headers: { authorization: `Bearer ${apiToken}`, 'x-qwen-gate-token': gateToken },
  });

  if (getIntakeResponse.statusCode !== 200) {
    throw new Error(`UNEXPECTED_STATUS_GET_INTAKE_${getIntakeResponse.statusCode}`);
  }

  const getIntakeBody = JSON.parse(getIntakeResponse.body);
  if (getIntakeBody.paused !== false) {
    throw new Error('UNEXPECTED_STATE_intake_gate_not_paused_false');
  }
  console.log('✓ GET /v1/admin/intake-gate: paused=false');

  // Step 9: POST intake-gate with valid payload
  const intakeRequestId = crypto.randomUUID();
  const postIntakeResponse = await app.inject({
    method: 'POST',
    url: '/v1/admin/intake-gate',
    headers: { authorization: `Bearer ${apiToken}`, 'x-qwen-gate-token': gateToken, 'content-type': 'application/json' },
    payload: { paused: true, actor: 'synthetic', requestId: intakeRequestId },
  });

  if (postIntakeResponse.statusCode !== 200) {
    throw new Error(`UNEXPECTED_STATUS_POST_INTAKE_${postIntakeResponse.statusCode}`);
  }
  console.log('✓ POST /v1/admin/intake-gate passed');

  // Step 10: Verify intake gate state after POST
  const verifyIntakeResponse = await app.inject({
    method: 'GET',
    url: '/v1/admin/intake-gate',
    headers: { authorization: `Bearer ${apiToken}`, 'x-qwen-gate-token': gateToken },
  });

  if (verifyIntakeResponse.statusCode !== 200) {
    throw new Error(`UNEXPECTED_STATUS_VERIFY_INTAKE_${verifyIntakeResponse.statusCode}`);
  }

  const verifyIntakeBody = JSON.parse(verifyIntakeResponse.body);
  if (verifyIntakeBody.paused !== true) {
    throw new Error('UNEXPECTED_STATE_intake_gate_not_paused_true');
  }
  console.log('✓ Intake gate verified: paused=true');

  // Step 11: Idempotent POST intake-gate (same requestId, should be replayed=true)
  const repeatIntakeResponse = await app.inject({
    method: 'POST',
    url: '/v1/admin/intake-gate',
    headers: { authorization: `Bearer ${apiToken}`, 'x-qwen-gate-token': gateToken, 'content-type': 'application/json' },
    payload: { paused: true, actor: 'synthetic', requestId: intakeRequestId }, // Same requestId
  });

  if (repeatIntakeResponse.statusCode !== 200) {
    throw new Error(`UNEXPECTED_STATUS_REPEAT_INTAKE_${repeatIntakeResponse.statusCode}`);
  }

  const repeatIntakeBody = JSON.parse(repeatIntakeResponse.body);
  if (!repeatIntakeBody.replayed) {
    throw new Error('UNEXPECTED_REPLAY_FLAG_intake_repeat_not_replayed');
  }
  console.log('✓ Idempotent intake POST: replayed=true');

  // Step 12: GET drain-snapshot (expect both gates paused)
  const drainResponse = await app.inject({
    method: 'GET',
    url: '/v1/admin/drain-snapshot',
    headers: { authorization: `Bearer ${apiToken}`, 'x-qwen-gate-token': gateToken },
  });

  if (drainResponse.statusCode !== 200) {
    throw new Error(`UNEXPECTED_STATUS_DRAIN_${drainResponse.statusCode}`);
  }

  const drainBody = JSON.parse(drainResponse.body);
  if (drainBody.claimPaused !== true || drainBody.intakePaused !== true) {
    throw new Error('UNEXPECTED_STATE_drain_snapshot_not_both_paused');
  }
  console.log('✓ Drain snapshot: both gates paused');

  // Step 13: SQL verification via admin pool (exactly one event each type with expected UUIDs)
  const verifyClient = await adminPool.connect();
  try {
    // Check claim events count and id (requestId is stored as the primary key 'id')
    const claimEventsResult = await verifyClient.query(
      'SELECT COUNT(*)::text AS count, array_agg(id::text)::text[] AS event_ids FROM public.director_claim_gate_events'
    );
    if (parseInt(claimEventsResult.rows[0].count) !== 1) {
      throw new Error(`UNEXPECTED_EVENT_COUNT_claim_expected_1_got_${claimEventsResult.rows[0].count}`);
    }

    const claimEventIds = claimEventsResult.rows[0].event_ids;
    if (!Array.isArray(claimEventIds) || claimEventIds.length !== 1 || claimEventIds[0] !== requestId) {
      throw new Error('UNEXPECTED_EVENT_ID_claim_mismatch');
    }

    // Check intake events count and id (requestId is stored as the primary key 'id')
    const intakeEventsResult = await verifyClient.query(
      'SELECT COUNT(*)::text AS count, array_agg(id::text)::text[] AS event_ids FROM public.director_intake_gate_events'
    );
    if (parseInt(intakeEventsResult.rows[0].count) !== 1) {
      throw new Error(`UNEXPECTED_EVENT_COUNT_intake_expected_1_got_${intakeEventsResult.rows[0].count}`);
    }

    const intakeEventIds = intakeEventsResult.rows[0].event_ids;
    if (!Array.isArray(intakeEventIds) || intakeEventIds.length !== 1 || intakeEventIds[0] !== intakeRequestId) {
      throw new Error('UNEXPECTED_EVENT_ID_intake_mismatch');
    }

    console.log('✓ SQL verification: exactly 1 event each, event ids match requestIds');
  } finally {
    verifyClient.release();
  }

  console.log('\n✅ PASS: all e2e tests completed successfully');
  console.log('⚠️  WARNING: Test leaves gates paused and synthetic events in database (no cleanup)');
  process.exitCode = 0;

} catch (err) {
  console.error(`FAIL: ${err.message || err.code || 'UNKNOWN_ERROR'}`);
  process.exitCode = 1;
} finally {
  // Cleanup: close app and pool, but do NOT drop database or delete data
  if (app) {
    try { await app.close(); } catch {}
  }

  if (adminPool) {
    try { await adminPool.end(); } catch {}
  }
}