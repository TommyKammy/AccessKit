// I3-01c: the outbox delivery across workers on a real PostgreSQL (05 §3; ADR-041, ADR-043; INV-15).
// Not part of `pnpm test`: run with `pnpm run test:postgres`.
// I3-04c (ADR-057): the same tests on the product API (@accesskit-js/audit-kysely), which replaced the
// test-side reference pg-outbox.mjs; then its start-up check, its write and its privileges.
//
// The outbox claims with one UPDATE over a FOR UPDATE SKIP LOCKED subquery and a lease on the
// database clock:
//   - workers claiming at once claim each due event once;
//   - an event another worker is claiming is skipped, not waited for;
//   - a lease keeps an event from every other claim until it runs out; then it is claimed again and
//     the old claim can no longer retry, dead-letter or release it (`claim_lost`); a delivered or
//     dead-lettered event is final;
//   - before a send the stored event is validated against its row (else dead letter);
//   - the sink is called as the port says (deliver(event, { signal })), the real Retraced sink
//     included; an answer outside the port's shapes is a retryable sink error, a cancel a release.
// The delivery worker's role reads events and moves only their delivery state.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { SCHEMA, auditEventOf, grantsTo, workerGrantsTo } from './pg-host.mjs';
import { createRetracedSink } from '../../../test/support/retraced.ts';
import { checkOutboxTable, claimNext, deliverOnce, enqueueAuditEvent, markDead, markDelivered, markRetry, release } from '@accesskit-js/audit-kysely';
import { connect, createDatabase, createRole } from './pg-support.mjs';

const DATABASE = 'i301c_outbox';
const APP = 'ak_outbox_app';
const WORKER = 'ak_outbox_worker';
const T = { timeout: 30000 };

let owner;
let workerPassword;
let appPassword;
const opened = [];
const worker = (max = 1) => {
  const db = connect({ database: DATABASE, user: WORKER, password: workerPassword, max });
  opened.push(db);
  return db;
};

before(async () => {
  owner = await createDatabase(DATABASE);
  appPassword = await createRole(owner, APP, 'nosuperuser nobypassrls');
  workerPassword = await createRole(owner, WORKER, 'nosuperuser nobypassrls');
  for (const s of [...SCHEMA, ...grantsTo(APP), ...workerGrantsTo(WORKER)]) await sql.raw(s).execute(owner);
  await sql`insert into tenants (tenant_id) values ('org-a'), ('org-b')`.execute(owner);
});
after(async () => {
  for (const db of opened) await db.destroy();
  await owner?.destroy();
});

const DIGEST = `sha256:${'0'.repeat(64)}`;
/** A valid audit event (synthetic) of `tenantId`. */
const eventOf = (eventId, tenantId = 'org-a') => auditEventOf({
  eventId, occurredAt: new Date().toISOString(), decisionId: `decision-${eventId}`,
  evidence: { tenantId, resourceType: 'Ticket', resourceId: 't-1', principalId: 'agent-1', principalKind: 'human', action: 'update', policyRef: { id: 'policy-a', revision: 1, digest: DIGEST }, outcome: 'allow' },
  operationId: `op-${eventId}`, purpose: 'ticket.update', resourceVersion: '2', changedFields: ['status'],
});
/** Inserts events in order (each created after the previous one); `scope` overrides the event's own tenant. */
async function insert(ids, { tenantId = 'org-a', scope = tenantId } = {}) {
  for (const id of ids) await sql`insert into audit_outbox (event_id, tenant_id, event) values (${id}, ${tenantId}, ${JSON.stringify(eventOf(id, scope))})`.execute(owner);
}
/** Ends every open event of earlier tests (dead letter, as the owner), so each test sees only its own. */
const reset = () => sql`update audit_outbox set dead_at = clock_timestamp(), lease_until = null where delivered_at is null and dead_at is null`.execute(owner);
const state = async (id) => (await sql`select attempts, delivered_at is not null as delivered, dead_at is not null as dead, last_error, delivered_ref,
  lease_until > clock_timestamp() as leased, next_attempt_at > clock_timestamp() as waiting from audit_outbox where event_id = ${id}`.execute(owner)).rows[0];
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const app = () => {
  const db = connect({ database: DATABASE, user: APP, password: appPassword });
  opened.push(db);
  return db;
};
/** The SQLSTATE of a failed statement ('ok' if it succeeded). */
const code = async (q) => { try { await q; return 'ok'; } catch (e) { return e.code ?? e.message; } };

test('workers claiming at once claim every due event exactly once', T, async () => {
  await reset();
  const ids = Array.from({ length: 40 }, (_, i) => `many-${String(i).padStart(2, '0')}`);
  await insert(ids);
  const workers = Array.from({ length: 8 }, () => worker());
  const claimed = await Promise.all(workers.map(async (w) => {
    const mine = [];
    for (let row = await claimNext(w, { leaseMs: 60000 }); row !== undefined; row = await claimNext(w, { leaseMs: 60000 })) mine.push(row);
    return mine;
  }));
  const all = claimed.flat();
  assert.deepEqual(all.map((r) => r.eventId).sort(), ids);
  assert.ok(all.every((r) => r.attempts === 1));
  assert.ok(claimed.filter((m) => m.length > 0).length > 1, 'more than one worker claimed');
  const rows = (await sql`select attempts from audit_outbox where event_id like 'many-%'`.execute(owner)).rows;
  assert.ok(rows.every((r) => r.attempts === 1));
});

test('an event another transaction holds is skipped, not waited for; the claim takes the next one', T, async () => {
  await reset();
  await insert(['skip-1', 'skip-2']);
  const w = worker();
  const holder = await owner.startTransaction().execute();
  try {
    await sql`select 1 from audit_outbox where event_id = 'skip-1' for update`.execute(holder);
    const r = await Promise.race([claimNext(w, { leaseMs: 60000 }), sleep(5000).then(() => 'waited')]);
    assert.equal(r?.eventId, 'skip-2');
  } finally {
    await holder.rollback().execute();
  }
  assert.equal((await claimNext(w, { leaseMs: 60000 }))?.eventId, 'skip-1');
});

test('a lease keeps the event from other claims until it runs out; then the old claim is lost and only a delivery is recorded', T, async () => {
  await reset();
  await insert(['lease-1']);
  const a = worker();
  const b = worker();
  const first = await claimNext(a, { leaseMs: 500 });
  assert.equal(first.eventId, 'lease-1');
  assert.equal((await state('lease-1')).leased, true, 'the lease is on the database clock, in the future');
  assert.equal(await claimNext(b, { leaseMs: 500 }), undefined, 'leased: not due');
  await sleep(700);
  const second = await claimNext(b, { leaseMs: 60000 });
  assert.equal(second.eventId, 'lease-1');
  assert.equal(second.attempts, 2);
  // The first worker's claim is lost: it cannot schedule, dead-letter or give back the event.
  assert.equal(await markRetry(a, { eventId: 'lease-1', attempts: 1, delayMs: 1000, error: 'timeout' }), false);
  assert.equal(await markDead(a, { eventId: 'lease-1', attempts: 1, error: 'client_error' }), false);
  assert.equal(await release(a, { eventId: 'lease-1', attempts: 1 }), false);
  assert.equal((await state('lease-1')).leased, true, 'still the second claim\'s lease');
  // A delivery is recorded by any claim (the event was sent); the event is then final.
  assert.equal(await markDelivered(a, { eventId: 'lease-1', ref: 'receipt-1' }), true);
  assert.equal(await markDelivered(b, { eventId: 'lease-1', ref: 'receipt-2' }), false);
  assert.equal(await markRetry(b, { eventId: 'lease-1', attempts: 2, delayMs: 1000, error: 'timeout' }), false);
  assert.deepEqual(await state('lease-1'), { attempts: 2, delivered: true, dead: false, last_error: null, delivered_ref: 'receipt-1', leased: null, waiting: null });
  assert.equal(await claimNext(b, { leaseMs: 500 }), undefined);
});

test('the release of a cancelled claim makes the event due again at once', T, async () => {
  await reset();
  await insert(['release-1']);
  const w = worker();
  const c = await claimNext(w, { leaseMs: 60000 });
  assert.equal(await release(w, { eventId: 'release-1', attempts: c.attempts }), true);
  assert.equal((await claimNext(w, { leaseMs: 60000 }))?.attempts, 2);
});

test('deliverOnce: the validated event to the sink; a retry waits for its time; the last attempt dead-letters; a stored event that is not its row\'s is never sent', T, async () => {
  await reset();
  const w = worker();
  const sent = [];
  const sink = (answer) => ({ deliver: (event) => { sent.push(event.eventId); return answer; } });
  await insert(['deliver-1']);
  assert.deepEqual(await deliverOnce(w, { sink: sink({ status: 'delivered', receipt: { id: 'r-1', hash: 'h-1' } }), leaseMs: 60000, maxAttempts: 2 }), { eventId: 'deliver-1', attempt: 1, result: 'delivered' });
  assert.equal((await state('deliver-1')).delivered_ref, 'r-1');

  await insert(['retry-1']);
  const retry = sink({ status: 'retry', reason: 'unavailable' });
  assert.equal((await deliverOnce(w, { sink: retry, leaseMs: 60000, maxAttempts: 2, delayMs: 400 })).result, 'retry');
  assert.equal((await state('retry-1')).waiting, true);
  assert.equal(await deliverOnce(w, { sink: retry, leaseMs: 60000, maxAttempts: 2 }), undefined, 'not due before its next attempt');
  await sleep(600);
  assert.deepEqual(await deliverOnce(w, { sink: retry, leaseMs: 60000, maxAttempts: 2 }), { eventId: 'retry-1', attempt: 2, result: 'dead_letter', reason: 'unavailable' });
  assert.equal((await state('retry-1')).last_error, 'unavailable');

  await insert(['thrown-1']);
  assert.equal((await deliverOnce(w, { sink: { deliver: () => { throw new Error('down'); } }, leaseMs: 60000, maxAttempts: 1 })).result, 'dead_letter');
  assert.equal((await state('thrown-1')).last_error, 'sink_error');

  // The row is org-a's, the stored event names org-b: dead letter, not sent.
  await insert(['scope-1'], { tenantId: 'org-a', scope: 'org-b' });
  assert.deepEqual(await deliverOnce(w, { sink: sink({ status: 'delivered' }), leaseMs: 60000, maxAttempts: 2 }), { eventId: 'scope-1', attempt: 1, result: 'dead_letter', reason: 'stored_invalid' });
  assert.equal((await state('scope-1')).last_error, 'stored_invalid');
  assert.deepEqual(sent, ['deliver-1', 'retry-1', 'retry-1']);
});

test('deliverOnce through the real Retraced sink: deliver(event, { signal }), the receipt recorded; a 413 dead-letters; a 503 with Retry-After waits at least that long', T, async () => {
  await reset();
  const w = worker();
  const calls = [];
  const answers = [];
  const sink = createRetracedSink({
    baseUrl: 'https://audit.example.test', projectId: 'project-1', token: 'synthetic-token',
    fetch: async (url, init) => { calls.push({ url, signal: init.signal instanceof AbortSignal, eventId: JSON.parse(init.body).fields.eventId }); return answers.shift(); },
  });
  await insert(['retraced-1']);
  answers.push(new Response(JSON.stringify({ id: 'rcpt-1', hash: 'hash-1' }), { status: 201 }));
  assert.deepEqual(await deliverOnce(w, { sink, leaseMs: 60000, maxAttempts: 3 }), { eventId: 'retraced-1', attempt: 1, result: 'delivered' });
  assert.equal((await state('retraced-1')).delivered_ref, 'rcpt-1');
  assert.deepEqual(calls[0], { url: 'https://audit.example.test/publisher/v1/project/project-1/event', signal: true, eventId: 'retraced-1' });

  await insert(['retraced-2']);
  answers.push(new Response(null, { status: 413 }));
  assert.deepEqual(await deliverOnce(w, { sink, leaseMs: 60000, maxAttempts: 3 }), { eventId: 'retraced-2', attempt: 1, result: 'dead_letter', reason: 'too_large' });

  await insert(['retraced-3']);
  answers.push(new Response(null, { status: 503, headers: { 'retry-after': '120' } }));
  assert.deepEqual(await deliverOnce(w, { sink, leaseMs: 60000, maxAttempts: 3, delayMs: 100 }), { eventId: 'retraced-3', attempt: 1, result: 'retry', reason: 'unavailable' });
  const waits = (await sql`select next_attempt_at - clock_timestamp() > interval '100 seconds' as long from audit_outbox where event_id = 'retraced-3'`.execute(owner)).rows[0];
  assert.equal(waits.long, true, 'the Retry-After, not the shorter delay');
  assert.equal(calls.length, 3);
});

test('deliverOnce: an answer outside the port\'s shapes is a retryable sink error, not a dead letter; a sink that ignores the signal times out; a cancel releases the claim', T, async () => {
  await reset();
  const w = worker();
  for (const [i, answer] of [undefined, null, {}, { status: 'delivered!' }, { status: 'retry', reason: 'made_up' }, { status: 'rejected', reason: 'made_up' }].entries()) {
    const id = `odd-${i}`;
    await insert([id]);
    assert.deepEqual(await deliverOnce(w, { sink: { deliver: () => answer }, leaseMs: 60000, maxAttempts: 2, delayMs: 60000 }), { eventId: id, attempt: 1, result: 'retry', reason: 'sink_error' }, String(i));
    assert.equal((await state(id)).dead, false);
  }
  await reset();

  await insert(['hang-1']);
  const hang = { deliver: () => new Promise(() => {}) };
  assert.deepEqual(await deliverOnce(w, { sink: hang, leaseMs: 60000, maxAttempts: 2, deliveryTimeoutMs: 200 }), { eventId: 'hang-1', attempt: 1, result: 'retry', reason: 'timeout' });
  await reset();

  await insert(['cancel-1']);
  const stop = new AbortController();
  const cancelled = deliverOnce(w, { sink: { deliver: (_e, { signal }) => new Promise((res) => signal.addEventListener('abort', () => res({ status: 'retry', reason: 'aborted' }))) }, leaseMs: 60000, maxAttempts: 2, signal: stop.signal });
  await sleep(100);
  stop.abort();
  assert.deepEqual(await cancelled, { eventId: 'cancel-1', attempt: 1, result: 'released', reason: 'aborted' });
  assert.deepEqual(await state('cancel-1'), { attempts: 1, delivered: false, dead: false, last_error: null, delivered_ref: null, leased: null, waiting: null });
});

test('the outbox rules: the worker moves only the delivery state; an event never changes; a final event stays final; attempts only grow; nothing is deleted', T, async () => {
  await reset();
  await insert(['rules-1']);
  const w = worker();
  assert.equal(await code(sql`insert into audit_outbox (event_id, tenant_id, event) values ('w-1', 'org-a', '{}')`.execute(w)), '42501');
  assert.equal(await code(sql`update audit_outbox set event = '{}' where event_id = 'rules-1'`.execute(w)), '42501');
  assert.equal(await code(sql`update audit_outbox set tenant_id = 'org-b' where event_id = 'rules-1'`.execute(w)), '42501');
  assert.equal(await code(sql`delete from audit_outbox where event_id = 'rules-1'`.execute(w)), '42501');
  assert.equal(await code(sql`update audit_outbox set attempts = 5 where event_id = 'rules-1'`.execute(w)), 'ok');
  assert.equal(await code(sql`update audit_outbox set attempts = 4 where event_id = 'rules-1'`.execute(w)), 'P0001');
  // Even the owner.
  assert.equal(await code(sql`update audit_outbox set event = '{}' where event_id = 'rules-1'`.execute(owner)), 'P0001');
  assert.equal(await code(sql`delete from audit_outbox where event_id = 'rules-1'`.execute(owner)), 'P0001');
  assert.equal(await markDelivered(w, { eventId: 'rules-1' }), true);
  assert.equal(await code(sql`update audit_outbox set delivered_at = null where event_id = 'rules-1'`.execute(owner)), 'P0001');
  assert.equal(await code(sql`update audit_outbox set dead_at = clock_timestamp() where event_id = 'rules-1'`.execute(owner)), 'P0001');
});

test('I3-04c: the start-up check passes on the writing and the delivery connections, and names what is wrong otherwise', T, async () => {
  assert.deepEqual(await checkOutboxTable(worker()), { status: 'ok' });
  assert.deepEqual(await checkOutboxTable(app()), { status: 'ok' });
  // The owner can bypass every rule: it never writes or delivers.
  assert.deepEqual(await checkOutboxTable(owner), { status: 'mismatch', problems: ['role_superuser', 'role_owner', 'privilege:delete', 'privilege:truncate', 'privilege:update_event'] });
  assert.deepEqual(await checkOutboxTable(worker(), { table: 'no_such_outbox' }), {
    status: 'mismatch', problems: ['event_id', 'tenant_id', 'created_at', 'event', 'attempts', 'delivered_at', 'delivered_ref', 'next_attempt_at', 'lease_until', 'last_error', 'dead_at']
      .map((c) => `column_missing:${c}`).concat(['table_missing']),
  });
  assert.deepEqual(await checkOutboxTable(worker(), { table: 'Audit_Outbox' }), { status: 'mismatch', problems: ['table_name'] });
  await sql`alter table audit_outbox disable trigger audit_outbox_guard`.execute(owner);
  try {
    assert.deepEqual(await checkOutboxTable(worker()), { status: 'mismatch', problems: ['trigger_disabled:audit_outbox_guard'] });
  } finally {
    await sql`alter table audit_outbox enable trigger audit_outbox_guard`.execute(owner);
  }
  await sql`drop trigger audit_outbox_no_truncate on audit_outbox`.execute(owner);
  try {
    assert.deepEqual(await checkOutboxTable(worker()), { status: 'mismatch', problems: ['trigger_missing:audit_outbox_no_truncate'] });
  } finally {
    await sql`create trigger audit_outbox_no_truncate before truncate on audit_outbox for each statement execute function audit_outbox_guard()`.execute(owner);
  }
  await sql`grant delete on audit_outbox to ${sql.id(WORKER)}`.execute(owner);
  await sql`grant update (event) on audit_outbox to ${sql.id(APP)}`.execute(owner);
  try {
    assert.deepEqual(await checkOutboxTable(worker()), { status: 'mismatch', problems: ['privilege:delete'] });
    assert.deepEqual(await checkOutboxTable(app()), { status: 'mismatch', problems: ['privilege:update_event'] });
  } finally {
    await sql`revoke delete on audit_outbox from ${sql.id(WORKER)}`.execute(owner);
    await sql`revoke update (event) on audit_outbox from ${sql.id(APP)}`.execute(owner);
  }
  assert.deepEqual(await checkOutboxTable(worker()), { status: 'ok' });
});

test('I3-04c: the write: the validated event in the host\'s transaction, rolled back with it; refused before any query when it is not an event; the writer never reads events', T, async () => {
  await reset();
  const db = app();
  const event = eventOf('write-1');
  assert.equal(await db.transaction().execute((t) => enqueueAuditEvent(t, event)), 'write-1');
  const stored = (await sql`select tenant_id, event from audit_outbox where event_id = 'write-1'`.execute(owner)).rows[0];
  assert.deepEqual(stored, { tenant_id: 'org-a', event: JSON.parse(JSON.stringify(event)) });
  // Rolled back with the transaction.
  await assert.rejects(db.transaction().execute(async (t) => { await enqueueAuditEvent(t, eventOf('write-2')); throw new Error('the business change failed'); }), /business change/);
  // Not an event, or not a transaction: refused before any query (the transaction rolls back).
  const sent = { n: 0 };
  const counted = connect({ database: DATABASE, user: APP, password: appPassword, count: sent });
  opened.push(counted);
  await assert.rejects(counted.transaction().execute((t) => enqueueAuditEvent(t, { ...event, eventId: 'write-3', extra: 'x' })), (e) => e instanceof TypeError && /event\.\*/.test(e.message));
  assert.equal(sent.n, 2, 'BEGIN and ROLLBACK only');
  await assert.rejects(enqueueAuditEvent(counted, eventOf('write-4')), TypeError);
  assert.equal(sent.n, 2, 'no statement outside a transaction');
  assert.equal((await sql`select count(*)::int as n from audit_outbox where event_id in ('write-2', 'write-3', 'write-4')`.execute(owner)).rows[0].n, 0);
  // One event ID once (the primary key).
  assert.equal(await code(db.transaction().execute((t) => enqueueAuditEvent(t, event))), '23505');
  // The writer inserts, never reads, changes or removes events.
  assert.equal(await code(sql`select event from audit_outbox`.execute(db)), '42501');
  assert.equal(await code(sql`update audit_outbox set attempts = 1`.execute(db)), '42501');
  assert.equal(await code(sql`delete from audit_outbox`.execute(db)), '42501');
  assert.equal(await code(sql`truncate audit_outbox`.execute(db)), '42501');
});

test('I3-04c: the table keeps only reason codes in last_error, and even its owner cannot truncate it', T, async () => {
  await reset();
  await insert(['codes-1']);
  assert.equal(await code(sql`update audit_outbox set last_error = 'connection refused at 192.0.2.1' where event_id = 'codes-1'`.execute(owner)), '23514');
  assert.equal(await code(sql`update audit_outbox set last_error = 'unavailable' where event_id = 'codes-1'`.execute(owner)), 'ok');
  const w = worker();
  const c = await claimNext(w, { leaseMs: 60000 });
  await assert.rejects(markRetry(w, { eventId: c.eventId, attempts: c.attempts, delayMs: 1000, error: 'HTTP 503 from 192.0.2.1' }), TypeError);
  await assert.rejects(markDead(w, { eventId: c.eventId, attempts: c.attempts, error: '' }), TypeError);
  assert.equal(await code(sql`truncate audit_outbox cascade`.execute(owner)), 'P0001');
  assert.equal((await sql`select count(*)::int as n from audit_outbox where event_id = 'codes-1'`.execute(owner)).rows[0].n, 1);
  // The lease is longer than the deadline, or deliverOnce refuses before claiming.
  await assert.rejects(deliverOnce(w, { sink: { deliver: async () => ({ status: 'delivered' }) }, leaseMs: 10_000, maxAttempts: 2 }), /leaseMs/);
});

test('V2-19: a suppressed outbox insert rolls back the transaction without relying on a receipt FK', T, async () => {
  await reset();
  await sql`create function skip_audit() returns trigger language plpgsql as $$ begin
    if NEW.event_id = 'skipped' then return null; end if;
    return NEW;
  end $$`.execute(owner);
  await sql`create trigger skip_audit before insert on audit_outbox for each row execute function skip_audit()`.execute(owner);
  try {
    await assert.rejects(app().transaction().execute(async tx => {
      await enqueueAuditEvent(tx, eventOf('first'));
      await enqueueAuditEvent(tx, eventOf('skipped'));
    }), { message: 'enqueueAuditEvent: expected one inserted row' });
    assert.deepEqual((await sql`select event_id from audit_outbox where event_id in ('first','skipped')`.execute(owner)).rows, []);
  } finally {
    await sql`drop trigger skip_audit on audit_outbox`.execute(owner);
    await sql`drop function skip_audit()`.execute(owner);
  }
});
