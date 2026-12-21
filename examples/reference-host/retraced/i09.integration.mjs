// I1-09 (acceptance I09; 08 §4 I1; 05 §3; ADR-010, ADR-043, ADR-048): the reference host's outbox
// delivery through the Retraced adapter to a real Retraced v1.13.1 (compose.yaml, images pinned by
// digest), as opposed to the mock contract of I1-07. Run only through run.mjs (`pnpm run
// test:retraced`), which starts the stack, passes the API's loopback URL and a per-run publisher key
// in the environment, and removes the stack afterwards. Not part of `pnpm test`.
//
// What it establishes on the real server:
// - delivery: what the host commits arrives and is stored as sent (scope, fields, receipt);
// - viewer scope: a viewer token for one group (tenant) sees that group's events only;
// - the same fields.eventId sent twice: what Retraced stores, and the reader's deduplication;
// - an unknown result (I1-07 #2): why a search before resending cannot decide it.
// Synthetic data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Database } from 'node:sqlite';
import { createRetracedSink, retracedEventOf, retracedTargetIdOf } from '../../../test/support/retraced.ts';
import { createDatabase, openTicketStore } from '../src/db.mjs';
import { openDirectory, principalRecords } from '../src/directory.mjs';
import { createHost } from '../test/fixture-host.mjs';
import { openTicketWriter } from '../src/write.mjs';
import { openPolicyAdmin, openPolicySource } from '../src/pap.mjs';
import { readDocument } from '../src/policy.mjs';
import { openOutboxDelivery } from '../src/audit.mjs';

const BASE_URL = process.env.AK_RETRACED_URL;
const PROJECT = process.env.AK_RETRACED_PROJECT;
const TOKEN = process.env.AK_RETRACED_TOKEN;
const COMPOSE = process.env.AK_RETRACED_COMPOSE;
const skip = BASE_URL === undefined ? 'needs a real Retraced: run `pnpm run test:retraced`' : false;

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, '../../../docs/plan/v0.1/fixtures');
const config = join(here, '../config');
const catalogPath = join(fixtures, 'catalog.example.json');
const profilePath = join(config, 'ticket-read.profile.json');
const CATALOG_DIGEST = readDocument(catalogPath).digest;
const BASE_BYTES = readFileSync(join(fixtures, 'policy.example.json'));
const BASE = JSON.parse(BASE_BYTES.toString('utf8'));
const digestOf = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const R1 = { policyId: BASE.id, revision: BASE.revision, digest: digestOf(BASE_BYTES) };
const COMPONENT = 'reference-host';
const PRINCIPALS = [
  { id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'] },
  { id: 'u-emp-a', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'] },
  { id: 'u-pap', kind: 'service', tenantId: 'org-a', active: true, membershipActive: true, roles: [], papPermissions: ['policy.publish', 'policy.activate'] },
];

let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'ak-reference-host-i09-'));
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sink = (o = {}) => createRetracedSink({ baseUrl: BASE_URL, allowHttp: true, projectId: PROJECT, token: TOKEN, fetch: globalThis.fetch, component: COMPONENT, ...o });
/** A clock that can be moved forward (to make a retried event due without waiting). */
const clock = () => {
  let offset = 0;
  return { now: () => Date.now() + offset, advance: (ms) => { offset += ms; } };
};
/** Pauses or unpauses a service of the stack (docker compose pause/unpause). */
function compose(...args) {
  const r = spawnSync('docker', ['compose', '-f', COMPOSE, ...args], { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] });
  assert.equal(r.status, 0, `docker compose ${args.join(' ')}: ${(r.stderr ?? '').trim().slice(0, 300)}`);
}
function query(path, sql, ...params) {
  const db = new Database(path, { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map((r) => ({ ...r }));
  } finally {
    db.close();
  }
}
const outbox = (path) => query(path, 'SELECT * FROM audit_outbox ORDER BY created_at, event_id');

/** A synthetic ticket event as the update transaction writes it (the shape of audit.test.mjs). */
const ticketEvent = (eventId, { tenantId = 'org-a', resourceId = 't-1', subjectId = 'u-agent' } = {}) => ({
  eventId, type: 'ticket.update', occurredAt: new Date().toISOString(),
  scope: { tenantId, resourceType: 'Ticket', resourceId },
  decision: { subjectId, subjectKind: 'human', action: 'update', policyRef: { id: R1.policyId, revision: R1.revision, digest: R1.digest }, outcome: 'allow' },
  operation: { operationId: `op-${eventId}`, decisionId: `d-${eventId}`, status: 'committed', resourceVersion: '2', changedFields: ['title'] },
});
/** A new database whose outbox holds the given events. */
function outboxDb(events) {
  const path = join(dir, `${randomUUID()}.sqlite`);
  createDatabase(path, { tenants: { 'org-a': 1, 'org-b': 1 } });
  const db = new Database(path);
  try {
    const insert = db.prepare('INSERT INTO audit_outbox (event_id, tenant_id, created_at, event) VALUES (?, ?, ?, ?)');
    events.forEach((e, i) => insert.run(e.eventId, e.scope.tenantId, new Date(Date.now() + i).toISOString(), JSON.stringify(e)));
  } finally {
    db.close();
  }
  return path;
}

// ---- Retraced's read side (publisher GraphQL and the viewer flow) ----

const NODE = 'id action crud created received is_failure is_anonymous component version external_id description source_ip group { id } actor { id name } target { id type } fields { key value }';
/** A search node with its fields as an object. */
const nodeOf = (n) => ({ ...n, fields: Object.fromEntries((n.fields ?? []).map(({ key, value }) => [key, value])) });

async function graphql(url, authorization, q) {
  const res = await fetch(url, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify({ query: 'query ($q: String!) { search(query: $q, last: 50) { totalCount edges { node { ' + NODE + ' } } } }', variables: { q } }) });
  const body = await res.text();
  if (res.status !== 200) return { status: res.status, nodes: [] };
  return { status: 200, nodes: JSON.parse(body).data.search.edges.map((e) => nodeOf(e.node)) };
}
/** The publisher's search (the whole project, every group). */
const publisherSearch = (q) => graphql(`${BASE_URL}/publisher/v1/project/${encodeURIComponent(PROJECT)}/graphql`, `token=${TOKEN}`, q);
/**
 * The stored events whose fields.eventId is exactly `eventId`. Retraced's PostgreSQL search has no
 * field filter for `fields`: the free-text term goes through to_tsvector('english', doc), which also
 * matches other events (a search for "e-1" finds "e-1-2"), so the match is made exact here.
 */
async function storedEvents(eventId) {
  const r = await publisherSearch(eventId);
  assert.equal(r.status, 200);
  return r.nodes.filter((n) => n.fields.eventId === eventId);
}
/** The reader's deduplication: one stored event per fields.eventId (the first received). */
function dedupeByEventId(nodes) {
  const byId = new Map();
  for (const n of [...nodes].sort((a, b) => a.received.localeCompare(b.received) || a.id.localeCompare(b.id))) {
    if (!byId.has(n.fields.eventId)) byId.set(n.fields.eventId, n);
  }
  return [...byId.values()];
}
/** Polls until `fn` returns a truthy value; returns it with the time it took. */
async function waitFor(fn, { timeoutMs = 30_000, intervalMs = 200 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return { value: v, ms: Date.now() - t0 };
    if (Date.now() - t0 > timeoutMs) throw new Error(`not within ${timeoutMs} ms`);
    await sleep(intervalMs);
  }
}
const searchable = (eventId, n = 1) => waitFor(async () => {
  const s = await storedEvents(eventId);
  return s.length >= n ? s : undefined;
});

/** A viewer descriptor (the publisher API's viewertoken), as the host would ask for a group's viewer. */
async function viewerToken(params) {
  const res = await fetch(`${BASE_URL}/publisher/v1/project/${encodeURIComponent(PROJECT)}/viewertoken?${new URLSearchParams(params)}`, { headers: { authorization: `token=${TOKEN}` } });
  assert.ok(res.status === 200 || res.status === 201, `viewertoken: ${res.status}`);
  return (await res.json()).token;
}
/** Exchanges a viewer descriptor for a viewer session (the token the viewer's searches carry). */
async function viewerSession(descriptor) {
  const res = await fetch(`${BASE_URL}/viewer/v1/viewersession`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: descriptor }) });
  const body = await res.text();
  return { status: res.status, token: res.status === 200 ? JSON.parse(body).token : undefined };
}
const viewerSearch = (session, q) => graphql(`${BASE_URL}/viewer/v1/graphql`, session, q);

// ---- The tests ----

test('I09 delivery: a ticket update, a publish and an activation committed by the host are stored by Retraced as sent, once each, with the receipt Retraced returned', { skip }, async (t) => {
  const path = join(dir, 'e2e.sqlite');
  createDatabase(path, {
    tickets: [{ tenant_id: 'org-a', id: 't-1', version: 1, owner_id: 'u-emp-a', restricted: 0, status: 'open', priority: 2, title: 'title t-1', internal_note: 'NOTE-SECRET t-1' }],
    tenants: { 'org-a': 1, 'org-b': 1 },
    principals: principalRecords(PRINCIPALS),
    policies: [{ tenantId: 'org-a', policyId: BASE.id, revision: BASE.revision, document: BASE_BYTES, catalogDigest: CATALOG_DIGEST, active: true }],
  });
  const store = openTicketStore(path);
  const directory = openDirectory(path);
  const writer = openTicketWriter(path);
  const source = openPolicySource(path, { catalogPath, profiles: { 'org-a': profilePath } });
  const admin = openPolicyAdmin(path);
  const host = createHost({ policies: source.policies, protections: source.protections, store, directory, writer, pap: { source, admin } });
  const base = await host.listen();
  const logs = [];
  const delivery = openOutboxDelivery(path, { sink: sink(), log: (e) => logs.push(e) });
  try {
    const call = async (method, p, who, body) => {
      const res = await fetch(`${base}${p}`, { method, headers: { authorization: `Bearer ${directory.createSession(who)}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
    assert.equal((await call('PATCH', '/v1/tickets/t-1', 'u-agent', { operationId: `op-${randomUUID()}`, expectedVersion: '1', patch: { title: 'SECRET-TITLE' } })).status, 200);
    const d2 = structuredClone(BASE);
    d2.revision = 2;
    const text = JSON.stringify(d2, null, 2);
    const R2 = { policyId: BASE.id, revision: 2, digest: digestOf(Buffer.from(text, 'utf8')) };
    assert.equal((await call('POST', '/v1/policies', 'u-pap', { operationId: `op-${randomUUID()}`, document: text })).status, 200);
    assert.equal((await call('PUT', '/v1/policies/active', 'u-pap', { operationId: `op-${randomUUID()}`, expected: R1, target: R2 })).status, 200);

    assert.deepEqual(await delivery.runOnce(), { claimed: 3, delivered: 3, retry: 0, dead_letter: 0, released: 0, claim_lost: 0, busy: false });
    assert.deepEqual(delivery.counts(), { delivered: 3, dead: 0, pending: 0 });
    for (const row of outbox(path)) {
      const event = JSON.parse(row.event);
      const sent = retracedEventOf(event, { component: COMPONENT });
      const { value: [stored], ms } = await searchable(row.event_id);
      t.diagnostic(`${event.type}: searchable ${ms} ms after delivery`);
      assert.equal((await storedEvents(row.event_id)).length, 1, 'stored once');
      // The receipt the adapter kept is Retraced's ID of the stored event.
      assert.equal(row.delivered_ref, stored.id);
      assert.match(stored.id, /^[0-9a-f]{32}$/);
      // Stored as sent: the scope, the actor, the fields (every key and value), the flags.
      assert.deepEqual(
        [stored.action, stored.crud, stored.group, stored.actor, stored.target, stored.is_failure, stored.is_anonymous, stored.component, stored.fields],
        [sent.action, sent.crud, { id: sent.group.id }, sent.actor, sent.target, sent.is_failure, false, COMPONENT, sent.fields],
      );
      // Nothing the adapter does not send: no description, source IP, external ID or version.
      assert.deepEqual([stored.description, stored.source_ip, stored.external_id, stored.version], [null, null, null, null]);
      // Retraced keeps `created` to the second (the event's occurredAt has milliseconds).
      assert.equal(Date.parse(stored.created), Math.floor(Date.parse(event.occurredAt) / 1000) * 1000);
      // No value, document or token in what Retraced stores.
      const all = JSON.stringify(stored);
      for (const secret of ['SECRET-TITLE', 'NOTE-SECRET', '"grants"', TOKEN]) assert.ok(!all.includes(secret), secret);
    }
    assert.deepEqual(logs.map((l) => l.result), ['delivered', 'delivered', 'delivered']);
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

test('I09 viewer scope: a viewer token for one group sees only that group\'s events (and a target-scoped one only that target\'s); the publisher\'s search sees every group', { skip }, async (t) => {
  const a1 = ticketEvent(randomUUID(), { tenantId: 'org-a', resourceId: 't-1' });
  const a2 = ticketEvent(randomUUID(), { tenantId: 'org-a', resourceId: 't-2' });
  const b1 = ticketEvent(randomUUID(), { tenantId: 'org-b', resourceId: 't-1' });
  const ours = new Set([a1.eventId, a2.eventId, b1.eventId]);
  const path = outboxDb([a1, a2, b1]);
  const delivery = openOutboxDelivery(path, { sink: sink() });
  try {
    assert.equal((await delivery.runOnce()).delivered, 3);
  } finally {
    delivery.close();
  }
  for (const e of [a1, a2, b1]) await searchable(e.eventId);
  // The publisher key searches the whole project: a group is not a filter of the publisher's search.
  const all = (await publisherSearch('')).nodes.filter((n) => ours.has(n.fields.eventId));
  assert.deepEqual(new Set(all.map((n) => n.fields.eventId)), ours);

  const seen = async (session, q = '') => {
    const r = await viewerSearch(session, q);
    assert.equal(r.status, 200);
    return r.nodes;
  };
  const sessionA = (await viewerSession(await viewerToken({ group_id: 'org-a', actor_id: 'viewer-a' }))).token;
  const sessionB = (await viewerSession(await viewerToken({ group_id: 'org-b', actor_id: 'viewer-b' }))).token;
  const t1 = retracedTargetIdOf(a1.scope); // org-a/Ticket/t-1
  const sessionA1 = (await viewerSession(await viewerToken({ group_id: 'org-a', actor_id: 'viewer-a1', target_id: t1 }))).token;
  for (const s of [sessionA, sessionB, sessionA1]) assert.equal(typeof s, 'string');

  // Group org-a: every event it sees is org-a's (Retraced's own "viewed the audit log" events
  // included), and among ours exactly a1 and a2. A query naming org-b or b1 finds nothing of org-b.
  for (const q of ['', 'group.id:org-b', b1.eventId, `target.id:${retracedTargetIdOf(b1.scope)}`]) {
    const nodes = await seen(sessionA, q);
    assert.ok(nodes.every((n) => n.group.id === 'org-a'), `org-a viewer, query "${q}"`);
  }
  assert.deepEqual(new Set((await seen(sessionA)).filter((n) => ours.has(n.fields.eventId)).map((n) => n.fields.eventId)), new Set([a1.eventId, a2.eventId]));
  assert.equal((await seen(sessionA, b1.eventId)).filter((n) => n.fields.eventId === b1.eventId).length, 0);
  // Group org-b: only b1 among ours, nothing of org-a.
  const bNodes = await seen(sessionB);
  assert.ok(bNodes.every((n) => n.group.id === 'org-b'));
  assert.deepEqual(bNodes.filter((n) => ours.has(n.fields.eventId)).map((n) => n.fields.eventId), [b1.eventId]);
  // Group org-a, target org-a/Ticket/t-1: only a1 (not a2 on t-2, not b1 on org-b's t-1).
  const a1Nodes = await seen(sessionA1);
  assert.ok(a1Nodes.every((n) => n.group.id === 'org-a' && n.target.id === t1));
  assert.deepEqual(a1Nodes.filter((n) => ours.has(n.fields.eventId)).map((n) => n.fields.eventId), [a1.eventId]);
  // A viewer's search is itself audited by Retraced, in the viewer's group, under the viewer's actor.
  const { value: viewed } = await waitFor(async () => {
    const v = (await seen(sessionB)).filter((n) => n.actor.id === 'viewer-b');
    return v.length > 0 ? v : undefined;
  });
  assert.ok(viewed.every((n) => n.group.id === 'org-b' && n.crud === 'r' && n.fields.eventId === undefined));
  t.diagnostic(`a viewer's search is stored as "${viewed[0].action}" (crud r) in the viewer's group`);

  // The tokens are not interchangeable: a viewer session is refused by the publisher API, and a
  // viewer search without a session, or with a forged one, gets nothing.
  assert.equal((await graphql(`${BASE_URL}/publisher/v1/project/${encodeURIComponent(PROJECT)}/graphql`, `token=${sessionA}`, '')).status, 401);
  const none = await viewerSearch('', '');
  const forged = await viewerSearch(`${sessionA.slice(0, -4)}AAAA`, '');
  assert.notEqual(none.status, 200);
  assert.notEqual(forged.status, 200);
  t.diagnostic(`viewer search without a session: ${none.status}; with a forged session: ${forged.status}`);
  // A viewer descriptor is not single-use: it opens a second session while it is fresh (5 minutes).
  const descriptor = await viewerToken({ group_id: 'org-a', actor_id: 'viewer-a2' });
  assert.equal((await viewerSession(descriptor)).status, 200);
  assert.equal((await viewerSession(descriptor)).status, 200);
  assert.equal((await viewerSession(randomUUID().replaceAll('-', ''))).status, 401);
});

test('I09 why the target ID is qualified (ADR-048): Retraced keeps one target per ID in an environment, across groups, with the type of the first event; qualified IDs keep each scope\'s type', { skip }, async () => {
  const id = randomUUID();
  // Bare IDs, sent straight to the Publisher API: a Ticket in org-a, then a Project with the same ID in org-b.
  const post = async (body) => {
    const res = await fetch(`${BASE_URL}/publisher/v1/project/${encodeURIComponent(PROJECT)}/event`, { method: 'POST', headers: { authorization: `token=${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(res.status, 201);
    await res.text();
  };
  const raw = (eventId, group, type) => ({ action: 'probe.update', crud: 'u', group: { id: group }, actor: { id: 'u-probe', name: 'u-probe' }, target: { id: `bare-${id}`, type }, is_anonymous: false, is_failure: false, fields: { eventId } });
  await post(raw(`${id}-1`, 'org-a', 'Ticket'));
  await searchable(`${id}-1`);
  await post(raw(`${id}-2`, 'org-b', 'Project'));
  const { value: [second] } = await searchable(`${id}-2`);
  assert.deepEqual([second.group.id, second.target.id, second.target.type], ['org-b', `bare-${id}`, 'Ticket'], 'stored with the first event\'s type');
  // Through the adapter: the same resource ID in two types and two tenants keeps each type.
  const events = [
    { ...ticketEvent(randomUUID(), { tenantId: 'org-a', resourceId: id }) },
    { ...ticketEvent(randomUUID(), { tenantId: 'org-b', resourceId: id }), scope: { tenantId: 'org-b', resourceType: 'Project', resourceId: id } },
  ];
  const path = outboxDb(events);
  const delivery = openOutboxDelivery(path, { sink: sink() });
  try {
    assert.equal((await delivery.runOnce()).delivered, 2);
  } finally {
    delivery.close();
  }
  for (const e of events) {
    const { value: [stored] } = await searchable(e.eventId);
    assert.deepEqual([stored.group.id, stored.target.id, stored.target.type], [e.scope.tenantId, retracedTargetIdOf(e.scope), e.scope.resourceType]);
  }
});

test('I09 the same fields.eventId twice: Retraced stores both, as two events with their own IDs and hashes; the reader deduplicates on fields.eventId', { skip }, async (t) => {
  // The lost result of audit.test.mjs, against the real server: the send reaches Retraced, then the
  // worker dies before marking it; after the lease the next worker sends the same event again.
  const e = ticketEvent(randomUUID());
  const path = outboxDb([e]);
  const c = clock();
  const real = sink();
  const receipts = [];
  const recording = { deliver: async (event, o) => { const r = await real.deliver(event, o); receipts.push(r); return r; } };
  const dying = { deliver: async (event, o) => { await recording.deliver(event, o); return new Promise(() => {}); } };
  const a = openOutboxDelivery(path, { sink: dying, now: c.now, leaseMs: 60_000 });
  a.runOnce().catch(() => {});
  await waitFor(() => receipts.length === 1, { intervalMs: 20 });
  a.close();
  const b = openOutboxDelivery(path, { sink: recording, now: c.now, leaseMs: 60_000 });
  try {
    assert.equal((await b.runOnce()).claimed, 0, 'still leased');
    c.advance(60_000);
    assert.equal((await b.runOnce()).delivered, 1);
  } finally {
    b.close();
  }
  assert.deepEqual(receipts.map((r) => r.status), ['delivered', 'delivered']);
  const [r1, r2] = receipts.map((r) => r.receipt);
  assert.notEqual(r1.id, r2.id);
  // Unlike the mock (I1-07), Retraced's hash covers its own event ID, so the same bytes get two hashes.
  assert.notEqual(r1.hash, r2.hash);
  const { value: stored } = await searchable(e.eventId, 2);
  assert.equal(stored.length, 2, 'Retraced has no idempotency key: both are stored');
  assert.deepEqual(new Set(stored.map((n) => n.id)), new Set([r1.id, r2.id]));
  assert.deepEqual(stored[0].fields, stored[1].fields);
  assert.equal(outbox(path)[0].delivered_ref, r2.id);
  // The reader keeps one per fields.eventId.
  const kept = dedupeByEventId(stored);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].fields.eventId, e.eventId);
  t.diagnostic(`stored ${stored.length} events for one fields.eventId; the reader keeps 1`);
});

test('I09 unknown result (I1-07 #2): an accepted event is not searchable until Retraced has processed it, so a search before resending cannot tell "not stored" from "not yet processed"', { skip }, async (t) => {
  const e = ticketEvent(randomUUID());
  const path = outboxDb([e]);
  const delivery = openOutboxDelivery(path, { sink: sink() });
  compose('pause', 'processor');
  let paused = true;
  try {
    assert.equal((await delivery.runOnce()).delivered, 1); // 201 with a receipt
    const ref = outbox(path)[0].delivered_ref;
    assert.match(ref, /^[0-9a-f]{32}$/);
    // Accepted and receipted, yet for 3 s not found: the event waits in Retraced's backlog.
    for (let i = 0; i < 6; i++) {
      assert.deepEqual(await storedEvents(e.eventId), []);
      await sleep(500);
    }
    compose('unpause', 'processor');
    paused = false;
    const { value: [stored], ms } = await searchable(e.eventId);
    assert.equal(stored.id, ref);
    t.diagnostic(`searchable ${ms} ms after the processor resumed`);
  } finally {
    if (paused) compose('unpause', 'processor');
    delivery.close();
  }
});

test('I09 unknown result (I1-07 #2): a send that times out may still be stored; it is retried with the same event ID, and the reader\'s deduplication leaves one', { skip }, async (t) => {
  const e = ticketEvent(randomUUID());
  const path = outboxDb([e]);
  const c = clock();
  const logs = [];
  const delivery = openOutboxDelivery(path, { sink: sink(), now: c.now, random: () => 0, deliveryTimeoutMs: 1_000, leaseMs: 5_000, log: (x) => logs.push(x) });
  compose('pause', 'api');
  let paused = true;
  try {
    // The API's process is frozen: the connection is accepted, the request is never answered.
    assert.deepEqual(await delivery.runOnce(), { claimed: 1, delivered: 0, retry: 1, dead_letter: 0, released: 0, claim_lost: 0, busy: false });
    assert.deepEqual([outbox(path)[0].last_error, outbox(path)[0].attempts], ['timeout', 1]);
    compose('unpause', 'api');
    paused = false;
    // The timed-out request, already received, may or may not be processed by Retraced.
    await sleep(5_000);
    const before = (await storedEvents(e.eventId)).length;
    t.diagnostic(`after the timeout and the unpause: ${before} stored event(s) with this fields.eventId`);
    c.advance(60_000);
    assert.equal((await delivery.runOnce()).delivered, 1);
    const ref = outbox(path)[0].delivered_ref;
    const { value: stored } = await searchable(e.eventId, before + 1);
    assert.ok(stored.some((n) => n.id === ref));
    assert.equal(dedupeByEventId(stored).length, 1);
    assert.deepEqual(logs.map((l) => l.result), ['retry', 'delivered']);
    t.diagnostic(`stored ${stored.length} event(s) for one fields.eventId; the reader keeps 1`);
  } finally {
    if (paused) compose('unpause', 'api');
    delivery.close();
  }
});

test('I09 real answers are classified as in the mock contract: a wrong key and an unknown project are 401 (a retry, unauthorized); nothing is stored', { skip }, async () => {
  const e = ticketEvent(randomUUID());
  const signal = AbortSignal.timeout(10_000);
  assert.deepEqual(await sink({ token: `x${TOKEN}` }).deliver(e, { signal }), { status: 'retry', reason: 'unauthorized' });
  assert.deepEqual(await sink({ projectId: 'no-such-project' }).deliver(e, { signal }), { status: 'retry', reason: 'unauthorized' });
  await sleep(3_000);
  assert.deepEqual(await storedEvents(e.eventId), []);
});
