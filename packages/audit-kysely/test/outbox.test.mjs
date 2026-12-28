// I3-04c (ADR-057): @accesskit-js/audit-kysely without a database. The statements and their names, the
// argument checks (before any query), the write, the claim and the marks as sent, and deliverOnce
// over a scripted database: the sink's answers in and outside the port's shapes, the deadline, the
// cancel, a stored event that is not its row's, a lost claim. The same functions on a real PostgreSQL
// are plan-kysely's test/outbox.pg.mjs (`pnpm run test:postgres`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import { validateAuditEvent } from '@accesskit-js/audit';
import {
  checkOutboxTable, claimNext, deliverOnce, enqueueAuditEvent, markDead, markDelivered, markRetry, outboxGrantStatements, outboxTableStatements, release,
} from '@accesskit-js/audit-kysely';

/** A driver whose every statement is answered by `answer(compiledQuery)` (rows, or { rows, numAffectedRows }), or fails when there is none. */
class Scripted extends DummyDriver {
  constructor(answer) { super(); this.answer = answer; }
  async acquireConnection() {
    if (this.answer === undefined) throw new Error('no query expected');
    const answer = this.answer;
    return {
      executeQuery: async (q) => {
        const a = answer(q);
        return Array.isArray(a) ? { rows: a } : { rows: a.rows ?? [], numAffectedRows: a.numAffectedRows };
      },
      async *streamQuery() {},
    };
  }
}
/** A database answered by `answer`, and the statements it was sent (SQL and parameters). */
function scripted(answer) {
  const queries = [];
  const db = new Kysely({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new Scripted(answer),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    log: (e) => { if (e.level === 'query') queries.push({ sql: e.query.sql, parameters: e.query.parameters }); },
  });
  return { db, queries };
}
const none = scripted(undefined).db;
const affected = (n) => ({ rows: [], numAffectedRows: BigInt(n) });

const DIGEST = `sha256:${'0'.repeat(64)}`;
/** A valid audit event (synthetic) of `tenantId`. */
const eventOf = (eventId, tenantId = 'org-a') => ({
  eventId, type: 'ticket.update', occurredAt: '2026-12-16T00:00:00.000Z',
  scope: { tenantId, resourceType: 'Ticket', resourceId: 't-1' },
  decision: { subjectId: 'agent-1', subjectKind: 'human', action: 'update', outcome: 'allow', policyRef: { id: 'policy-a', revision: 1, digest: DIGEST } },
  operation: { operationId: `op-${eventId}`, decisionId: `d-${eventId}`, status: 'committed', resourceVersion: '2', changedFields: ['status'] },
});
const isClaim = (q) => q.sql.startsWith('update "audit_outbox" o');
const markOf = (queries) => queries.filter((q) => !q.sql.startsWith('update "audit_outbox" o'));

test('the fixture event is an audit event', () => {
  assert.equal(validateAuditEvent(eventOf('e-1')).status, 'ok');
});

test('outboxTableStatements: the table, the index of open events, the guard and the truncate guard; names checked and quoted', () => {
  const s = outboxTableStatements();
  assert.equal(s.length, 5);
  assert.ok(Object.isFrozen(s));
  assert.match(s[0], /^create table "audit_outbox" \(event_id text primary key, tenant_id text not null,/);
  assert.match(s[0], /last_error text check \(last_error ~ '\^\[a-z_\]\{1,32\}\$'\)/);
  assert.match(s[0], /check \(delivered_at is null or dead_at is null\)/);
  assert.equal(s[1], 'create index "audit_outbox_pending" on "audit_outbox" (created_at, event_id) where delivered_at is null and dead_at is null');
  assert.match(s[2], /^create function "audit_outbox_guard"\(\) returns trigger/);
  assert.match(s[2], /tg_op in \('DELETE', 'TRUNCATE'\)/);
  assert.equal(s[3], 'create trigger "audit_outbox_guard" before update or delete on "audit_outbox" for each row execute function "audit_outbox_guard"()');
  assert.equal(s[4], 'create trigger "audit_outbox_no_truncate" before truncate on "audit_outbox" for each statement execute function "audit_outbox_guard"()');
  const named = outboxTableStatements({ table: 'host_events', tenantsTable: 'orgs' });
  assert.match(named[0], /^create table "host_events" \(event_id text primary key, tenant_id text not null references "orgs",/);
  assert.match(named[4], /"host_events_no_truncate" before truncate on "host_events"/);
  for (const bad of [{ table: 'Audit' }, { table: 'a"; drop table x; --' }, { table: 'x'.repeat(52) }, { table: '' }, { tenantsTable: 'Tenants' }, { tenantsTable: 1 }]) {
    assert.throws(() => outboxTableStatements(bad), TypeError, JSON.stringify(bad));
  }
  assert.equal(outboxTableStatements({ table: 'x'.repeat(51) }).length, 5, 'the longest name: 51 + "_no_truncate" = 63 bytes');
});

test('outboxGrantStatements: the writer INSERT only; the worker SELECT and the delivery columns; two different, well-formed roles', () => {
  assert.deepEqual(outboxGrantStatements({ writer: 'app' }), ['grant insert on "audit_outbox" to "app"']);
  assert.deepEqual(outboxGrantStatements({ worker: 'audit_worker', table: 'host_events' }), [
    'grant select, update (attempts, lease_until, delivered_at, delivered_ref, next_attempt_at, last_error, dead_at) on "host_events" to "audit_worker"',
  ]);
  assert.equal(outboxGrantStatements({ writer: 'app', worker: 'audit_worker' }).length, 2);
  for (const bad of [{}, { writer: 'app', worker: 'app' }, { writer: 'App' }, { worker: 'w"; drop' }, { writer: 'app', table: 'X' }]) {
    assert.throws(() => outboxGrantStatements(bad), TypeError, JSON.stringify(bad));
  }
});

test('enqueueAuditEvent: one INSERT of the validated event in a transaction; anything else refused before any query, naming keys only', async () => {
  const { db, queries } = scripted(() => affected(1));
  const event = eventOf('e-1');
  assert.equal(await db.transaction().execute((t) => enqueueAuditEvent(t, event)), 'e-1');
  assert.equal(queries.length, 1);
  assert.equal(queries[0].sql, 'insert into "audit_outbox" (event_id, tenant_id, event)\n    values ($1, $2, cast($3 as jsonb))');
  assert.deepEqual(queries[0].parameters.slice(0, 2), ['e-1', 'org-a']);
  assert.deepEqual(JSON.parse(queries[0].parameters[2]), event);

  // Only the event's own keys are written (validateAuditEvent's copy); an extra key is refused.
  const refused = scripted(() => { throw new Error('no query expected'); });
  const none = refused.db;
  await assert.rejects(none.transaction().execute((t) => enqueueAuditEvent(t, { ...event, secret: 'customer@example.test' })), (e) => {
    assert.ok(e instanceof TypeError);
    assert.equal(e.message, 'enqueueAuditEvent: not an audit event (event.*)');
    return true;
  });
  await assert.rejects(none.transaction().execute((t) => enqueueAuditEvent(t, { ...event, scope: { ...event.scope, tenantId: 'org a' } })), /event\.scope\.tenantId/);
  await assert.rejects(none.transaction().execute((t) => enqueueAuditEvent(t, null)), TypeError);
  // Not a transaction (INV-15): refused.
  await assert.rejects(enqueueAuditEvent(none, event), /transaction/);
  await assert.rejects(none.transaction().execute((t) => enqueueAuditEvent(t, event, { table: 'Bad' })), TypeError);
  assert.equal(refused.queries.length, 0);
  const other = scripted(() => affected(1));
  await other.db.transaction().execute((t) => enqueueAuditEvent(t, event, { table: 'host_events' }));
  assert.match(other.queries[0].sql, /^insert into "host_events" /);
});

test('claimNext: one UPDATE over FOR UPDATE SKIP LOCKED on the database clock; a frozen claim, or undefined; the lease checked first', async () => {
  const { db, queries } = scripted(() => [{ event_id: 'e-1', tenant_id: 'org-a', event: { x: 1 }, attempts: 3 }]);
  const c = await claimNext(db, { leaseMs: 60000 });
  assert.deepEqual(c, { eventId: 'e-1', tenantId: 'org-a', attempts: 3, event: { x: 1 } });
  assert.ok(Object.isFrozen(c));
  assert.match(queries[0].sql, /^update "audit_outbox" o\s+set attempts = o\.attempts \+ 1, lease_until = clock_timestamp\(\) \+ cast\(\$1 as integer\) \* interval '1 millisecond'/);
  assert.match(queries[0].sql, /where o\.event_id = \(select event_id from "audit_outbox" where delivered_at is null and dead_at is null and \(next_attempt_at is null or next_attempt_at <= clock_timestamp\(\)\)\s+and \(lease_until is null or lease_until <= clock_timestamp\(\)\) order by created_at, event_id limit 1 for update skip locked\)/);
  assert.deepEqual(queries[0].parameters, [60000]);
  assert.equal(await claimNext(scripted(() => []).db, { leaseMs: 1 }), undefined);
  for (const leaseMs of [0, -1, 1.5, '1000', 2 ** 31, undefined]) await assert.rejects(claimNext(none, { leaseMs }), TypeError, String(leaseMs));
});

test('the marks: a delivery guarded by the event being open; a retry, a dead letter and a release also by the claim; reason codes only, checked first', async () => {
  const { db, queries } = scripted((q) => affected(q.parameters.includes('e-gone') ? 0 : 1));
  assert.equal(await markDelivered(db, { eventId: 'e-1', ref: 'rcpt-1' }), true);
  assert.equal(await markDelivered(db, { eventId: 'e-gone' }), false);
  assert.equal(await markRetry(db, { eventId: 'e-1', attempts: 2, delayMs: 5000, error: 'unavailable' }), true);
  assert.equal(await markDead(db, { eventId: 'e-1', attempts: 2, error: 'too_large' }), true);
  assert.equal(await release(db, { eventId: 'e-gone', attempts: 2 }), false);
  const [delivered, , retry, dead, released] = queries;
  assert.match(delivered.sql, /set delivered_at = clock_timestamp\(\), delivered_ref = \$1, lease_until = null, last_error = null\s+where event_id = \$2 and delivered_at is null and dead_at is null$/);
  assert.deepEqual(delivered.parameters, ['rcpt-1', 'e-1']);
  assert.deepEqual(queries[1].parameters, [null, 'e-gone']);
  assert.match(retry.sql, /set next_attempt_at = clock_timestamp\(\) \+ cast\(\$1 as integer\) \* interval '1 millisecond', lease_until = null, last_error = \$2\s+where event_id = \$3 and attempts = \$4 and delivered_at is null and dead_at is null$/);
  assert.deepEqual(retry.parameters, [5000, 'unavailable', 'e-1', 2]);
  assert.match(dead.sql, /set dead_at = clock_timestamp\(\), lease_until = null, next_attempt_at = null, last_error = \$1\s+where event_id = \$2 and attempts = \$3 and/);
  assert.match(released.sql, /set lease_until = null where event_id = \$1 and attempts = \$2 and delivered_at is null and dead_at is null$/);
  // Checked before any query.
  await assert.rejects(markDelivered(none, { eventId: 'e 1' }), TypeError);
  await assert.rejects(markDelivered(none, { eventId: 'e-1', ref: 'a b' }), TypeError);
  await assert.rejects(markRetry(none, { eventId: 'e-1', attempts: 1, delayMs: 1000, error: 'HTTP 503 from 192.0.2.1' }), TypeError);
  await assert.rejects(markRetry(none, { eventId: 'e-1', attempts: 0, delayMs: 1000, error: 'timeout' }), TypeError);
  await assert.rejects(markRetry(none, { eventId: 'e-1', attempts: 1, delayMs: 0, error: 'timeout' }), TypeError);
  await assert.rejects(markDead(none, { eventId: 'e-1', attempts: 1, error: 'x'.repeat(33) }), TypeError);
  await assert.rejects(release(none, { eventId: 'x'.repeat(257), attempts: 1 }), TypeError);
});

/**
 * deliverOnce over a scripted outbox: the claim answers `row` (or nothing), each mark `marked` rows.
 * Returns the result, the marks sent and the sink's calls.
 */
async function deliver({ row, answer, marked = 1, ...options }) {
  const { db, queries } = scripted((q) => (isClaim(q) ? (row === undefined ? [] : [row]) : affected(marked)));
  const calls = [];
  const sink = options.sink ?? { deliver: async (event, { signal }) => { calls.push({ event, signal }); return typeof answer === 'function' ? answer(signal) : answer; } };
  const result = await deliverOnce(db, { leaseMs: 60000, maxAttempts: 3, ...options, sink });
  return { result, marks: markOf(queries), calls };
}
const claimed = (eventId = 'e-1', attempts = 1, event = eventOf(eventId)) => ({ event_id: eventId, tenant_id: 'org-a', event, attempts });

test('deliverOnce: delivered (the receipt ID recorded when it is one), already final, none due', async () => {
  const d = await deliver({ row: claimed(), answer: { status: 'delivered', receipt: { id: 'rcpt-1', hash: 'h' } } });
  assert.deepEqual(d.result, { eventId: 'e-1', attempt: 1, result: 'delivered' });
  assert.ok(Object.isFrozen(d.result));
  assert.deepEqual(d.calls[0].event, eventOf('e-1'));
  assert.ok(Object.isFrozen(d.calls[0].event), 'the validated copy');
  assert.deepEqual(d.marks.map((q) => q.parameters), [['rcpt-1', 'e-1']]);
  assert.deepEqual((await deliver({ row: claimed(), answer: { status: 'delivered', receipt: { id: 'not a ref' } } })).marks[0].parameters, [null, 'e-1']);
  assert.equal((await deliver({ row: claimed(), answer: { status: 'delivered' }, marked: 0 })).result.result, 'delivered_already_final');
  const empty = await deliver({ row: undefined, answer: { status: 'delivered' } });
  assert.deepEqual([empty.result, empty.calls.length], [undefined, 0]);
  // A stored event as text is parsed (a driver may return jsonb as a string).
  assert.equal((await deliver({ row: claimed('e-1', 1, JSON.stringify(eventOf('e-1'))), answer: { status: 'delivered' } })).result.result, 'delivered');
});

test('deliverOnce: a retry waits for the longer of the host\'s delay and Retry-After; the last attempt dead-letters; rejected dead-letters at once', async () => {
  const r = await deliver({ row: claimed('e-1', 2), answer: { status: 'retry', reason: 'rate_limited', retryAfterMs: 5000 }, delayMs: 1000 });
  assert.deepEqual(r.result, { eventId: 'e-1', attempt: 2, result: 'retry', reason: 'rate_limited' });
  assert.deepEqual(r.marks[0].parameters, [5000, 'rate_limited', 'e-1', 2]);
  assert.deepEqual((await deliver({ row: claimed(), answer: { status: 'retry', reason: 'unavailable', retryAfterMs: 10 }, delayMs: 2000 })).marks[0].parameters[0], 2000);
  assert.deepEqual((await deliver({ row: claimed(), answer: { status: 'retry', reason: 'unavailable', retryAfterMs: 2 ** 40 } })).marks[0].parameters[0], 2 ** 31 - 1);
  const last = await deliver({ row: claimed('e-1', 3), answer: { status: 'retry', reason: 'unavailable' } });
  assert.deepEqual(last.result, { eventId: 'e-1', attempt: 3, result: 'dead_letter', reason: 'unavailable' });
  assert.match(last.marks[0].sql, /set dead_at = clock_timestamp\(\)/);
  const rejected = await deliver({ row: claimed(), answer: { status: 'rejected', reason: 'too_large' } });
  assert.deepEqual(rejected.result, { eventId: 'e-1', attempt: 1, result: 'dead_letter', reason: 'too_large' });
  assert.equal((await deliver({ row: claimed(), answer: { status: 'retry', reason: 'unavailable' }, marked: 0 })).result.result, 'claim_lost');
  assert.equal((await deliver({ row: claimed(), answer: { status: 'rejected', reason: 'client_error' }, marked: 0 })).result.result, 'claim_lost');
});

test('deliverOnce: an answer outside the port\'s shapes, or a throw, is a retryable sink_error, never a dead letter at once', async () => {
  for (const answer of [undefined, null, 'delivered', {}, { status: 'delivered!' }, { status: 'retry', reason: 'made_up' }, { status: 'rejected', reason: 'made_up' }, { status: 'retry' }]) {
    const d = await deliver({ row: claimed(), answer });
    assert.deepEqual(d.result, { eventId: 'e-1', attempt: 1, result: 'retry', reason: 'sink_error' }, JSON.stringify(answer));
  }
  const thrown = await deliver({ row: claimed(), sink: { deliver: () => { throw new Error('down'); } } });
  assert.equal(thrown.result.reason, 'sink_error');
  const rejectedPromise = await deliver({ row: claimed(), sink: { deliver: () => Promise.reject(new Error('down')) } });
  assert.equal(rejectedPromise.result.reason, 'sink_error');
});

test('deliverOnce: a stored event that is not its row\'s is dead-lettered (stored_invalid) and never sent', async () => {
  for (const event of [eventOf('e-2'), eventOf('e-1', 'org-b'), { ...eventOf('e-1'), extra: 1 }, 'not json', null]) {
    const d = await deliver({ row: claimed('e-1', 1, event), answer: { status: 'delivered' } });
    assert.deepEqual(d.result, { eventId: 'e-1', attempt: 1, result: 'dead_letter', reason: 'stored_invalid' });
    assert.equal(d.calls.length, 0);
    assert.deepEqual(d.marks[0].parameters, ['stored_invalid', 'e-1', 1]);
  }
});

/** `p`, or a failure if it has not settled within `ms` (a missing deadline fails the test instead of hanging it). */
function within(p, ms) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new assert.AssertionError({ message: `no result within ${ms} ms` })), ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

test('deliverOnce: the deadline stops a sink that ignores its signal (timeout, a retry); the host\'s cancel releases the claim', async () => {
  const hang = await within(deliver({ row: claimed(), answer: () => new Promise(() => {}), deliveryTimeoutMs: 30 }), 2000);
  assert.deepEqual(hang.result, { eventId: 'e-1', attempt: 1, result: 'retry', reason: 'timeout' });
  assert.equal(hang.calls[0].signal.aborted, true);
  assert.equal(hang.calls[0].signal.reason?.name, 'TimeoutError');

  const stop = new AbortController();
  const pending = deliver({ row: claimed('e-1', 2), answer: () => new Promise(() => {}), signal: stop.signal });
  setTimeout(() => stop.abort(), 10);
  const cancelled = await pending;
  assert.deepEqual(cancelled.result, { eventId: 'e-1', attempt: 2, result: 'released', reason: 'aborted' });
  assert.match(cancelled.marks[0].sql, /set lease_until = null where/);
  // The claim given back by someone else first: claim_lost.
  const late = new AbortController();
  const lost = deliver({ row: claimed(), answer: () => new Promise(() => {}), signal: late.signal, marked: 0 });
  setTimeout(() => late.abort(), 10);
  assert.equal((await lost).result.result, 'claim_lost');
  // A sink that answers on the abort: the cancel still wins (released, not a scheduled retry).
  const polite = new AbortController();
  const p = deliver({ row: claimed(), answer: (signal) => new Promise((res) => signal.addEventListener('abort', () => res({ status: 'retry', reason: 'aborted' }))), signal: polite.signal });
  setTimeout(() => polite.abort(), 10);
  assert.equal((await p).result.result, 'released');
});

test('RV-06 (DOC-17 R-09): a signal already ended claims nothing and calls no sink; one ended during the claim releases it without calling the sink', async () => {
  const before = await deliver({ row: claimed(), answer: { status: 'delivered' }, signal: AbortSignal.abort() });
  assert.equal(before.result, undefined);
  assert.deepEqual(before.marks, []);
  assert.deepEqual(before.calls, []);
  // Not even the claim is sent (`none` answers no query).
  assert.equal(await deliverOnce(none, { leaseMs: 60000, maxAttempts: 3, signal: AbortSignal.abort(), sink: { deliver: async () => assert.fail('sink called') } }), undefined);
  const stop = new AbortController();
  const { db, queries } = scripted((q) => { if (!isClaim(q)) return affected(1); stop.abort(); return [claimed('e-1', 2)]; });
  const calls = [];
  const during = await deliverOnce(db, { leaseMs: 60000, maxAttempts: 3, signal: stop.signal, sink: { deliver: async () => { calls.push(1); return { status: 'delivered' }; } } });
  assert.deepEqual(calls, []);
  assert.deepEqual(during, { eventId: 'e-1', attempt: 2, result: 'released', reason: 'aborted' });
  assert.match(markOf(queries).at(-1).sql, /set lease_until = null where/);
});

test('deliverOnce: options checked before any query; the lease longer than the deadline', async () => {
  const ok = { sink: { deliver: async () => ({ status: 'delivered' }) }, leaseMs: 60000, maxAttempts: 3 };
  for (const [bad, re] of [
    [{ sink: undefined }, /sink/], [{ sink: {} }, /sink/], [{ leaseMs: 0 }, /leaseMs/], [{ maxAttempts: 0 }, /maxAttempts/], [{ delayMs: 0 }, /delayMs/],
    [{ deliveryTimeoutMs: 1.5 }, /deliveryTimeoutMs/], [{ leaseMs: 10_000 }, /longer than deliveryTimeoutMs/], [{ leaseMs: 5000, deliveryTimeoutMs: 6000 }, /longer/],
    [{ table: 'Bad' }, /table/],
  ]) {
    await assert.rejects(deliverOnce(none, { ...ok, ...bad }), (e) => e instanceof TypeError && re.test(e.message), JSON.stringify(bad));
  }
});

test('checkOutboxTable: a bad name without a query; the problems named from the catalog', async () => {
  assert.deepEqual(await checkOutboxTable(none, { table: 'Bad' }), { status: 'mismatch', problems: ['table_name'] });
  assert.deepEqual(await checkOutboxTable(none, { schema: 'a b' }), { status: 'mismatch', problems: ['table_name'] });
  const columns = [['event_id', 'text'], ['tenant_id', 'text'], ['created_at', 'timestamp with time zone'], ['event', 'jsonb'], ['attempts', 'integer'],
    ['delivered_at', 'timestamp with time zone'], ['delivered_ref', 'text'], ['next_attempt_at', 'timestamp with time zone'], ['lease_until', 'timestamp with time zone'],
    ['last_error', 'text'], ['dead_at', 'timestamp with time zone']].map(([column_name, data_type]) => ({ column_name, data_type }));
  const good = { superuser: false, owner: false, can_delete: false, can_truncate: false, can_change_event: false };
  const triggers = [{ tgname: 'audit_outbox_guard', tgenabled: 'O', tgtype: 1 | 2 | 8 | 16 }, { tgname: 'audit_outbox_no_truncate', tgenabled: 'O', tgtype: 2 | 32 }];
  const catalog = ({ cols = columns, rel = good, trg = triggers } = {}) => scripted((q) => (
    q.sql.includes('information_schema.columns') ? cols : q.sql.includes('from pg_class c join') ? (rel === null ? [] : [rel]) : trg)).db;
  assert.deepEqual(await checkOutboxTable(catalog()), { status: 'ok' });
  assert.deepEqual(await checkOutboxTable(catalog({ cols: columns.filter((c) => c.column_name !== 'lease_until').map((c) => (c.column_name === 'attempts' ? { ...c, data_type: 'bigint' } : c)) })),
    { status: 'mismatch', problems: ['column_type:attempts', 'column_missing:lease_until'] });
  assert.deepEqual(await checkOutboxTable(catalog({ rel: { superuser: true, owner: true, can_delete: true, can_truncate: true, can_change_event: true } })),
    { status: 'mismatch', problems: ['role_superuser', 'role_owner', 'privilege:delete', 'privilege:truncate', 'privilege:update_event'] });
  assert.deepEqual(await checkOutboxTable(catalog({ trg: [{ ...triggers[0], tgenabled: 'D' }, { ...triggers[1], tgtype: 1 | 2 | 32 }] })),
    { status: 'mismatch', problems: ['trigger_disabled:audit_outbox_guard', 'trigger_missing:audit_outbox_no_truncate'] });
  assert.deepEqual(await checkOutboxTable(catalog({ trg: [{ ...triggers[0], tgtype: 1 | 2 | 16 }, { ...triggers[1], tgenabled: 'R' }] })),
    { status: 'mismatch', problems: ['trigger_missing:audit_outbox_guard', 'trigger_disabled:audit_outbox_no_truncate'] });
  assert.deepEqual((await checkOutboxTable(catalog({ cols: [], rel: null }))).problems.slice(-1), ['table_missing']);
});

test('V2-19: enqueue requires exactly one affected row, even without an SQL error', async () => {
  for (const result of [affected(0), affected(2), { rows: [] }]) {
    const { db, queries } = scripted(() => result);
    await assert.rejects(db.transaction().execute(tx => enqueueAuditEvent(tx, eventOf('not-recorded'))),
      { message: 'enqueueAuditEvent: expected one inserted row' });
    assert.equal(queries.length, 1);
  }
});
