// I1-07 (05 §3; ADR-010, ADR-041, ADR-043; INV-14, INV-15): the reference host's outbox delivery
// through the Retraced adapter to the mock Publisher API (test/support/retraced-mock.mjs), on real
// SQLite files and real loopback HTTP. Events are delivered at least once with their fixed ID; a
// retry waits (backoff, jitter, Retry-After); a rejected or exhausted event is dead-lettered; a
// lease keeps two workers off the same event; the scope fixed at creation is the one sent, or
// nothing is; and no delivery failure touches the committed change. Synthetic data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Database } from 'node:sqlite';
import { createRetracedSink } from '../../../test/support/retraced.ts';
import { createDatabase, openTicketStore } from '../src/db.mjs';
import { openDirectory, principalRecords } from '../src/directory.mjs';
import { createHost } from './fixture-host.mjs';
import { openTicketWriter } from '../src/write.mjs';
import { openPolicyAdmin, openPolicySource } from '../src/pap.mjs';
import { readDocument } from '../src/policy.mjs';
import { openOutboxDelivery, PENDING_EVENT_SQL } from '../src/audit.mjs';
import { forGateway, gatewayToken, testIdentity } from './idp.mjs';
import { startRetracedMock } from '../../../test/support/retraced-mock.mjs';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../../../docs/plan/v0.1/fixtures');
const config = join(dirname(fileURLToPath(import.meta.url)), '../config');
const catalogPath = join(fixtures, 'catalog.example.json');
const profilePath = join(config, 'ticket-read.profile.json');
const CATALOG_DIGEST = readDocument(catalogPath).digest;
const BASE_BYTES = readFileSync(join(fixtures, 'policy.example.json'));
const BASE = JSON.parse(BASE_BYTES.toString('utf8'));
const digestOf = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const R1 = { policyId: BASE.id, revision: BASE.revision, digest: digestOf(BASE_BYTES) };

const TOKEN = 'publisher-token-host-test';
const PRINCIPALS = [
  { id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'] },
  { id: 'u-emp-a', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'] },
  { id: 'u-pap', kind: 'service', tenantId: 'org-a', active: true, membershipActive: true, roles: [], papPermissions: ['policy.publish', 'policy.activate'] },
];
const row = (tenant_id, id, o = {}) => ({
  tenant_id, id, version: 1, owner_id: 'u-emp-a', restricted: 0, status: 'open', priority: 2, title: `title ${id}`, internal_note: `NOTE-SECRET ${id}`, ...o,
});

let mock, dir;
before(async () => {
  mock = await startRetracedMock({ projectId: 'accesskit-test', token: TOKEN });
  dir = mkdtempSync(join(tmpdir(), 'ak-reference-host-audit-'));
});
after(async () => {
  await mock.close();
  rmSync(dir, { recursive: true, force: true });
});

const sinkTo = (url = mock.url) => createRetracedSink({ baseUrl: url, allowHttp: true, projectId: 'accesskit-test', token: TOKEN, fetch: globalThis.fetch, component: 'reference-host' });
const clock = (start = '2026-12-05T00:00:00.000Z') => {
  let t = Date.parse(start);
  return { now: () => t, advance: (ms) => { t += ms; } };
};
/** Rows read on a connection of their own. */
function query(path, sql, ...params) {
  const db = new Database(path, { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map((r) => ({ ...r }));
  } finally {
    db.close();
  }
}
function exec(path, sql) {
  const db = new Database(path);
  try {
    db.exec('PRAGMA recursive_triggers = ON');
    db.exec(sql);
  } finally {
    db.close();
  }
}
const outbox = (path) => query(path, 'SELECT * FROM audit_outbox ORDER BY created_at, event_id');
const received = (eventId) => mock.events.filter((e) => e.body.fields.eventId === eventId);

/** A synthetic ticket event as the update transaction writes it. */
const ticketEvent = (eventId, o = {}) => ({
  eventId, type: 'ticket.update', occurredAt: '2026-12-05T00:00:00.000Z',
  scope: { tenantId: 'org-a', resourceType: 'Ticket', resourceId: 't-1' },
  decision: { subjectId: 'u-agent', subjectKind: 'human', action: 'update', policyRef: { id: R1.policyId, revision: R1.revision, digest: R1.digest }, outcome: 'allow' },
  operation: { operationId: `op-${eventId}`, decisionId: `d-${eventId}`, status: 'committed', resourceVersion: '2', changedFields: ['title'] },
  ...o,
});
/** A new database with the given outbox rows ({ id, tenant?, event?, createdAt? }). */
function outboxDb(rows) {
  const path = join(dir, `${randomUUID()}.sqlite`);
  createDatabase(path, { tenants: { 'org-a': 1, 'org-b': 1 } });
  const db = new Database(path);
  try {
    const insert = db.prepare('INSERT INTO audit_outbox (event_id, tenant_id, created_at, event) VALUES (?, ?, ?, ?)');
    rows.forEach((r, i) => insert.run(r.id, r.tenant ?? 'org-a', r.createdAt ?? `2026-12-05T00:00:0${i}.000Z`, typeof r.event === 'string' ? r.event : JSON.stringify(r.event ?? ticketEvent(r.id))));
  } finally {
    db.close();
  }
  return path;
}

test('end to end: a ticket update, a publish and an activation are each delivered once to Retraced, with the fixed scope and no value', async () => {
  const path = join(dir, 'e2e.sqlite');
  createDatabase(path, {
    tickets: [row('org-a', 't-1')],
    tenants: { 'org-a': 1, 'org-b': 1 },
    principals: principalRecords(PRINCIPALS),
    policies: [{ tenantId: 'org-a', policyId: BASE.id, revision: BASE.revision, document: BASE_BYTES, catalogDigest: CATALOG_DIGEST, active: true }],
  });
  const store = openTicketStore(path);
  const directory = openDirectory(path);
  const writer = openTicketWriter(path);
  const source = openPolicySource(path, { catalogPath, profiles: { 'org-a': profilePath } });
  const admin = openPolicyAdmin(path);
  const host = createHost({ identity: testIdentity(), policies: source.policies, protections: source.protections, store, directory, writer, pap: { source, admin } });
  const base = await host.listen();
  const logs = [];
  const delivery = openOutboxDelivery(path, { sink: sinkTo(), log: (e) => logs.push(e) });
  try {
    const call = async (method, p, who, body) => {
      // G1-03d: a ticket's PATCH is the Gateway's, with a bearer token (JWT); the PAP keeps the session.
      const session = directory.createSession(who);
      const bearer = forGateway(method, p) ? await gatewayToken(directory, session) : session;
      const res = await fetch(`${base}${p}`, { method, headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
    const opIds = [`op-${randomUUID()}`, `op-${randomUUID()}`, `op-${randomUUID()}`];
    assert.equal((await call('PATCH', '/v1/tickets/t-1', 'u-agent', { operationId: opIds[0], expectedVersion: '1', patch: { title: 'SECRET-TITLE' } })).status, 200);
    const d2 = structuredClone(BASE);
    d2.revision = 2;
    const text = JSON.stringify(d2, null, 2);
    const R2 = { policyId: BASE.id, revision: 2, digest: digestOf(Buffer.from(text, 'utf8')) };
    assert.equal((await call('POST', '/v1/policies', 'u-pap', { operationId: opIds[1], document: text })).status, 200);
    assert.equal((await call('PUT', '/v1/policies/active', 'u-pap', { operationId: opIds[2], expected: R1, target: R2 })).status, 200);

    const rows = outbox(path);
    assert.equal(rows.length, 3);
    assert.deepEqual(delivery.counts(), { delivered: 0, dead: 0, pending: 3 });
    const summary = await delivery.runOnce();
    assert.deepEqual(summary, { claimed: 3, delivered: 3, retry: 0, dead_letter: 0, released: 0, claim_lost: 0, busy: false });
    assert.deepEqual(await delivery.runOnce(), { claimed: 0, delivered: 0, retry: 0, dead_letter: 0, released: 0, claim_lost: 0, busy: false });
    assert.deepEqual(delivery.counts(), { delivered: 3, dead: 0, pending: 0 });

    const [ticketRow, publishRow, activateRow] = rows;
    const after = outbox(path);
    for (const r of after) {
      const [got] = received(r.event_id);
      assert.equal(received(r.event_id).length, 1);
      assert.equal(r.attempts, 1);
      assert.equal(r.delivered_ref, got.id);
      assert.equal(typeof r.delivered_at, 'string');
      assert.equal(r.last_error, null);
      assert.equal(r.lease_until, null);
      assert.equal(got.body.group.id, 'org-a');
      assert.equal(got.body.component, 'reference-host');
      assert.equal(got.authorization, `token=${TOKEN}`);
    }
    const t = received(ticketRow.event_id)[0].body;
    assert.deepEqual([t.action, t.crud, t.target, t.actor, t.fields.changedFields, t.fields.status], ['ticket.update', 'u', { id: 'org-a/Ticket/t-1', type: 'Ticket' }, { id: 'u-agent', name: 'u-agent' }, 'title', 'committed']);
    const p = received(publishRow.event_id)[0].body;
    assert.deepEqual([p.action, p.crud, p.target, p.fields.permission, p.fields.targetPolicyRevision, p.fields.targetPolicyDigest], ['policy.publish', 'c', { id: `org-a/Policy/${BASE.id}`, type: 'Policy' }, 'policy.publish', '2', R2.digest]);
    const a = received(activateRow.event_id)[0].body;
    assert.deepEqual([a.action, a.crud, a.fields.previousPolicyRevision, a.fields.targetPolicyRevision, a.fields.policyEpoch], ['policy.activate', 'u', '1', '2', '3']);
    // No value, document, session or token in what was sent or logged. The operation IDs are part of
    // the event (05 §3 operation evidence, ADR-041) and so are sent, but never logged (INV-14).
    const sent = JSON.stringify(mock.requests.filter((r) => rows.some((x) => r.body.includes(x.event_id))).map((r) => r.body));
    for (const secret of ['SECRET-TITLE', 'NOTE-SECRET', '"grants"', TOKEN]) assert.ok(!sent.includes(secret) && !JSON.stringify(logs).includes(secret), secret);
    for (const id of opIds) assert.ok(sent.includes(id) && !JSON.stringify(logs).includes(id), id);
    assert.deepEqual(logs.map((l) => [l.result, l.attempt]), [['delivered', 1], ['delivered', 1], ['delivered', 1]]);
  } finally {
    delivery.close();
    await host.close();
    store.close();
    writer.close();
    source.close();
    admin.close();
    directory.close();
  }
});

test('a delivery failure never touches the committed change: the ticket, its receipt and the event stay; the event waits for a retry', async () => {
  const path = join(dir, 'down.sqlite');
  createDatabase(path, { tickets: [row('org-a', 't-1')], tenants: { 'org-a': 1 }, principals: principalRecords(PRINCIPALS.slice(0, 2)), policies: [{ tenantId: 'org-a', policyId: BASE.id, revision: BASE.revision, document: BASE_BYTES, catalogDigest: CATALOG_DIGEST, active: true }] });
  const directory = openDirectory(path);
  const writer = openTicketWriter(path);
  const store = openTicketStore(path);
  const source = openPolicySource(path, { catalogPath, profiles: { 'org-a': profilePath } });
  const host = createHost({ identity: testIdentity(), policies: source.policies, protections: source.protections, store, directory, writer });
  const base = await host.listen();
  const down = await startRetracedMock();
  const downUrl = down.url;
  await down.close();
  const c = clock();
  const delivery = openOutboxDelivery(path, { sink: sinkTo(downUrl), now: c.now, random: () => 0 });
  try {
    const session = directory.createSession('u-agent');
    const operationId = `op-${randomUUID()}`;
    const res = await fetch(`${base}/v1/tickets/t-1`, { method: 'PATCH', headers: { authorization: `Bearer ${await gatewayToken(directory, session)}`, 'content-type': 'application/json' }, body: JSON.stringify({ operationId, expectedVersion: '1', patch: { status: 'resolved' } }) });
    assert.equal(res.status, 200);
    await res.text();
    assert.deepEqual(await delivery.runOnce(), { claimed: 1, delivered: 0, retry: 1, dead_letter: 0, released: 0, claim_lost: 0, busy: false });
    const [ev] = outbox(path);
    assert.deepEqual([ev.attempts, ev.last_error, ev.delivered_at, ev.dead_at, ev.next_attempt_at], [1, 'network', null, null, '2026-12-05T00:00:00.500Z']);
    assert.equal(query(path, "SELECT version FROM tickets WHERE id = 't-1'")[0].version, 2);
    assert.equal(query(path, 'SELECT count(*) AS n FROM operation_receipts')[0].n, 1);
    const receipt = await fetch(`${base}/v1/operations/${operationId}`, { headers: { authorization: `Bearer ${session}` } });
    assert.equal(receipt.status, 200);
    await receipt.text();
  } finally {
    delivery.close();
    await host.close();
    store.close();
    writer.close();
    source.close();
    directory.close();
  }
});

test('retries back off exponentially with jitter, never sooner than Retry-After, and keep the same event ID', async () => {
  const path = outboxDb([{ id: 'e-retry' }]);
  const c = clock();
  let jitter = 0;
  const logs = [];
  const delivery = openOutboxDelivery(path, { sink: sinkTo(), now: c.now, random: () => jitter, baseDelayMs: 1000, maxDelayMs: 60_000, log: (e) => logs.push(e) });
  try {
    mock.fault({ status: 503 });
    await delivery.runOnce();
    assert.equal(outbox(path)[0].next_attempt_at, '2026-12-05T00:00:00.500Z'); // attempt 1: [500, 1000)
    assert.equal((await delivery.runOnce()).claimed, 0, 'not due yet');
    c.advance(500);
    jitter = 0.999;
    mock.fault({ status: 500 });
    await delivery.runOnce();
    assert.equal(outbox(path)[0].next_attempt_at, '2026-12-05T00:00:02.499Z'); // attempt 2: [1000, 2000)
    c.advance(1999);
    jitter = 0;
    mock.fault({ status: 429, headers: { 'retry-after': '30' } });
    await delivery.runOnce();
    const r = outbox(path)[0];
    assert.deepEqual([r.attempts, r.last_error, r.next_attempt_at], [3, 'rate_limited', '2026-12-05T00:00:32.499Z']); // Retry-After over attempt 3's [2000, 4000)
    c.advance(30_000);
    mock.fault({ status: 503, headers: { 'retry-after': '86400' } });
    await delivery.runOnce();
    assert.equal(outbox(path)[0].next_attempt_at, '2026-12-05T00:01:32.499Z'); // Retry-After capped at maxDelayMs
    c.advance(60_000);
    assert.equal((await delivery.runOnce()).delivered, 1);
    const done = outbox(path)[0];
    assert.deepEqual([done.attempts, done.last_error, done.next_attempt_at !== null, typeof done.delivered_at], [5, null, true, 'string']);
    assert.equal(received('e-retry').length, 1);
    assert.deepEqual(logs.map((l) => [l.result, l.reason, l.attempt]), [
      ['retry', 'unavailable', 1], ['retry', 'unavailable', 2], ['retry', 'rate_limited', 3], ['retry', 'unavailable', 4], ['delivered', undefined, 5],
    ]);
    assert.equal(logs[0].nextAttemptAt, '2026-12-05T00:00:00.500Z');
  } finally {
    delivery.close();
  }
});

test('a rejected event is dead-lettered at once; a retried one after maxAttempts; both are kept, alerted and never sent again', async () => {
  const path = outboxDb([{ id: 'e-rejected' }, { id: 'e-exhausted' }, { id: 'e-fine' }]);
  const c = clock();
  const logs = [];
  const delivery = openOutboxDelivery(path, { sink: sinkTo(), now: c.now, random: () => 0, maxAttempts: 2, log: (e) => logs.push(e) });
  try {
    mock.fault({ status: 400, body: '{"error":"secret detail"}' });
    mock.fault({ status: 502 });
    const first = await delivery.runOnce();
    assert.deepEqual([first.claimed, first.dead_letter, first.retry, first.delivered], [3, 1, 1, 1]);
    c.advance(10_000);
    mock.fault({ status: 503 });
    assert.equal((await delivery.runOnce()).dead_letter, 1);
    c.advance(86_400_000);
    assert.equal((await delivery.runOnce()).claimed, 0);
    const [rejected, exhausted, fine] = outbox(path);
    assert.deepEqual([rejected.attempts, rejected.last_error, typeof rejected.dead_at, rejected.delivered_at], [1, 'invalid_event', 'string', null]);
    assert.deepEqual([exhausted.attempts, exhausted.last_error, typeof exhausted.dead_at, exhausted.next_attempt_at], [2, 'unavailable', 'string', null]);
    assert.equal(typeof fine.delivered_at, 'string');
    assert.deepEqual(delivery.counts(), { delivered: 1, dead: 2, pending: 0 });
    assert.deepEqual(logs.filter((l) => l.alert).map((l) => [l.alert, l.eventId, l.reason]), [['audit_dead_letter', 'e-rejected', 'invalid_event'], ['audit_dead_letter', 'e-exhausted', 'unavailable']]);
    assert.ok(!JSON.stringify(logs).includes('secret'));
    assert.equal(received('e-rejected').length, 0);
  } finally {
    delivery.close();
  }
});

test('the scope fixed at creation is the one delivered: a stored event that disagrees with its row, or is not an event, is dead-lettered unsent', async () => {
  const path = outboxDb([
    { id: 'e-other-tenant', event: ticketEvent('e-other-tenant', { scope: { tenantId: 'org-b', resourceType: 'Ticket', resourceId: 't-1' } }) },
    { id: 'e-other-id', event: ticketEvent('e-someone-else') },
    { id: 'e-extra-key', event: { ...ticketEvent('e-extra-key'), body: { title: 'SECRET-TITLE' } } },
    { id: 'e-array', event: '[1,2]' },
    { id: 'e-tenant-b', tenant: 'org-b', event: ticketEvent('e-tenant-b', { scope: { tenantId: 'org-b', resourceType: 'Ticket', resourceId: 't-1' } }) },
  ]);
  const before = mock.requests.length;
  const delivery = openOutboxDelivery(path, { sink: sinkTo() });
  try {
    const s = await delivery.runOnce();
    assert.deepEqual([s.claimed, s.dead_letter, s.delivered], [5, 4, 1]);
    assert.deepEqual(outbox(path).map((r) => [r.event_id, r.last_error]), [
      ['e-other-tenant', 'stored_invalid'], ['e-other-id', 'stored_invalid'], ['e-extra-key', 'stored_invalid'], ['e-array', 'stored_invalid'], ['e-tenant-b', null],
    ]);
    assert.equal(mock.requests.length, before + 1);
    assert.equal(received('e-tenant-b')[0].body.group.id, 'org-b');
  } finally {
    delivery.close();
  }
});

test('a lease keeps a second worker off an event in flight; it is delivered once', async () => {
  const path = outboxDb([{ id: 'e-leased' }]);
  const c = clock();
  let release;
  const gate = new Promise((r) => { release = r; });
  const real = sinkTo();
  const slow = { deliver: async (event, o) => { await gate; return real.deliver(event, o); } };
  const a = openOutboxDelivery(path, { sink: slow, now: c.now, leaseMs: 60_000, deliveryTimeoutMs: 30_000 });
  const b = openOutboxDelivery(path, { sink: real, now: c.now });
  try {
    const running = a.runOnce();
    await new Promise((r) => setImmediate(r));
    assert.equal(outbox(path)[0].attempts, 1);
    assert.equal(typeof outbox(path)[0].lease_until, 'string');
    c.advance(59_999);
    assert.equal((await b.runOnce()).claimed, 0, 'leased');
    release();
    assert.equal((await running).delivered, 1);
    assert.equal(received('e-leased').length, 1);
  } finally {
    a.close();
    b.close();
  }
});

test('a lost result (the worker died after sending) is sent again after the lease with the same event ID; the receiver can deduplicate', async () => {
  const path = outboxDb([{ id: 'e-crash' }]);
  const c = clock();
  const real = sinkTo();
  // The send reaches Retraced, then the worker never comes back (no mark is written).
  const dying = { deliver: async (event, o) => { await real.deliver(event, o); return new Promise(() => {}); } };
  const a = openOutboxDelivery(path, { sink: dying, now: c.now, leaseMs: 60_000 });
  a.runOnce().catch(() => {}); // never settles here; its connection is closed below
  while (received('e-crash').length === 0) await new Promise((r) => setTimeout(r, 5));
  a.close();
  const b = openOutboxDelivery(path, { sink: real, now: c.now, leaseMs: 60_000 });
  try {
    assert.equal((await b.runOnce()).claimed, 0, 'still leased');
    c.advance(60_000);
    assert.equal((await b.runOnce()).delivered, 1);
    const sent = received('e-crash');
    assert.equal(sent.length, 2);
    assert.notEqual(sent[0].id, sent[1].id);
    assert.deepEqual(sent[0].body, sent[1].body); // the same event; Retraced's hash covers its own ID (I1-09), so the hashes differ
    assert.notEqual(sent[0].hash, sent[1].hash);
    const r = outbox(path)[0];
    assert.deepEqual([r.attempts, r.delivered_ref], [2, sent[1].id]);
  } finally {
    b.close();
  }
});

test('the worker\'s own cancel gives the event back without a dead letter; the deadline is a retry', async () => {
  const path = outboxDb([{ id: 'e-cancel' }]);
  const c = clock();
  const delivery = openOutboxDelivery(path, { sink: sinkTo(), now: c.now, random: () => 0, maxAttempts: 1, deliveryTimeoutMs: 50, leaseMs: 1000 });
  try {
    const ac = new AbortController();
    mock.fault({ delayMs: 300 });
    const running = delivery.runOnce({ signal: ac.signal });
    setTimeout(() => ac.abort(), 10);
    const s = await running;
    assert.deepEqual([s.claimed, s.released, s.dead_letter], [1, 1, 0]);
    const r = outbox(path)[0];
    assert.deepEqual([r.attempts, r.lease_until, r.dead_at, r.last_error], [1, null, null, null]);
    // Already cancelled: nothing is claimed.
    assert.equal((await delivery.runOnce({ signal: AbortSignal.abort() })).claimed, 0);
    // The deadline: a retry like any other (here the last attempt, so a dead letter).
    mock.fault({ delayMs: 300 });
    const t = await delivery.runOnce();
    assert.equal(t.dead_letter, 1);
    assert.equal(outbox(path)[0].last_error, 'timeout');
  } finally {
    delivery.close();
  }
});

test('a sink that throws or answers outside the port is a sink error, retried', async () => {
  const path = outboxDb([{ id: 'e-throw' }, { id: 'e-garbage' }, { id: 'e-bad-reason' }]);
  const answers = [() => { throw new Error('secret'); }, () => ({ status: 'ok' }), () => ({ status: 'retry', reason: 'because' })];
  let i = 0;
  const logs = [];
  const delivery = openOutboxDelivery(path, { sink: { deliver: async () => answers[i++]() }, log: (e) => logs.push(e) });
  try {
    const s = await delivery.runOnce();
    assert.equal(s.retry, 3, JSON.stringify([s, logs]));
    assert.deepEqual(outbox(path).map((r) => r.last_error), ['sink_error', 'sink_error', 'sink_error']);
    assert.ok(!JSON.stringify(logs).includes('secret') && !JSON.stringify(logs).includes('because'));
  } finally {
    delivery.close();
  }
});

test('the database keeps the delivery rules: final rows, attempts that only grow, never both delivered and dead', async () => {
  const path = outboxDb([{ id: 'e-done' }, { id: 'e-open' }]);
  const delivery = openOutboxDelivery(path, { sink: { deliver: async (e) => (e.eventId === 'e-done' ? { status: 'delivered' } : { status: 'rejected', reason: 'too_large' }) } });
  try {
    await delivery.runOnce();
  } finally {
    delivery.close();
  }
  const raises = (sql, re) => assert.throws(() => exec(path, sql), re, sql);
  raises("UPDATE audit_outbox SET delivered_at = NULL WHERE event_id = 'e-done'", /final/);
  raises("UPDATE audit_outbox SET attempts = attempts + 1 WHERE event_id = 'e-done'", /final/);
  raises("UPDATE audit_outbox SET dead_at = NULL, next_attempt_at = NULL WHERE event_id = 'e-open'", /final/);
  raises("UPDATE audit_outbox SET event = json_set(event, '$.scope.tenantId', 'org-b') WHERE event_id = 'e-open'", /never change|final/);
  const fresh = outboxDb([{ id: 'e-x' }]);
  exec(fresh, "UPDATE audit_outbox SET attempts = 3 WHERE event_id = 'e-x'");
  assert.throws(() => exec(fresh, "UPDATE audit_outbox SET attempts = 2 WHERE event_id = 'e-x'"), /never go down/);
  assert.throws(() => exec(fresh, "UPDATE audit_outbox SET delivered_at = 'x', dead_at = 'y' WHERE event_id = 'e-x'"), /CHECK/);
  assert.throws(() => exec(fresh, "UPDATE audit_outbox SET delivered_ref = 'r' WHERE event_id = 'e-x'"), /CHECK/);
  assert.throws(() => exec(fresh, "UPDATE audit_outbox SET last_error = 'connection refused at 10.0.0.1' WHERE event_id = 'e-x'"), /CHECK/);
});

test('configuration is checked when the delivery is opened', () => {
  const path = outboxDb([]);
  assert.throws(() => openOutboxDelivery(path, {}), /sink/);
  assert.throws(() => openOutboxDelivery(path, { sink: sinkTo(), leaseMs: 1000, deliveryTimeoutMs: 1000 }), /leaseMs/);
  assert.throws(() => openOutboxDelivery(path, { sink: sinkTo(), maxAttempts: 0 }), /maxAttempts/);
});

test('the delivery deadline holds even when the sink never settles: a timeout retry, and the batch goes on', { timeout: 5000 }, async () => {
  const path = outboxDb([{ id: 'e-hang-1' }, { id: 'e-hang-2' }]);
  const c = clock();
  const hanging = { deliver: () => new Promise(() => {}) };
  const delivery = openOutboxDelivery(path, { sink: hanging, now: c.now, random: () => 0, deliveryTimeoutMs: 30, leaseMs: 1000 });
  try {
    const started = performance.now();
    const s = await delivery.runOnce();
    assert.ok(performance.now() - started < 2000);
    assert.deepEqual([s.claimed, s.retry], [2, 2]);
    assert.deepEqual(outbox(path).map((r) => [r.last_error, r.lease_until]), [['timeout', null], ['timeout', null]]);
    // The worker's own cancel returns at once too, and gives the event back.
    c.advance(10_000);
    const ac = new AbortController();
    const running = delivery.runOnce({ signal: ac.signal });
    setTimeout(() => ac.abort(), 10);
    const t = await running;
    assert.deepEqual([t.claimed, t.released], [1, 1]);
  } finally {
    delivery.close();
  }
});

test('polling uses an index of the unfinished events, so it does not scan the delivered history', () => {
  const path = outboxDb([{ id: 'e-plan' }]);
  const plan = query(path, `EXPLAIN QUERY PLAN ${PENDING_EVENT_SQL}`, { now: '2026-12-05T00:00:00.000Z' }).map((r) => r.detail).join(' | ');
  assert.match(plan, /USING (?:COVERING )?INDEX audit_outbox_pending/, plan);
  assert.doesNotMatch(plan, /TEMP B-TREE/, plan);
});
