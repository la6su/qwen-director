/**
 * smoke_gate_migration_acl.mjs — regression test for runtime migration-history ACL enforcement.
 *
 * This test verifies that:
 * 1. Runtime role cannot bypass gate security checks on properly prepared fixture DB
 * 2. Granting UPDATE on schema_migrations to runtime causes assertRuntimeCannotBypass to fail
 * 3. Transaction rollback ensures grant is not persisted even if test fails
 *
 * Requirements:
 * - QWEN_TEST_DATABASE_URL (runtime role)
 * - QWEN_TEST_ADMIN_DATABASE_URL (admin/superuser)
 * - QWEN_GATE_OPERATOR_DATABASE_URL (operator role)
 * - All must point to same isolated *_test database
 *
 * No DELETE/DROP/COMMIT operations. No secrets logged. Any error → exit 1.
 */

import pg from 'pg';
import { requireGateTestRoles } from './lib/gate-test-roles.mjs';
import './lib/test-database.mjs';
import { assertRuntimeCannotBypass } from '../apps/api/src/gate-security-roles.ts';

// Allowlisted error codes for safe logging (no URLs, SQL, or internal details)
const ALLOWED_ERROR_CODES = new Set([
  'GATE_SECURITY_UNSAFE',
  'PRIVILEGE_MISSING',
  'PRIVILEGE_PERSISTED',
  'UNEXPECTED_SUCCESS',
  'ENV_VALIDATION_FAILED',
  'CONNECTION_FAILED',
  'QUERY_FAILED',
  'CLEANUP_FAILED',
]);

function log(msg) {
  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] ${msg}`);
}

function error(stage, code) {
  const timestamp = new Date().toISOString();
  // Only log stage and allowlisted code; never log err.message which may contain URLs/SQL
  console.error(`[${timestamp}] ERROR: stage=${stage}, code=${code || 'UNKNOWN'}`);
}

async function main() {
  let stage = 'init';
  let client = null;
  let transactionOpen = false;

  try {
    // Step 1: Validate environment and get URLs
    stage = 'validate-env';
    const { adminUrl } = requireGateTestRoles();

    // Extract runtime role from QWEN_TEST_DATABASE_URL username (URL-decoded)
    const runtimeUrl = process.env.QWEN_TEST_DATABASE_URL;
    const url = new URL(runtimeUrl);
    const runtimeRole = decodeURIComponent(url.username);

    // Escape SQL identifier for safe use in queries (never log the role name)
    const escapedRuntimeRole = pg.escapeIdentifier(runtimeRole);
    log('✓ Runtime role extracted (not logged)');

    // Step 2: Connect as admin to validated adminUrl
    stage = 'connect-admin';
    client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    log('✓ Admin client connected');

    // Step 3: BEGIN transaction
    stage = 'begin-transaction';
    await client.query('BEGIN');
    transactionOpen = true;
    log('✓ Transaction started');

    // Step 4: SET LOCAL ROLE runtime and call assertRuntimeCannotBypass (expect success)
    stage = 'set-local-role-runtime';
    await client.query(`SET LOCAL ROLE ${escapedRuntimeRole}`);
    log('✓ Switched to runtime role within transaction');

    stage = 'assert-runtime-bypass-clean';
    try {
      await assertRuntimeCannotBypass(client, runtimeRole);
      log('✓ assertRuntimeCannotBypass passed on clean fixture (expected)');
    } catch (err) {
      // Throw with fixed safe code; outer handler will log stage + code only
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Step 5: RESET ROLE (still within transaction)
    stage = 'reset-role';
    await client.query('RESET ROLE');
    log('✓ Reset to admin role within transaction');

    // Step 6: GRANT UPDATE on schema_migrations to runtimeRole
    stage = 'grant-update-schema-migrations';
    await client.query(`GRANT UPDATE ON public.schema_migrations TO ${escapedRuntimeRole}`);
    log('✓ Granted UPDATE privilege on schema_migrations to runtime (within transaction)');

    // Step 7: SET LOCAL ROLE runtime again and verify has_table_privilege = true
    stage = 'verify-grant-applied';
    await client.query(`SET LOCAL ROLE ${escapedRuntimeRole}`);

    const privCheck = await client.query(
      `SELECT has_table_privilege(current_user, 'public.schema_migrations', 'UPDATE')::text AS can_update`
    );

    if (privCheck.rows[0].can_update !== 'true') {
      throw new Error('PRIVILEGE_MISSING');
    }
    log('✓ Verified runtime has UPDATE privilege on schema_migrations');

    // Step 8: Call assertRuntimeCannotBypass (expect GATE_SECURITY_UNSAFE)
    stage = 'assert-runtime-bypass-with-grant';
    try {
      await assertRuntimeCannotBypass(client, runtimeRole);
      throw new Error('UNEXPECTED_SUCCESS');
    } catch (err) {
      if (err.message !== 'GATE_SECURITY_UNSAFE') {
        throw new Error('QUERY_FAILED');
      }
      log('✓ assertRuntimeCannotBypass correctly rejected with UPDATE grant (GATE_SECURITY_UNSAFE)');
    }

    // Step 9: ROLLBACK to undo the GRANT (even if test fails later, grant won't persist)
    stage = 'rollback';
    await client.query('ROLLBACK');
    transactionOpen = false;
    log('✓ Transaction rolled back (GRANT not persisted)');

    // Step 10: Verify UPDATE privilege is gone after rollback (mandatory check)
    stage = 'verify-privilege-revoked';
    const postRollbackCheck = await client.query(
      `SELECT has_table_privilege($1, 'public.schema_migrations', 'UPDATE')::text AS can_update`,
      [runtimeRole]
    );

    if (postRollbackCheck.rows[0].can_update !== 'false') {
      throw new Error('PRIVILEGE_PERSISTED');
    }
    log('✓ Verified UPDATE privilege revoked after ROLLBACK');

    // All test steps completed successfully — PASS will be printed in finally after cleanup

  } catch (err) {
    // Log only stage and allowlisted code; never log err.message
    const code = ALLOWED_ERROR_CODES.has(err.message) ? err.message : 'UNKNOWN';
    error(stage, code);
    process.exitCode = 1;

  } finally {
    // Cleanup: ensure ROLLBACK if transaction still open, then close client
    let cleanupFailed = false;

    if (client) {
      try {
        if (transactionOpen) {
          await client.query('ROLLBACK');
        }
      } catch (_) {
        cleanupFailed = true;
      }

      try {
        await client.end();
      } catch (_) {
        cleanupFailed = true;
      }
    }

    // Only output PASS if no errors AND cleanup succeeded
    if (!cleanupFailed && process.exitCode !== 1) {
      console.log('PASS: smoke_gate_migration_acl test completed successfully');
      process.exitCode = 0;
    } else if (cleanupFailed) {
      error(stage, 'CLEANUP_FAILED');
      process.exitCode = 1;
    }
    // If process.exitCode is already 1 from catch above, don't override it
  }
}

main().catch(err => {
  // Fatal error: log only stage and allowlisted code
  const code = ALLOWED_ERROR_CODES.has(err.message) ? err.message : 'UNKNOWN';
  error('fatal', code);
  process.exitCode = 1;
});