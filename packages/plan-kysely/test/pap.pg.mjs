// I3-01c: the PAP's publication and activation on a real PostgreSQL (03 §4; ADR-016, ADR-041,
// ADR-042; INV-11, INV-15, INV-18; I08). Not part of `pnpm test`: run with `pnpm run test:postgres`.
//
// The reference (pg-pap.mjs) orders activations and ticket updates on the tenant row, publishers of
// one policy on an advisory lock, and both against revocation of the PAP permission:
//   - activation is a compare-and-swap: of activations expecting the same revision, one commits and
//     moves the tenant policy epoch by one; the others are `conflict`;
//   - an activation waits for ticket updates in flight, and the updates after it are `stale`;
//   - publishers of one policy wait for each other: revisions commit in increasing order;
//     publication neither waits for ticket updates nor makes them wait;
//   - a revocation of the permission in flight: the operation waits, then is `denied`.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { validateAuditEvent } from '@accesskit-js/audit';
import { SCHEMA, grantsTo, snapshotOf, updateTicket } from './pg-host.mjs';
import { activate, activeOf, publicationKey, publish } from './pg-pap.mjs';
import { backendPid, connect, createDatabase, createRole, gate, waitsOnLock } from './pg-support.mjs';

const DATABASE = 'i301c_pap';
const APP = 'ak_pap_app';
const T = { timeout: 30000 };
const CATALOG = `sha256:${'c'.repeat(64)}`;
const ADMINS = ['admin-1', 'admin-2', 'admin-3'];

let owner;
let appPassword;
const opened = [];
const app = (max = 1) => {
  const db = connect({ database: DATABASE, user: APP, password: appPassword, max });
  opened.push(db);
  return db;
};

before(async () => {
  owner = await createDatabase(DATABASE);
  appPassword = await createRole(owner, APP, 'nosuperuser nobypassrls');
  for (const s of [...SCHEMA, ...grantsTo(APP)]) await sql.raw(s).execute(owner);
  for (const tenant of ['org-a', 'org-b', 'org-c', 'org-d']) await sql`insert into tenants (tenant_id) values (${tenant})`.execute(owner);
  for (const id of [...ADMINS, 'agent-1']) await sql`insert into principals (id, kind, active) values (${id}, 'human', true)`.execute(owner);
  for (const tenant of ['org-a', 'org-b', 'org-c', 'org-d']) {
    for (const id of [...ADMINS, 'agent-1']) await sql`insert into memberships (principal_id, tenant_id, active) values (${id}, ${tenant}, true)`.execute(owner);
    for (const id of ADMINS) {
      for (const permission of ['policy.publish', 'policy.activate']) {
        await sql`insert into pap_permissions (principal_id, tenant_id, permission) values (${id}, ${tenant}, ${permission})`.execute(owner);
      }
    }
    await sql`insert into tickets (tenant_id, id, owner_id, restricted, status, title, priority) values (${tenant}, 't-1', 'user-a', false, 'open', 'ticket', 1)`.execute(owner);
  }
});
after(async () => {
  for (const db of opened) await db.destroy();
  await owner?.destroy();
});

const settle = (p) => p?.then(() => {}, () => {});
let runs = 0;
const record = () => {
  const n = ++runs;
  return { decisionId: `decision-${n}`, eventId: `event-${n}`, at: new Date().toISOString() };
};
const op = (purpose, content = `${purpose}-${runs + 1}`) => ({ operationId: `op-${runs + 1}`, purpose, fingerprint: `sha256:${content}` });
/** A synthetic document of `policyId` at `revision`: its bytes and ref. */
const documentOf = (policyId, revision) => {
  const bytes = Buffer.from(JSON.stringify({ id: policyId, revision, note: 'synthetic' }));
  return { bytes, ref: { policyId, revision, digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}` } };
};
const pub = (db, tenantId, principalId, policyId, revision, extra = {}) => {
  const { bytes, ref } = documentOf(policyId, revision);
  return publish(db, { tenantId, principalId, bytes, ref, catalogDigest: CATALOG, operation: op('policy.publish'), record: record(), ...extra });
};
const act = (db, tenantId, principalId, expected, target, extra = {}) => activate(db, {
  tenantId, principalId, expected, target, catalogDigest: CATALOG, operation: op('policy.activate'), record: record(), ...extra,
});
const refOf = (policyId, revision) => documentOf(policyId, revision).ref;
const revisions = async (tenantId, policyId) => (await sql`select revision from policy_revisions where tenant_id = ${tenantId} and policy_id = ${policyId}
  order by revision`.execute(owner)).rows.map((r) => Number(r.revision));
const eventOf = async (eventId) => (await sql`select event from audit_outbox where event_id = ${eventId}`.execute(owner)).rows[0]?.event;

test('I08: publish and activate commit with their event and receipt; activation moves the policy epoch; CAS, digest, catalog and permission refusals change nothing', T, async () => {
  const db = app();
  const p1 = await pub(db, 'org-a', 'admin-1', 'policy-a', 1);
  assert.equal(p1.status, 'committed');
  assert.equal((await pub(db, 'org-a', 'admin-1', 'policy-a', 1)).status, 'conflict', 'a revision is published once');
  assert.equal((await pub(db, 'org-a', 'admin-1', 'policy-a', 2)).status, 'committed');
  assert.equal((await pub(db, 'org-a', 'agent-1', 'policy-a', 3)).status, 'denied', 'no publish permission');
  const before0 = await activeOf(owner, 'org-a');
  assert.equal(before0.ref, null);
  const a1 = await act(db, 'org-a', 'admin-1', null, refOf('policy-a', 1));
  assert.equal(a1.status, 'committed');
  assert.equal(a1.previous, null);
  assert.equal(a1.policyEpoch, before0.policyEpoch + 1);
  const ev = validateAuditEvent(await eventOf(a1.receipt.event_id));
  assert.equal(ev.status, 'ok');
  assert.deepEqual(ev.event.operation.policyRef, { id: 'policy-a', revision: 1, digest: refOf('policy-a', 1).digest });
  assert.equal(ev.event.operation.policyEpoch, a1.policyEpoch);
  assert.equal(ev.event.decision.permission, 'policy.activate');
  const now = await activeOf(owner, 'org-a');
  for (const [why, r] of [
    ['stale expected', await act(db, 'org-a', 'admin-1', null, refOf('policy-a', 2))],
    ['wrong digest', await act(db, 'org-a', 'admin-1', refOf('policy-a', 1), { ...refOf('policy-a', 2), digest: `sha256:${'e'.repeat(64)}` })],
    ['no such revision', await act(db, 'org-a', 'admin-1', refOf('policy-a', 1), refOf('policy-a', 9))],
    ['other catalog', await act(db, 'org-a', 'admin-1', refOf('policy-a', 1), refOf('policy-a', 2), { catalogDigest: `sha256:${'d'.repeat(64)}` })],
    ['no permission', await act(db, 'org-a', 'agent-1', refOf('policy-a', 1), refOf('policy-a', 2))],
  ]) assert.notEqual(r.status, 'committed', why);
  assert.deepEqual(await activeOf(owner, 'org-a'), now);
  // A rollback is an activation of an earlier revision.
  const a2 = await act(db, 'org-a', 'admin-1', refOf('policy-a', 1), refOf('policy-a', 2));
  const a3 = await act(db, 'org-a', 'admin-1', refOf('policy-a', 2), refOf('policy-a', 1));
  assert.deepEqual([a2.status, a3.status, a3.policyEpoch], ['committed', 'committed', now.policyEpoch + 2]);
});

test('I06: a repeated PAP operation is answered from its receipt; other content under the operation ID is operation_conflict', T, async () => {
  const db = app();
  const { bytes, ref } = documentOf('policy-r', 1);
  const operation = { operationId: 'op-pap-repeat', purpose: 'policy.publish', fingerprint: 'sha256:pap-repeat' };
  const first = await publish(db, { tenantId: 'org-d', principalId: 'admin-1', bytes, ref, catalogDigest: CATALOG, operation, record: record() });
  assert.equal(first.status, 'committed');
  const again = await publish(db, { tenantId: 'org-d', principalId: 'admin-1', bytes, ref, catalogDigest: CATALOG, operation, record: record() });
  assert.equal(again.status, 'duplicate');
  assert.deepEqual(again.receipt, first.receipt);
  const other = await publish(db, { tenantId: 'org-d', principalId: 'admin-1', ...documentOf('policy-r', 2), catalogDigest: CATALOG, operation: { ...operation, fingerprint: 'sha256:other' }, record: record() });
  assert.deepEqual(other, { status: 'operation_conflict' });
  assert.deepEqual(await revisions('org-d', 'policy-r'), [1]);
});

test('I08: activations expecting the same revision: they wait on the tenant row, one commits, the others are conflict; the epoch moves by one', T, async () => {
  const setup = app();
  for (const r of [1, 2, 3, 4]) assert.equal((await pub(setup, 'org-b', 'admin-1', 'policy-b', r)).status, 'committed');
  assert.equal((await act(setup, 'org-b', 'admin-1', null, refOf('policy-b', 1))).status, 'committed');
  const start = await activeOf(owner, 'org-b');
  const dbs = ADMINS.map(() => app());
  const pids = await Promise.all(dbs.map(backendPid));
  const holder = await owner.startTransaction().execute();
  let open = true;
  let pending = [];
  try {
    await sql`select 1 from tenants where tenant_id = 'org-b' for no key update`.execute(holder);
    pending = dbs.map((db, i) => act(db, 'org-b', ADMINS[i], refOf('policy-b', 1), refOf('policy-b', 2 + i)));
    for (const pid of pids) assert.equal(await waitsOnLock(owner, pid), true, 'each activation waits on the tenant row');
    await holder.commit().execute();
    open = false;
    const out = await Promise.all(pending);
    assert.deepEqual(out.map((r) => r.status).sort(), ['committed', 'conflict', 'conflict']);
  } finally {
    if (open) await holder.rollback().execute();
    await Promise.all(pending.map(settle));
  }
  const end = await activeOf(owner, 'org-b');
  assert.equal(end.policyEpoch, start.policyEpoch + 1);
});

test('I03: an activation waits for a ticket update in flight; the update commits on the old epoch, and a decision made before the activation is stale after it', T, async () => {
  const setup = app();
  assert.equal((await pub(setup, 'org-c', 'admin-1', 'policy-c', 1)).status, 'committed');
  assert.equal((await pub(setup, 'org-c', 'admin-1', 'policy-c', 2)).status, 'committed');
  assert.equal((await act(setup, 'org-c', 'admin-1', null, refOf('policy-c', 1))).status, 'committed');
  const writer = app();
  const admin = app();
  const principal = await snapshotOf(writer, 'agent-1', 'org-c');
  const version = (await sql`select version from tickets where tenant_id = 'org-c' and id = 't-1'`.execute(owner)).rows[0].version;
  const evidence = { tenantId: 'org-c', resourceType: 'Ticket', resourceId: 't-1', principalId: 'agent-1', principalKind: 'human', action: 'update', policyRef: { id: 'policy-c', revision: 1, digest: refOf('policy-c', 1).digest }, outcome: 'allow' };
  const decision = { tenantId: 'org-c', id: 't-1', principalId: 'agent-1', accessEpoch: principal.accessEpoch, version };
  let n = 0;
  const updateRun = (authorize, v = version) => updateTicket(writer, {
    ...decision, version: v, changes: { status: 'resolved' }, authorize,
    operation: { operationId: `op-upd-${++n}`, purpose: 'ticket.update', fingerprint: `sha256:upd-${n}` }, record: record(),
  });
  const entered = gate();
  const release = gate();
  const pid = await backendPid(admin);
  const pending = updateRun(async () => { entered.open(); await release.p; return { allow: true, evidence }; });
  let activation;
  try {
    await entered.p;
    // A short lock_timeout first: busy, nothing changed.
    assert.deepEqual(await act(admin, 'org-c', 'admin-1', refOf('policy-c', 1), refOf('policy-c', 2), { lockTimeoutMs: 200 }), { status: 'busy' });
    activation = act(admin, 'org-c', 'admin-1', refOf('policy-c', 1), refOf('policy-c', 2));
    assert.equal(await waitsOnLock(owner, pid), true, 'the activation waits for the update');
    release.open();
    const u = await pending;
    assert.equal(u.status, 'committed');
    assert.equal((await activation).status, 'committed');
    // The decision was made on the old policy epoch: after the activation it is stale.
    assert.deepEqual(await updateRun(() => ({ allow: true, evidence }), u.row.version), { status: 'stale' });
  } finally {
    release.open();
    await settle(pending);
    await settle(activation);
  }
});

test('I08: publishers of one policy wait for each other and commit increasing revisions; publication neither waits for a ticket update nor stops one', T, async () => {
  const [a, b, writer] = [app(), app(), app()];
  const [pidA, pidB] = [await backendPid(a), await backendPid(b)];
  assert.equal((await pub(a, 'org-c', 'admin-1', 'policy-p', 1)).status, 'committed');
  const holder = await owner.startTransaction().execute();
  let open = true;
  let p3;
  let p2;
  try {
    // A publisher in flight (the advisory lock of the policy): both wait, the higher revision first in line.
    await sql`select pg_advisory_xact_lock(${publicationKey('org-c', 'policy-p')})`.execute(holder);
    p3 = pub(a, 'org-c', 'admin-2', 'policy-p', 3);
    assert.equal(await waitsOnLock(owner, pidA), true, 'the publisher of revision 3 waits');
    p2 = pub(b, 'org-c', 'admin-3', 'policy-p', 2);
    assert.equal(await waitsOnLock(owner, pidB), true, 'the publisher of revision 2 waits');
    await holder.commit().execute();
    open = false;
    assert.deepEqual([(await p3).status, (await p2).status], ['committed', 'conflict']);
  } finally {
    if (open) await holder.rollback().execute();
    await settle(p3);
    await settle(p2);
  }
  assert.deepEqual(await revisions('org-c', 'policy-p'), [1, 3]);

  // A ticket update in flight holds the tenant row FOR SHARE: a publication commits meanwhile.
  const principal = await snapshotOf(writer, 'agent-1', 'org-c');
  const version = (await sql`select version from tickets where tenant_id = 'org-c' and id = 't-1'`.execute(owner)).rows[0].version;
  const active = await activeOf(owner, 'org-c');
  const evidence = { tenantId: 'org-c', resourceType: 'Ticket', resourceId: 't-1', principalId: 'agent-1', principalKind: 'human', action: 'update', policyRef: { id: active.ref.policyId, revision: active.ref.revision, digest: active.ref.digest }, outcome: 'allow' };
  const entered = gate();
  const release = gate();
  const pending = updateTicket(writer, {
    tenantId: 'org-c', id: 't-1', principalId: 'agent-1', accessEpoch: principal.accessEpoch, version, changes: { title: 'during publication' },
    authorize: async () => { entered.open(); await release.p; return { allow: true, evidence }; },
    operation: { operationId: 'op-during-pub', purpose: 'ticket.update', fingerprint: 'sha256:during-pub' }, record: record(),
  });
  try {
    await entered.p;
    assert.equal((await pub(a, 'org-c', 'admin-1', 'policy-p', 4, { lockTimeoutMs: 2000 })).status, 'committed');
    release.open();
    assert.equal((await pending).status, 'committed', 'publication changed no decision');
  } finally {
    release.open();
    await settle(pending);
  }
});

test('a revocation of the PAP permission in flight: the operation waits for it, then is denied', T, async () => {
  const db = app();
  assert.equal((await pub(db, 'org-d', 'admin-2', 'policy-x', 1)).status, 'committed');
  const pid = await backendPid(db);
  const revocation = await owner.startTransaction().execute();
  let open = true;
  let pending;
  try {
    await sql`delete from pap_permissions where principal_id = 'admin-2' and tenant_id = 'org-d' and permission = 'policy.activate'`.execute(revocation);
    pending = act(db, 'org-d', 'admin-2', null, refOf('policy-x', 1));
    assert.equal(await waitsOnLock(owner, pid), true, 'the activation waits for the revocation');
    await revocation.commit().execute();
    open = false;
    assert.deepEqual(await pending, { status: 'denied' });
  } finally {
    if (open) await revocation.rollback().execute();
    await settle(pending);
  }
  assert.equal((await activeOf(owner, 'org-d')).ref, null);
});
