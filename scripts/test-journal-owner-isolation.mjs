// Run only with three validated connections to the same isolated test database.
// All role and ownership changes are rolled back; existing rows are untouched.
import './lib/test-database.mjs';
import { requireGateTestRoles } from './lib/gate-test-roles.mjs';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import pg from 'pg';
import { assertRuntimeCannotBypass } from '../apps/api/src/gate-security-roles.ts';
import { assertOperatorPrivileges } from '../apps/api/src/gate-security-objects.ts';

const { adminUrl, operatorUrl } = requireGateTestRoles();
const runtimeUrl = process.env.QWEN_TEST_DATABASE_URL;
const role = (url) => decodeURIComponent(new URL(url).username);
const runtime = role(runtimeUrl), operator = role(operatorUrl);
assert.match(runtime, /^[a-z0-9_]+$/);
assert.match(operator, /^[a-z0-9_]+$/);
const owner = `journal_owner_${randomBytes(8).toString('hex')}`;
const pool = new pg.Pool({ connectionString: adminUrl, max: 1 });
const client = await pool.connect();
try {
  await client.query('BEGIN');
  await assertRuntimeCannotBypass(client, runtime);
  await assertOperatorPrivileges(client, operator);
  await client.query(`CREATE ROLE ${owner} NOLOGIN NOINHERIT`);
  await client.query(`GRANT CREATE ON SCHEMA public TO ${owner}`);
  await client.query(`ALTER TABLE public.director_claim_gate_events OWNER TO ${owner}`);
  await client.query(`ALTER TABLE public.director_intake_gate_events OWNER TO ${owner}`);
  await assertRuntimeCannotBypass(client, runtime);
  await assertOperatorPrivileges(client, operator);
  for (const [member, check] of [[runtime, assertRuntimeCannotBypass], [operator, assertOperatorPrivileges]]) {
    await client.query('SAVEPOINT membership_test');
    await client.query(`GRANT ${owner} TO ${member} WITH INHERIT FALSE, SET TRUE`);
    const result = await client.query("SELECT pg_has_role($1, $2, 'MEMBER') AS member, has_table_privilege($1, 'public.director_claim_gate_events', 'DELETE') AS can_delete", [member, owner]);
    assert.equal(result.rows[0].member, true);
    assert.equal(result.rows[0].can_delete, false);
    await assert.rejects(check(client, member), /GATE_SECURITY_UNSAFE/);
    await client.query(`SET LOCAL ROLE ${member}`);
    await client.query(`SET LOCAL ROLE ${owner}`);
    const identity = await client.query('SELECT current_user AS role');
    assert.equal(identity.rows[0].role, owner);
    await client.query('ROLLBACK TO SAVEPOINT membership_test');
    console.log('PASS: membership is rejected even when privileges are not inherited');
  }
} finally {
  await client.query('ROLLBACK');
  client.release();
  await pool.end();
}
