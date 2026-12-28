// DEL-06. Loaded by the disposable PostgreSQL runner only. No real credentials,
// external recipients or business delivery. Read and write use separate policies.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { installRefusals, refusalFailures } from '../../../examples/reference-host/test/delegation/refusals.mjs';
import { installWithdrawal, withdrawDrafts } from '../../../examples/reference-host/test/delegation/withdraw.mjs';
import { outboxGrantStatements, outboxTableStatements } from '@accesskit-js/audit-kysely';
import { compiled, fixture } from '../../core/test/delegation/fixture.mjs';
import { prepareDelegatedRead } from '../../core/internal/delegated-read.ts';
import { draftHost, deliverAudit } from '../../../examples/reference-host/test/delegation/draft-host.mjs';
import { catalogRef, draftRef } from '../../../examples/reference-host/test/delegation/draft-policy.mjs';
import { backendPid, connect, createDatabase, createRole, gate, waitsOnLock } from './pg-support.mjs';

const database = 'delegated_draft';
const writer = 'dw_writer';
const worker = 'dw_worker';
const ref = { tenant: 'T', human: 'H', service: 'S', delegation: 'DW', revision: '1', job: 'J' };
const rw = { ...ref, operation: 'RW', action: 'read' };
const w = { ...ref, operation: 'W', action: 'draft' };
const query = { ...w, action: 'receipt' };
const patch = { draftText: '案1' };
const received = [];
const host = (db, overrides) => draftHost(db, {
  readPolicy: compiled, prepare: prepareDelegatedRead, receive(bytes) { received.push(bytes); return true; }, ...overrides,
});
let owner, a, b, delivery, password;
const writerDb = trace => connect({ database, user: writer, password, trace });
before(async () => {
  owner = await createDatabase(database);
  password = await createRole(owner, writer, 'nosuperuser nobypassrls');
  const secret = await createRole(owner, worker, 'nosuperuser nobypassrls');
  const ddl = readFileSync(new URL('../../../examples/reference-host/test/delegation/draft.sql', import.meta.url), 'utf8');
  await sql.raw(ddl).execute(owner);
  await installRefusals(owner, writer);
  await installWithdrawal(owner, 'draft');
  for (const s of [...outboxTableStatements(), ...outboxGrantStatements({ writer, worker })]) await sql.raw(s).execute(owner);
  a = writerDb();
  b = writerDb();
  delivery = connect({ database, user: worker, password: secret });
});
after(async () => {
  for (const db of [a, b, delivery, owner]) await db?.destroy();
});

async function issue({ id = 'DW', operation = 'W', read = 'RW', configure = () => {} } = {}) {
  const x = fixture();
  const { issued, binding, execution, current } = x;
  const now = Number((await sql`select floor(extract(epoch from clock_timestamp())*1000) as ms`.execute(owner)).rows[0].ms);
  issued.notBefore = now - 1000;
  issued.expiresAt = now + 60000;
  issued.delegationId = execution.delegationId = current.delegationId = id;
  issued.steps[0].operationId = execution.operationId = current.operationId = read;
  delete execution.attempt;
  delete current.now;
  delete current.owner;
  delete current.reservation;
  delete current.resource;
  for (const p of [current.requester, current.delegate]) p.roles.push('draft', 'receipt');
  const fields = ['draftText'];
  const row = {
    tenant: 'T', delegation: id, revision: '1', human_id: 'H', service_id: 'S', job: 'J',
    resource_id: 'A', expected_version: 7, read_input: { issued, binding, execution },
    write_step: { step: 'draft', action: 'draft', operationId: operation, audience: 'caseStore',
      writeFields: fields, maxUses: 1, policy: draftRef, catalog: catalogRef },
    current_facts: current, delegable: fields, host_fields: fields, service_fields: fields,
  };
  configure(row);
  await owner.insertInto('dw_grants').values(row).execute();
}

beforeEach(async () => {
  await sql`truncate issuance_state, delegation_refusals`.execute(owner);
  received.length = 0;
  // Each test gets an empty outbox; its production guard forbids even TRUNCATE.
  await sql`drop table audit_outbox`.execute(owner);
  await sql`drop function audit_outbox_guard()`.execute(owner);
  for (const s of [...outboxTableStatements(), ...outboxGrantStatements({ writer, worker })]) await sql.raw(s).execute(owner);
  await sql`truncate dw_cases, dw_grants, dw_slots, dw_receipts`.execute(owner);
  await owner.insertInto('dw_cases').values({
    tenant: 'T', id: 'A', version: 7, attributes: fixture().current.resource.attributes,
    body: { title: 'Alpha', contact: 'alice@example.test', memo: 'memo-A' }, approved_version: 7,
  }).execute();
  await issue();
});

async function counts(n, base = 7) {
  const result = (await sql`select version, draft_text, approved_version,
    (select count(*)::int from dw_slots where step='draft' and consumed) as consumed,
    (select count(*)::int from dw_receipts) as receipts,
    (select count(*)::int from audit_outbox) as events from dw_cases`.execute(owner)).rows[0];
  assert.deepEqual(result, { version: base + n, draft_text: n ? '案1' : null, approved_version: n ? null : 7,
    consumed: n, receipts: n, events: n });
}

async function ready(h = host(a)) {
  assert.equal(await h.read(rw), true);
  const attempt = await h.reserve(w, patch);
  assert.ok(attempt);
  return attempt;
}

test('DEL-06 D02/D07: DW requires RW, then W changes only the draft, invalidating approval', async () => {
  const h = host(a);
  assert.equal(await h.reserve(w, patch), undefined);
  const attempt = await ready(h);
  assert.equal(await host(b).read(rw), undefined);
  assert.deepEqual(received, [new TextEncoder().encode('{"title":"Alpha","contact":"a***@example.test"}')]);
  assert.equal(await h.commit(w, patch, attempt), true);
  await counts(1);
  assert.deepEqual(await h.receipt(query, patch), { status: 'committed', version: '8' });
  const { rows: [event] } = await sql`select o.event from audit_outbox o join dw_receipts r using(event_id)
    join dw_slots s using(attempt) where s.delegation='DW' and s.operation_id='W'
    and s.human_id='H' and s.service_id='S' and r.decision_id::text=o.event->'operation'->>'decisionId'`.execute(owner);
  assert.equal(event.event.decision.subjectId, 'S');
  assert.deepEqual(event.event.operation.changedFields, ['draftText']);
  assert.doesNotMatch(JSON.stringify(event), /案1|Alpha|example.test|memo-A/);
  await assert.rejects(sql`delete from dw_receipts`.execute(a), /permission denied/);
});

test('DEL-06 D03/D04/D08: only the issued draft step, the authenticated pair and the entire allowed patch', async () => {
  const h = host(a);
  assert.equal(await h.read(rw), true);
  for (const input of [null, {}, { draftText: null }, { draftText: '' }, { draftText: 1 },
    { ...patch, status: 'approved' }, { ...patch, roles: ['admin'] }, { get draftText() { return '案1'; } }]) {
    assert.equal(await h.reserve(w, input), undefined);
  }
  for (const mismatch of [{ delegation: 'D' }, { human: 'other' }, { service: 'other' }, { tenant: 'U' },
    { job: 'J2' }, { operation: 'RW' }, { revision: '2' }, { action: 'approve' }, { action: 'send' },
    { action: 'grant' }, { roles: ['admin'] }, { mode: 'direct' }]) {
    assert.equal(await h.reserve({ ...w, ...mismatch }, patch), undefined);
  }
  const attempt = await h.reserve(w, patch);
  assert.ok(attempt);
  assert.equal(await h.commit(w, { ...patch, status: 'approved' }, attempt), undefined);
  assert.equal(await h.commit(w, { draftText: '案2' }, attempt), undefined);
  await counts(0);
});

test('DEL-06 D05/D06/D12: both grants, delegated limits, generation, membership and version at commit', async () => {
  const original = await owner.selectFrom('dw_grants').selectAll().executeTakeFirstOrThrow();
  const h = host(b);
  // A separate grant and operation for each revocation. A previous
  // revocation must never be the reason the next assertion succeeds.
  let n = 0;
  async function revoked(changes) {
    const id = 'DW' + ++n;
    const operation = 'W' + n;
    const read = 'RW' + n;
    await issue({ id, operation, read });
    const route = { ...w, delegation: id, operation };
    assert.equal(await h.read({ ...rw, delegation: id, operation: read }), true);
    const trial = await h.reserve(route, patch);
    assert.ok(trial);
    const { current_facts } = await owner.selectFrom('dw_grants').select('current_facts')
      .where('delegation', '=', id).executeTakeFirstOrThrow();
    await owner.updateTable('dw_grants').set(changes(current_facts)).where('delegation', '=', id).execute();
    assert.equal(await h.commit(route, patch, trial), undefined);
  }
  for (const field of ['delegable', 'service_fields', 'host_fields']) await revoked(() => ({ [field]: [] }));
  for (const change of [
    c => { c.requester.roles = ['title']; }, c => { c.delegate.roles = ['title']; },
    c => { c.requester.membershipActive = false; }, c => { c.delegate.active = false; },
    c => { c.generation = 'g6'; }, c => { c.businessAllowed = false; },
    ...Object.keys(original.current_facts.versions).map(k => c => { c.versions[k] += '2'; }),
  ]) {
    await revoked(c => {
      change(c);
      return { current_facts: c };
    });
  }
  const attempt = await ready();
  // R-04 covers stale pins after edits. R-10 tests the policy with a fixed version.
  await counts(0);
  await sql`update dw_cases set version=8`.execute(owner);
  assert.equal(await h.commit(w, patch, attempt), undefined);
  assert.equal((await owner.selectFrom('dw_cases').select('draft_text').executeTakeFirstOrThrow()).draft_text, null);
});

test('DEL-06 D02/D09: RW lost acknowledgement is final and cannot unlock W', async () => {
  const h = host(a, { receive: () => false });
  assert.equal(await h.read(rw), undefined);
  assert.equal(await host(b).read(rw), undefined);
  assert.equal(await h.reserve(w, patch), undefined);
  assert.deepEqual((await sql`select consumed, received from dw_slots`.execute(owner)).rows,
    [{ consumed: true, received: false }]);
  await counts(0);
});

test('DEL-06 D09: different issuance cannot bind W, competing workers have one reservation and commit', async () => {
  const first = host(a);
  const second = host(b);
  assert.equal(await first.read(rw), true);
  await issue({ id: 'DW2', read: 'RW2' });
  assert.equal(await second.read({ ...rw, delegation: 'DW2', operation: 'RW2' }), true);
  const attempts = await Promise.all([first.reserve(w, patch), second.reserve(w, patch)]);
  assert.equal(attempts.filter(Boolean).length, 1);
  assert.equal(await second.reserve({ ...w, delegation: 'DW2' }, patch), undefined);
  const attempt = attempts.find(Boolean);
  const outcomes = await Promise.all([first.commit(w, patch, attempt), second.commit(w, patch, attempt)]);
  assert.equal(outcomes.filter(Boolean).length, 1);
  await counts(1);
  assert.equal(await second.receipt({ ...query, delegation: 'DW2' }, patch), undefined);
});

test('DEL-06 D09: lost COMMIT reply, replay and separately authorized receipt on the current row', async () => {
  const attempt = await ready();
  let lost = false;
  const client = writerDb((_text, _values, result) => {
    if (result?.command === 'COMMIT') { lost = true; throw new Error('simulated reply loss'); }
  });
  try {
    assert.equal(await host(client).commit(w, patch, attempt), undefined);
    assert.equal(lost, true);
  } finally {
    await client.destroy();
  }
  const h = host(b);
  assert.equal(await h.reserve(w, patch, attempt), undefined);
  assert.equal(await h.commit(w, patch, attempt), undefined);
  const journal = () => owner.selectFrom('delegation_refusals').select('id').orderBy('id').execute();
  const beforeReplay = await journal();
  assert.deepEqual(await h.submit(w, patch), { status: 'committed', version: '8' });
  assert.deepEqual(await journal(), beforeReplay);
  assert.equal(await h.submit(w, { draftText: '案2' }), undefined);
  await counts(1);
  assert.deepEqual(await h.receipt(query, patch), { status: 'committed', version: '8' });
  assert.equal(await h.receipt(query, { draftText: '案2' }), undefined);
  for (const other of [{ human: 'other' }, { service: 'other' }, { operation: 'W2' }, { action: 'draft' }]) {
    assert.equal(await h.receipt({ ...query, ...other }, patch), undefined);
  }
  await sql`update dw_cases set version=9`.execute(owner);
  assert.deepEqual(await h.receipt(query, patch), { status: 'committed', version: '8' });
  await sql`update dw_grants set receipt_allowed=false`.execute(owner);
  assert.equal(await h.receipt(query, patch), undefined);
  await assert.rejects(sql`update dw_grants set receipt_allowed=true`.execute(owner), /revoked receipt/);
  assert.equal(await h.receipt(query, patch), undefined);
});

test('DEL-06 D09: even a successful W cannot disclose the receipt without the independent grant', async () => {
  const h = host(a);
  assert.equal(await h.read(rw), true);
  await sql`update dw_grants set receipt_allowed=false`.execute(owner);
  assert.equal(await h.submit(w, patch), undefined);
  assert.equal(await h.submit(w, patch), undefined);
  await counts(1);
});

test('R-02 DW: missing receipt role records just the denied receipt after a successful write', async () => {
  const h = host(a);
  await issue({ id: 'DW2', read: 'RW2', operation: 'W2', configure(row) {
    const service = row.current_facts.delegate;
    service.roles = service.roles.filter(role => role !== 'receipt');
  } });
  assert.equal(await h.read({ ...rw, delegation: 'DW2', operation: 'RW2' }), true);
  assert.equal(await h.submit({ ...w, delegation: 'DW2', operation: 'W2' }, patch), undefined);
  await counts(1);
  const rows = await owner.selectFrom('delegation_refusals').select(['operation_id', 'attempt', 'stage', 'reason']).execute();
  const { attempt } = await owner.selectFrom('dw_receipts').select('attempt').executeTakeFirstOrThrow();
  assert.deepEqual(rows, [{ operation_id: 'W2', attempt, stage: 'receipt', reason: 'denied' }]);
});

test('DEL-06 D11: real receipt and outbox failures roll back all changes, preserve binding and fence the old attempt', async () => {
  const h = host(a);
  const attempt = await ready(h);
  for (const table of ['dw_receipts', 'audit_outbox']) {
    await sql`revoke insert on ${sql.table(table)} from dw_writer`.execute(owner);
    try {
      assert.equal(await h.commit(w, patch, attempt), undefined);
      await counts(0);
    } finally {
      await sql`grant insert on ${sql.table(table)} to dw_writer`.execute(owner);
    }
  }
  const other = host(b);
  assert.equal(await other.reserve(w, { draftText: '案2' }, attempt), undefined);
  const next = await other.reserve(w, patch, attempt);
  assert.ok(next && next !== attempt);
  assert.equal(await h.commit(w, patch, attempt), undefined);
  assert.equal(await other.commit(w, patch, next), true);
  await counts(1);
});

test('DEL-06: required input inspection blocks sensitive drafts before mutation', async () => {
  const h = host(a);
  const sensitive = { draftText: 'private@example.test' };
  assert.equal(await h.read(rw), true);
  const attempt = await h.reserve(w, sensitive);
  assert.ok(attempt);
  assert.equal(await h.commit(w, sensitive, attempt), undefined);
  await counts(0);
});

// Force both serial orders and observe the second backend actually waiting for a
// PostgreSQL lock. No sleep is used to guess which transaction has won.
test('DEL-06 D07: cancellation owns the grant first; blocked W rechecks and writes nothing', async () => {
  const attempt = await ready();
  const pid = await backendPid(b);
  let blocked;
  await owner.transaction().execute(async tx => {
    await sql`update dw_grants set active=false`.execute(tx);
    blocked = host(b).commit(w, patch, attempt);
    assert.equal(await waitsOnLock(tx, pid), true);
  });
  assert.equal(await blocked, undefined);
  await assert.rejects(sql`update dw_grants set active=true`.execute(owner), /revoked issuance/);
  await assert.rejects(sql`update dw_grants set write_step='{}'`.execute(owner), /immutable issuance/);
  assert.equal(await host(b).reserve(w, patch, attempt), undefined);
  await counts(0);
});

test('DEL-06 D07: W owns the grant first; cancellation retains the committed record but closes replay and receipt', async () => {
  const attempt = await ready();
  const entered = gate(), resume = gate();
  const client = writerDb(async text => {
    if (/insert into "audit_outbox"/i.test(text)) { entered.open(); await resume.p; }
  });
  const cancel = connect({ database });
  try {
    const pid = await backendPid(cancel);
    const committing = host(client).commit(w, patch, attempt);
    await Promise.race([entered.p, committing.then(() => assert.fail('did not reach outbox'))]);
    const cancelling = sql`update dw_grants set active=false`.execute(cancel);
    try {
      assert.equal(await waitsOnLock(owner, pid), true);
      await counts(0); // neither the partial update nor its records are visible
    } finally {
      resume.open();
    }
    assert.equal(await committing, true);
    await cancelling;
    assert.equal(await host(b).commit(w, patch, attempt), undefined);
    assert.equal(await host(b).receipt(query, patch), undefined);
    await counts(1);
  } finally {
    resume.open();
    await client.destroy();
    await cancel.destroy();
  }
});

test('DEL-06 D05: expiry after the outbox insert rolls back every effect', async () => {
  // Set the synthetic validity interval before acceptance. At the last insert
  // wait until the database clock itself crosses the end (not transaction now()).
  await issue({ id: 'short', configure(row) {
    const d = row.read_input.issued;
    d.expiresAt = d.notBefore + 3000;
  } });
  const short = { ...w, delegation: 'short' };
  assert.equal(await host(a).read({ ...rw, delegation: 'short' }), true);
  const attempt = await host(a).reserve(short, patch);
  assert.ok(attempt);
  let crossed = false;
  const client = writerDb(async text => {
    if (!/insert into "audit_outbox"/i.test(text)) return;
    await sql`select pg_sleep(greatest(0,(read_input->'issued'->>'expiresAt')::bigint/1000.0
      - extract(epoch from clock_timestamp())) + 0.01) from dw_grants where delegation='short'`.execute(owner);
    crossed = true;
  });
  try {
    assert.equal(await host(client).commit(short, patch, attempt), undefined);
    assert.equal(crossed, true);
    await counts(0);
  } finally { await client.destroy(); }
});

// Make one scheduled claim due without sleeping. No mutation of the event itself.
const due = () => sql`update audit_outbox set next_attempt_at=clock_timestamp()
  where delivered_at is null and dead_at is null`.execute(delivery);

test('DEL-06 D11: lost audit acknowledgement, unknown reconciliation, then confirmed delivery with no second send', async () => {
  const attempt = await ready();
  assert.equal(await host(a).commit(w, patch, attempt), true);
  await sql`update dw_grants set active=false`.execute(owner); // the audit obligation survives
  const accepted = new Set();
  let sends = 0, reachable = true;
  const receiver = {
    lookup(id) { return !reachable ? 'unknown' : accepted.has(id) ? 'received' : 'absent'; },
    deliver(event) {
      sends++;
      accepted.add(event.eventId);
      throw new Error('reply lost');
    },
  };
  const first = await deliverAudit(delivery, receiver, () => true);
  assert.equal(first.result, 'retry');
  reachable = false;
  await due();
  assert.equal((await deliverAudit(delivery, receiver, () => true)).result, 'retry');
  assert.equal(sends, 1);
  reachable = true;
  await due();
  const last = await deliverAudit(delivery, receiver, () => true);
  assert.equal(last.result, 'delivered');
  assert.equal(last.eventId, first.eventId);
  assert.deepEqual([...accepted], [first.eventId]);
  assert.equal(sends, 1);
  assert.equal(await deliverAudit(delivery, receiver, () => true), undefined);
  await counts(1);
});

test('DEL-06 D11: only confirmed absence and current host permission allow audit resubmission', async () => {
  const attempt = await ready();
  assert.equal(await host(a).commit(w, patch, attempt), true);
  const sent = [];
  const receiver = {
    lookup() { return 'absent'; },
    deliver(event) {
      sent.push(event.eventId);
      if (sent.length === 1) return { status: 'retry', reason: 'unavailable' };
      return { status: 'delivered' };
    },
  };
  const first = await deliverAudit(delivery, receiver, () => true);
  assert.equal(first.result, 'retry');
  await due();
  assert.equal((await deliverAudit(delivery, receiver, () => false)).result, 'retry');
  assert.deepEqual(sent, [first.eventId]);
  await due();
  assert.equal((await deliverAudit(delivery, receiver, () => true)).result, 'delivered');
  assert.deepEqual(sent, [first.eventId, first.eventId]);
  await counts(1);
});

const inventory = { reserved: 0, received: 0, unresolved: 0, committed: 0, pending: 0, delivered: 0, dead: 0 };

test('DEL-08: stop fences reserved W and later issuance, retained RW is never repeated', async () => {
  const attempt = await ready();
  const stopped = { ...inventory, received: 1, reserved: 1 };
  assert.deepEqual(await withdrawDrafts(owner, 'T'), stopped);
  assert.equal(await host(b).commit(w, patch, attempt), undefined);
  assert.equal(await host(b).reserve(w, patch, attempt), undefined);
  assert.equal(await host(b).read(rw), undefined);
  assert.equal(await host(b).receipt(query, patch), undefined);
  await assert.rejects(issue({ id: 'another' }), /delegation stopped/);
  assert.deepEqual(await withdrawDrafts(owner, 'T'), stopped);
  assert.equal(received.length, 1);
  await counts(0);
});

test('DEL-08: missing RW acknowledgement requires reconciliation, never a replacement read or draft', async () => {
  assert.equal(await host(a, { receive: () => false }).read(rw), undefined);
  assert.deepEqual(await withdrawDrafts(owner, 'T'), { ...inventory, unresolved: 1 });
  assert.equal(await host(b).read(rw), undefined);
  assert.equal(await host(b).submit(w, patch), undefined);
  await counts(0);
});

test('DEL-08: after stop reconcile committed W, hold uncertain audit, confirm by ID without replay', async () => {
  const attempt = await ready();
  assert.equal(await host(a).commit(w, patch, attempt), true);
  const pending = { ...inventory, received: 1, committed: 1, pending: 1 };
  assert.deepEqual(await withdrawDrafts(owner, 'T'), pending);
  assert.equal(await host(b).commit(w, patch, attempt), undefined);
  assert.equal(await host(b).receipt(query, patch), undefined);
  const sent = [];
  const receiver = {
    lookup: () => 'absent',
    deliver(event) { sent.push(event.eventId); throw new Error('ack lost'); },
  };
  const first = await deliverAudit(delivery, receiver, () => true);
  assert.equal(first.result, 'retry');
  receiver.lookup = () => 'unknown';
  await due();
  assert.equal((await deliverAudit(delivery, receiver, () => true)).result, 'retry');
  assert.deepEqual(await withdrawDrafts(owner, 'T'), pending);
  receiver.lookup = id => id === sent[0] ? 'received' : 'unknown';
  await due();
  assert.equal((await deliverAudit(delivery, receiver, () => false)).result, 'delivered');
  assert.deepEqual(sent, [first.eventId]);
  assert.deepEqual(await withdrawDrafts(owner, 'T'), { ...pending, pending: 0, delivered: 1 });
  await counts(1);
});

test('DEL-08: stale issuer snapshot cannot create a new DW after the stop', async () => {
  await assert.rejects(owner.transaction().setIsolationLevel('repeatable read').execute(async tx => {
    const old = await tx.selectFrom('dw_grants').selectAll().executeTakeFirstOrThrow();
    assert.equal(old.active, true);
    assert.deepEqual(await withdrawDrafts(owner, 'T'), inventory);
    await tx.insertInto('dw_grants').values({ ...old, delegation: 'late' }).execute();
  }), e => e.code === '40001');
  assert.equal(await host(a).read(rw), undefined);
  await counts(0);
});

for (const field of ['generation', 'roles', 'accessEpoch', 'delegable']) {
  test('R-01 DW: restoring ' + field + ' never revives the original attempt, a new issuance works', async () => {
    const attempt = await ready();
    const grant = await owner.selectFrom('dw_grants').selectAll().executeTakeFirstOrThrow();
    const facts = structuredClone(grant.current_facts);
    if (field === 'generation') facts.generation = 'g6';
    if (field === 'roles') facts.delegate.roles = ['title'];
    if (field === 'accessEpoch') facts.requester.accessEpoch = 't2:h4';
    const edit = field === 'delegable' ? { delegable: [] } : { current_facts: facts };
    await owner.updateTable('dw_grants').set(edit).execute();
    assert.equal(await host(b).commit(w, patch, attempt), undefined);
    await owner.updateTable('dw_grants').set({ current_facts: grant.current_facts, delegable: grant.delegable }).execute();
    assert.equal(await host(b).commit(w, patch, attempt), undefined);
    assert.equal(await host(b).reserve(w, patch, attempt), undefined);
    await counts(0);
    await issue({ id: 'DWnew', read: 'RWnew', operation: 'Wnew', configure(row) {
      row.read_input.issued.generation = row.read_input.execution.generation = row.current_facts.generation = 'g7';
    } });
    const fresh = host(b);
    assert.equal(await fresh.read({ ...rw, delegation: 'DWnew', operation: 'RWnew' }), true);
    assert.deepEqual(await fresh.submit({ ...w, delegation: 'DWnew', operation: 'Wnew' }, patch),
      { status: 'committed', version: '8' });
    await counts(1);
  });
}

test('R-02 DW: a rejected W has one independent protected record with the matched attempt', async () => {
  const attempt = await ready();
  await sql`update dw_grants set active=false`.execute(owner);
  assert.equal(await host(a).commit(w, patch, attempt), undefined);
  await counts(0);
  const rows = await owner.selectFrom('delegation_refusals').selectAll().execute();
  assert.equal(rows.length, 1);
  const { id, recorded_at, ...entry } = rows[0];
  assert.ok(id && recorded_at);
  assert.deepEqual(entry, { tenant_id: 'T', human_id: 'H', service_id: 'S', delegation: 'DW',
    revision: '1', operation_id: 'W', attempt, stage: 'commit', reason: 'denied' });
  await assert.rejects(sql`select * from delegation_refusals`.execute(a), /permission denied/);
  await assert.rejects(sql`delete from delegation_refusals`.execute(a), /permission denied/);
});

test('R-02 DW: journal survives rollback, masks an unmatched route, and reports sink failure only to the operator', async () => {
  const attempt = await ready();
  const h = host(a);
  await sql`revoke insert on audit_outbox from dw_writer`.execute(owner);
  try {
    assert.equal(await h.commit(w, patch, attempt), undefined);
    await counts(0);
  } finally {
    await sql`grant insert on audit_outbox to dw_writer`.execute(owner);
  }
  const records = () => owner.selectFrom('delegation_refusals').selectAll().execute();
  const [error] = await records();
  assert.equal(error.reason, 'error');
  assert.equal(error.attempt, attempt);
  assert.equal(await h.submit({ ...w, service: 'unverified-service' }, patch), undefined);
  const rows = await records();
  assert.equal(rows.length, 2);
  assert.equal(rows.find(r => r.reason === 'unverified').service_id, null);
  assert.doesNotMatch(JSON.stringify(rows), /unverified-service|案1|example.test|memo-A|audit_outbox/);
  const prior = refusalFailures(a);
  await sql`revoke insert on delegation_refusals from dw_writer`.execute(owner);
  try {
    assert.equal(await h.commit(w, patch, 'unmatched'), undefined);
    assert.equal(refusalFailures(a), prior + 1);
    await counts(0);
  } finally {
    await sql`grant insert on delegation_refusals to dw_writer`.execute(owner);
  }
  assert.equal(await h.commit(w, patch, attempt), true);
  assert.deepEqual(await h.submit(w, patch), { status: 'committed', version: '8' });
  assert.equal((await records()).length, 2);
  await counts(1);
});

for (const [field, value] of Object.entries({
  humanBlocked: true, serviceBlocked: true, owner: 'other', worker: 'other',
})) {
  test('R-04 DW: restoring ' + field + ' never revives W and a new issuance can commit', async () => {
    const attempt = await ready();
    const h = host(b);
    const original = fixture().current.resource.attributes;
    const changeA = patch => owner.updateTable('dw_cases').set(patch).returning('version').executeTakeFirstOrThrow();
    const changed = await changeA({ attributes: { ...original, [field]: value } });
    assert.equal(await h.commit(w, patch, attempt), undefined);
    const restored = await changeA({ attributes: original });
    assert.equal(await h.commit(w, patch, attempt), undefined);
    assert.deepEqual([changed.version, restored.version], [8, 9]);
    await assert.rejects(changeA({ version: 7 }), /version rollback/);
    await counts(0, 9);
    await issue({ id: 'DWfresh', read: 'RWfresh', operation: 'Wfresh', configure(row) {
      row.expected_version = restored.version;
      row.read_input.issued.resource.version = String(restored.version);
      row.read_input.issued.generation = row.read_input.execution.generation = row.current_facts.generation = 'g7';
    } });
    assert.equal(await h.read({ ...rw, delegation: 'DWfresh', operation: 'RWfresh' }), true);
    assert.deepEqual(await h.submit({ ...w, delegation: 'DWfresh', operation: 'Wfresh' }, patch),
      { status: 'committed', version: '10' });
    await counts(1, 9);
  });
}

for (const [kind, stage, reason] of [
  ['missing RW', 'reserve', 'denied'], ['duplicate W', 'reserve', 'denied'],
  ['receipt replay', 'receipt', 'denied'], ['failed outbox', 'commit', 'error'],
]) {
  test('R-07 DW: one classified record for ' + kind, async () => {
    const h = host(a);
    if (kind === 'duplicate W') await ready(h);
    if (stage === 'reserve') {
      assert.equal(await h.reserve(w, patch), undefined);
    } else {
      assert.equal(await h.read(rw), true);
      if (kind === 'receipt replay') {
        assert.ok(await h.submit(w, patch));
        await sql`update dw_grants set receipt_allowed=false`.execute(owner);
      } else {
        await sql`revoke insert on audit_outbox from dw_writer`.execute(owner);
      }
      try {
        assert.equal(await h.submit(w, patch), undefined);
      } finally {
        if (kind === 'failed outbox') await sql`grant insert on audit_outbox to dw_writer`.execute(owner);
      }
    }
    await counts(kind === 'receipt replay' ? 1 : 0);
    const rows = await owner.selectFrom('delegation_refusals').select(['stage', 'reason', 'operation_id']).execute();
    assert.deepEqual(rows, [{ stage, reason, operation_id: 'W' }]);
  });
}

test('R-07 DW: submit reconciles a lost COMMIT reply without a spurious refusal or a second write', async () => {
  assert.equal(await host(a).read(rw), true);
  let written = false, lost = false;
  const client = writerDb((text, _values, result) => {
    if (text.includes('insert into dw_receipts')) written = true;
    if (written && !lost && result?.command === 'COMMIT') {
      lost = true;
      throw new Error('simulated reply loss');
    }
  });
  try {
    assert.deepEqual(await host(client).submit(w, patch), { status: 'committed', version: '8' });
    assert.ok(lost);
    await counts(1);
    assert.deepEqual(await owner.selectFrom('delegation_refusals').select('id').execute(), []);
  } finally {
    await client.destroy();
  }
});

for (const loss of ['revoked', 'expired', 'humanBlocked', 'serviceBlocked']) {
  test('R-07/R-10 DW: classify replay of a committed operation after ' + loss, async () => {
    const h = host(a);
    const delegation = 'DWreplay';
    const route = { ...w, delegation };
    await issue({ id: delegation, configure(row) {
      if (loss === 'expired') {
        const d = row.read_input.issued;
        d.expiresAt = d.notBefore + 3000;
      }
    } });
    assert.equal(await h.read({ ...rw, delegation }), true);
    assert.deepEqual(await h.submit(route, patch), { status: 'committed', version: '8' });
    if (loss === 'expired') {
      await sql`select pg_sleep(greatest(0,(read_input->'issued'->>'expiresAt')::bigint/1000.0
        - extract(epoch from clock_timestamp())) + 0.01) from dw_grants where delegation=${delegation}`.execute(owner);
    } else if (loss === 'revoked') {
      await owner.updateTable('dw_grants').set({ active: false }).where('delegation', '=', delegation).execute();
    } else {
      const attributes = fixture().current.resource.attributes;
      await owner.updateTable('dw_cases').set({ attributes: { ...attributes, [loss]: true } }).execute();
    }
    const statements = [];
    const retry = writerDb(text => statements.push(text));
    try {
      assert.equal(await host(retry).submit(route, patch), undefined);
    } finally {
      await retry.destroy();
    }
    assert.ok(statements.some(text => text.includes('dw_slots')));
    assert.ok(statements.every(text => !text.includes('dw_receipts')));
    await counts(1, loss.endsWith('Blocked') ? 8 : 7);
    const rows = await owner.selectFrom('delegation_refusals').select(['stage', 'reason', 'operation_id']).execute();
    assert.deepEqual(rows, [{ stage: 'receipt', reason: 'denied', operation_id: 'W' }]);
  });
}

test('R-07 DW: an uncommitted or mismatched request cannot claim a receipt-stage denial', async () => {
  const h = host(a);
  const attempt = await ready(h);
  assert.equal(await h.submit(w, patch), undefined);
  assert.equal(await h.commit(w, patch, attempt), true);
  await sql`update dw_grants set active=false`.execute(owner);
  assert.equal(await h.submit(w, { draftText: '案2' }), undefined);
  assert.equal(await h.submit({ ...w, service: 'other' }, patch), undefined);
  const rows = await owner.selectFrom('delegation_refusals').select(['stage', 'reason', 'operation_id']).execute();
  assert.equal(rows.length, 3);
  assert.equal(rows.filter(r => r.stage === 'reserve' && r.reason === 'denied' && r.operation_id === 'W').length, 2);
  assert.equal(rows.filter(r => r.reason === 'unverified' && r.operation_id === null).length, 1);
  await counts(1);
});

test('R-07 DW: cancelling a pending W still refuses reservation, not receipt disclosure', async () => {
  await ready();
  await sql`update dw_grants set active=false`.execute(owner);
  assert.equal(await host(b).submit(w, patch), undefined);
  await counts(0);
  assert.deepEqual(await owner.selectFrom('delegation_refusals').select(['stage', 'reason']).execute(),
    [{ stage: 'reserve', reason: 'denied' }]);
});
