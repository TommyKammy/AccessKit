// I1-06 (acceptance I08; 03 §4 公開と失効; ADR-016, ADR-024, ADR-041, ADR-042; INV-18, INV-15, INV-11):
// the reference host's PAP over real loopback HTTP on a real SQLite file. A policy is published as an
// immutable revision (the bytes sent, their digest), only by a principal with the host's publish
// permission; it takes effect only when a principal with the activate permission switches the active
// revision by compare-and-swap, which moves the tenant policy epoch forward in the same statement.
// Each operation commits its change, its receipt and its audit event together. Synthetic data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Database } from 'node:sqlite';
import { createDatabase, openTicketStore } from '../src/db.mjs';
import { openDirectory, principalRecords } from '../src/directory.mjs';
import { createHost } from './fixture-host.mjs';
import { openTicketWriter } from '../src/write.mjs';
import { openPolicyAdmin, openPolicySource } from '../src/pap.mjs';
import { readDocument } from '../src/policy.mjs';
import { forGateway, gatewayToken, testIdentity } from './idp.mjs';
// G1-02d: a GET under /v1/tickets/ is the Gateway's: the session's principal sends a bearer token (JWT) there.
const bearerOf = async (method, path, token) => (forGateway(method, path) ? gatewayToken(directory, token) : token);

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../../../docs/plan/v0.1/fixtures');
const config = join(dirname(fileURLToPath(import.meta.url)), '../config');
const catalogPath = join(fixtures, 'catalog.example.json');
const profilePath = join(config, 'ticket-read.profile.json');
const CATALOG_DIGEST = readDocument(catalogPath).digest;

const PUBLISH = 'policy.publish';
const ACTIVATE = 'policy.activate';
const PRINCIPALS = [
  { id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'] },
  { id: 'u-admin', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['admin'] }, // a policy role, no PAP permission
  { id: 'u-publisher', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: [], papPermissions: [PUBLISH] },
  { id: 'u-activator', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: [], papPermissions: [ACTIVATE] },
  { id: 'u-pap', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: [], papPermissions: [PUBLISH, ACTIVATE] }, // changed in tests
  { id: 'u-other', kind: 'human', tenantId: 'org-b', active: true, membershipActive: true, roles: ['admin'], papPermissions: [PUBLISH, ACTIVATE] },
];
const row = (tenant_id, id, o = {}) => ({
  tenant_id, id, version: 1, owner_id: 'u-emp-a', restricted: 0, status: 'open', priority: 2,
  title: `title ${id}`, internal_note: `NOTE-SECRET ${id}`, ...o,
});

// The fixture policy (revision 1) as stored bytes, and later revisions as the text a client sends.
const BASE_BYTES = readFileSync(join(fixtures, 'policy.example.json'));
const BASE = JSON.parse(BASE_BYTES.toString('utf8'));
const digestOf = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const refOf = (text) => ({ policyId: JSON.parse(text).id, revision: JSON.parse(text).revision, digest: digestOf(Buffer.from(text, 'utf8')) });
/** A revision of the fixture policy; by default agent/admin no longer read internalNote. */
const revisionText = (revision, change = (d) => { d.grants.find((g) => g.id === 'agent-read').fields = ['id', 'title', 'status']; }) => {
  const d = structuredClone(BASE);
  d.revision = revision;
  change(d);
  return JSON.stringify(d, null, 2);
};
const R1 = { policyId: BASE.id, revision: BASE.revision, digest: digestOf(BASE_BYTES) };
const ORG_B = JSON.stringify({ ...BASE, tenantId: 'org-b' });

let dir, path, store, directory, writer, source, admin, host, base, logs;
const tokens = {};

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ak-reference-host-pap-'));
  path = join(dir, 'tickets.sqlite');
  createDatabase(path, {
    tickets: [row('org-a', 't-1'), row('org-a', 't-2'), row('org-b', 't-1', { owner_id: 'u-other' })],
    tenants: { 'org-a': 1, 'org-b': 1 },
    principals: principalRecords(PRINCIPALS),
    policies: [
      { tenantId: 'org-a', policyId: BASE.id, revision: BASE.revision, document: BASE_BYTES, catalogDigest: CATALOG_DIGEST, active: true },
      { tenantId: 'org-b', policyId: BASE.id, revision: BASE.revision, document: ORG_B, catalogDigest: CATALOG_DIGEST, active: true },
    ],
  });
  store = openTicketStore(path);
  directory = openDirectory(path);
  writer = openTicketWriter(path);
  logs = [];
  source = openPolicySource(path, { catalogPath, profiles: { 'org-a': profilePath, 'org-b': profilePath }, log: (e) => logs.push(e) });
  admin = openPolicyAdmin(path);
  host = hostWith();
  base = await host.listen();
  for (const p of PRINCIPALS) tokens[p.id] = directory.createSession(p.id);
});

after(async () => {
  await host.close();
  store.close();
  writer.close();
  source.close();
  admin.close();
  directory.close();
  rmSync(dir, { recursive: true, force: true });
});

function hostWith(o = {}) {
  const s = o.source ?? source;
  return createHost({ identity: testIdentity(), policies: s.policies, protections: s.protections, store, directory, writer, pap: { source: s, admin: o.admin ?? admin }, log: (e) => logs.push(e), ...o.deps });
}

async function send(path_, who, { method = 'GET', body, url = base } = {}) {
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
const op = () => `op-${randomUUID()}`;
const publish = (who, document, operationId = op(), url = base) => send('/v1/policies', who, { method: 'POST', body: { operationId, document }, url });
const activate = (who, expected, target, operationId = op(), url = base) => send('/v1/policies/active', who, { method: 'PUT', body: { operationId, expected, target }, url });
const active = (who) => send('/v1/policies/active', who);
const getTicket = (id, who) => send(`/v1/tickets/${id}`, who);

/** Rows read on a connection of their own. */
function query(sql, ...params) {
  const db = new Database(path, { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map((r) => ({ ...r }));
  } finally {
    db.close();
  }
}
const revisions = (tenant = 'org-a') => query('SELECT policy_id, revision, digest, document, catalog_digest, published_by, event_id FROM policy_revisions WHERE tenant_id = ? ORDER BY revision', tenant);
const tenantRow = (tenant = 'org-a') => query('SELECT * FROM tenants WHERE tenant_id = ?', tenant)[0];
const papEvents = () => query("SELECT * FROM audit_outbox WHERE json_extract(event, '$.type') LIKE 'policy.%' ORDER BY created_at, rowid").map((r) => ({ ...r, event: JSON.parse(r.event) }));
const epochOf = (who) => directory.snapshotOf(who, 'org-a').accessEpoch;

/** The active revision of org-a now (from the API). */
const current = async () => (await active('u-pap')).body.policy;

test('I08: without the host\'s PAP permission, publishing, activating and reading the active revision are 404 and change nothing', async () => {
  const text = revisionText(90);
  const before = { revisions: revisions().length, events: papEvents().length, tenant: tenantRow() };
  for (const who of ['u-agent', 'u-admin', 'u-activator']) {
    const r = await publish(who, text);
    assert.equal(r.status, 404, who);
    assert.deepEqual(r.body, { code: 'not_found', correlationId: r.body.correlationId });
  }
  for (const who of ['u-agent', 'u-admin', 'u-publisher']) {
    assert.equal((await activate(who, R1, refOf(text))).status, 404, who);
  }
  // The permission before the document: no 400 tells a principal without it what the host accepts.
  assert.equal((await publish('u-agent', '{"not": "a policy"}')).status, 404);
  assert.equal((await publish('u-agent', 'not json')).status, 404);
  assert.equal((await activate('u-agent', R1, { ...R1, revision: 999 })).status, 404);
  for (const who of ['u-agent', 'u-admin']) assert.equal((await active(who)).status, 404, who);
  assert.equal((await active('u-publisher')).status, 200);
  assert.equal((await active('u-activator')).status, 200);
  // Unauthenticated: 401 before anything else.
  assert.equal((await publish(undefined, text)).status, 401);
  // A deactivated membership or principal keeps no permission.
  for (const change of [{ membershipActive: false }, { active: false }]) {
    try {
      directory.update('u-pap', change);
      assert.equal((await publish('u-pap', text)).status, 404, JSON.stringify(change));
      assert.equal((await activate('u-pap', R1, refOf(text))).status, 404, JSON.stringify(change));
      assert.equal((await active('u-pap')).status, 404, JSON.stringify(change));
    } finally {
      directory.update('u-pap', { active: true, membershipActive: true });
    }
  }
  assert.deepEqual({ revisions: revisions().length, events: papEvents().length, tenant: tenantRow() }, before);
  // The routes are offered only with a PAP; the methods are fixed.
  assert.equal((await send('/v1/policies', 'u-pap')).status, 405);
  assert.equal((await send('/v1/policies', 'u-pap')).headers.get('allow'), 'POST');
  assert.equal((await send('/v1/policies/active', 'u-pap', { method: 'POST', body: {} })).headers.get('allow'), 'GET, PUT');
  const plain = createHost({ identity: testIdentity(), policies: source.policies, protections: source.protections, store, directory, writer });
  const url = await plain.listen();
  try {
    assert.equal((await send('/v1/policies/active', 'u-pap', { url })).status, 404);
  } finally {
    await plain.close();
  }
});

// Revision 2 of the fixture policy with the same rules (published in the test below).
const R1Alt = (() => {
  const text = revisionText(2, () => {});
  return refOf(text);
})();

test('I08: a published revision is the bytes sent, with their digest and the host catalog; publishing changes no decision', async () => {
  const text = revisionText(2, () => {}); // the same rules as revision 1, revision 2
  const epoch = epochOf('u-agent');
  const opId = op();
  logs.length = 0;
  const r = await publish('u-publisher', text, opId);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body.policy, R1Alt);
  assert.deepEqual(Object.keys(r.body.receipt), ['operationId', 'purpose', 'status', 'resourceType', 'resourceId', 'resourceVersion', 'committedAt']);
  assert.deepEqual({ ...r.body.receipt, committedAt: undefined }, {
    operationId: opId, purpose: 'policy.publish', status: 'committed', resourceType: 'PolicyRevision',
    resourceId: BASE.id, resourceVersion: '2', committedAt: undefined,
  });
  const stored = revisions().find((x) => x.revision === 2);
  assert.ok(Buffer.from(stored.document).equals(Buffer.from(text, 'utf8')));
  assert.equal(stored.digest, R1Alt.digest);
  assert.equal(stored.catalog_digest, CATALOG_DIGEST);
  assert.equal(stored.published_by, 'u-publisher');
  // The audit event: the decision (the host's permission) and the operation; no document content.
  const event = papEvents().find((e) => e.event_id === stored.event_id);
  assert.deepEqual(event.event.scope, { tenantId: 'org-a', resourceType: 'Policy', resourceId: BASE.id });
  assert.deepEqual({ ...event.event.decision }, { subjectId: 'u-publisher', subjectKind: 'human', action: 'publish', authority: 'host', permission: PUBLISH, outcome: 'allow' });
  assert.deepEqual({ ...event.event.operation, decisionId: undefined }, {
    operationId: opId, decisionId: undefined, status: 'committed', resourceVersion: '2', policyRef: { id: BASE.id, revision: 2, digest: R1Alt.digest },
  });
  for (const word of ['grants', 'mandatoryDenies', 'agent-read', 'eqPrincipalId']) assert.ok(!event.event_id.includes(word) && !JSON.stringify(event.event).includes(word), word);
  // The log has no ID, digest or content.
  assert.deepEqual(logs.map((e) => e.result), ['committed']);
  assert.ok(!JSON.stringify(logs).includes(BASE.id) && !JSON.stringify(logs).includes('sha256:'));
  // Published, not active: the active revision, the epoch and the answers are those of before.
  assert.deepEqual(await current(), R1);
  assert.equal(epochOf('u-agent'), epoch);
  assert.ok('internalNote' in (await getTicket('t-1', 'u-agent')).body);
  // The receipt reads as any operation's.
  assert.equal((await send(`/v1/operations/${opId}`, 'u-publisher')).body.receipt.resourceType, 'PolicyRevision');
});

test('I08: the permission is checked again in the transaction: removed after the check outside it, nothing is stored or activated', async () => {
  const text = revisionText(91);
  for (const [permission, call] of [
    [PUBLISH, (url) => publish('u-pap', text, op(), url)],
    [ACTIVATE, (url) => activate('u-pap', R1, R1Alt, op(), url)],
  ]) {
    const revoking = {
      publish: (p) => { directory.setPapPermissions('u-pap', 'org-a', [permission === PUBLISH ? ACTIVATE : PUBLISH]); return admin.publish(p); },
      activate: (p) => { directory.setPapPermissions('u-pap', 'org-a', [permission === PUBLISH ? ACTIVATE : PUBLISH]); return admin.activate(p); },
    };
    const h = hostWith({ admin: revoking });
    const url = await h.listen();
    const before = { revisions: revisions().length, events: papEvents().length, tenant: tenantRow() };
    try {
      logs.length = 0;
      const r = await call(url);
      assert.equal(r.status, 404, permission);
      assert.deepEqual([logs.at(-1).result, logs.at(-1).reason], ['rejected', 'denied']);
    } finally {
      await h.close();
      directory.setPapPermissions('u-pap', 'org-a', [PUBLISH, ACTIVATE]);
    }
    assert.deepEqual({ revisions: revisions().length, events: papEvents().length, tenant: tenantRow() }, before);
  }
});

test('INV-18: a revision is never overwritten: the same or an earlier revision number is 409, and the database refuses changes, deletes and replacing inserts', async () => {
  const count = revisions().length;
  for (const text of [revisionText(2, (d) => { d.grants.pop(); }), revisionText(1), JSON.stringify(BASE)]) {
    const r = await publish('u-publisher', text);
    assert.equal(r.status, 409, text.slice(0, 60));
    assert.equal(r.body.code, 'revision_conflict');
  }
  assert.equal(revisions().length, count);
  const db = new Database(path);
  try {
    assert.throws(() => db.prepare("UPDATE policy_revisions SET document = x'7b7d' WHERE tenant_id = 'org-a' AND revision = 1").run(), /never changes/);
    assert.throws(() => db.prepare("UPDATE policy_revisions SET digest = digest WHERE tenant_id = 'org-a' AND revision = 1").run(), /never changes/);
    assert.throws(() => db.prepare("DELETE FROM policy_revisions WHERE tenant_id = 'org-a'").run(), /never deleted/);
    assert.throws(() => db.prepare(`INSERT OR REPLACE INTO policy_revisions (tenant_id, policy_id, revision, digest, document, catalog_digest, published_at)
      VALUES ('org-a', ?, 1, ?, x'7b7d', ?, 'x')`).run(BASE.id, digestOf(Buffer.from('{}')), CATALOG_DIGEST), /inserted once/);
    // The active pointer moves only with the epoch.
    assert.throws(() => db.prepare("UPDATE tenants SET active_revision = 2 WHERE tenant_id = 'org-a'").run(), /moves the tenant policy epoch forward/);
    assert.throws(() => db.prepare("UPDATE tenants SET active_policy_id = NULL, active_revision = NULL WHERE tenant_id = 'org-a'").run(), /moves the tenant policy epoch forward/);
    // A pointer to a revision that is not stored is refused (foreign key).
    db.exec('PRAGMA foreign_keys = ON');
    assert.throws(() => db.prepare("UPDATE tenants SET active_revision = 99, policy_epoch = policy_epoch + 1 WHERE tenant_id = 'org-a'").run(), /FOREIGN KEY/);
  } finally {
    db.close();
  }
  assert.deepEqual(revisions().map((x) => x.revision), [1, 2]);
});

test('ADR-024: a document is checked as bytes and compiled in full for the publisher\'s tenant before it is stored (400 invalid_policy; nothing stored)', async () => {
  const count = revisions().length;
  const events = papEvents().length;
  const good = revisionText(80);
  const cases = {
    duplicateKey: good.replace('"revision": 80,', '"revision": 80, "revision": 81,'),
    bom: `﻿${good}`,
    notJson: good.slice(0, -1),
    notObject: '[1]',
    schema: revisionText(80, (d) => { d.grants[0].action = 'manage'; }),
    semantic: revisionText(80, (d) => { d.grants[0].roles = ['no-such-role']; }),
    duplicateRuleId: revisionText(80, (d) => { d.grants[1].id = d.grants[0].id; }),
    otherTenant: JSON.stringify({ ...JSON.parse(good), tenantId: 'org-b' }),
  };
  for (const [name, text] of Object.entries(cases)) {
    const r = await publish('u-publisher', text);
    assert.equal(r.status, 400, name);
    assert.deepEqual(Object.keys(r.body), ['code', 'correlationId']);
    assert.equal(r.body.code, 'invalid_policy', name);
  }
  // Text that UTF-8 cannot carry as it is, and bodies of the wrong shape: 400 bad_request.
  for (const body of [
    { operationId: op(), document: `${good.slice(0, 10)}\uD800${good.slice(10)}` },
    { operationId: op(), document: '' },
    { operationId: op(), document: JSON.parse(good) },
    { operationId: op(), document: good, extra: 1 },
    { document: good },
  ]) {
    const r = await send('/v1/policies', 'u-publisher', { method: 'POST', body });
    assert.equal(r.status, 400, JSON.stringify(Object.keys(body)));
    assert.equal(r.body.code, 'bad_request');
  }
  assert.equal(revisions().length, count);
  assert.equal(papEvents().length, events);
  // The other tenant's publisher publishes its own tenant's policy.
  assert.equal((await publish('u-other', JSON.stringify({ ...JSON.parse(ORG_B), revision: 2 }))).status, 200);
  assert.equal(revisions('org-a').length, count);
  assert.equal(revisions('org-b').length, 2);
});

test('I08: activation is a compare-and-swap that moves the tenant policy epoch forward with the switch; the new policy decides at once, and an earlier revision can be activated again', async () => {
  const text = revisionText(3); // agent/admin no longer read internalNote
  assert.equal((await publish('u-publisher', text)).status, 200);
  const r3 = refOf(text);
  const from = await current();
  assert.deepEqual(from, R1);
  const epochBefore = tenantRow().policy_epoch;
  const agentEpoch = epochOf('u-agent');
  assert.ok('internalNote' in (await getTicket('t-1', 'u-agent')).body);
  const opId = op();
  logs.length = 0;
  const r = await activate('u-activator', from, r3, opId);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body.policy, r3);
  assert.deepEqual({ ...r.body.receipt, committedAt: undefined }, {
    operationId: opId, purpose: 'policy.activate', status: 'committed', resourceType: 'ActivePolicy',
    resourceId: BASE.id, resourceVersion: '3', committedAt: undefined,
  });
  // One statement: the pointer and the epoch.
  assert.equal(tenantRow().policy_epoch, epochBefore + 1);
  assert.deepEqual([tenantRow().active_policy_id, tenantRow().active_revision], [BASE.id, 3]);
  assert.notEqual(epochOf('u-agent'), agentEpoch);
  assert.deepEqual(await current(), r3);
  // Decided by revision 3 now.
  const after = await getTicket('t-1', 'u-agent');
  assert.equal(after.status, 200);
  assert.ok(!('internalNote' in after.body));
  // The event names both revisions and the new epoch.
  const event = papEvents().at(-1).event;
  assert.equal(event.type, 'policy.activate');
  assert.deepEqual(event.operation.previous, { id: R1.policyId, revision: R1.revision, digest: R1.digest });
  assert.deepEqual(event.operation.policyRef, { id: r3.policyId, revision: 3, digest: r3.digest });
  assert.equal(event.operation.policyEpoch, epochBefore + 1);
  assert.equal(event.decision.permission, ACTIVATE);
  // The expected revision is no longer active: 409, nothing changes.
  const stale = await activate('u-activator', from, R1Alt);
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'policy_conflict');
  assert.equal(tenantRow().policy_epoch, epochBefore + 1);
  // A target not stored, or stored with another digest: 404. The expected one as the target: 400.
  assert.equal((await activate('u-activator', r3, { ...R1, revision: 77 })).status, 404);
  assert.equal((await activate('u-activator', r3, { ...R1, digest: r3.digest })).status, 404);
  assert.equal((await activate('u-activator', r3, r3)).status, 400);
  assert.equal((await activate('u-activator', null, R1)).status, 409); // a revision is active, not none
  // Rolled back: revision 1 again, with the epoch forward once more.
  assert.equal((await activate('u-activator', r3, R1)).status, 200);
  assert.equal(tenantRow().policy_epoch, epochBefore + 2);
  assert.ok('internalNote' in (await getTicket('t-1', 'u-agent')).body);
});

test('I08: two activations from the same active revision: one commits, the other is 409; one epoch step', async () => {
  const a = revisionText(4, () => {});
  const b = revisionText(5);
  assert.equal((await publish('u-publisher', a)).status, 200);
  assert.equal((await publish('u-publisher', b)).status, 200);
  const from = await current();
  const epochBefore = tenantRow().policy_epoch;
  const [x, y] = await Promise.all([activate('u-activator', from, refOf(a)), activate('u-pap', from, refOf(b))]);
  assert.deepEqual([x.status, y.status].sort(), [200, 409]);
  assert.equal(tenantRow().policy_epoch, epochBefore + 1);
  const winner = x.status === 200 ? refOf(a) : refOf(b);
  assert.deepEqual(await current(), winner);
  assert.equal((await activate('u-activator', winner, R1)).status, 200);
});

test('ADR-016: an activation between a decision and its commit or answer leaves nothing decided on the old policy: an update is decided again, a cursor is refused', async () => {
  const text = revisionText(6, () => {});
  assert.equal((await publish('u-publisher', text)).status, 200);
  // The update transaction finds the epoch moved: decided once more on the new policy, then committed.
  let switched = false;
  const activating = {
    ...writer,
    updateTicket: (u) => {
      if (!switched) {
        switched = true;
        const r = admin.activate({
          tenantId: 'org-a', principalId: 'u-activator', expected: R1, target: refOf(text), catalogDigest: CATALOG_DIGEST,
          operation: { operationId: op(), purpose: 'policy.activate', fingerprint: 'sha256:x' }, record: { decisionId: randomUUID(), eventId: randomUUID(), at: new Date().toISOString() },
        });
        assert.equal(r.status, 'committed');
      }
      return writer.updateTicket(u);
    },
  };
  assert.deepEqual(await current(), R1);
  const etag = (await getTicket('t-2', 'u-agent')).headers.get('etag').replaceAll('"', '');
  const h = hostWith({ deps: { writer: activating } });
  const url = await h.listen();
  try {
    logs.length = 0;
    const r = await send('/v1/tickets/t-2', 'u-agent', { method: 'PATCH', body: { operationId: op(), expectedVersion: etag, patch: { status: 'resolved' } }, url });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(logs.map((e) => [e.result, e.reason]), [['rejected', 'stale'], ['committed', undefined]]);
    assert.equal(logs.at(-1).retried, true);
    assert.equal(logs.at(-1).evidence.response.decision.policyRef.revision, 6);
  } finally {
    await h.close();
  }
  // A cursor made on revision 6 is refused after revision 1 is active again.
  const page = await send('/v1/tickets?limit=1', 'u-agent');
  assert.ok(typeof page.body.nextCursor === 'string');
  assert.equal((await activate('u-activator', refOf(text), R1)).status, 200);
  const next = await send(`/v1/tickets?limit=1&cursor=${page.body.nextCursor}`, 'u-agent');
  assert.equal(next.status, 400);
  assert.equal(next.body.code, 'invalid_cursor');
});

test('INV-15: if the audit event or the receipt cannot be written, neither the revision nor the activation is committed (503)', async () => {
  const text = revisionText(7, () => {});
  for (const table of ['audit_outbox', 'operation_receipts']) {
    const rw = new Database(path);
    rw.exec(`CREATE TRIGGER test_fail BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'test: cannot write'); END`);
    const before = { revisions: revisions().length, tenant: tenantRow() };
    try {
      logs.length = 0;
      assert.equal((await publish('u-publisher', text)).status, 503, table);
      assert.equal((await activate('u-activator', R1, R1Alt)).status, 503, table);
      assert.deepEqual(logs.map((e) => e.result), ['commit_unknown', 'commit_unknown']);
    } finally {
      rw.exec('DROP TRIGGER test_fail');
      rw.close();
    }
    assert.deepEqual({ revisions: revisions().length, tenant: tenantRow() }, before, table);
  }
  assert.equal((await publish('u-publisher', text)).status, 200);
});

test('ADR-041: the same PAP operation sent again is answered from its receipt and changes nothing again; other content under its ID is 409', async () => {
  const text = revisionText(8, () => {});
  const pubId = op();
  const first = await publish('u-publisher', text, pubId);
  assert.equal(first.status, 200);
  const again = await publish('u-publisher', text, pubId);
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, { receipt: first.body.receipt });
  assert.equal(revisions().filter((x) => x.revision === 8).length, 1);
  assert.equal((await publish('u-publisher', revisionText(9), pubId)).status, 409);
  // Activation: the same, with one epoch step.
  const actId = op();
  const from = await current();
  const epochBefore = tenantRow().policy_epoch;
  const a1 = await activate('u-activator', from, refOf(text), actId);
  assert.equal(a1.status, 200);
  const a2 = await activate('u-activator', from, refOf(text), actId);
  assert.deepEqual([a2.status, a2.body], [200, { receipt: a1.body.receipt }]);
  assert.equal(tenantRow().policy_epoch, epochBefore + 1);
  assert.equal((await activate('u-activator', refOf(text), R1, actId)).status, 409);
  // Deactivated: 404 for the same and for other content.
  try {
    directory.update('u-activator', { membershipActive: false });
    assert.equal((await activate('u-activator', from, refOf(text), actId)).status, 404);
    assert.equal((await activate('u-activator', refOf(text), R1, actId)).status, 404);
  } finally {
    directory.update('u-activator', { membershipActive: true });
  }
  assert.equal((await activate('u-activator', refOf(text), R1)).status, 200);
});

test('ADR-041: two runs of one PAP operation commit once: the one that reaches the lock second finds the receipt in its transaction', async () => {
  const text = revisionText(11, () => {});
  const record = () => ({ decisionId: randomUUID(), eventId: randomUUID(), at: new Date().toISOString() });
  const raced = {
    publish: (p) => {
      assert.equal(admin.publish({ ...p, record: record() }).status, 'committed');
      return admin.publish(p);
    },
    activate: (p) => {
      assert.equal(admin.activate({ ...p, record: record() }).status, 'committed');
      return admin.activate(p);
    },
  };
  const h = hostWith({ admin: raced });
  const url = await h.listen();
  try {
    logs.length = 0;
    const r = await publish('u-publisher', text, op(), url);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(Object.keys(r.body), ['receipt']);
    assert.deepEqual(logs.map((e) => [e.result, e.reason]), [['rejected', 'duplicate'], ['replayed', undefined]]);
    assert.equal(revisions().filter((x) => x.revision === 11).length, 1);
    const from = await current();
    const epochBefore = tenantRow().policy_epoch;
    const a = await activate('u-activator', from, refOf(text), op(), url);
    assert.equal(a.status, 200, a.text);
    assert.equal(tenantRow().policy_epoch, epochBefore + 1);
    assert.equal((await activate('u-activator', refOf(text), from)).status, 200);
  } finally {
    await h.close();
  }
});

test('ADR-024 at load: a stored revision whose bytes do not match its digest, or that no longer compiles with the host catalog, is never used (fail closed)', async () => {
  // A revision stored with a wrong digest (written past the API), then made active.
  const text = revisionText(20, () => {});
  const db = new Database(path);
  try {
    db.prepare(`INSERT INTO policy_revisions (tenant_id, policy_id, revision, digest, document, catalog_digest, published_at)
      VALUES ('org-a', ?, 20, ?, ?, ?, 'x')`).run(BASE.id, digestOf(Buffer.from('other bytes')), Buffer.from(text, 'utf8'), CATALOG_DIGEST);
  } finally {
    db.close();
  }
  const tampered = { ...refOf(text), digest: digestOf(Buffer.from('other bytes')) };
  // Through the API: refused before the transaction.
  const r = await activate('u-activator', R1, tampered);
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'invalid_policy');
  // Made active past the API: every request of the tenant is refused, not decided by those bytes.
  const rw = new Database(path);
  try {
    rw.prepare("UPDATE tenants SET active_revision = 20, policy_epoch = policy_epoch + 1 WHERE tenant_id = 'org-a'").run();
    logs.length = 0;
    assert.equal((await getTicket('t-1', 'u-agent')).status, 404);
    assert.ok(logs.some((e) => e.result === 'policy_refused' && e.reason === 'digest_mismatch'));
    assert.equal((await getTicket('t-1', 'u-other')).status, 200); // another tenant is not affected
  } finally {
    rw.prepare("UPDATE tenants SET active_revision = 1, policy_epoch = policy_epoch + 1 WHERE tenant_id = 'org-a'").run();
    rw.close();
  }
  assert.equal((await getTicket('t-1', 'u-agent')).status, 200);
  // A host whose catalog changed: revisions compiled against the old catalog are not used.
  const changed = JSON.parse(readFileSync(catalogPath, 'utf8'));
  changed.revision += 1;
  const otherCatalog = join(dir, 'catalog.changed.json');
  writeFileSync(otherCatalog, JSON.stringify(changed));
  const s2 = openPolicySource(path, { catalogPath: otherCatalog, profiles: { 'org-a': profilePath }, log: (e) => logs.push(e) });
  const h = hostWith({ source: s2 });
  const url = await h.listen();
  try {
    logs.length = 0;
    assert.equal((await send('/v1/tickets/t-1', 'u-agent', { url })).status, 404);
    assert.ok(logs.some((e) => e.result === 'policy_refused' && e.reason === 'catalog_changed'));
    assert.equal((await activate('u-activator', R1, R1Alt, op(), url)).status, 400);
  } finally {
    await h.close();
    s2.close();
  }
});

test('ADR-024 at load: a stored row is checked on every use, not only when its compiled result is first cached: a row that shares a cached digest but not its bytes or metadata is never used (PR #24 review)', async () => {
  // Revision 1 is compiled and cached (it is active). Two rows carry its digest: one with revision 1's
  // bytes but its own policy revision number, one with other bytes.
  assert.equal((await getTicket('t-1', 'u-agent')).status, 200);
  const db = new Database(path);
  try {
    const insert = db.prepare(`INSERT INTO policy_revisions (tenant_id, policy_id, revision, digest, document, catalog_digest, published_at)
      VALUES ('org-a', ?, ?, ?, ?, ?, 'x')`);
    insert.run(BASE.id, 30, R1.digest, BASE_BYTES, CATALOG_DIGEST);
    insert.run(BASE.id, 31, R1.digest, Buffer.from(revisionText(31, () => {}), 'utf8'), CATALOG_DIGEST);
  } finally {
    db.close();
  }
  for (const revision of [30, 31]) {
    const r = await activate('u-activator', R1, { ...R1, revision });
    assert.equal(r.status, 400, String(revision));
    assert.equal(r.body.code, 'invalid_policy');
  }
  assert.deepEqual(await current(), R1);
});

test('GET /v1/operations/:id is offered with a PAP alone: a PAP operation\'s receipt reads without a ticket writer (PR #24 review)', async () => {
  const h = createHost({ identity: testIdentity(), policies: source.policies, protections: source.protections, store, directory, pap: { source, admin }, log: (e) => logs.push(e) });
  const url = await h.listen();
  try {
    const opId = op();
    const r = await publish('u-publisher', revisionText(40, () => {}), opId, url);
    assert.equal(r.status, 200, r.text);
    const o = await send(`/v1/operations/${opId}`, 'u-publisher', { url });
    assert.equal(o.status, 200);
    assert.deepEqual(o.body, { receipt: r.body.receipt });
    // Still no PATCH without a writer.
    assert.equal((await send('/v1/tickets/t-1', 'u-agent', { method: 'PATCH', body: {}, url })).status, 405);
  } finally {
    await h.close();
  }
});

test('ADR-041: the same PAP operation committed by another run after this run\'s receipt lookup, then the permission removed: answered from the receipt, not 404 (PR #24 review)', async () => {
  const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
    : typeof v === 'object' && v !== null ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
    : JSON.stringify(v));
  const fingerprint = (content) => `sha256:${createHash('sha256').update(canonical(content)).digest('hex')}`;
  const record = () => ({ decisionId: randomUUID(), eventId: randomUUID(), at: new Date().toISOString() });
  const text = revisionText(41, () => {});
  const ref = refOf(text);
  const from = await current();
  const cases = [
    ['publish', PUBLISH, (opId) => admin.publish({ tenantId: 'org-a', principalId: 'u-pap', bytes: Buffer.from(text, 'utf8'), ref, catalogDigest: CATALOG_DIGEST,
      operation: { operationId: opId, purpose: 'policy.publish', fingerprint: fingerprint(['policy.publish', ref.digest]) }, record: record() }),
    (opId, url) => publish('u-pap', text, opId, url)],
    ['activate', ACTIVATE, (opId) => admin.activate({ tenantId: 'org-a', principalId: 'u-pap', expected: from, target: ref, catalogDigest: CATALOG_DIGEST,
      operation: { operationId: opId, purpose: 'policy.activate', fingerprint: fingerprint(['policy.activate', from, ref]) }, record: record() }),
    (opId, url) => activate('u-pap', from, ref, opId, url)],
  ];
  for (const [name, permission, commitElsewhere, call] of cases) {
    const opId = op();
    // The other run commits, and the permission is removed (the membership stays active), between
    // this run's receipt lookup and its permission check.
    const racing = {
      ...directory,
      papPermitted: (id, tenantId, p) => {
        if (p === permission) {
          assert.equal(commitElsewhere(opId).status, 'committed');
          directory.setPapPermissions('u-pap', 'org-a', []);
        }
        return directory.papPermitted(id, tenantId, p);
      },
    };
    const h = hostWith({ deps: { directory: racing } });
    const url = await h.listen();
    try {
      logs.length = 0;
      const r = await call(opId, url);
      assert.equal(r.status, 200, `${name}: ${r.text}`);
      assert.deepEqual(Object.keys(r.body), ['receipt']);
      assert.equal(r.body.receipt.operationId, opId);
      assert.equal(logs.at(-1).result, 'replayed');
    } finally {
      await h.close();
      directory.setPapPermissions('u-pap', 'org-a', [PUBLISH, ACTIVATE]);
    }
  }
  assert.deepEqual(await current(), ref);
  assert.equal((await activate('u-pap', ref, from)).status, 200);
});

test('the PAP survives a restart: a new source and host on the same database use the active revision', async () => {
  const s2 = openPolicySource(path, { catalogPath, profiles: { 'org-a': profilePath, 'org-b': profilePath } });
  const h = hostWith({ source: s2 });
  const url = await h.listen();
  try {
    assert.deepEqual((await send('/v1/policies/active', 'u-pap', { url })).body.policy, await current());
    assert.equal((await send('/v1/tickets/t-1', 'u-agent', { url })).status, 200);
  } finally {
    await h.close();
    s2.close();
  }
});
