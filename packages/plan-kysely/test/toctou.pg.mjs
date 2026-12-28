// I3-01b: the update transaction against revocation on a real PostgreSQL (ADR-016 and its DOC-01
// conditions; I03, I10). Not part of `pnpm test`: run with `pnpm run test:postgres`.
//
// The reference (pg-host.mjs) locks the principal and tenant rows FOR SHARE before it re-checks.
// Each test drives the interleaving with two connections and observes waits in pg_stat_activity:
//   - a revocation committed after the decision: the update refuses (stale);
//   - a revocation in flight: the update waits for its COMMIT, then refuses;
//   - an update in flight: the revocation waits for the update's COMMIT (the update was decided on
//     the state before it);
//   - changes of other principals and updates of other tickets neither wait nor are waited for (I10).
// Updates run as an application role without BYPASSRLS, under the tickets table's RLS policy.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { authorize, compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { attributesOf, withAuthzContext } from '@accesskit-js/plan-kysely';
import { catalog, catalogRef, policy } from '../../../test/support/fixtures.mjs';
import { SCHEMA, TICKET_MAPPING, grantsTo, snapshotOf, updateTicket } from './pg-host.mjs';
import { backendPid, connect, createDatabase, createRole, gate, waitsOnLock } from './pg-support.mjs';

const DATABASE = 'i301b_toctou';
const APP = 'ak_toctou_app';
const compiled = (() => {
  const r = compilePolicy(policy, { id: policy.id, revision: policy.revision, digest: `sha256:${'a'.repeat(64)}`, semanticsVersion: 'strict/1' }, catalog, catalogRef, createCaslProvider());
  assert.equal(r.status, 'ok');
  return r.compiled;
})();
// Each test fails within this time instead of hanging on a lock it should not wait for.
const T = { timeout: 30000 };
const AGENTS = Array.from({ length: 16 }, (_, i) => `agent-${i + 1}`);

let owner; // the schema owner (revocations, checks)
let appPassword;
const opened = [];
/** A new application-role Kysely of `max` connections (closed after the file). */
const app = (max = 1) => {
  const db = connect({ database: DATABASE, user: APP, password: appPassword, max });
  opened.push(db);
  return db;
};

before(async () => {
  owner = await createDatabase(DATABASE);
  appPassword = await createRole(owner, APP, 'nosuperuser nobypassrls');
  for (const s of [...SCHEMA, ...grantsTo(APP)]) await sql.raw(s).execute(owner);
  await sql`insert into tenants (tenant_id) values ('org-a'), ('org-b')`.execute(owner);
  for (const id of AGENTS) {
    await sql`insert into principals (id, kind, active) values (${id}, 'human', true)`.execute(owner);
    await sql`insert into memberships (principal_id, tenant_id, active) values (${id}, 'org-a', true)`.execute(owner);
    await sql`insert into role_assignments (principal_id, tenant_id, role) values (${id}, 'org-a', 'agent')`.execute(owner);
  }
  for (let i = 1; i <= 12; i++) {
    await sql`insert into tickets (tenant_id, id, owner_id, restricted, status, title, priority) values ('org-a', ${`t-${i}`}, 'user-a', false, 'open', ${`ticket ${i}`}, 1)`.execute(owner);
  }
  await sql`insert into tickets (tenant_id, id, owner_id, restricted, status, title, priority) values ('org-b', 't-1', 'user-a', false, 'open', 'other tenant', 1)`.execute(owner);
});
after(async () => {
  for (const db of opened) await db.destroy();
  await owner?.destroy();
});

/** The host's authorization (core authorize, update) on a snapshot and a row: the outcome and its evidence. */
const allows = (principal, row) => {
  const d = authorize(compiled, {
    principal,
    resource: { type: 'Ticket', id: row.id, tenantId: row.tenant_id, version: String(row.version), attributes: attributesOf(row, TICKET_MAPPING) },
    action: 'update',
    expectedAccessEpoch: principal.accessEpoch,
  });
  return { allow: d.outcome === 'allow', evidence: d.evidence };
};

/** The write decision outside the transaction: the epoch and version it was made on. */
async function decide(db, principalId, id, tenantId = 'org-a') {
  const principal = await snapshotOf(db, principalId, tenantId);
  const row = await withAuthzContext(db, { 'accesskit.tenant_id': tenantId }, async (t) => (await sql`select * from tickets where id = ${id}`.execute(t)).rows[0]);
  assert.ok(principal !== undefined && row !== undefined && allows(principal, row).allow, 'the decision allows');
  return { principalId, tenantId, id, accessEpoch: principal.accessEpoch, version: row.version };
}
// A failed assertion must not leave a gate closed or a transaction open: the pool would never close.
const settle = (p) => p?.then(() => {}, () => {});
// I3-01c: each run is its own operation (receipts.pg.mjs covers repeats of one operation).
let runs = 0;
const operationOf = () => {
  const n = ++runs;
  return {
    operation: { operationId: `op-${n}`, purpose: 'ticket.update', fingerprint: `sha256:run-${n}` },
    record: { decisionId: `decision-${n}`, eventId: `event-${n}`, at: new Date().toISOString() },
  };
};
const update = (db, d, changes, authz = allows, extra = {}) => updateTicket(db, { ...d, changes, authorize: authz, ...operationOf(), ...extra });
const ticket = async (id, tenantId = 'org-a') => (await sql`select version, status, title from tickets where tenant_id = ${tenantId} and id = ${id}`.execute(owner)).rows[0];

const REVOCATIONS = {
  role: (p) => sql`delete from role_assignments where principal_id = ${p} and tenant_id = 'org-a' and role = 'agent'`,
  membership: (p) => sql`update memberships set active = false where principal_id = ${p} and tenant_id = 'org-a'`,
  principal: (p) => sql`update principals set active = false where id = ${p}`,
  tenantPolicyEpoch: () => sql`update tenants set policy_epoch = policy_epoch + 1 where tenant_id = 'org-a'`,
};

test('I03: a revocation committed after the decision refuses the update (stale); the row is unchanged', T, async () => {
  const db = app();
  for (const [i, [kind, revoke]] of Object.entries(REVOCATIONS).entries()) {
    const p = AGENTS[i];
    const d = await decide(db, p, 't-1');
    const v = await ticket('t-1');
    await revoke(p).execute(owner);
    assert.deepEqual(await update(db, d, { status: 'closed' }), { status: 'stale' }, kind);
    assert.deepEqual(await ticket('t-1'), v, kind);
  }
});

test('I03: a revocation in flight holds the principal (or tenant) row: the update waits for its COMMIT, then reads the new epoch', T, async () => {
  for (const [p, kind] of [[AGENTS[4], 'role'], [AGENTS[5], 'tenantPolicyEpoch']]) {
    const db = app();
    const d = await decide(db, p, 't-2');
    const v = await ticket('t-2');
    const revocation = await owner.startTransaction().execute();
    let pending;
    let open = true;
    try {
      await REVOCATIONS[kind](p).execute(revocation);
      const pid = await backendPid(db);
      pending = update(db, d, { status: 'closed' });
      assert.equal(await waitsOnLock(owner, pid), true, `${kind}: the update waits for the revocation`);
      await revocation.commit().execute();
      open = false;
      assert.deepEqual(await pending, { status: 'stale' }, kind);
      assert.deepEqual(await ticket('t-2'), v, kind);
    } finally {
      if (open) await revocation.rollback().execute();
      await settle(pending);
    }
  }
});

test('I03: an update in flight holds the principal (or tenant) row: the revocation waits for the update\'s COMMIT', T, async () => {
  for (const [p, kind, id] of [[AGENTS[6], 'role', 't-3'], [AGENTS[7], 'tenantPolicyEpoch', 't-4']]) {
    const db = app();
    const revoker = connect({ database: DATABASE, max: 1 });
    opened.push(revoker);
    const d = await decide(db, p, id);
    const entered = gate();
    const release = gate();
    const pid = await backendPid(revoker);
    const pending = update(db, d, { status: 'resolved' }, async (principal, row) => { entered.open(); await release.p; return allows(principal, row); });
    let revocation;
    let r;
    try {
      await entered.p;
      let revoked = false;
      revocation = REVOCATIONS[kind](p).execute(revoker).then(() => { revoked = true; });
      assert.equal(await waitsOnLock(owner, pid), true, `${kind}: the revocation waits for the update`);
      assert.equal(revoked, false);
      release.open();
      r = await pending;
      assert.equal(r.status, 'committed', kind);
      await revocation;
    } finally {
      release.open();
      await settle(pending);
      await settle(revocation);
    }
    // The update committed first, on the state before the revocation; after it, the old decision is stale.
    assert.equal((await ticket(id)).status, 'resolved');
    assert.deepEqual(await update(db, { ...d, version: r.row.version }, { status: 'closed' }), { status: 'stale' }, kind);
  }
});

test('I10: changes of other principals and updates of other tickets neither wait for an update in flight nor make it stale', T, async () => {
  const db = app();
  const other = app();
  const [p, q, s] = [AGENTS[8], AGENTS[9], AGENTS[10]];
  const d = await decide(db, p, 't-5');
  const e = await decide(other, s, 't-6');
  const entered = gate();
  const release = gate();
  const pending = update(db, d, { title: 'renamed' }, async (principal, row) => { entered.open(); await release.p; return allows(principal, row); });
  try {
    await entered.p;
    // Another principal's role change and another ticket's update complete while the first update holds its locks.
    await REVOCATIONS.role(q).execute(owner);
    assert.equal((await update(other, e, { status: 'closed' })).status, 'committed');
  } finally {
    release.open();
  }
  const r = await pending;
  assert.equal(r.status, 'committed');
  assert.equal(r.row.title, 'renamed');
});

test('two updates of one ticket: the second waits on the row, then refuses on the version (conflict)', T, async () => {
  const first = app();
  const second = app();
  const d1 = await decide(first, AGENTS[11], 't-7');
  const d2 = await decide(second, AGENTS[12], 't-7');
  assert.equal(d1.version, d2.version);
  const entered = gate();
  const release = gate();
  const pid = await backendPid(second);
  const pending = update(first, d1, { status: 'resolved' }, async (principal, row) => { entered.open(); await release.p; return allows(principal, row); });
  let pending2;
  try {
    await entered.p;
    pending2 = update(second, d2, { status: 'closed' });
    assert.equal(await waitsOnLock(owner, pid), true, 'the second update waits on the ticket row');
    release.open();
    assert.equal((await pending).status, 'committed');
    assert.deepEqual(await pending2, { status: 'conflict' });
  } finally {
    release.open();
    await settle(pending);
    await settle(pending2);
  }
  assert.equal((await ticket('t-7')).status, 'resolved');
});

test('busy: a lock not granted within lock_timeout changes nothing; the same decision commits once the lock is free', T, async () => {
  const db = app();
  const p = AGENTS[13];
  const d = await decide(db, p, 't-8');
  const v = await ticket('t-8');
  const holder = await owner.startTransaction().execute();
  try {
    await sql`select 1 from principals where id = ${p} for update`.execute(holder);
    assert.deepEqual(await update(db, d, { status: 'closed' }, allows, { lockTimeoutMs: 200 }), { status: 'busy' });
    assert.deepEqual(await ticket('t-8'), v);
  } finally {
    await holder.rollback().execute();
  }
  assert.equal((await update(db, d, { status: 'closed' })).status, 'committed');
});

test('denied and invalid: the re-check on the transaction\'s snapshot and row, and the rules after the change', T, async () => {
  const db = app();
  const d = await decide(db, AGENTS[14], 't-9');
  const v = await ticket('t-9');
  assert.deepEqual(await update(db, d, { status: 'closed' }, () => false), { status: 'denied' });
  assert.deepEqual(await update(db, d, { status: 'archived' }), { status: 'invalid' });
  assert.deepEqual(await update(db, d, { title: 'a\u0007b' }), { status: 'invalid' });
  assert.deepEqual(await ticket('t-9'), v);
  // A tenant the principal is not a member of has no snapshot: stale, before any ticket is read.
  assert.deepEqual(await update(db, { ...d, id: 't-1', tenantId: 'org-b' }, { status: 'closed' }), { status: 'stale' });
});

test('RV-01 (DOC-17 R-02): the epoch, the row and the permission before the versions and the rules', T, async () => {
  const db = app();
  const d = await decide(db, AGENTS[14], 't-9');
  const v = await ticket('t-9');
  const deny = () => ({ allow: false });
  for (const [what, o, authz, want] of [
    ['denied, wrong expectedVersion', { ...d, expectedVersion: '7' }, deny, 'denied'],
    ['denied, the row moved since the decision', { ...d, version: '999', expectedVersion: '999' }, deny, 'denied'],
    ['no row', { ...d, id: 't-missing' }, allows, 'denied'],
    ['no row, wrong expectedVersion', { ...d, id: 't-missing', expectedVersion: '7' }, allows, 'denied'],
    ['stale, wrong expectedVersion', { ...d, accessEpoch: 'old', expectedVersion: '7' }, allows, 'stale'],
    ['allowed, wrong expectedVersion', { ...d, expectedVersion: '7' }, allows, 'conflict'],
    ['allowed, the row moved since the decision', { ...d, version: '999', expectedVersion: '999' }, allows, 'conflict'],
  ]) {
    assert.deepEqual(await update(db, o, { status: 'closed' }, authz), { status: want }, what);
  }
  assert.deepEqual(await update(db, d, { status: 'archived' }, deny), { status: 'denied' }, 'denied before the rules');
  assert.deepEqual(await ticket('t-9'), v);
});

test('the database rules hold for the application role: only title/status/version, versions forward, epochs only grow, other tenants invisible', T, async () => {
  const db = app();
  const code = async (q) => { try { await q; return 'ok'; } catch (e) { return e.code ?? e.message; } };
  const inOrgA = (q) => withAuthzContext(db, { 'accesskit.tenant_id': 'org-a' }, (t) => q(t).execute(t));
  assert.equal(await code(inOrgA(() => sql`update tickets set owner_id = 'user-b', version = version + 1 where id = 't-10'`)), '42501'); // column privilege
  assert.equal(await code(inOrgA(() => sql`update tickets set title = 'x' where id = 't-10'`)), 'P0001'); // version must move forward
  assert.equal(await code(inOrgA(() => sql`update tickets set tenant_id = 'org-b', version = version + 1 where id = 't-10'`)), '42501');
  assert.equal(await code(inOrgA(() => sql`delete from tickets where id = 't-10'`)), '42501');
  assert.equal(await code(sql`update principals set epoch = epoch - 1 where id = ${AGENTS[15]}`.execute(db)), 'P0001'); // epochs only grow
  assert.equal(await code(sql`update principals set active = true where id = ${AGENTS[15]}`.execute(db)), '42501'); // only the epoch column
  assert.deepEqual(await inOrgA(() => sql`select tenant_id, id from tickets where id = 't-1'`).then((r) => r.rows), [{ tenant_id: 'org-a', id: 't-1' }]);
  // Outside an authorization context the policy shows no row.
  assert.deepEqual((await sql`select count(*)::int as n from tickets`.execute(db)).rows, [{ n: 0 }]);
});
