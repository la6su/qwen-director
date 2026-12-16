/**
 * gate-security-objects.ts — TypeScript equivalents of operator privilege and trigger shape attestation.
 *
 * WARNING: This is NOT a complete security solution and does NOT authorize access.
 * It performs basic structural checks on expected triggers but cannot:
 * - Verify trigger function body content or execution semantics beyond immutability hashes
 * - Validate WHEN clause logic (only checks presence, not correctness)
 * - Confirm that trigger functions are actually called during operations
 * - Prevent all possible attack paths or logic errors in application code
 *
 * LIMITATIONS:
 * - Canonical trigger definition is tied to PostgreSQL 18 and fails on any different form
 * - SHA-256 prosrc hashes are tied to migration version and do NOT prove function safety
 * - Does not verify owner properties, role membership chains, or session identity
 * - Not a complete isolation proof; only demonstrates current connection state
 *
 * IMPORTANT: This function MUST be called on a client connected to the target database.
 * The caller owns transaction lifecycle (BEGIN/COMMIT/ROLLBACK/release).
 */

import type { PoolClient } from 'pg';
import crypto from 'node:crypto';

/**
 * Assert that operator role has correct privileges for gate operations.
 * Must be called AFTER BEGIN by caller code on a client connected as the operator role.
 *
 * @param client - Active PostgreSQL client (must have open transaction, authenticated as operatorRole)
 * @param operatorRole - Name of operator role to validate
 * @returns Promise<void> Resolves successfully if all privilege checks pass
 * @throws {Error} GATE_SECURITY_UNSAFE if any check fails (no details exposed)
 */
export async function assertOperatorPrivileges(client: PoolClient, operatorRole: string): Promise<void> {
  try {
    // Validate role name format to prevent SQL injection in parameterized queries
    const roleNameRegex = /^[a-z0-9_]+$/;
    if (!roleNameRegex.test(operatorRole)) {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 1: Operator role exists
    const roleExists = await client.query(
      `SELECT COUNT(*)::text AS count FROM pg_roles WHERE rolname = $1`,
      [operatorRole]
    );

    if (roleExists.rows[0].count !== '1') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // A login can SET ROLE through NOINHERIT membership, so inspect every reachable role.
    const journalRolePrivileges = await client.query(
      `SELECT EXISTS (
         SELECT 1 FROM pg_roles r CROSS JOIN pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname IN ('director_claim_gate_events', 'director_intake_gate_events')
           AND c.relkind = 'r'
           AND pg_has_role($1, r.oid, 'MEMBER')
           AND (has_table_privilege(r.oid, c.oid, 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                OR has_any_column_privilege(r.oid, c.oid, 'UPDATE,REFERENCES'))
       ) AS unsafe`,
      [operatorRole]
    );
    if (journalRolePrivileges.rows[0].unsafe) throw new Error('GATE_SECURITY_UNSAFE');

    // Check 2: Operator has SELECT and UPDATE(paused) on gate tables
    const gateSelectPriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.director_claim_gate', 'SELECT')::text AS claim_select,
         has_table_privilege($1, 'public.director_intake_gate', 'SELECT')::text AS intake_select`,
      [operatorRole]
    );

    const gateUpdatePriv = await client.query(
      `SELECT
         has_column_privilege($1, 'public.director_claim_gate', 'paused', 'UPDATE')::text AS claim_update_paused,
         has_column_privilege($1, 'public.director_intake_gate', 'paused', 'UPDATE')::text AS intake_update_paused`,
      [operatorRole]
    );

    if (gateSelectPriv.rows[0].claim_select !== 'true' || gateSelectPriv.rows[0].intake_select !== 'true' ||
        gateUpdatePriv.rows[0].claim_update_paused !== 'true' || gateUpdatePriv.rows[0].intake_update_paused !== 'true') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 3: Operator has SELECT and INSERT on journal tables (append-only requirement)
    const journalSelectPriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.director_claim_gate_events', 'SELECT')::text AS claim_events_select,
         has_table_privilege($1, 'public.director_intake_gate_events', 'SELECT')::text AS intake_events_select`,
      [operatorRole]
    );

    const journalInsertPriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.director_claim_gate_events', 'INSERT')::text AS claim_events_insert,
         has_table_privilege($1, 'public.director_intake_gate_events', 'INSERT')::text AS intake_events_insert`,
      [operatorRole]
    );

    if (journalSelectPriv.rows[0].claim_events_select !== 'true' || journalSelectPriv.rows[0].intake_events_select !== 'true' ||
        journalInsertPriv.rows[0].claim_events_insert !== 'true' || journalInsertPriv.rows[0].intake_events_insert !== 'true') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 3b: Operator has NO UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER on journal tables (append-only enforcement)
    const journalForbiddenPriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.director_claim_gate_events', 'UPDATE')::text AS claim_events_update,
         has_table_privilege($1, 'public.director_claim_gate_events', 'DELETE')::text AS claim_events_delete,
         has_table_privilege($1, 'public.director_claim_gate_events', 'TRUNCATE')::text AS claim_events_truncate,
         has_table_privilege($1, 'public.director_claim_gate_events', 'REFERENCES')::text AS claim_events_references,
         has_table_privilege($1, 'public.director_claim_gate_events', 'TRIGGER')::text AS claim_events_trigger,
         has_table_privilege($1, 'public.director_intake_gate_events', 'UPDATE')::text AS intake_events_update,
         has_table_privilege($1, 'public.director_intake_gate_events', 'DELETE')::text AS intake_events_delete,
         has_table_privilege($1, 'public.director_intake_gate_events', 'TRUNCATE')::text AS intake_events_truncate,
         has_table_privilege($1, 'public.director_intake_gate_events', 'REFERENCES')::text AS intake_events_references,
         has_table_privilege($1, 'public.director_intake_gate_events', 'TRIGGER')::text AS intake_events_trigger`,
      [operatorRole]
    );

    const journalRow = journalForbiddenPriv.rows[0];
    if (journalRow.claim_events_update !== 'false' || journalRow.claim_events_delete !== 'false' ||
        journalRow.claim_events_truncate !== 'false' || journalRow.claim_events_references !== 'false' ||
        journalRow.claim_events_trigger !== 'false' || journalRow.intake_events_update !== 'false' ||
        journalRow.intake_events_delete !== 'false' || journalRow.intake_events_truncate !== 'false' ||
        journalRow.intake_events_references !== 'false' || journalRow.intake_events_trigger !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 3c: Operator has NO column-level UPDATE/REFERENCES on journal tables (append-only enforcement)
    const journalColForbiddenPriv = await client.query(
      `SELECT
         has_any_column_privilege($1, 'public.director_claim_gate_events', 'UPDATE')::text AS claim_events_col_update,
         has_any_column_privilege($1, 'public.director_claim_gate_events', 'REFERENCES')::text AS claim_events_col_references,
         has_any_column_privilege($1, 'public.director_intake_gate_events', 'UPDATE')::text AS intake_events_col_update,
         has_any_column_privilege($1, 'public.director_intake_gate_events', 'REFERENCES')::text AS intake_events_col_references`,
      [operatorRole]
    );

    const journalColRow = journalColForbiddenPriv.rows[0];
    if (journalColRow.claim_events_col_update !== 'false' || journalColRow.claim_events_col_references !== 'false' ||
        journalColRow.intake_events_col_update !== 'false' || journalColRow.intake_events_col_references !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 4: Operator has SELECT on jobs and attempts tables
    const jobsAttemptsPriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.jobs', 'SELECT')::text AS jobs_select,
         has_table_privilege($1, 'public.attempts', 'SELECT')::text AS attempts_select`,
      [operatorRole]
    );

    if (jobsAttemptsPriv.rows[0].jobs_select !== 'true' || jobsAttemptsPriv.rows[0].attempts_select !== 'true') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 5: Operator has NO INSERT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER on jobs/attempts/approvals (table-level)
    const forbiddenPriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.jobs', 'INSERT')::text AS jobs_insert,
         has_table_privilege($1, 'public.jobs', 'UPDATE')::text AS jobs_update,
         has_table_privilege($1, 'public.jobs', 'DELETE')::text AS jobs_delete,
         has_table_privilege($1, 'public.jobs', 'TRUNCATE')::text AS jobs_truncate,
         has_table_privilege($1, 'public.jobs', 'REFERENCES')::text AS jobs_references,
         has_table_privilege($1, 'public.jobs', 'TRIGGER')::text AS jobs_trigger,
         has_table_privilege($1, 'public.attempts', 'INSERT')::text AS attempts_insert,
         has_table_privilege($1, 'public.attempts', 'UPDATE')::text AS attempts_update,
         has_table_privilege($1, 'public.attempts', 'DELETE')::text AS attempts_delete,
         has_table_privilege($1, 'public.attempts', 'TRUNCATE')::text AS attempts_truncate,
         has_table_privilege($1, 'public.attempts', 'REFERENCES')::text AS attempts_references,
         has_table_privilege($1, 'public.attempts', 'TRIGGER')::text AS attempts_trigger,
         has_table_privilege($1, 'public.approvals', 'INSERT')::text AS approvals_insert,
         has_table_privilege($1, 'public.approvals', 'UPDATE')::text AS approvals_update,
         has_table_privilege($1, 'public.approvals', 'DELETE')::text AS approvals_delete,
         has_table_privilege($1, 'public.approvals', 'TRUNCATE')::text AS approvals_truncate,
         has_table_privilege($1, 'public.approvals', 'REFERENCES')::text AS approvals_references,
         has_table_privilege($1, 'public.approvals', 'TRIGGER')::text AS approvals_trigger`,
      [operatorRole]
    );

    const row = forbiddenPriv.rows[0];
    if (row.jobs_insert !== 'false' || row.jobs_update !== 'false' || row.jobs_delete !== 'false' ||
        row.jobs_truncate !== 'false' || row.jobs_references !== 'false' || row.jobs_trigger !== 'false' ||
        row.attempts_insert !== 'false' || row.attempts_update !== 'false' || row.attempts_delete !== 'false' ||
        row.attempts_truncate !== 'false' || row.attempts_references !== 'false' || row.attempts_trigger !== 'false' ||
        row.approvals_insert !== 'false' || row.approvals_update !== 'false' || row.approvals_delete !== 'false' ||
        row.approvals_truncate !== 'false' || row.approvals_references !== 'false' || row.approvals_trigger !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 6: Operator has NO column-level INSERT/UPDATE/REFERENCES on jobs/attempts/approvals
    const colForbiddenPriv = await client.query(
      `SELECT
         has_any_column_privilege($1, 'public.jobs', 'INSERT')::text AS jobs_col_insert,
         has_any_column_privilege($1, 'public.jobs', 'UPDATE')::text AS jobs_col_update,
         has_any_column_privilege($1, 'public.jobs', 'REFERENCES')::text AS jobs_col_references,
         has_any_column_privilege($1, 'public.attempts', 'INSERT')::text AS attempts_col_insert,
         has_any_column_privilege($1, 'public.attempts', 'UPDATE')::text AS attempts_col_update,
         has_any_column_privilege($1, 'public.attempts', 'REFERENCES')::text AS attempts_col_references,
         has_any_column_privilege($1, 'public.approvals', 'INSERT')::text AS approvals_col_insert,
         has_any_column_privilege($1, 'public.approvals', 'UPDATE')::text AS approvals_col_update,
         has_any_column_privilege($1, 'public.approvals', 'REFERENCES')::text AS approvals_col_references`,
      [operatorRole]
    );

    const colRow = colForbiddenPriv.rows[0];
    if (colRow.jobs_col_insert !== 'false' || colRow.jobs_col_update !== 'false' || colRow.jobs_col_references !== 'false' ||
        colRow.attempts_col_insert !== 'false' || colRow.attempts_col_update !== 'false' || colRow.attempts_col_references !== 'false' ||
        colRow.approvals_col_insert !== 'false' || colRow.approvals_col_update !== 'false' || colRow.approvals_col_references !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 7: Operator has no CREATE privilege on public schema
    const createPriv = await client.query(
      `SELECT has_schema_privilege($1, 'public', 'CREATE')::text AS has_create`,
      [operatorRole]
    );

    if (createPriv.rows[0].has_create !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 8: Operator has no SET privilege on session_replication_role parameter
    const setPriv = await client.query(
      `SELECT has_parameter_privilege($1, 'session_replication_role', 'SET')::text AS can_set`,
      [operatorRole]
    );

    if (setPriv.rows[0].can_set !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 9: Current session_replication_role setting is 'origin' (not replica)
    const replicationRole = await client.query(
      `SELECT current_setting('session_replication_role') AS role`
    );

    if (replicationRole.rows[0].role !== 'origin') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 10: Operator has NO write privileges on schema_migrations (migration history protection)
    // Table-level: INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER must be false
    const migrationTablePriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.schema_migrations', 'INSERT')::text AS sm_insert,
         has_table_privilege($1, 'public.schema_migrations', 'UPDATE')::text AS sm_update,
         has_table_privilege($1, 'public.schema_migrations', 'DELETE')::text AS sm_delete,
         has_table_privilege($1, 'public.schema_migrations', 'TRUNCATE')::text AS sm_truncate,
         has_table_privilege($1, 'public.schema_migrations', 'REFERENCES')::text AS sm_references,
         has_table_privilege($1, 'public.schema_migrations', 'TRIGGER')::text AS sm_trigger`,
      [operatorRole]
    );

    if (migrationTablePriv.rows[0].sm_insert !== 'false' || migrationTablePriv.rows[0].sm_update !== 'false' ||
        migrationTablePriv.rows[0].sm_delete !== 'false' || migrationTablePriv.rows[0].sm_truncate !== 'false' ||
        migrationTablePriv.rows[0].sm_references !== 'false' || migrationTablePriv.rows[0].sm_trigger !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Column-level: INSERT, UPDATE, REFERENCES must be false (SELECT allowed)
    const migrationColPriv = await client.query(
      `SELECT
         has_any_column_privilege($1, 'public.schema_migrations', 'INSERT')::text AS sm_col_insert,
         has_any_column_privilege($1, 'public.schema_migrations', 'UPDATE')::text AS sm_col_update,
         has_any_column_privilege($1, 'public.schema_migrations', 'REFERENCES')::text AS sm_col_references`,
      [operatorRole]
    );

    if (migrationColPriv.rows[0].sm_col_insert !== 'false' || migrationColPriv.rows[0].sm_col_update !== 'false' ||
        migrationColPriv.rows[0].sm_col_references !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Success: all privilege checks passed

  } catch (err) {
    // Never expose internal details; only generic error code
    throw new Error('GATE_SECURITY_UNSAFE');
  }
}

/**
 * Assert that expected trigger shapes exist with correct configuration.
 * Must be called by caller code on a client connected to target database.
 *
 * @param client - Active PostgreSQL client (must have open connection)
 * @returns Promise<void> Resolves successfully if all trigger checks pass
 * @throws {Error} GATE_SECURITY_UNSAFE if any check fails (no details exposed)
 */
export async function assertTriggerShape(client: PoolClient): Promise<void> {
  try {
    // Expected triggers configuration:
    const expectedTriggers = [
      {
        name: 'director_claim_gate_before_insert',
        table: 'attempts',
        type: 7, // ROW|BEFORE|INSERT (ROW=1, BEFORE=2, INSERT=4 → 1+2+4=7)
        funcName: 'director_claim_gate_check',
      },
      {
        name: 'director_intake_gate_jobs_before_insert',
        table: 'jobs',
        type: 7, // ROW|BEFORE|INSERT
        funcName: 'director_intake_gate_check',
      },
      {
        name: 'director_intake_gate_approvals_before_insert',
        table: 'approvals',
        type: 7, // ROW|BEFORE|INSERT
        funcName: 'director_intake_gate_check',
      },
      {
        name: 'director_intake_gate_jobs_before_queue_update',
        table: 'jobs',
        type: 19, // ROW|BEFORE|UPDATE (ROW=1, BEFORE=2, UPDATE=16 → 1+2+16=19)
        funcName: 'director_intake_gate_check',
      },
    ];

    for (const trigger of expectedTriggers) {
      // Check 1: Trigger exists exactly once in public namespace, enabled='O', and function reference is correct
      const triggerCheck = await client.query(
        `SELECT COUNT(*)::text AS count
         FROM pg_trigger t
         JOIN pg_class c ON t.tgrelid = c.oid
         JOIN pg_namespace n ON c.relnamespace = n.oid
         JOIN pg_proc p ON t.tgfoid = p.oid
         JOIN pg_namespace pn ON p.pronamespace = pn.oid
         WHERE t.tgname = $1
           AND c.relname = $2
           AND n.nspname = 'public'
           AND NOT t.tgisinternal
           AND t.tgenabled = 'O'
           AND p.proname = $3
           AND pn.nspname = 'public'
           AND p.pronargs = 0
           AND p.prorettype = 'pg_catalog.trigger'::regtype`,
        [trigger.name, trigger.table, trigger.funcName]
      );

      if (triggerCheck.rows[0].count !== '1') {
        throw new Error('GATE_SECURITY_UNSAFE');
      }

      // Check 2: Trigger type matches expected value
      const typeCheck = await client.query(
        `SELECT tgtype::text AS tgtype
         FROM pg_trigger t
         JOIN pg_class c ON t.tgrelid = c.oid
         JOIN pg_namespace n ON c.relnamespace = n.oid
         WHERE t.tgname = $1
           AND c.relname = $2
           AND n.nspname = 'public'
           AND NOT t.tgisinternal
           AND t.tgenabled = 'O'`,
        [trigger.name, trigger.table]
      );

      if (typeCheck.rows[0].tgtype !== String(trigger.type)) {
        throw new Error('GATE_SECURITY_UNSAFE');
      }

      // Check 3: For INSERT triggers (type=7), tgattr must be empty and tgqual must be NULL
      if (trigger.type === 7) {
        const attrQualCheck = await client.query(
          `SELECT tgattr::text AS tgattr, tgqual IS NULL AS qual_null
           FROM pg_trigger t
           JOIN pg_class c ON t.tgrelid = c.oid
           JOIN pg_namespace n ON c.relnamespace = n.oid
           WHERE t.tgname = $1
             AND c.relname = $2
             AND n.nspname = 'public'
             AND NOT t.tgisinternal
             AND t.tgenabled = 'O'`,
          [trigger.name, trigger.table]
        );

        const row = attrQualCheck.rows[0];
        if (row.tgattr !== '' || !row.qual_null) {
          throw new Error('GATE_SECURITY_UNSAFE');
        }
      }

      // Check 4: For UPDATE trigger (type=19), tgattr must contain exactly one attribute 'state' and tgqual must be NOT NULL
      if (trigger.type === 19) {
        const attrQualCheck = await client.query(
          `SELECT array_length(tgattr, 1) AS attr_count,
                  array_agg(a.attname::text) FILTER (WHERE a.attnum = ANY(t.tgattr)) AS attr_names,
                  tgqual IS NOT NULL AS qual_not_null
           FROM pg_trigger t
           JOIN pg_class c ON t.tgrelid = c.oid
           JOIN pg_namespace n ON c.relnamespace = n.oid
           LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(t.tgattr)
           WHERE t.tgname = $1
             AND c.relname = $2
             AND n.nspname = 'public'
             AND NOT t.tgisinternal
             AND t.tgenabled = 'O'
           GROUP BY t.tgattr, t.tgqual`,
          [trigger.name, trigger.table]
        );

        const row = attrQualCheck.rows[0];
        if (row.attr_count !== 1 || row.attr_names[0] !== 'state' || !row.qual_not_null) {
          throw new Error('GATE_SECURITY_UNSAFE');
        }
      }

      // Check 5: Function security settings (prosecdef, proconfig, and prosrc hash) via trigger function reference
      const funcCheck = await client.query(
        `SELECT p.prosecdef::text AS secdef,
                p.proconfig::text[] AS proconfig,
                p.prosrc AS body
         FROM pg_trigger t
         JOIN pg_class c ON t.tgrelid = c.oid
         JOIN pg_namespace n ON c.relnamespace = n.oid
         JOIN pg_proc p ON t.tgfoid = p.oid
         JOIN pg_namespace pn ON p.pronamespace = pn.oid
         WHERE t.tgname = $1
           AND c.relname = $2
           AND n.nspname = 'public'
           AND NOT t.tgisinternal
           AND t.tgenabled = 'O'
           AND p.proname = $3
           AND pn.nspname = 'public'
           AND p.pronargs = 0
           AND p.prorettype = 'pg_catalog.trigger'::regtype`,
        [trigger.name, trigger.table, trigger.funcName]
      );

      if (funcCheck.rows.length !== 1) {
        throw new Error('GATE_SECURITY_UNSAFE');
      }

      const funcRow = funcCheck.rows[0];

      // Check 6: Function must be SECURITY DEFINER
      if (funcRow.secdef !== 'true') {
        throw new Error('GATE_SECURITY_UNSAFE');
      }

      // Check 7: Function proconfig must be exactly one entry: 'search_path=pg_catalog, pg_temp'
      const proconfig = funcRow.proconfig || [];

      if (proconfig.length !== 1) {
        throw new Error('GATE_SECURITY_UNSAFE');
      }

      if (proconfig[0] !== 'search_path=pg_catalog, pg_temp') {
        throw new Error('GATE_SECURITY_UNSAFE');
      }

      // Check 8: Verify function body hash matches expected migration version
      // IMPORTANT: This hash is specific to the current migration files and MUST be updated when function bodies change.
      // This check validates immutability of the gate logic, NOT that the code is secure or correct.
      // Privilege separation and other attestation checks are still required for complete security validation.
      const expectedHashes: Record<string, string> = {
        'director_claim_gate_check': 'a028b562050892f5a43912b52f728129625a5ab7dddc91ad1e2e0ee3471a6dad',
        'director_intake_gate_check': 'b6c696dadfbe2e05051033fa619577d65a90a7915e06a81d20302edac0a4f0ac',
      };

      const expectedHash = expectedHashes[trigger.funcName];
      if (!expectedHash) {
        throw new Error('GATE_SECURITY_UNSAFE'); // Unknown function - fail closed
      }

      const actualHash = crypto.createHash('sha256').update(funcRow.body, 'utf8').digest('hex');

      if (actualHash !== expectedHash) {
        throw new Error('GATE_SECURITY_UNSAFE'); // Body hash mismatch - fail closed
      }

      // Check 8: For UPDATE trigger on jobs table, verify exact canonical trigger definition via pg_get_triggerdef
      // This is a conservative version-specific check that rejects even semantically equivalent but differently formatted definitions.
      // Note: Still does NOT validate the function body content or execution semantics.
      if (trigger.name === 'director_intake_gate_jobs_before_queue_update') {
        const triggerDefCheck = await client.query(
          `SELECT pg_get_triggerdef(t.oid) AS def
           FROM pg_trigger t
           JOIN pg_class c ON t.tgrelid = c.oid
           JOIN pg_namespace n ON c.relnamespace = n.oid
           WHERE t.tgname = $1
             AND c.relname = $2
             AND n.nspname = 'public'
             AND NOT t.tgisinternal
             AND t.tgenabled = 'O'`,
          [trigger.name, trigger.table]
        );

        if (triggerDefCheck.rows.length !== 1) {
          throw new Error('GATE_SECURITY_UNSAFE');
        }

        // Canonical PostgreSQL 18 definition - exact match required
        const expectedDef = `CREATE TRIGGER director_intake_gate_jobs_before_queue_update BEFORE UPDATE OF state ON public.jobs FOR EACH ROW WHEN (((new.state = 'queued'::text) AND (old.state IS DISTINCT FROM new.state))) EXECUTE FUNCTION director_intake_gate_check()`;

        if (triggerDefCheck.rows[0].def !== expectedDef) {
          throw new Error('GATE_SECURITY_UNSAFE');
        }
      }
    }

    // Success: all trigger shape checks passed

  } catch (err) {
    // Never expose internal details; only generic error code
    throw new Error('GATE_SECURITY_UNSAFE');
  }
}