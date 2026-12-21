#!/usr/bin/env node

/**
 * gate-role-preflight.mjs — Read-only preflight check for production role plan.
 *
 * PURPOSE: Gather informational database state BEFORE applying role hardening in production.
 * This is NOT a complete security audit and does NOT prove readiness.
 * Only read-only checks are performed; no modifications to DB or roles.
 *
 * REQUIREMENTS:
 * - QWEN_GATE_PREFLIGHT_DATABASE_URL must be explicitly set (no fallback)
 * - Runtime/operator/owner role names from explicit env vars (validated format)
 * - All connections use BEGIN READ ONLY + statement_timeout + ROLLBACK in finally
 * - NO CREATE/ALTER/GRANT/REVOKE/DROP/COMMIT or external service calls
 *
 * CHECKS PERFORMED:
 * 1. Migrations 027/028/029 present in schema_migrations (exact filenames)
 * 2. Gate objects exist (tables + functions)
 * 3. Singleton rows: count and id, paused reported as boolean (informational)
 * 4. Jobs/attempts aggregates: GROUP BY state/status (no classification)
 * 5. Role flags (LOGIN, NOSUPERUSER, etc.)
 * 6. Transitive membership between roles via pg_has_role(...,'MEMBER')
 * 7. Owner schema CREATE privilege status (informational)
 *
 * OUTPUT:
 * - Safe numbers/booleans only (no URLs, hostnames, usernames, DB names, secrets)
 * - Exit code 0 = checks completed (INFORMATIONAL — not a readiness
 *   verdict; the output requires manual review), exit code 1 = error
 * - Error messages contain only whitelisted codes, never raw exception details
 *
 * LIMITATIONS:
 * - Does NOT verify trigger behavior or function execution semantics
 * - Does NOT validate business data integrity
 * - Does NOT prove privilege separation completeness
 * - Requires full audit for production readiness confirmation
 */

import pg from 'pg';

// ─── Configuration from environment (explicit, no fallbacks) ────────────────

const PREFLIGHT_DB_URL = process.env.QWEN_GATE_PREFLIGHT_DATABASE_URL;
if (!PREFLIGHT_DB_URL) {
  console.error('[gate-role-preflight] ERROR: QWEN_GATE_PREFLIGHT_DATABASE_URL required');
  process.exit(1);
}

const RUNTIME_ROLE = process.env.QWEN_GATE_RUNTIME_ROLE;
const OPERATOR_ROLE = process.env.QWEN_GATE_OPERATOR_ROLE;
const OWNER_ROLE = process.env.QWEN_GATE_OWNER_ROLE;

if (!RUNTIME_ROLE || !OPERATOR_ROLE || !OWNER_ROLE) {
  console.error('[gate-role-preflight] ERROR: Runtime/operator/owner role env vars required');
  process.exit(1);
}

// Validate role name format (prevent SQL injection in parameterized queries later)
const ROLE_NAME_REGEX = /^[a-z0-9_]+$/;
if (!ROLE_NAME_REGEX.test(RUNTIME_ROLE) || !ROLE_NAME_REGEX.test(OPERATOR_ROLE) || !ROLE_NAME_REGEX.test(OWNER_ROLE)) {
  console.error('[gate-role-preflight] ERROR: Invalid role name format');
  process.exit(1);
}

// Validate DB URL protocol (but don't log it)
try {
  const url = new URL(PREFLIGHT_DB_URL);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error('Invalid protocol');
  }
} catch {
  console.error('[gate-role-preflight] ERROR: Invalid database URL format');
  process.exit(1);
}

// ─── Whitelisted error codes (no raw exception details) ──────────────────────

const WHITELISTED_ERRORS = new Set([
  'MIGRATIONS_MISSING',
  'GATE_OBJECTS_MISSING',
  'ROLES_NOT_FOUND',
  'QUERY_FAILED',
]);

function logError(code) {
  if (WHITELISTED_ERRORS.has(code)) {
    console.error(`[gate-role-preflight] ERROR: ${code}`);
  } else {
    console.error('[gate-role-preflight] ERROR: UNKNOWN_ERROR');
  }
}

// ─── Database connection with read-only transaction ─────────────────────────

const pool = new pg.Pool({ connectionString: PREFLIGHT_DB_URL });

async function runPreflightChecks() {
  console.log('[gate-role-preflight] Starting read-only preflight checks...');
  
  const client = await pool.connect();
  
  try {
    // Begin READ ONLY transaction with statement timeout
    await client.query('BEGIN READ ONLY');
    await client.query("SET LOCAL statement_timeout = '30s'");
    
    const results = {};
    
    // ─── Check 1: Migrations 027/028/029 present (exact filenames) ────────────
    
    const migrationCheck = await client.query(`
      SELECT version
      FROM schema_migrations
      WHERE version IN ('027_claim_gate.sql', '028_claim_gate_events.sql', '029_intake_gate.sql')
      ORDER BY version
    `);
    
    const foundVersions = new Set(migrationCheck.rows.map(r => r.version));
    const expectedVersions = ['027_claim_gate.sql', '028_claim_gate_events.sql', '029_intake_gate.sql'];
    const missingVersions = expectedVersions.filter(v => !foundVersions.has(v));
    
    results.migrationsPresent = (missingVersions.length === 0);
    console.log(`[gate-role-preflight] Migrations 027-029: ${results.migrationsPresent ? 'PRESENT' : 'MISSING'} (${migrationCheck.rows.length}/3)`);
    
    if (!results.migrationsPresent) {
      throw new Error('MIGRATIONS_MISSING');
    }
    
    // ─── Check 2: Gate objects exist ──────────────────────────────────────────
    
    const gateTablesCheck = await client.query(`
      SELECT COUNT(*)::text AS count
      FROM pg_class c
      JOIN pg_namespace n ON c.relnamespace = n.oid
      WHERE c.relname IN ('director_claim_gate', 'director_intake_gate', 
                          'director_claim_gate_events', 'director_intake_gate_events')
        AND n.nspname = 'public'
        AND c.relkind = 'r'
    `);
    
    const gateFunctionsCheck = await client.query(`
      SELECT COUNT(*)::text AS count
      FROM pg_proc p
      JOIN pg_namespace n ON p.pronamespace = n.oid
      WHERE p.proname IN ('director_claim_gate_check', 'director_intake_gate_check')
        AND n.nspname = 'public'
        AND p.prokind = 'f'
        AND p.pronargs = 0
        AND p.prorettype = 'pg_catalog.trigger'::regtype
    `);
    
    const tableCount = parseInt(gateTablesCheck.rows[0].count, 10);
    const funcCount = parseInt(gateFunctionsCheck.rows[0].count, 10);
    
    results.gateObjectsExist = (tableCount === 4 && funcCount === 2);
    console.log(`[gate-role-preflight] Gate objects: ${results.gateObjectsExist ? 'PRESENT' : 'MISSING'} (${tableCount} tables, ${funcCount} functions)`);
    
    if (!results.gateObjectsExist) {
      throw new Error('GATE_OBJECTS_MISSING');
    }
    
    // ─── Check 3: Singleton rows — count and id, paused as boolean (informational) ──
    
    const claimGateCheck = await client.query(`
      SELECT COUNT(*)::text AS count,
             BOOL_OR(id = 1) AS has_id_1,
             BOOL_AND(paused) AS all_paused
      FROM public.director_claim_gate
    `);
    
    const intakeGateCheck = await client.query(`
      SELECT COUNT(*)::text AS count,
             BOOL_OR(id = 1) AS has_id_1,
             BOOL_AND(paused) AS all_paused
      FROM public.director_intake_gate
    `);
    
    const claimCount = parseInt(claimGateCheck.rows[0].count, 10);
    const intakeCount = parseInt(intakeGateCheck.rows[0].count, 10);
    const claimHasId1 = claimGateCheck.rows[0].has_id_1;
    const intakeHasId1 = intakeGateCheck.rows[0].has_id_1;
    const claimPaused = claimGateCheck.rows[0].all_paused;
    const intakePaused = intakeGateCheck.rows[0].all_paused;
    
    results.singletonRowsValid = (claimCount === 1 && intakeCount === 1 && 
                                 claimHasId1 && intakeHasId1);
    console.log(`[gate-role-preflight] Singleton rows: ${results.singletonRowsValid ? 'VALID' : 'INVALID'} ` +
                `(claim_count=${claimCount}, intake_count=${intakeCount}, claim_has_id_1=${claimHasId1}, intake_has_id_1=${intakeHasId1})`);
    console.log(`[gate-role-preflight] Paused status (informational): claim_paused=${claimPaused}, intake_paused=${intakePaused}`);
    
    if (!results.singletonRowsValid) {
      throw new Error('GATE_OBJECTS_MISSING'); // Reuse existing code for structural issues
    }
    
    // ─── Check 4: Jobs/attempts aggregates — GROUP BY state/status (no classification) ──
    
    const jobsStateGroups = await client.query(`
      SELECT state, COUNT(*)::text AS count
      FROM public.jobs
      GROUP BY state
      ORDER BY state
    `);
    
    const attemptsStateGroups = await client.query(`
      SELECT state, COUNT(*)::text AS count
      FROM public.attempts
      GROUP BY state
      ORDER BY state
    `);
    
    results.jobsByState = jobsStateGroups.rows.map(r => ({ state: r.state, count: parseInt(r.count, 10) }));
    results.attemptsByState = attemptsStateGroups.rows.map(r => ({ state: r.state, count: parseInt(r.count, 10) }));
    
    console.log('[gate-role-preflight] Jobs by state:');
    for (const row of results.jobsByState) {
      console.log(`  ${row.state}: ${row.count}`);
    }
    
    console.log('[gate-role-preflight] Attempts by state:');
    for (const row of results.attemptsByState) {
      console.log(`  ${row.state}: ${row.count}`);
    }
    
    // ─── Check 5: Role flags ──────────────────────────────────────────────────
    
    const roleFlagsCheck = await client.query(`
      SELECT rolname,
             rolsuper::text AS is_super,
             rolcanlogin::text AS can_login,
             rolcreatedb::text AS has_createdb,
             rolcreaterole::text AS has_createrole,
             rolreplication::text AS has_replication,
             rolbypassrls::text AS has_bypassrls
      FROM pg_roles
      WHERE rolname IN ($1, $2, $3)
      ORDER BY rolname
    `, [RUNTIME_ROLE, OPERATOR_ROLE, OWNER_ROLE]);
    
    if (roleFlagsCheck.rows.length !== 3) {
      throw new Error('ROLES_NOT_FOUND');
    }
    
    let rolesValid = true;
    for (const row of roleFlagsCheck.rows) {
      // All roles must not be superuser and have no dangerous flags
      if (row.is_super === 'true' || row.has_createdb === 'true' || 
          row.has_createrole === 'true' || row.has_replication === 'true' || 
          row.has_bypassrls === 'true') {
        rolesValid = false;
        break;
      }
      
      // Owner must be NOLOGIN, runtime/operator must be LOGIN
      if (row.rolname === OWNER_ROLE && row.can_login !== 'false') {
        rolesValid = false;
        break;
      }
      if ((row.rolname === RUNTIME_ROLE || row.rolname === OPERATOR_ROLE) && row.can_login !== 'true') {
        rolesValid = false;
        break;
      }
    }
    
    results.roleFlagsValid = rolesValid;
    console.log(`[gate-role-preflight] Role flags: ${results.roleFlagsValid ? 'VALID' : 'INVALID'}`);
    
    if (!results.roleFlagsValid) {
      throw new Error('ROLES_NOT_FOUND'); // Reuse existing code for role issues
    }
    
    // ─── Check 6: Transitive membership via pg_has_role(...,'MEMBER') ─────────
    
    const transitiveMembershipCheck = await client.query(`
      SELECT 
        pg_has_role($1, $2, 'MEMBER') AS runtime_is_operator_member,
        pg_has_role($2, $1, 'MEMBER') AS operator_is_runtime_member,
        pg_has_role($1, $3, 'MEMBER') AS runtime_is_owner_member,
        pg_has_role($3, $1, 'MEMBER') AS owner_is_runtime_member,
        pg_has_role($2, $3, 'MEMBER') AS operator_is_owner_member,
        pg_has_role($3, $2, 'MEMBER') AS owner_is_operator_member
    `, [RUNTIME_ROLE, OPERATOR_ROLE, OWNER_ROLE]);
    
    const membershipRow = transitiveMembershipCheck.rows[0];
    const anyMembership = 
      membershipRow.runtime_is_operator_member || 
      membershipRow.operator_is_runtime_member ||
      membershipRow.runtime_is_owner_member ||
      membershipRow.owner_is_runtime_member ||
      membershipRow.operator_is_owner_member ||
      membershipRow.owner_is_operator_member;
    
    results.noTransitiveMembership = !anyMembership;
    console.log(`[gate-role-preflight] Transitive membership: ${results.noTransitiveMembership ? 'NONE' : 'DETECTED'}`);
    
    if (!results.noTransitiveMembership) {
      throw new Error('ROLES_NOT_FOUND'); // Reuse existing code for role issues
    }
    
    // ─── Check 7: Owner schema CREATE privilege status (informational) ────────
    
    const ownerCreateCheck = await client.query(`
      SELECT has_schema_privilege($1, 'public', 'CREATE')::text AS has_create
    `, [OWNER_ROLE]);
    
    results.ownerCreateStatus = (ownerCreateCheck.rows[0].has_create === 'true');
    console.log(`[gate-role-preflight] Owner CREATE on public: ${results.ownerCreateStatus ? 'HAS' : 'LACKS'} (informational)`);
    
    // ─── Final summary ────────────────────────────────────────────────────────
    
    console.log('\n[gate-role-preflight] === PREFLIGHT SUMMARY (INFORMATIONAL ONLY) ===');
    console.log(`Migrations 027-029: ${results.migrationsPresent ? '✓' : '✗'}`);
    console.log(`Gate objects: ${results.gateObjectsExist ? '✓' : '✗'}`);
    console.log(`Singleton rows (count+id): ${results.singletonRowsValid ? '✓' : '✗'}`);
    console.log(`Role flags: ${results.roleFlagsValid ? '✓' : '✗'}`);
    console.log(`No transitive membership: ${results.noTransitiveMembership ? '✓' : '✗'}`);
    console.log(`Owner CREATE: ${results.ownerCreateStatus ? 'HAS' : 'LACKS'} (informational)`);
    
    console.log('\n[gate-role-preflight] NOTE: This is informational only. Does NOT prove production readiness.');
    console.log('[gate-role-preflight] NOTE: Full audit required before applying role hardening.');
    console.log('[gate-role-preflight] NOTE: Exit code 0 means checks completed, NOT readiness — review the output manually.');
    console.log('[gate-role-preflight] NOTE: Fail-closed enforcement is provided by the API gate attestation, not by this script.');
    
  } catch (err) {
    // Only log whitelisted error codes, never raw exception details
    const errorCode = err.message || 'UNKNOWN_ERROR';
    logError(errorCode);
    process.exitCode = 1;
    
  } finally {
    // Always rollback and release/end, regardless of success or failure
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors (connection may already be closed)
    }
    client.release();
    await pool.end();
  }
}

// ─── Main execution ──────────────────────────────────────────────────────────

runPreflightChecks().catch(() => {
  console.error('[gate-role-preflight] ERROR: UNKNOWN_ERROR');
  process.exit(1);
});