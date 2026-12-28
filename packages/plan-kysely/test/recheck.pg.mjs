// I3-03c: the shared confirmation (since I3-04b the product's @accesskit-js/plan-kysely/list, on this
// host's tickets and principals) on a real PostgreSQL (03 §4, INV-11). Not part of
// `pnpm test`: run with `pnpm run test:postgres`.
//
// The paths' own tests (list, shadow, interleave) reach it through the states this host can be in. In
// this host a ticket is never deleted and every change of it moves its version (pg-host.mjs triggers),
// so a row that is gone, or that no longer matches a filter at the version it was decided on, never
// arises there; the confirmation still treats both as changed, for a host where they can. These tests
// state that contract directly:
//   - rowsChanged: no rows (no statement); rows at their versions; a row at another version; a row at
//     its version that no longer matches a filter; a row that is gone or in another tenant (RLS);
//   - epochConfirmed: held; a revoked role (changed); an activated policy (policy_changed when the
//     policy epoch in use is given, else changed); a principal without a membership in the tenant
//     (changed, not held); policyHolds on the access epoch's form.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { withAuthzContext } from '@accesskit-js/plan-kysely';
import { epochConfirmed as confirmEpoch, policyHolds, rowsChanged as changedRows } from '@accesskit-js/plan-kysely/list';
import { SCHEMA, TICKET_PRINCIPALS, TICKET_RESOURCE, grantsTo, snapshotOf } from './pg-host.mjs';
import { connect, createDatabase, createRole } from './pg-support.mjs';

const DATABASE = 'i303c_recheck';
const APP = 'ak_recheck_app';
const T = { timeout: 60000 };
const TENANT = 'org-a';

let owner;
let db;
const count = { n: 0 };

before(async () => {
  owner = await createDatabase(DATABASE);
  const password = await createRole(owner, APP, 'nosuperuser nobypassrls');
  for (const s of [...SCHEMA, ...grantsTo(APP)]) await sql.raw(s).execute(owner);
  await sql`insert into tenants (tenant_id) values ('org-a'), ('org-b')`.execute(owner);
  for (const [id, tenant, role] of [['agent-1', 'org-a', 'agent'], ['agent-2', 'org-a', 'agent'], ['agent-b', 'org-b', 'agent']]) {
    await sql`insert into principals (id, kind, active) values (${id}, 'human', true)`.execute(owner);
    await sql`insert into memberships (principal_id, tenant_id, active) values (${id}, ${tenant}, true)`.execute(owner);
    await sql`insert into role_assignments (principal_id, tenant_id, role) values (${id}, ${tenant}, ${role})`.execute(owner);
  }
  for (const id of ['t-001', 't-002', 't-003']) {
    await sql`insert into tickets (tenant_id, id, owner_id, restricted, status, title, priority) values ('org-a', ${id}, 'agent-1', false, 'open', ${`title ${id}`}, 1)`.execute(owner);
  }
  await sql`insert into tickets (tenant_id, id, owner_id, restricted, status, title, priority) values ('org-b', 't-900', 'agent-b', false, 'open', 'other tenant', 1)`.execute(owner);
  db = connect({ database: DATABASE, user: APP, password, count });
});
after(async () => {
  await db?.destroy();
  await owner?.destroy();
});

/** Runs `fn` in a transaction of the application role in the tenant (RLS on). */
const inTenant = (fn) => db.transaction().setIsolationLevel('read committed').execute((trx) => withAuthzContext(trx, { 'accesskit.tenant_id': TENANT }, fn));
/** The product's confirmation on this host's tickets and principals. */
const rowsChanged = (t, o) => changedRows(t, TICKET_RESOURCE, o);
const epochConfirmed = (t, o) => confirmEpoch(t, TICKET_PRINCIPALS, o);
const rowOf = async (id) => (await sql`select id, version, status from tickets where tenant_id = ${TENANT} and id = ${id}`.execute(owner)).rows[0];

test('rowsChanged: unchanged rows; another version; no longer matching a filter; gone or in another tenant', T, async () => {
  const [one, two] = [await rowOf('t-001'), await rowOf('t-002')];
  const open = [{ attribute: 'status', value: 'open' }];
  await inTenant(async (t) => {
    count.n = 0;
    assert.equal(await rowsChanged(t, { tenantId: TENANT, rows: [] }), false);
    assert.equal(count.n, 0, 'no rows: no statement');
    assert.equal(await rowsChanged(t, { tenantId: TENANT, rows: [one, two] }), false);
    assert.equal(await rowsChanged(t, { tenantId: TENANT, rows: [one, two], filters: open }), false);
    assert.equal(count.n, 2, 'one statement for any number of rows');
    // At its version, but not matching the page's filter (a host whose changes do not all move the version).
    assert.equal(await rowsChanged(t, { tenantId: TENANT, rows: [one], filters: [{ attribute: 'status', value: 'resolved' }] }), true);
    // Gone: an ID the tenant has no row for, and a row of another tenant (RLS hides it).
    assert.equal(await rowsChanged(t, { tenantId: TENANT, rows: [one, { id: 't-404', version: one.version }] }), true);
    assert.equal(await rowsChanged(t, { tenantId: TENANT, rows: [{ id: 't-900', version: one.version }] }), true);
  });
  // A change committed after the decision moves the version.
  await sql`update tickets set status = 'resolved', version = version + 1 where tenant_id = ${TENANT} and id = 't-002'`.execute(owner);
  await inTenant(async (t) => {
    assert.equal(await rowsChanged(t, { tenantId: TENANT, rows: [one, two] }), true);
    assert.equal(await rowsChanged(t, { tenantId: TENANT, rows: [one] }), false);
    assert.equal(await rowsChanged(t, { tenantId: TENANT, rows: [await rowOf('t-002')], filters: open }), true, 'the new version, not matching');
  });
});

test('epochConfirmed: held; a revoked role; an activated policy; a principal without a membership', T, async () => {
  const snapshot = () => inTenant((t) => snapshotOf(t, 'agent-2', TENANT));
  const confirm = (o) => inTenant((t) => epochConfirmed(t, { tenantId: TENANT, principalId: 'agent-2', ...o }));
  const first = await snapshot();
  assert.equal(first.accessEpoch, 't1.p3', 'the policy epoch, then the principal epoch (membership and role inserts moved it)');
  assert.equal(policyHolds(first, 1), true);
  assert.equal(policyHolds(first, 2), false);
  assert.equal(policyHolds({ accessEpoch: 't12.p1' }, 1), false, 'the whole policy epoch, not a prefix of it');
  assert.equal(await confirm({ accessEpoch: first.accessEpoch }), 'held');
  assert.equal(await confirm({ accessEpoch: first.accessEpoch, policyEpoch: 1 }), 'held');
  // A role revoked since the decision.
  await sql`delete from role_assignments where principal_id = 'agent-2' and tenant_id = ${TENANT}`.execute(owner);
  assert.equal(await confirm({ accessEpoch: first.accessEpoch, policyEpoch: 1 }), 'changed');
  const revoked = await snapshot();
  assert.equal(await confirm({ accessEpoch: revoked.accessEpoch, policyEpoch: 1 }), 'held');
  // A policy activated since: refused as policy_changed when the epoch of the policy in use is given.
  await sql`update tenants set policy_epoch = policy_epoch + 1 where tenant_id = ${TENANT}`.execute(owner);
  assert.equal(await confirm({ accessEpoch: revoked.accessEpoch, policyEpoch: 1 }), 'policy_changed');
  assert.equal(await confirm({ accessEpoch: revoked.accessEpoch }), 'changed');
  const activated = await snapshot();
  assert.equal(await confirm({ accessEpoch: activated.accessEpoch, policyEpoch: 2 }), 'held');
  assert.equal(await confirm({ accessEpoch: activated.accessEpoch, policyEpoch: 1 }), 'policy_changed', 'a policy in use older than the snapshot\'s');
  // No membership in the tenant (left it, or never had one): changed, never held.
  await sql`delete from memberships where principal_id = 'agent-2' and tenant_id = ${TENANT}`.execute(owner);
  assert.equal(await confirm({ accessEpoch: activated.accessEpoch, policyEpoch: 2 }), 'changed');
  assert.equal(await confirm({ accessEpoch: activated.accessEpoch }), 'changed');
  assert.equal(await inTenant((t) => epochConfirmed(t, { tenantId: TENANT, principalId: 'agent-b', accessEpoch: 't2.p3' })), 'changed', 'a principal of another tenant');
});
