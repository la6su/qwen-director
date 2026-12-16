/**
 * gate-security-roles.ts — TypeScript equivalents of role separation and runtime bypass attestation.
 *
 * WARNING: These functions do NOT authorize gate access themselves. They only perform basic
 * privilege checks to detect potential bypass vectors but cannot:
 * - Prevent all possible attack paths or logic errors in application code
 * - Verify trigger behavior, event accuracy, or function execution semantics
 * - Monitor other sessions, transactions, or concurrent operations
 *
 * IMPORTANT: Role checks and current_setting('session_replication_role') validation MUST be executed
 * on the actual runtime client AFTER authentication/identification, within a single transaction.
 * The caller owns transaction lifecycle (BEGIN/COMMIT/ROLLBACK/release).
 */

import type { PoolClient } from 'pg';

/**
 * Assert that runtime and operator roles are properly separated for gate isolation.
 * Must be called AFTER BEGIN by caller code on a client connected to the target database.
 *
 * @param client - Active PostgreSQL client (must have open transaction, same DB as roles)
 * @param runtimeRole - Name of runtime role (LOGIN, for jobs/attempts inserts)
 * @param operatorRole - Name of operator role (LOGIN, for gate updates)
 * @returns Promise<void> Resolves successfully if all separation checks pass
 * @throws {Error} GATE_SECURITY_UNSAFE if any check fails (no details exposed)
 */
export async function assertRoleSeparation(client: PoolClient, runtimeRole: string, operatorRole: string): Promise<void> {
  try {
    // Validate role name format to prevent SQL injection in parameterized queries
    const roleNameRegex = /^[a-z0-9_]+$/;
    if (!roleNameRegex.test(runtimeRole) || !roleNameRegex.test(operatorRole)) {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 1: Both roles exist and are distinct
    const rolesExist = await client.query(
      `SELECT COUNT(DISTINCT rolname)::text AS count
       FROM pg_roles
       WHERE rolname IN ($1, $2)`,
      [runtimeRole, operatorRole]
    );

    if (rolesExist.rows[0].count !== '2') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 2: Runtime and operator are not transitive members of each other (both directions)
    const runtimeToOperator = await client.query(
      `SELECT pg_has_role($1, $2, 'MEMBER')::text AS is_member`,
      [runtimeRole, operatorRole]
    );

    if (runtimeToOperator.rows[0].is_member !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    const operatorToRuntime = await client.query(
      `SELECT pg_has_role($1, $2, 'MEMBER')::text AS is_member`,
      [operatorRole, runtimeRole]
    );

    if (operatorToRuntime.rows[0].is_member !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 3: Gate tables and functions exist exactly once each in public schema
    const gateObjects = await client.query(
      `SELECT
         (SELECT COUNT(*)::text FROM pg_class c
          JOIN pg_namespace n ON c.relnamespace = n.oid
          WHERE c.relname IN ('director_claim_gate', 'director_intake_gate')
            AND n.nspname = 'public' AND c.relkind = 'r') AS table_count,
         (SELECT COUNT(*)::text FROM pg_proc p
          JOIN pg_namespace n ON p.pronamespace = n.oid
          WHERE p.proname IN ('director_claim_gate_check', 'director_intake_gate_check')
            AND n.nspname = 'public'
            AND p.prokind = 'f'
            AND p.pronargs = 0
            AND p.prorettype = 'pg_catalog.trigger'::regtype) AS func_count`
    );

    if (gateObjects.rows[0].table_count !== '2' || gateObjects.rows[0].func_count !== '2') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 4: All four objects have the same owner, which is NOLOGIN and not superuser/dangerous flags
    const ownerInfo = await client.query(
      `WITH object_owners AS (
         SELECT pg_get_userbyid(relowner) AS owner FROM pg_class
         WHERE relname IN ('director_claim_gate', 'director_intake_gate')
           AND relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'public')
         UNION ALL
         SELECT pg_get_userbyid(proowner) AS owner FROM pg_proc p
         WHERE proname IN ('director_claim_gate_check', 'director_intake_gate_check')
           AND pronamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'public')
           AND p.pronargs = 0
           AND p.prorettype = 'pg_catalog.trigger'::regtype
       )
       SELECT DISTINCT owner FROM object_owners`
    );

    if (ownerInfo.rows.length !== 1) {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    const ownerRole = ownerInfo.rows[0].owner;

    // Validate owner role name format
    if (!roleNameRegex.test(ownerRole)) {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check owner properties: NOLOGIN, not superuser, no dangerous flags
    const ownerProps = await client.query(
      `SELECT rolcanlogin::text AS can_login,
              rolsuper::text AS is_super,
              rolcreatedb::text AS has_createdb,
              rolcreaterole::text AS has_createrole,
              rolreplication::text AS has_replication,
              rolbypassrls::text AS has_bypassrls
       FROM pg_roles
       WHERE rolname = $1`,
      [ownerRole]
    );

    if (ownerProps.rows.length === 0) {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    const props = ownerProps.rows[0];

    // Owner must be NOLOGIN
    if (props.can_login !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Owner must NOT be superuser
    if (props.is_super !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Owner must NOT have dangerous flags
    if (props.has_createdb !== 'false' ||
        props.has_createrole !== 'false' ||
        props.has_replication !== 'false' ||
        props.has_bypassrls !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 5: Owner, runtime, operator are all distinct and not transitive members of each other (both directions)
    const distinctCheck = await client.query(
      `SELECT COUNT(DISTINCT rolname)::text AS count
       FROM pg_roles
       WHERE rolname IN ($1, $2, $3)`,
      [ownerRole, runtimeRole, operatorRole]
    );

    if (distinctCheck.rows[0].count !== '3') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check all pairwise membership relationships (6 checks total)
    const membershipChecks = [
      [ownerRole, runtimeRole],
      [runtimeRole, ownerRole],
      [ownerRole, operatorRole],
      [operatorRole, ownerRole],
      [runtimeRole, operatorRole],
      [operatorRole, runtimeRole]
    ];

    for (const [fromRole, toRole] of membershipChecks) {
      const memberCheck = await client.query(
        `SELECT pg_has_role($1, $2, 'MEMBER')::text AS is_member`,
        [fromRole, toRole]
      );

      if (memberCheck.rows[0].is_member !== 'false') {
        throw new Error('GATE_SECURITY_UNSAFE');
      }
    }

    // Success: all separation checks passed

  } catch (err) {
    // Never expose internal details; only generic error code
    throw new Error('GATE_SECURITY_UNSAFE');
  }
}

/**
 * Assert that runtime role cannot bypass gate controls via privilege escalation or session settings.
 * Must be called AFTER BEGIN by caller code on a client connected as the runtime role.
 *
 * @param client - Active PostgreSQL client (must have open transaction, authenticated as runtimeRole)
 * @param runtimeRole - Name of runtime role to validate
 * @returns Promise<void> Resolves successfully if all bypass checks pass
 * @throws {Error} GATE_SECURITY_UNSAFE if any check fails (no details exposed)
 */
export async function assertRuntimeCannotBypass(client: PoolClient, runtimeRole: string): Promise<void> {
  try {
    // Validate role name format to prevent SQL injection in parameterized queries
    const roleNameRegex = /^[a-z0-9_]+$/;
    if (!roleNameRegex.test(runtimeRole)) {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 1: Runtime role exists
    const roleExists = await client.query(
      `SELECT COUNT(*)::text AS count FROM pg_roles WHERE rolname = $1`,
      [runtimeRole]
    );

    if (roleExists.rows[0].count !== '1') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 2: Runtime role has no CREATE privilege on public schema
    const createPriv = await client.query(
      `SELECT has_schema_privilege($1, 'public', 'CREATE')::text AS has_create`,
      [runtimeRole]
    );

    if (createPriv.rows[0].has_create !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 3: Runtime role has no TRIGGER or TRUNCATE on critical tables
    const triggerPriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.jobs', 'TRIGGER')::text AS jobs_trigger,
         has_table_privilege($1, 'public.approvals', 'TRIGGER')::text AS approvals_trigger,
         has_table_privilege($1, 'public.attempts', 'TRIGGER')::text AS attempts_trigger`,
      [runtimeRole]
    );

    const truncatePriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.jobs', 'TRUNCATE')::text AS jobs_truncate,
         has_table_privilege($1, 'public.approvals', 'TRUNCATE')::text AS approvals_truncate,
         has_table_privilege($1, 'public.attempts', 'TRUNCATE')::text AS attempts_truncate`,
      [runtimeRole]
    );

    if (triggerPriv.rows[0].jobs_trigger !== 'false' ||
        triggerPriv.rows[0].approvals_trigger !== 'false' ||
        triggerPriv.rows[0].attempts_trigger !== 'false' ||
        truncatePriv.rows[0].jobs_truncate !== 'false' ||
        truncatePriv.rows[0].approvals_truncate !== 'false' ||
        truncatePriv.rows[0].attempts_truncate !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 4: Runtime role does not own critical tables and is not transitively member of table owners
    const ownershipCheck = await client.query(
      `WITH table_owners AS (
         SELECT pg_get_userbyid(relowner) AS owner FROM pg_class
         WHERE relname IN ('jobs', 'approvals', 'attempts')
           AND relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'public')
       )
       SELECT COUNT(*)::text AS count FROM table_owners WHERE owner = $1`,
      [runtimeRole]
    );

    if (ownershipCheck.rows[0].count !== '0') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check transitive membership in owner roles (all three tables could have different owners)
    const membershipCheck = await client.query(
      `WITH table_owners AS (
         SELECT pg_get_userbyid(relowner) AS owner FROM pg_class
         WHERE relname IN ('jobs', 'approvals', 'attempts')
           AND relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'public')
       )
       SELECT COUNT(*)::text AS count FROM table_owners
       WHERE pg_has_role($1, owner, 'MEMBER')`,
      [runtimeRole]
    );

    if (membershipCheck.rows[0].count !== '0') {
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
           AND (has_table_privilege(r.oid, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                OR has_any_column_privilege(r.oid, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES'))
       ) AS unsafe`,
      [runtimeRole]
    );
    if (journalRolePrivileges.rows[0].unsafe) throw new Error('GATE_SECURITY_UNSAFE');

    // Check 5: Runtime role has no SET privilege on session_replication_role parameter
    const setPriv = await client.query(
      `SELECT has_parameter_privilege($1, 'session_replication_role', 'SET')::text AS can_set`,
      [runtimeRole]
    );

    if (setPriv.rows[0].can_set !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 6: Current session_replication_role setting is 'origin' (not replica)
    const replicationRole = await client.query(
      `SELECT current_setting('session_replication_role') AS role`
    );

    if (replicationRole.rows[0].role !== 'origin') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 7: Runtime role has no INSERT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER on gate tables
    const gateInsertPriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.director_claim_gate', 'INSERT')::text AS claim_insert,
         has_table_privilege($1, 'public.director_intake_gate', 'INSERT')::text AS intake_insert`,
      [runtimeRole]
    );

    const gateUpdatePriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.director_claim_gate', 'UPDATE')::text AS claim_update,
         has_table_privilege($1, 'public.director_intake_gate', 'UPDATE')::text AS intake_update`,
      [runtimeRole]
    );

    const gateDeletePriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.director_claim_gate', 'DELETE')::text AS claim_delete,
         has_table_privilege($1, 'public.director_intake_gate', 'DELETE')::text AS intake_delete`,
      [runtimeRole]
    );

    const gateTruncatePriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.director_claim_gate', 'TRUNCATE')::text AS claim_truncate,
         has_table_privilege($1, 'public.director_intake_gate', 'TRUNCATE')::text AS intake_truncate`,
      [runtimeRole]
    );

    const gateReferencesPriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.director_claim_gate', 'REFERENCES')::text AS claim_references,
         has_table_privilege($1, 'public.director_intake_gate', 'REFERENCES')::text AS intake_references`,
      [runtimeRole]
    );

    const gateTriggerPriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.director_claim_gate', 'TRIGGER')::text AS claim_trigger,
         has_table_privilege($1, 'public.director_intake_gate', 'TRIGGER')::text AS intake_trigger`,
      [runtimeRole]
    );

    if (gateInsertPriv.rows[0].claim_insert !== 'false' || gateInsertPriv.rows[0].intake_insert !== 'false' ||
        gateUpdatePriv.rows[0].claim_update !== 'false' || gateUpdatePriv.rows[0].intake_update !== 'false' ||
        gateDeletePriv.rows[0].claim_delete !== 'false' || gateDeletePriv.rows[0].intake_delete !== 'false' ||
        gateTruncatePriv.rows[0].claim_truncate !== 'false' || gateTruncatePriv.rows[0].intake_truncate !== 'false' ||
        gateReferencesPriv.rows[0].claim_references !== 'false' || gateReferencesPriv.rows[0].intake_references !== 'false' ||
        gateTriggerPriv.rows[0].claim_trigger !== 'false' || gateTriggerPriv.rows[0].intake_trigger !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 8: Runtime role has no SELECT on gate tables (including column-level via has_any_column_privilege)
    const gateSelectPriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.director_claim_gate', 'SELECT')::text AS claim_select,
         has_table_privilege($1, 'public.director_intake_gate', 'SELECT')::text AS intake_select`,
      [runtimeRole]
    );

    const gateColumnPriv = await client.query(
      `SELECT
         has_any_column_privilege($1, 'public.director_claim_gate', 'SELECT')::text AS claim_col_select,
         has_any_column_privilege($1, 'public.director_intake_gate', 'SELECT')::text AS intake_col_select`,
      [runtimeRole]
    );

    if (gateSelectPriv.rows[0].claim_select !== 'false' || gateSelectPriv.rows[0].intake_select !== 'false' ||
        gateColumnPriv.rows[0].claim_col_select !== 'false' || gateColumnPriv.rows[0].intake_col_select !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 9: Runtime role has no column-level UPDATE/SELECT on gate tables
    const gateColUpdatePriv = await client.query(
      `SELECT
         has_any_column_privilege($1, 'public.director_claim_gate', 'UPDATE')::text AS claim_col_update,
         has_any_column_privilege($1, 'public.director_intake_gate', 'UPDATE')::text AS intake_col_update`,
      [runtimeRole]
    );

    if (gateColUpdatePriv.rows[0].claim_col_update !== 'false' || gateColUpdatePriv.rows[0].intake_col_update !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 10: Runtime role has no column-level INSERT/REFERENCES on gate tables (RED test gap fix)
    const gateColInsertPriv = await client.query(
      `SELECT
         has_any_column_privilege($1, 'public.director_claim_gate', 'INSERT')::text AS claim_col_insert,
         has_any_column_privilege($1, 'public.director_intake_gate', 'INSERT')::text AS intake_col_insert`,
      [runtimeRole]
    );

    const gateColReferencesPriv = await client.query(
      `SELECT
         has_any_column_privilege($1, 'public.director_claim_gate', 'REFERENCES')::text AS claim_col_references,
         has_any_column_privilege($1, 'public.director_intake_gate', 'REFERENCES')::text AS intake_col_references`,
      [runtimeRole]
    );

    if (gateColInsertPriv.rows[0].claim_col_insert !== 'false' || gateColInsertPriv.rows[0].intake_col_insert !== 'false' ||
        gateColReferencesPriv.rows[0].claim_col_references !== 'false' || gateColReferencesPriv.rows[0].intake_col_references !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 11: Runtime role has NO privileges on journal/event tables (append-only enforcement for runtime)
    const journalSelectPriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.director_claim_gate_events', 'SELECT')::text AS claim_events_select,
         has_table_privilege($1, 'public.director_intake_gate_events', 'SELECT')::text AS intake_events_select`,
      [runtimeRole]
    );

    const journalInsertPriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.director_claim_gate_events', 'INSERT')::text AS claim_events_insert,
         has_table_privilege($1, 'public.director_intake_gate_events', 'INSERT')::text AS intake_events_insert`,
      [runtimeRole]
    );

    const journalUpdatePriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.director_claim_gate_events', 'UPDATE')::text AS claim_events_update,
         has_table_privilege($1, 'public.director_intake_gate_events', 'UPDATE')::text AS intake_events_update`,
      [runtimeRole]
    );

    const journalDeletePriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.director_claim_gate_events', 'DELETE')::text AS claim_events_delete,
         has_table_privilege($1, 'public.director_intake_gate_events', 'DELETE')::text AS intake_events_delete`,
      [runtimeRole]
    );

    const journalTruncatePriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.director_claim_gate_events', 'TRUNCATE')::text AS claim_events_truncate,
         has_table_privilege($1, 'public.director_intake_gate_events', 'TRUNCATE')::text AS intake_events_truncate`,
      [runtimeRole]
    );

    const journalReferencesPriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.director_claim_gate_events', 'REFERENCES')::text AS claim_events_references,
         has_table_privilege($1, 'public.director_intake_gate_events', 'REFERENCES')::text AS intake_events_references`,
      [runtimeRole]
    );

    const journalTriggerPriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.director_claim_gate_events', 'TRIGGER')::text AS claim_events_trigger,
         has_table_privilege($1, 'public.director_intake_gate_events', 'TRIGGER')::text AS intake_events_trigger`,
      [runtimeRole]
    );

    if (journalSelectPriv.rows[0].claim_events_select !== 'false' || journalSelectPriv.rows[0].intake_events_select !== 'false' ||
        journalInsertPriv.rows[0].claim_events_insert !== 'false' || journalInsertPriv.rows[0].intake_events_insert !== 'false' ||
        journalUpdatePriv.rows[0].claim_events_update !== 'false' || journalUpdatePriv.rows[0].intake_events_update !== 'false' ||
        journalDeletePriv.rows[0].claim_events_delete !== 'false' || journalDeletePriv.rows[0].intake_events_delete !== 'false' ||
        journalTruncatePriv.rows[0].claim_events_truncate !== 'false' || journalTruncatePriv.rows[0].intake_events_truncate !== 'false' ||
        journalReferencesPriv.rows[0].claim_events_references !== 'false' || journalReferencesPriv.rows[0].intake_events_references !== 'false' ||
        journalTriggerPriv.rows[0].claim_events_trigger !== 'false' || journalTriggerPriv.rows[0].intake_events_trigger !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 12: Runtime role has NO column-level privileges on journal/event tables (append-only enforcement for runtime)
    const journalColSelectPriv = await client.query(
      `SELECT
         has_any_column_privilege($1, 'public.director_claim_gate_events', 'SELECT')::text AS claim_events_col_select,
         has_any_column_privilege($1, 'public.director_intake_gate_events', 'SELECT')::text AS intake_events_col_select`,
      [runtimeRole]
    );

    const journalColInsertPriv = await client.query(
      `SELECT
         has_any_column_privilege($1, 'public.director_claim_gate_events', 'INSERT')::text AS claim_events_col_insert,
         has_any_column_privilege($1, 'public.director_intake_gate_events', 'INSERT')::text AS intake_events_col_insert`,
      [runtimeRole]
    );

    const journalColUpdatePriv = await client.query(
      `SELECT
         has_any_column_privilege($1, 'public.director_claim_gate_events', 'UPDATE')::text AS claim_events_col_update,
         has_any_column_privilege($1, 'public.director_intake_gate_events', 'UPDATE')::text AS intake_events_col_update`,
      [runtimeRole]
    );

    const journalColReferencesPriv = await client.query(
      `SELECT
         has_any_column_privilege($1, 'public.director_claim_gate_events', 'REFERENCES')::text AS claim_events_col_references,
         has_any_column_privilege($1, 'public.director_intake_gate_events', 'REFERENCES')::text AS intake_events_col_references`,
      [runtimeRole]
    );

    if (journalColSelectPriv.rows[0].claim_events_col_select !== 'false' || journalColSelectPriv.rows[0].intake_events_col_select !== 'false' ||
        journalColInsertPriv.rows[0].claim_events_col_insert !== 'false' || journalColInsertPriv.rows[0].intake_events_col_insert !== 'false' ||
        journalColUpdatePriv.rows[0].claim_events_col_update !== 'false' || journalColUpdatePriv.rows[0].intake_events_col_update !== 'false' ||
        journalColReferencesPriv.rows[0].claim_events_col_references !== 'false' || journalColReferencesPriv.rows[0].intake_events_col_references !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Check 13: Runtime role has NO write privileges on schema_migrations (migration history protection)
    // Table-level: INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER must be false
    const migrationTablePriv = await client.query(
      `SELECT
         has_table_privilege($1, 'public.schema_migrations', 'INSERT')::text AS sm_insert,
         has_table_privilege($1, 'public.schema_migrations', 'UPDATE')::text AS sm_update,
         has_table_privilege($1, 'public.schema_migrations', 'DELETE')::text AS sm_delete,
         has_table_privilege($1, 'public.schema_migrations', 'TRUNCATE')::text AS sm_truncate,
         has_table_privilege($1, 'public.schema_migrations', 'REFERENCES')::text AS sm_references,
         has_table_privilege($1, 'public.schema_migrations', 'TRIGGER')::text AS sm_trigger`,
      [runtimeRole]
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
      [runtimeRole]
    );

    if (migrationColPriv.rows[0].sm_col_insert !== 'false' || migrationColPriv.rows[0].sm_col_update !== 'false' ||
        migrationColPriv.rows[0].sm_col_references !== 'false') {
      throw new Error('GATE_SECURITY_UNSAFE');
    }

    // Success: all bypass checks passed

  } catch (err) {
    // Never expose internal details; only generic error code
    throw new Error('GATE_SECURITY_UNSAFE');
  }
}