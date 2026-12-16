/**
 * gate-security-primitives.ts — TypeScript equivalents of local prototype attestation checks.
 *
 * WARNING: These functions do NOT authorize gate access themselves. They only perform basic
 * role identity and privilege flag checks on the CURRENT pg client connections AFTER BEGIN has been
 * issued by caller code. The caller owns transaction lifecycle (COMMIT/ROLLBACK/release).
 *
 * LIMITATIONS:
 * - Does not verify ownership or membership details beyond basic identity checks
 * - Does not check table/function privileges
 * - Does not monitor other sessions or transactions beyond the provided clients
 * - Advisory lock lives until end of transaction; false result may occur due to collision on first client
 *   (another session holding the same lock key), in which case these functions fail closed with GATE_SECURITY_UNSAFE
 * - Not a complete isolation proof; only demonstrates current connection state
 */

import type { PoolClient } from 'pg';
import crypto from 'node:crypto';

/**
 * Assert that current session user is unprivileged after RESET SESSION AUTHORIZATION.
 * Must be called AFTER BEGIN by caller code.
 * Uses exclusively the passed client; does not modify transaction state.
 *
 * @param client - Active PostgreSQL client (must have open transaction)
 * @returns Promise<string> Safe role identifier for subsequent local checks
 * @throws {Error} GATE_SECURITY_UNSAFE if any check fails (no details exposed)
 */
export async function assertUnprivilegedLogin(client: PoolClient): Promise<string> {
  try {
    // Reset session authorization to ensure we're checking actual login role
    await client.query('RESET SESSION AUTHORIZATION');

    // Query current_user, session_user, and privilege flags from pg_roles
    const result = await client.query(`
      SELECT
        current_user AS cu,
        session_user AS su,
        r.rolsuper,
        r.rolcreatedb,
        r.rolcreaterole,
        r.rolreplication,
        r.rolbypassrls,
        r.rolcanlogin
      FROM pg_roles r
      WHERE r.rolname = current_user
    `);

    if (result.rows.length === 0) {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    const row = result.rows[0];
    const { cu, su, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolcanlogin } = row;

    // Check 1: current_user must equal session_user
    if (cu !== su) {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 2: Role must NOT be superuser
    if (rolsuper === true) {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 3: Role must NOT have CREATEDB privilege
    if (rolcreatedb === true) {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 4: Role must NOT have CREATEROLE privilege
    if (rolcreaterole === true) {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 5: Role must NOT have REPLICATION privilege
    if (rolreplication === true) {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 6: Role must NOT have BYPASSRLS privilege
    if (rolbypassrls === true) {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 7: Role MUST be LOGIN capable (NOLOGIN roles cannot establish sessions)
    if (rolcanlogin !== true) {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 8: Verify transitive membership — current role must NOT be member of ANY role with dangerous flags
    // This catches bypass via group membership even when NOINHERIT is set on the current role
    const membershipResult = await client.query(`
      SELECT r.rolname,
             r.rolsuper,
             r.rolcreatedb,
             r.rolcreaterole,
             r.rolreplication,
             r.rolbypassrls
      FROM pg_roles r
      WHERE pg_has_role(current_user, r.oid, 'MEMBER')
        AND (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
    `);

    if (membershipResult.rows.length > 0) {
      // Found at least one role with dangerous flags that current_user is member of
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Success: return safe role identifier for subsequent local checks
    return cu;

  } catch (err) {
    // Never expose internal details; only generic error code
    throw new Error('GATE_SECURITY_UNSAFE');
  }
}

/**
 * Assert that both clients are connected to the same physical database and can coordinate via advisory locks.
 * Must be called AFTER BEGIN by caller code on both clients.
 * Uses exclusively the passed clients; does not modify transaction state.
 *
 * @param firstClient - First active PostgreSQL client (must have open transaction)
 * @param secondClient - Second active PostgreSQL client (must have open transaction, same DB as first)
 * @returns Promise<void> Resolves successfully if both clients can coordinate via advisory lock
 * @throws {Error} GATE_SECURITY_UNSAFE if any check fails (no details exposed)
 */
export async function assertSameDatabase(firstClient: PoolClient, secondClient: PoolClient): Promise<void> {
  try {
    // Generate random signed int32 keys for advisory lock test
    const key1 = crypto.randomBytes(4).readInt32BE(0);
    const key2 = crypto.randomBytes(4).readInt32BE(0);

    // First client tries to acquire advisory lock — MUST succeed
    const result1 = await firstClient.query(
      'SELECT pg_try_advisory_xact_lock($1::int, $2::int) AS acquired',
      [key1, key2]
    );

    if (result1.rows[0].acquired !== true) {
      // Collision on first client: another session holds this lock key
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Second client tries to acquire same advisory lock — MUST fail (blocked by first)
    const result2 = await secondClient.query(
      'SELECT pg_try_advisory_xact_lock($1::int, $2::int) AS acquired',
      [key1, key2]
    );

    if (result2.rows[0].acquired !== false) {
      // Second client unexpectedly succeeded — indicates different database or connection issue
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Success: both clients coordinated via advisory lock in same database
    return;

  } catch (err) {
    // Never expose internal details; only generic error code
    throw new Error('GATE_SECURITY_UNSAFE');
  }
}