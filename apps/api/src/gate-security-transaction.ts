/**
 * gate-security-transaction.ts — TypeScript equivalent of checked-gate-operation.mjs.
 *
 * WARNING: This is an EXPERIMENT that relies on a trusted DBA and does NOT prove absence of concurrent DDL attacks.
 * Do not use in production or application code without additional safeguards.
 *
 * LIMITATIONS:
 * - Object checks are tied to PostgreSQL 18 canonical trigger definitions and specific migration versions
 * - No guarantee against concurrent DDL attacks (CREATE/DROP/ALTER during operation)
 * - Relies on trusted database administrator configuration
 * - Does not validate semantic correctness of gate logic beyond immutability hashes
 *
 * Security model:
 * - All clients are acquired from pools, but session_authorization is reset before use
 * - Multiple attestation checks run before the operation executes
 * - Operation receives operatorClient inside a transaction (COMMIT on success)
 * - Runtime client always rolls back to prevent any side effects
 * - Both connections are released with release(true) to avoid returning compromised sessions to pool
 */

import type { Pool, PoolClient } from 'pg';
import { assertUnprivilegedLogin, assertSameDatabase } from './gate-security-primitives.js';
import { assertRoleSeparation, assertRuntimeCannotBypass } from './gate-security-roles.js';
import { assertOperatorPrivileges, assertTriggerShape } from './gate-security-objects.js';

/**
 * Execute an operation with full gate attestation checks.
 *
 * @param runtimePool - Pool for runtime role connections
 * @param operatorPool - Pool for operator role connections
 * @param operation - Async function that receives operatorClient and performs the actual work
 * @returns Promise<T> Result of the operation (only returned if all checks pass and COMMIT succeeds)
 * @throws {Error} GATE_SECURITY_UNSAFE if any attestation check fails; original error from operation otherwise
 */
export async function withCheckedGate<T>(runtimePool: Pool, operatorPool: Pool, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  let runtimeClient: PoolClient | null = null;
  let operatorClient: PoolClient | null = null;
  let runtimeTransactionStarted = false;
  let operatorTransactionStarted = false;
  let preparing = true; // Track whether we're still in preparation phase (before operation)

  try {
    // CRITICAL FIX: Reject same-pool scenario BEFORE any connect calls to prevent deadlock
    if (runtimePool === operatorPool) {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Acquire clients from pools
    runtimeClient = await runtimePool.connect();
    operatorClient = await operatorPool.connect();

    // Begin transactions on both clients BEFORE any attestation checks
    await runtimeClient.query('BEGIN');
    runtimeTransactionStarted = true;

    await operatorClient.query('BEGIN');
    operatorTransactionStarted = true;

    // Run unprivileged login attestation checks (validates flags, membership, etc.)
    const runtimeRole = await assertUnprivilegedLogin(runtimeClient);
    const operatorRole = await assertUnprivilegedLogin(operatorClient);

    // Run all remaining attestation checks BEFORE the operation
    await assertSameDatabase(runtimeClient, operatorClient);
    await assertRoleSeparation(runtimeClient, runtimeRole, operatorRole);
    await assertRuntimeCannotBypass(runtimeClient, runtimeRole);
    await assertOperatorPrivileges(operatorClient, operatorRole);
    await assertTriggerShape(runtimeClient);

    // All checks passed - mark preparation complete before executing operation
    preparing = false;

    // Execute the operation with operatorClient inside transaction
    const result = await operation(operatorClient);

    // Commit operator transaction (operation succeeded)
    await operatorClient.query('COMMIT');
    operatorTransactionStarted = false; // Mark as completed

    // Rollback runtime transaction (cleanup, no side effects expected)
    try {
      await runtimeClient.query('ROLLBACK');
      runtimeTransactionStarted = false;
    } catch (err) {
      // If rollback fails after successful COMMIT, don't mask the success
      // Just continue - the operation already succeeded
    }

    return result;

  } catch (err) {
    // Attempt to rollback both transactions if they were started
    // Don't do automatic retry, just propagate the error

    if (runtimeTransactionStarted && runtimeClient) {
      try {
        await runtimeClient.query('ROLLBACK');
      } catch {} // Ignore rollback errors during cleanup
    }

    if (operatorTransactionStarted && operatorClient) {
      try {
        await operatorClient.query('ROLLBACK');
      } catch {} // Ignore rollback errors during cleanup
    }

    // If error occurred during preparation phase, mask with generic security error
    // Otherwise propagate original operation/COMMIT error
    if (preparing) {
      throw new Error('GATE_SECURITY_UNSAFE');
    } else {
      throw err;
    }

  } finally {
    // Always release both connections with release(true) to avoid returning compromised sessions
    if (runtimeClient) {
      try {
        runtimeClient.release(true);
      } catch {}
    }

    if (operatorClient) {
      try {
        operatorClient.release(true);
      } catch {}
    }
  }
}