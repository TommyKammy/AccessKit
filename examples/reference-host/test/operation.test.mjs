// I1-05 (acceptance I06, I07; 03 §4, 05 §3, 06 S17; ADR-041; INV-15): operation receipts and the
// audit outbox of the reference host, over real loopback HTTP on a real SQLite file. Every
// committed update writes its business change, its receipt and its audit event in one transaction;
// the same operation sent again (the answer lost, or 503) is answered from its receipt and never
// applied twice; the same operation ID with other content is a conflict. Synthetic data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Database } from 'node:sqlite';
import { createDatabase, openTicketStore } from '../src/db.mjs';
import { openDirectory, principalRecords } from '../src/directory.mjs';
import { activatePolicy, activateProtection } from '../src/policy.mjs';
import { createHost } from './fixture-host.mjs';
import { openTicketWriter } from '../src/write.mjs';
import { forGateway, gatewayToken, testIdentity } from './idp.mjs';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../../../docs/plan/v0.1/fixtures');
const config = join(dirname(fileURLToPath(import.meta.url)), '../config');

const PRINCIPALS = [
  { id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'] },
  { id: 'u-agent2', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'] }, // changed in tests
  { id: 'u-admin', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['admin'] },
  { id: 'u-emp-a', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'] },
  { id: 'u-other', kind: 'human', tenantId: 'org-b', active: true, membershipActive: true, roles: ['admin'] },
];
const row = (tenant_id, id, o = {}) => ({
  tenant_id, id, version: 1, owner_id: 'u-emp-a', restricted: 0, status: 'open', priority: 2,
  title: `title ${id}`, internal_note: `NOTE-SECRET ${id}`, ...o,
});
const IDS = ['o-event', 'o-many', 'o-atomic', 'o-atomic2', 'o-lost', 'o-conflict', 'o-moved', 'o-race', 'o-parallel', 'o-space', 'o-interleave', 'o-revoked-read', 'o-revoked-commit', 'o-revoked-conflict', 'o-closing',
  'o-visible', 'o-restart', 'o-refused', 'o-unknown'];
const ROWS = [...IDS.map((id) => row('org-a', id)), row('org-b', 'o-event', { owner_id: 'u-other' })];

let dir, path, store, directory, writer, host, base, logs, policy, policies, protections;
const tokens = {};

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ak-reference-host-op-'));
  path = join(dir, 'tickets.sqlite');
  createDatabase(path, { tickets: ROWS, tenants: { 'org-a': 1, 'org-b': 1 }, principals: principalRecords(PRINCIPALS) });
  store = openTicketStore(path);
  directory = openDirectory(path);
  writer = openTicketWriter(path);
  policy = activatePolicy(join(fixtures, 'policy.example.json'), join(fixtures, 'catalog.example.json'));
  policies = new Map([[policy.tenantId, policy.compiled]]);
  protections = new Map([[policy.tenantId, activateProtection(policy.compiled, join(config, 'ticket-read.profile.json'))]]);
  logs = [];
  host = createHost({ identity: testIdentity(), policies, protections, store, directory, writer, log: (e) => logs.push(e) });
  base = await host.listen();
  for (const p of PRINCIPALS) tokens[p.id] = directory.createSession(p.id);
});

after(async () => {
  await host.close();
  store.close();
  writer.close();
  directory.close();
  rmSync(dir, { recursive: true, force: true });
});

// G1-03d: a GET or PATCH under /v1/tickets/ is the Gateway's: the session's principal sends a bearer token (JWT) there.
const bearerOf = async (method, path, token) => (forGateway(method, path) ? gatewayToken(directory, token) : token);
async function send(url, path_, who, { method = 'GET', body } = {}) {
  const headers = who === undefined ? {} : { authorization: `Bearer ${await bearerOf(method, path_, tokens[who] ?? who)}` };
  const init = { method, headers };
  if (body !== undefined) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
    headers['content-type'] = 'application/json';
  }
  const res = await fetch(`${url}${path_}`, init);
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, body: text === '' ? undefined : JSON.parse(text) };
}
const patchAt = (url) => (id, who, body) => send(url, `/v1/tickets/${id}`, who, { method: 'PATCH', body });
const patch = (id, who, body) => send(base, `/v1/tickets/${id}`, who, { method: 'PATCH', body });
const operation = (opId, who, url = base) => send(url, `/v1/operations/${encodeURIComponent(opId)}`, who);
const op = () => `op-${randomUUID()}`;

/** Rows read on a connection of their own. */
function query(sql, ...params) {
  const db = new Database(path, { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map((r) => ({ ...r }));
  } finally {
    db.close();
  }
}
const ticket = (id) => query("SELECT * FROM tickets WHERE tenant_id = 'org-a' AND id = ?", id)[0];
const receiptsOf = (id) => query("SELECT * FROM operation_receipts WHERE tenant_id = 'org-a' AND resource_id = ? ORDER BY resource_version", id);
const eventsOf = (id) => query("SELECT * FROM audit_outbox WHERE json_extract(event, '$.scope.resourceId') = ? ORDER BY created_at, json_extract(event, '$.operation.resourceVersion')", id);

async function withHost(deps, fn) {
  const h = createHost({ identity: testIdentity(), policies, protections, store, directory, writer, log: (e) => logs.push(e), ...deps });
  const url = await h.listen();
  try {
    return await fn(patchAt(url), url);
  } finally {
    await h.close();
  }
}

test('I06: a committed update writes one audit event and one receipt with it; the event holds the decision and the operation, never a value', async () => {
  const opId = op();
  logs.length = 0;
  const r = await patch('o-event', 'u-agent', { operationId: opId, expectedVersion: '1', patch: { title: 'SECRET-TITLE', status: 'resolved' } });
  assert.equal(r.status, 200);
  const [receipt] = receiptsOf('o-event');
  const [stored] = eventsOf('o-event');
  assert.equal(receiptsOf('o-event').length, 1);
  assert.equal(eventsOf('o-event').length, 1);
  assert.equal(receipt.event_id, stored.event_id);
  assert.equal(stored.tenant_id, 'org-a');
  assert.equal(stored.attempts, 0);
  assert.equal(stored.delivered_at, null);
  assert.deepEqual(
    { ...receipt, fingerprint: receipt.fingerprint.slice(0, 7), committed_at: typeof receipt.committed_at, event_id: typeof receipt.event_id },
    { tenant_id: 'org-a', principal_id: 'u-agent', operation_id: opId, purpose: 'ticket.update', fingerprint: 'sha256:', status: 'committed',
      resource_type: 'Ticket', resource_id: 'o-event', resource_version: 2, committed_at: 'string', event_id: 'string' },
  );
  const event = JSON.parse(stored.event);
  assert.deepEqual(event, {
    eventId: stored.event_id,
    type: 'ticket.update',
    occurredAt: receipt.committed_at,
    scope: { tenantId: 'org-a', resourceType: 'Ticket', resourceId: 'o-event' },
    decision: {
      subjectId: 'u-agent', subjectKind: 'human', action: 'update',
      policyRef: { id: policy.compiled.policyRef.id, revision: policy.compiled.policyRef.revision, digest: policy.compiled.policyRef.digest },
      outcome: 'allow',
    },
    operation: { operationId: opId, decisionId: event.operation.decisionId, status: 'committed', resourceVersion: '2', changedFields: ['title', 'status'] },
  });
  assert.match(event.operation.decisionId, /^[0-9a-f-]{36}$/);
  assert.equal(stored.created_at, receipt.committed_at);
  assert.equal(r.body.receipt.committedAt, receipt.committed_at);
  // No value of the request or the row: not the patch, not the title, not the note, not the status.
  for (const value of ['SECRET-TITLE', 'resolved', 'NOTE-SECRET', 'open', 'u-emp-a']) assert.ok(!stored.event.includes(value), value);
  // The other tenant's ticket with the same ID: no event, no receipt.
  assert.equal(query("SELECT count(*) AS n FROM operation_receipts WHERE tenant_id = 'org-b'")[0].n, 0);
  // The log: never the operation ID.
  assert.ok(!JSON.stringify(logs).includes(opId));
});

test('I06: every committed update has exactly one event and one receipt; refused and rejected ones have none', async () => {
  const N = 10;
  for (let i = 0; i < N; i++) {
    const r = await patch('o-many', i % 2 === 0 ? 'u-agent' : 'u-admin', { operationId: op(), expectedVersion: String(i + 1), patch: { title: `t${i}` } });
    assert.equal(r.status, 200);
  }
  // Refused (no grant), rejected (version conflict, rules), invalid patch: nothing written.
  assert.equal((await patch('o-many', 'u-emp-a', { operationId: op(), expectedVersion: String(N + 1), patch: { title: 'x' } })).status, 404);
  assert.equal((await patch('o-many', 'u-agent', { operationId: op(), expectedVersion: '1', patch: { title: 'x' } })).status, 409);
  assert.equal((await patch('o-many', 'u-agent', { operationId: op(), expectedVersion: String(N + 1), patch: { status: 'deleted' } })).status, 400);
  assert.equal((await patch('o-many', 'u-agent', { operationId: op(), expectedVersion: String(N + 1), patch: { ownerId: 'u-agent' } })).status, 400);
  const receipts = receiptsOf('o-many');
  const events = eventsOf('o-many');
  assert.equal(ticket('o-many').version, N + 1);
  assert.deepEqual(receipts.map((r) => r.resource_version), Array.from({ length: N }, (_, i) => i + 2));
  assert.equal(events.length, N);
  assert.deepEqual(new Set(events.map((e) => e.event_id)), new Set(receipts.map((r) => r.event_id)));
  for (const r of receipts) {
    const e = JSON.parse(events.find((x) => x.event_id === r.event_id).event);
    assert.deepEqual([e.operation.operationId, e.operation.resourceVersion, e.decision.subjectId], [r.operation_id, String(r.resource_version), r.principal_id]);
  }
});

test('I06: an audit event and its scope never change and are never deleted; only the delivery state may change. Receipts never change', () => {
  const db = new Database(path);
  try {
    const [e] = eventsOf('o-event');
    const raises = (sql, re) => assert.throws(() => db.exec(sql), re, sql);
    raises(`UPDATE audit_outbox SET event = json_set(event, '$.scope.tenantId', 'org-b') WHERE event_id = '${e.event_id}'`, /never change/);
    raises(`UPDATE audit_outbox SET tenant_id = 'org-b' WHERE event_id = '${e.event_id}'`, /never change/);
    raises(`UPDATE audit_outbox SET created_at = 'x' WHERE event_id = '${e.event_id}'`, /never change/);
    raises(`UPDATE audit_outbox SET event_id = 'other' WHERE event_id = '${e.event_id}'`, /never change/);
    raises(`DELETE FROM audit_outbox WHERE event_id = '${e.event_id}'`, /never deleted/);
    raises(`INSERT OR REPLACE INTO audit_outbox (event_id, tenant_id, created_at, event) VALUES ('${e.event_id}', 'org-a', 'x', '{}')`, /inserted once/);
    raises(`UPDATE operation_receipts SET resource_version = 9 WHERE event_id = '${e.event_id}'`, /never changes/);
    raises(`DELETE FROM operation_receipts WHERE event_id = '${e.event_id}'`, /never deleted/);
    raises(`INSERT OR REPLACE INTO operation_receipts SELECT * FROM operation_receipts WHERE event_id = '${e.event_id}'`, /inserted once/);
    // PR #23 review: another operation key with the same event ID. With recursive_triggers off (this
    // bare connection), REPLACE would delete the original receipt through the UNIQUE event_id
    // without running the delete guard.
    raises(`INSERT OR REPLACE INTO operation_receipts SELECT tenant_id, principal_id, 'op-other-key', purpose, fingerprint, status, resource_type, resource_id, resource_version, committed_at, event_id FROM operation_receipts WHERE event_id = '${e.event_id}'`, /inserted once/);
    assert.equal(query(`SELECT count(*) AS n FROM operation_receipts WHERE event_id = '${e.event_id}'`)[0].n, 1);
    raises("INSERT INTO audit_outbox (event_id, tenant_id, created_at, event) VALUES ('e-bad', 'org-a', 'x', 'not json')", /CHECK/);
    // The delivery state (I1-07) can change.
    db.exec(`UPDATE audit_outbox SET attempts = attempts + 1, delivered_at = 'now' WHERE event_id = '${e.event_id}'`);
    assert.equal(eventsOf('o-event')[0].attempts, 1);
    assert.equal(eventsOf('o-event')[0].event, e.event);
  } finally {
    db.close();
  }
});

test('INV-15: if the audit event or the receipt cannot be written, the business change is rolled back with it (503; nothing committed)', async () => {
  for (const [id, table] of [['o-atomic', 'audit_outbox'], ['o-atomic2', 'operation_receipts']]) {
    const rw = new Database(path);
    rw.exec(`CREATE TRIGGER test_fail BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'test: cannot write'); END`);
    const opId = op();
    const body = { operationId: opId, expectedVersion: '1', patch: { status: 'closed' } };
    try {
      logs.length = 0;
      const r = await patch(id, 'u-agent', body);
      assert.equal(r.status, 503, table);
      assert.equal(logs.at(-1).result, 'commit_unknown');
    } finally {
      rw.exec('DROP TRIGGER test_fail');
      rw.close();
    }
    assert.deepEqual({ ...ticket(id) }, row('org-a', id), table);
    assert.equal(receiptsOf(id).length, 0);
    assert.equal(eventsOf(id).length, 0);
    // Not committed: the operation is unknown, and sending it again commits it once.
    assert.equal((await operation(opId, 'u-agent')).status, 404);
    const again = await patch(id, 'u-agent', body);
    assert.equal(again.status, 200);
    assert.equal(ticket(id).version, 2);
    assert.equal(receiptsOf(id).length, 1);
    assert.equal(eventsOf(id).length, 1);
  }
});

test('I07: the answer lost after the commit: the operation reads as committed, and sending it again returns the same receipt without a second change', async () => {
  // The commit succeeds, then the host fails before answering: the client sees 503 (outcome unknown).
  const loseAnswer = { ...writer, updateTicket: (u) => { const out = writer.updateTicket(u); if (out.status === 'committed') throw new Error('connection reset'); return out; } };
  const opId = op();
  const body = { operationId: opId, expectedVersion: '1', patch: { status: 'resolved', title: 'lost and found' } };
  await withHost({ writer: loseAnswer }, async (patch2) => {
    const r = await patch2('o-lost', 'u-agent', body);
    assert.equal(r.status, 503);
  });
  assert.equal(ticket('o-lost').version, 2);
  // The client reads the operation.
  const o = await operation(opId, 'u-agent');
  assert.equal(o.status, 200);
  assert.deepEqual(Object.keys(o.body), ['receipt']);
  assert.deepEqual({ ...o.body.receipt, committedAt: undefined }, {
    operationId: opId, purpose: 'ticket.update', status: 'committed', resourceType: 'Ticket', resourceId: 'o-lost', resourceVersion: '2', committedAt: undefined,
  });
  // ... or sends the same request again: the same receipt, the ticket as it is, no second change.
  logs.length = 0;
  const again = await patch('o-lost', 'u-agent', body);
  assert.equal(again.status, 200);
  assert.deepEqual(again.body.receipt, o.body.receipt);
  assert.deepEqual(again.body.item, { id: 'o-lost', title: 'lost and found', status: 'resolved', internalNote: 'NOTE-SECRET o-lost' });
  assert.equal(again.headers.get('etag'), '"2"');
  assert.deepEqual(logs.map((e) => e.result), ['replayed']);
  // And once more, with the keys (of the body and of the patch) in another order: the same content.
  const reordered = await patch('o-lost', 'u-agent', JSON.stringify({ patch: { title: 'lost and found', status: 'resolved' }, expectedVersion: '1', operationId: opId }));
  assert.equal(reordered.status, 200);
  assert.deepEqual(reordered.body.receipt, o.body.receipt);
  assert.equal(ticket('o-lost').version, 2);
  assert.equal(receiptsOf('o-lost').length, 1);
  assert.equal(eventsOf('o-lost').length, 1);
});

test('I07: the same operation ID with other content is 409 operation_conflict and changes nothing', async () => {
  const opId = op();
  assert.equal((await patch('o-conflict', 'u-agent', { operationId: opId, expectedVersion: '1', patch: { status: 'resolved' } })).status, 200);
  const others = [
    { operationId: opId, expectedVersion: '1', patch: { status: 'closed' } }, // another value
    { operationId: opId, expectedVersion: '1', patch: { status: 'resolved', title: 'x' } }, // another field
    { operationId: opId, expectedVersion: '2', patch: { status: 'resolved' } }, // another version
  ];
  for (const body of others) {
    const r = await patch('o-conflict', 'u-agent', body);
    assert.equal(r.status, 409, JSON.stringify(body));
    assert.deepEqual(Object.keys(r.body), ['code', 'correlationId']);
    assert.equal(r.body.code, 'operation_conflict');
  }
  // Another ticket under the same operation ID.
  assert.equal((await patch('o-moved', 'u-agent', { operationId: opId, expectedVersion: '1', patch: { status: 'resolved' } })).status, 409);
  assert.equal(ticket('o-conflict').version, 2);
  assert.equal(ticket('o-conflict').status, 'resolved');
  assert.equal(ticket('o-moved').version, 1);
  assert.equal(receiptsOf('o-conflict').length, 1);
});

test('I07: sent again after the ticket moved on, the operation is still answered from its receipt (not a version conflict)', async () => {
  const opId = op();
  const body = { operationId: opId, expectedVersion: '1', patch: { status: 'resolved' } };
  const first = await patch('o-moved', 'u-agent', body);
  assert.equal(first.status, 200);
  assert.equal((await patch('o-moved', 'u-admin', { operationId: op(), expectedVersion: '2', patch: { status: 'closed' } })).status, 200);
  const again = await patch('o-moved', 'u-agent', body);
  assert.equal(again.status, 200);
  assert.deepEqual(again.body.receipt, first.body.receipt); // committed at version 2
  assert.equal(again.body.item.status, 'closed'); // the ticket as it is now
  assert.equal(again.headers.get('etag'), '"3"');
  assert.equal(ticket('o-moved').version, 3);
});

test('I07: two runs of one operation commit once: the one that reaches the lock second finds the receipt in its transaction', async () => {
  // The same operation commits just before this run's transaction (it won the race).
  const raced = {
    ...writer,
    updateTicket: (u) => {
      const winner = writer.updateTicket({ ...u, record: { decisionId: randomUUID(), eventId: randomUUID(), at: new Date().toISOString() } });
      assert.equal(winner.status, 'committed');
      return writer.updateTicket(u);
    },
  };
  const opId = op();
  await withHost({ writer: raced }, async (patch2) => {
    logs.length = 0;
    const r = await patch2('o-race', 'u-agent', { operationId: opId, expectedVersion: '1', patch: { status: 'resolved' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.receipt.resourceVersion, '2');
    assert.deepEqual(logs.map((e) => [e.result, e.reason]), [['rejected', 'duplicate'], ['replayed', undefined]]);
  });
  assert.equal(ticket('o-race').version, 2);
  assert.equal(receiptsOf('o-race').length, 1);
  assert.equal(eventsOf('o-race').length, 1);
  // Two identical requests at once: both answered with the one receipt.
  const opId2 = op();
  const body = { operationId: opId2, expectedVersion: '2', patch: { title: 'parallel' } };
  const [a, b] = await Promise.all([patch('o-race', 'u-agent', body), patch('o-race', 'u-agent', body)]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.deepEqual(a.body.receipt, b.body.receipt);
  assert.equal(ticket('o-race').version, 3);
  assert.equal(receiptsOf('o-race').length, 2);
});

test('I07: the same operation committed by another run between this run\'s receipt lookup and its load is answered from the receipt, not 409 (PR #23 review)', async () => {
  // The winner (another host process, here a request to the main host) commits while the loser is
  // between its receipt lookup (nothing yet) and its load (which then sees the new version).
  const opId = op();
  const body = { operationId: opId, expectedVersion: '1', patch: { status: 'resolved' } };
  let winner;
  const slow = {
    ...store,
    find: async (tenant, id) => {
      if (winner === undefined && id === 'o-interleave') winner = await patch('o-interleave', 'u-agent', body);
      return store.find(tenant, id);
    },
  };
  await withHost({ store: slow }, async (patch2) => {
    logs.length = 0;
    const loser = await patch2('o-interleave', 'u-agent', body);
    assert.equal(winner.status, 200);
    assert.equal(loser.status, 200);
    assert.deepEqual(loser.body.receipt, winner.body.receipt);
    assert.ok(logs.some((e) => e.reason === 'duplicate'));
  });
  assert.equal(ticket('o-interleave').version, 2);
  assert.equal(receiptsOf('o-interleave').length, 1);
  // A real version conflict is still 409: other operation, stale expectedVersion.
  assert.equal((await patch('o-interleave', 'u-agent', { operationId: op(), expectedVersion: '1', patch: { status: 'closed' } })).status, 409);
});

test('I07: the same operation committed by another run, whose change makes this run\'s authorization fail, is answered from the receipt, not 404 (PR #23 review)', async () => {
  // A policy that permits updates only while the ticket is open. The winner closes the ticket
  // between the loser's receipt lookup (nothing yet) and its load; the loser's decision on the closed
  // ticket is a refusal, before any transaction.
  const doc = JSON.parse(readFileSync(join(fixtures, 'policy.example.json'), 'utf8'));
  doc.grants.find((g) => g.id === 'agent-update').conditions = [{ field: 'status', op: 'eq', value: 'open' }];
  const openOnly = join(dir, 'policy.open-only.json');
  writeFileSync(openOnly, JSON.stringify(doc));
  const p = activatePolicy(openOnly, join(fixtures, 'catalog.example.json'));
  const deps = {
    policies: new Map([[p.tenantId, p.compiled]]),
    protections: new Map([[p.tenantId, activateProtection(p.compiled, join(config, 'ticket-read.profile.json'))]]),
  };
  const opId = op();
  const body = { operationId: opId, expectedVersion: '1', patch: { status: 'closed' } };
  let winner;
  await withHost(deps, async (_, winnerUrl) => {
    let started = false;
    const slow = {
      ...store,
      find: async (tenant, id) => {
        if (!started && id === 'o-closing') {
          started = true;
          winner = await patchAt(winnerUrl)('o-closing', 'u-agent', body);
        }
        return store.find(tenant, id);
      },
    };
    await withHost({ ...deps, store: slow }, async (patch2) => {
      logs.length = 0;
      const loser = await patch2('o-closing', 'u-agent', body);
      assert.equal(winner.status, 200);
      assert.equal(loser.status, 200);
      assert.deepEqual(loser.body.receipt, winner.body.receipt);
      assert.equal(logs.at(-1).result, 'replayed');
    });
  });
  assert.equal(ticket('o-closing').version, 2);
  assert.equal(receiptsOf('o-closing').length, 1);
  // Another operation on the closed ticket is still refused (404), with no receipt to answer from.
  await withHost(deps, async (patch2) => {
    assert.equal((await patch2('o-closing', 'u-agent', { operationId: op(), expectedVersion: '2', patch: { status: 'open' } })).status, 404);
  });
});

test('operation IDs belong to one principal in one tenant: another principal\'s same ID is its own operation, and receipts are not visible to others', async () => {
  const opId = 'op-shared-name';
  const a = await patch('o-space', 'u-agent', { operationId: opId, expectedVersion: '1', patch: { status: 'resolved' } });
  assert.equal(a.status, 200);
  // Another principal: no receipt under that ID, and the same ID is a new operation for it.
  assert.equal((await operation(opId, 'u-admin')).status, 404);
  assert.equal((await operation(opId, 'u-other')).status, 404);
  const b = await patch('o-space', 'u-admin', { operationId: opId, expectedVersion: '2', patch: { status: 'closed' } });
  assert.equal(b.status, 200);
  assert.equal(b.body.receipt.resourceVersion, '3');
  assert.equal((await operation(opId, 'u-agent')).body.receipt.resourceVersion, '2');
  assert.equal((await operation(opId, 'u-admin')).body.receipt.resourceVersion, '3');
  // The 404 is the same body as any other.
  const missing = await operation('op-never', 'u-agent');
  assert.equal(missing.status, 404);
  assert.deepEqual(Object.keys(missing.body), ['code', 'correlationId']);
  assert.equal(missing.body.code, 'not_found');
});

test('the receipt stays visible to its principal while active and a member; the item only while the ticket is readable', async () => {
  const opId = op();
  const body = { operationId: opId, expectedVersion: '1', patch: { status: 'resolved' } };
  assert.equal((await patch('o-visible', 'u-agent2', body)).status, 200);
  try {
    // Roles removed (still an active member): the receipt, without the item.
    directory.update('u-agent2', { roles: [] });
    const noRoles = await patch('o-visible', 'u-agent2', body);
    assert.equal(noRoles.status, 200);
    assert.deepEqual(Object.keys(noRoles.body), ['receipt']);
    assert.equal(noRoles.headers.get('etag'), null);
    assert.equal((await operation(opId, 'u-agent2')).status, 200);
    // The membership deactivated: 404 for both.
    directory.update('u-agent2', { membershipActive: false });
    assert.equal((await patch('o-visible', 'u-agent2', body)).status, 404);
    assert.equal((await operation(opId, 'u-agent2')).status, 404);
  } finally {
    directory.update('u-agent2', { membershipActive: true, roles: ['agent'] });
  }
  assert.equal((await operation(opId, 'u-agent2')).status, 200);
  assert.equal(ticket('o-visible').version, 2);
});

test('a principal deactivated while the receipt\'s item is read gets 404, not the receipt (PR #23 review)', async () => {
  const opId = op();
  const body = { operationId: opId, expectedVersion: '1', patch: { status: 'resolved' } };
  assert.equal((await patch('o-revoked-read', 'u-agent2', body)).status, 200);
  // During the replay's read of the ticket (its load, or its final check), the membership goes.
  for (const change of [{ membershipActive: false }, { active: false }]) {
    let changed = false;
    const revoking = {
      ...store,
      find: async (tenant, id) => {
        if (!changed && id === 'o-revoked-read') {
          changed = true;
          directory.update('u-agent2', change);
        }
        return store.find(tenant, id);
      },
    };
    try {
      await withHost({ store: revoking }, async (patch2) => {
        logs.length = 0;
        const r = await patch2('o-revoked-read', 'u-agent2', body);
        assert.ok(changed);
        assert.equal(r.status, 404, JSON.stringify(change));
        assert.equal(r.body.code, 'not_found');
        assert.equal(logs.at(-1).result, 'replay_refused');
      });
    } finally {
      directory.update('u-agent2', { active: true, membershipActive: true, roles: ['agent'] });
    }
  }
  // Active again: the receipt and the item.
  const again = await patch('o-revoked-read', 'u-agent2', body);
  assert.equal(again.status, 200);
  assert.deepEqual(Object.keys(again.body), ['receipt', 'item']);
});

test('a principal deactivated after the commit, before the answer, gets 404; the commit stands and its receipt shows again once active (PR #23 review)', async () => {
  for (const [i, change] of [{ membershipActive: false }, { active: false }].entries()) {
    const opId = op();
    const body = { operationId: opId, expectedVersion: String(i + 1), patch: { title: `t${i}` } };
    const deactivateAfter = {
      ...writer,
      updateTicket: (u) => {
        const out = writer.updateTicket(u);
        directory.update('u-agent2', change);
        return out;
      },
    };
    try {
      await withHost({ writer: deactivateAfter }, async (patch2) => {
        logs.length = 0;
        const r = await patch2('o-revoked-commit', 'u-agent2', body);
        assert.equal(r.status, 404, JSON.stringify(change));
        assert.equal(r.body.code, 'not_found');
        assert.deepEqual([logs.at(-1).result, logs.at(-1).reason], ['committed', 'receipt_withheld']);
      });
      assert.equal(ticket('o-revoked-commit').version, i + 2); // committed
      assert.equal(receiptsOf('o-revoked-commit').length, i + 1);
      assert.equal((await operation(opId, 'u-agent2')).status, 404);
    } finally {
      directory.update('u-agent2', { active: true, membershipActive: true, roles: ['agent'] });
    }
    // Active again: the operation reads as committed.
    const o = await operation(opId, 'u-agent2');
    assert.equal(o.status, 200);
    assert.equal(o.body.receipt.resourceVersion, String(i + 2));
  }
});

test('a deactivated principal that sends the same operation ID with other content gets 404, not 409 (PR #23 review)', async () => {
  const opId = op();
  const body = { operationId: opId, expectedVersion: '1', patch: { status: 'resolved' } };
  const other = { ...body, patch: { status: 'closed' } };
  assert.equal((await patch('o-revoked-conflict', 'u-agent2', body)).status, 200);
  for (const change of [{ membershipActive: false }, { active: false }]) {
    // The receipt found before the decision.
    try {
      directory.update('u-agent2', change);
      logs.length = 0;
      const r = await patch('o-revoked-conflict', 'u-agent2', other);
      assert.equal(r.status, 404, JSON.stringify(change));
      assert.equal(r.body.code, 'not_found');
      assert.equal(logs.at(-1).result, 'replay_refused');
    } finally {
      directory.update('u-agent2', { active: true, membershipActive: true, roles: ['agent'] });
    }
    // The receipt found in the transaction: the same operation ID committed with other content, and
    // the principal deactivated, between this run's receipt lookup and its transaction.
    const raced = {
      ...writer,
      updateTicket: (u) => {
        const winner = writer.updateTicket({ ...u, operation: { ...u.operation, fingerprint: `sha256:${'0'.repeat(64)}` }, record: { decisionId: randomUUID(), eventId: randomUUID(), at: new Date().toISOString() } });
        assert.equal(winner.status, 'committed');
        directory.update('u-agent2', change);
        return writer.updateTicket(u);
      },
    };
    const v = String(ticket('o-revoked-conflict').version);
    try {
      await withHost({ writer: raced }, async (patch2) => {
        logs.length = 0;
        const r = await patch2('o-revoked-conflict', 'u-agent2', { operationId: op(), expectedVersion: v, patch: { title: 'raced' } });
        assert.equal(r.status, 404, JSON.stringify(change));
        assert.equal(r.body.code, 'not_found');
        assert.deepEqual([logs.at(-1).result, logs.at(-1).reason], ['rejected', 'operation_conflict']);
      });
    } finally {
      directory.update('u-agent2', { active: true, membershipActive: true, roles: ['agent'] });
    }
  }
  // Active again: other content is 409, as before.
  assert.equal((await patch('o-revoked-conflict', 'u-agent2', other)).status, 409);
  assert.equal(receiptsOf('o-revoked-conflict').length, 3);
});

test('receipts survive a restart: a new host on the same database answers the operation from them', async () => {
  const opId = op();
  const body = { operationId: opId, expectedVersion: '1', patch: { status: 'closed' } };
  const first = await patch('o-restart', 'u-agent', body);
  assert.equal(first.status, 200);
  const store2 = openTicketStore(path);
  const writer2 = openTicketWriter(path);
  try {
    await withHost({ store: store2, writer: writer2 }, async (patch2, url) => {
      assert.deepEqual((await operation(opId, 'u-agent', url)).body.receipt, first.body.receipt);
      const again = await patch2('o-restart', 'u-agent', body);
      assert.equal(again.status, 200);
      assert.deepEqual(again.body.receipt, first.body.receipt);
    });
  } finally {
    store2.close();
    writer2.close();
  }
  assert.equal(ticket('o-restart').version, 2);
  assert.equal(receiptsOf('o-restart').length, 1);
});

test('an operation that was refused or rolled back leaves no receipt: it reads as unknown (404) and may be sent again', async () => {
  const opId = op();
  const body = { operationId: opId, expectedVersion: '1', patch: { status: 'closed' } };
  assert.equal((await patch('o-refused', 'u-emp-a', body)).status, 404);
  assert.equal((await operation(opId, 'u-emp-a')).status, 404);
  // A host error in the transaction (rolled back), then the same operation again.
  const opId2 = op();
  const body2 = { operationId: opId2, expectedVersion: '1', patch: { status: 'closed' } };
  let failed = false;
  const failOnce = { ...writer, updateTicket: (u) => { if (!failed) { failed = true; throw new Error('disk'); } return writer.updateTicket(u); } };
  await withHost({ writer: failOnce }, async (patch2, url) => {
    assert.equal((await patch2('o-unknown', 'u-agent', body2)).status, 503);
    assert.equal((await operation(opId2, 'u-agent', url)).status, 404);
    assert.equal((await patch2('o-unknown', 'u-agent', body2)).status, 200);
  });
  assert.equal(ticket('o-unknown').version, 2);
  assert.equal(receiptsOf('o-refused').length, 0);
});

test('GET /v1/operations/:id: authentication first, GET only, opaque IDs, and offered only with a writer', async () => {
  assert.equal((await operation('op-x', undefined)).status, 401);
  const post = await send(base, '/v1/operations/op-x', 'u-agent', { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET');
  assert.equal((await send(base, '/v1/operations/op%20x', 'u-agent')).status, 404);
  assert.equal((await send(base, '/v1/operations/%ZZ', 'u-agent')).status, 404);
  assert.equal((await send(base, '/v1/operations/', 'u-agent')).status, 404);
  assert.equal((await send(base, '/v1/operations/a/b', 'u-agent')).status, 404);
  await withHost({ writer: undefined }, async (_p, url) => {
    assert.equal((await send(url, '/v1/operations/op-x', 'u-agent')).status, 404);
  });
});
