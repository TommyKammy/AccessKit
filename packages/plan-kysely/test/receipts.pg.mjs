// I3-01c: the operation receipt and the audit event in the update transaction on a real PostgreSQL
// (ADR-041, INV-15; I06, I07). Not part of `pnpm test`: run with `pnpm run test:postgres`.
//
// The reference (pg-host.mjs) looks the receipt up after the ticket's FOR UPDATE and lets the
// receipts' primary key decide between runs that passed the lookup together:
//   - the change, its event and its receipt commit together, or none of them;
//   - a repeat of a committed operation is answered from its receipt (`duplicate`), other content under
//     the same operation ID is `operation_conflict`; neither changes anything;
//   - two runs of one operation on one ticket: the second waits on the ticket row and is answered from
//     the first's receipt;
//   - two runs of one operation ID that passed the lookup together (other tickets): exactly one
//     commits; the other is rolled back whole and answered from the committed receipt.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { validateAuditEvent } from '@accesskit-js/audit';
import { authorize, compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { attributesOf, withAuthzContext } from '@accesskit-js/plan-kysely';
import { catalog, catalogRef, policy } from '../../../test/support/fixtures.mjs';
import { SCHEMA, TICKET_MAPPING, grantsTo, snapshotOf, updateTicket } from './pg-host.mjs';
import { backendPid, connect, createDatabase, createRole, gate, waitsOnLock } from './pg-support.mjs';

const DATABASE = 'i301c_receipts';
const APP = 'ak_receipts_app';
const compiled = (() => {
  const r = compilePolicy(policy, { id: policy.id, revision: policy.revision, digest: `sha256:${'0'.repeat(64)}`, semanticsVersion: 'strict/1' }, catalog, catalogRef, createCaslProvider());
  assert.equal(r.status, 'ok');
  return r.compiled;
})();
const T = { timeout: 30000 };
const AGENTS = Array.from({ length: 8 }, (_, i) => `agent-${i + 1}`);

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
  await sql`insert into tenants (tenant_id) values ('org-a')`.execute(owner);
  for (const id of AGENTS) {
    await sql`insert into principals (id, kind, active) values (${id}, 'human', true)`.execute(owner);
    await sql`insert into memberships (principal_id, tenant_id, active) values (${id}, 'org-a', true)`.execute(owner);
    await sql`insert into role_assignments (principal_id, tenant_id, role) values (${id}, 'org-a', 'agent')`.execute(owner);
  }
  for (let i = 1; i <= 12; i++) {
    await sql`insert into tickets (tenant_id, id, owner_id, restricted, status, title, priority) values ('org-a', ${`t-${i}`}, 'user-a', false, 'open', ${`ticket ${i}`}, 1)`.execute(owner);
  }
});
after(async () => {
  for (const db of opened) await db.destroy();
  await owner?.destroy();
});

const allows = (principal, row) => {
  const d = authorize(compiled, {
    principal,
    resource: { type: 'Ticket', id: row.id, tenantId: row.tenant_id, version: String(row.version), attributes: attributesOf(row, TICKET_MAPPING) },
    action: 'update',
    expectedAccessEpoch: principal.accessEpoch,
  });
  return { allow: d.outcome === 'allow', evidence: d.evidence };
};
async function decide(db, principalId, id) {
  const principal = await snapshotOf(db, principalId, 'org-a');
  const row = await withAuthzContext(db, { 'accesskit.tenant_id': 'org-a' }, async (t) => (await sql`select * from tickets where id = ${id}`.execute(t)).rows[0]);
  assert.ok(allows(principal, row).allow, 'the decision allows');
  return { principalId, tenantId: 'org-a', id, accessEpoch: principal.accessEpoch, version: row.version };
}
const settle = (p) => p?.then(() => {}, () => {});
let runs = 0;
/** A run of operation `operationId` with content `content` (the fingerprint); each run has its own event ID. */
const run = (operationId, content) => {
  const n = ++runs;
  return {
    operation: { operationId, purpose: 'ticket.update', fingerprint: `sha256:${content}` },
    record: { decisionId: `decision-${n}`, eventId: `event-${n}`, at: new Date().toISOString() },
  };
};
const update = (db, d, changes, r, authz = allows) => updateTicket(db, { ...d, changes, authorize: authz, ...r });
const ticket = async (id) => (await sql`select version, status, title from tickets where tenant_id = 'org-a' and id = ${id}`.execute(owner)).rows[0];
const receipts = async (principalId, operationId) => (await sql`select * from operation_receipts
  where tenant_id = 'org-a' and principal_id = ${principalId} and operation_id = ${operationId}`.execute(owner)).rows;
const events = async (ids) => (await sql`select event_id from audit_outbox where event_id = any(cast(${ids} as text[])) order by event_id`.execute(owner)).rows.map((r) => r.event_id);
/** A gate in the host's authorization: the run holds its locks (and has passed the receipt lookup) until released. */
const held = () => {
  const entered = gate();
  const release = gate();
  return { entered, release, authz: async (principal, row) => { entered.open(); await release.p; return allows(principal, row); } };
};

test('INV-15: the change, its audit event and its receipt commit together; the event is a valid audit event of the decision', T, async () => {
  const db = app();
  const d = await decide(db, AGENTS[0], 't-1');
  const r1 = run('op-commit', 'a');
  const r = await update(db, d, { status: 'resolved' }, r1);
  assert.equal(r.status, 'committed');
  assert.equal(r.receipt.event_id, r1.record.eventId);
  assert.equal(r.receipt.resource_version, r.row.version);
  assert.equal(r.receipt.fingerprint, 'sha256:a');
  const row = (await sql`select tenant_id, event from audit_outbox where event_id = ${r1.record.eventId}`.execute(owner)).rows[0];
  assert.equal(row.tenant_id, 'org-a');
  const v = validateAuditEvent(row.event);
  assert.equal(v.status, 'ok');
  assert.deepEqual(v.event.scope, { tenantId: 'org-a', resourceType: 'Ticket', resourceId: 't-1' });
  assert.equal(v.event.decision.subjectId, AGENTS[0]);
  assert.equal(v.event.decision.outcome, 'allow');
  assert.deepEqual(v.event.operation, { operationId: 'op-commit', decisionId: r1.record.decisionId, status: 'committed', resourceVersion: r.row.version, changedFields: ['status'] });
});

test('I07: a repeat is answered from the receipt (duplicate) even on its old version; other content under the operation ID is operation_conflict; neither changes anything', T, async () => {
  const db = app();
  const d = await decide(db, AGENTS[1], 't-2');
  const first = await update(db, d, { status: 'resolved' }, run('op-repeat', 'b'));
  assert.equal(first.status, 'committed');
  const v = await ticket('t-2');
  const again = run('op-repeat', 'b');
  const dup = await update(db, d, { status: 'resolved' }, again);
  assert.equal(dup.status, 'duplicate');
  assert.deepEqual(dup.receipt, first.receipt);
  const other = run('op-repeat', 'c');
  assert.deepEqual(await update(db, { ...d, version: first.row.version }, { status: 'closed' }, other), { status: 'operation_conflict' });
  assert.deepEqual(await ticket('t-2'), v);
  assert.equal((await receipts(AGENTS[1], 'op-repeat')).length, 1);
  assert.deepEqual(await events([again.record.eventId, other.record.eventId]), []);
  // The same operation ID of another principal is its own operation.
  const e = await decide(db, AGENTS[2], 't-2');
  assert.equal((await update(db, e, { status: 'closed' }, run('op-repeat', 'b'))).status, 'committed');
});

test('a run whose event (or receipt) cannot be written changes nothing: the transaction is rolled back whole', T, async () => {
  const db = app();
  const d = await decide(db, AGENTS[3], 't-3');
  const taken = run('op-taken', 'd');
  assert.equal((await update(db, d, { title: 'first' }, taken)).status, 'committed');
  const d2 = await decide(db, AGENTS[3], 't-3');
  const v = await ticket('t-3');
  // The event ID of an event already in the outbox: the INSERT fails after the ticket's UPDATE.
  const clash = run('op-clash', 'e');
  clash.record.eventId = taken.record.eventId;
  await assert.rejects(update(db, d2, { title: 'second' }, clash), (e) => e.code === '23505' && e.constraint === 'audit_outbox_pkey');
  assert.deepEqual(await ticket('t-3'), v);
  assert.deepEqual(await receipts(AGENTS[3], 'op-clash'), []);
});

test('I06: two runs of one operation on one ticket: the second waits on the ticket row, then is answered from the first\'s receipt', T, async () => {
  const first = app();
  const second = app();
  const d = await decide(first, AGENTS[4], 't-4');
  const h = held();
  const r1 = run('op-same-ticket', 'f');
  const r2 = run('op-same-ticket', 'f');
  const pid = await backendPid(second);
  const pending = update(first, d, { status: 'resolved' }, r1, h.authz);
  let pending2;
  try {
    await h.entered.p;
    pending2 = update(second, d, { status: 'resolved' }, r2);
    assert.equal(await waitsOnLock(owner, pid), true, 'the second run waits on the ticket row');
    h.release.open();
    const a = await pending;
    assert.equal(a.status, 'committed');
    const b = await pending2;
    assert.equal(b.status, 'duplicate');
    assert.deepEqual(b.receipt, a.receipt);
  } finally {
    h.release.open();
    await settle(pending);
    await settle(pending2);
  }
  assert.equal(BigInt((await ticket('t-4')).version), BigInt(d.version) + 1n);
  assert.deepEqual(await events([r1.record.eventId, r2.record.eventId]), [r1.record.eventId]);
});

test('I06: two runs of one operation ID that passed the lookup together: the later commit fails on the receipt key, is rolled back whole and answered from the committed receipt', T, async () => {
  for (const [k, [same, expected]] of [[true, 'duplicate'], [false, 'operation_conflict']].entries()) {
    const first = app();
    const second = app();
    const operationId = `op-race-${k}`;
    const [ta, tb] = [`t-${5 + 2 * k}`, `t-${6 + 2 * k}`];
    const da = await decide(first, AGENTS[5], ta);
    const dbb = await decide(second, AGENTS[5], tb);
    const h = held();
    const ra = run(operationId, 'race');
    const rb = run(operationId, same ? 'race' : 'other');
    const va = await ticket(ta);
    const pending = update(first, da, { status: 'resolved' }, ra, h.authz);
    let b;
    try {
      // The first run has passed its lookup (no receipt yet) and holds; the second commits meanwhile.
      await h.entered.p;
      b = await update(second, dbb, { status: 'closed' }, rb);
      assert.equal(b.status, 'committed');
      h.release.open();
      const a = await pending;
      assert.equal(a.status, expected);
      if (expected === 'duplicate') assert.deepEqual(a.receipt, b.receipt);
    } finally {
      h.release.open();
      await settle(pending);
    }
    assert.deepEqual(await ticket(ta), va, 'the losing run changed nothing');
    assert.equal((await receipts(AGENTS[5], operationId)).length, 1);
    assert.deepEqual(await events([ra.record.eventId, rb.record.eventId]), [rb.record.eventId]);
  }
});

test('I06: a run whose receipt key is held by an uncommitted transaction waits for it: committed, the run is answered from it; rolled back, the run commits', T, async () => {
  const db = app();
  const pid = await backendPid(db);
  for (const [i, [action, expected]] of [['commit', 'operation_conflict'], ['rollback', 'committed']].entries()) {
    const operationId = `op-held-${action}`;
    const d = await decide(db, AGENTS[6], `t-${9 + i}`);
    const other = await owner.startTransaction().execute();
    let open = true;
    let pending;
    try {
      await sql`insert into audit_outbox (event_id, tenant_id, event) values (${`held-${action}`}, 'org-a', '{}')`.execute(other);
      await sql`insert into operation_receipts (tenant_id, principal_id, operation_id, purpose, fingerprint, status, resource_type, resource_id,
        resource_version, committed_at, event_id) values ('org-a', ${AGENTS[6]}, ${operationId}, 'ticket.update', 'sha256:elsewhere', 'committed',
        'Ticket', 't-12', 2, clock_timestamp(), ${`held-${action}`})`.execute(other);
      pending = update(db, d, { status: 'resolved' }, run(operationId, 'here'));
      assert.equal(await waitsOnLock(owner, pid), true, `${action}: the run waits on the receipt key`);
      await (action === 'commit' ? other.commit() : other.rollback()).execute();
      open = false;
      assert.equal((await pending).status, expected, action);
    } finally {
      if (open) await other.rollback().execute();
      await settle(pending);
    }
  }
});

test('the receipts and events are the database\'s rules too: the application role inserts them only; a receipt never changes', T, async () => {
  const db = app();
  const code = async (q) => { try { await q; return 'ok'; } catch (e) { return e.code ?? e.message; } };
  assert.equal(await code(sql`update operation_receipts set fingerprint = 'x'`.execute(db)), '42501');
  assert.equal(await code(sql`delete from operation_receipts`.execute(db)), '42501');
  assert.equal(await code(sql`update audit_outbox set attempts = 0`.execute(db)), '42501');
  assert.equal(await code(sql`delete from audit_outbox`.execute(db)), '42501');
  // Even the owner: a receipt is inserted once.
  assert.equal(await code(sql`update operation_receipts set fingerprint = 'x' where operation_id = 'op-commit'`.execute(owner)), 'P0001');
  assert.equal(await code(sql`delete from operation_receipts where operation_id = 'op-commit'`.execute(owner)), 'P0001');
});
