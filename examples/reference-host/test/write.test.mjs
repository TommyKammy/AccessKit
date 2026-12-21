// I1-04 (acceptance I03, I05, I10; 03 §4 更新; ADR-016 and its DOC-01 conditions; ADR-040;
// INV-11, INV-13): PATCH /v1/tickets/:id over real loopback HTTP on a real SQLite file. The update
// is decided by enforceWrite and committed by one BEGIN IMMEDIATE transaction that checks the
// epoch, the version and the permission again under the write lock (write.mjs). Synthetic
// principals and tickets only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { connect } from 'node:net';
import { request } from 'node:http';
import { Database } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { createDatabase, openTicketStore } from '../src/db.mjs';
import { openDirectory, principalRecords } from '../src/directory.mjs';
import { activatePolicy, activateProtection } from '../src/policy.mjs';
import { createHost } from './fixture-host.mjs';
import { openTicketWriter } from '../src/write.mjs';
import { ticketResource } from '../src/resources.mjs';
import { forGateway, gatewayToken, testIdentity } from './idp.mjs';
// G1-02d: a GET under /v1/tickets/ is the Gateway's: the session's principal sends a bearer token (JWT) there.
const bearerOf = async (method, path, token) => (forGateway(method, path) ? gatewayToken(directory, token) : token);

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../../../docs/plan/v0.1/fixtures');
const config = join(dirname(fileURLToPath(import.meta.url)), '../config');

const PRINCIPALS = [
  { id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'] },
  { id: 'u-agent2', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'] }, // revoked in tests
  { id: 'u-bystander', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'] },
  { id: 'u-admin', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['admin'] },
  { id: 'u-emp-a', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'] },
  { id: 'u-left', kind: 'human', tenantId: 'org-a', active: true, membershipActive: false, roles: ['agent'] },
  { id: 'svc-l1', kind: 'service', tenantId: 'org-a', active: true, membershipActive: true, roles: ['l1-responder'] },
  { id: 'u-other', kind: 'human', tenantId: 'org-b', active: true, membershipActive: true, roles: ['admin'] },
];

const row = (tenant_id, id, o = {}) => ({
  tenant_id, id, version: 1, owner_id: 'u-emp-a', restricted: 0, status: 'open', priority: 2,
  title: `title ${id}`, internal_note: `NOTE-SECRET ${id}`, ...o,
});
// One row per test, so that no test depends on another's versions.
const ROWS = [
  ...['w-ok', 'w-conflict', 'w-refuse', 'w-fields', 'w-rules', 'w-body', 'w-revoke', 'w-after', 'w-worker', 'w-busy',
    'w-i10', 'w-race', 'w-policy', 'w-host', 'w-verify', 'w-db', 'w-order', 'w-race-direct', 'w-vrace'].map((id) => row('org-a', id)),
  row('org-a', 'w-restricted', { restricted: 1 }),
  row('org-b', 'w-ok', { owner_id: 'u-other' }), // the same ID in another tenant
];

let dir, path, store, directory, writer, host, base, logs, policy, policies, protections;
const tokens = {};

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ak-reference-host-write-'));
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

const auth = async (who, method, path) => (who === undefined ? {} : { authorization: `Bearer ${await bearerOf(method, path, tokens[who] ?? who)}` });
/** A PATCH body object without an operationId gets a new one (I1-05): each such call is a new operation. */
const withOperation = (body) => (typeof body === 'object' && body !== null && !(body instanceof Uint8Array) && !Array.isArray(body) && !('operationId' in body)
  ? { operationId: `op-${randomUUID()}`, ...body } : body);
async function send(url, path_, who, { method = 'PATCH', body: given, headers = {} } = {}) {
  const init = { method, headers: { ...(await auth(who, method, path_)), ...headers } };
  const body = method === 'PATCH' ? withOperation(given) : given;
  if (body !== undefined) {
    init.body = typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body);
    if (!('content-type' in headers)) init.headers['content-type'] = 'application/json';
  }
  const res = await fetch(`${url}${path_}`, init);
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, body: text === '' ? undefined : JSON.parse(text) };
}
/**
 * A PATCH whose body is over the host's 1 MiB limit. The host answers 413 from the declared
 * Content-Length and closes the connection without reading the rest of the body (by design), so a
 * client still writing the body can see EPIPE or ECONNRESET instead of the answer (a fetch() of the
 * whole body did, once, on macOS CI). This client declares the whole body's length, sends only its
 * first KiB and reads the answer; a write error after the answer is ignored.
 */
async function oversized(url, path_, who, body) {
  const bytes = Buffer.from(body);
  const authorization = await auth(who, 'PATCH', path_);
  return new Promise((resolve, reject) => {
    let answered = false;
    const req = request(`${url}${path_}`, {
      method: 'PATCH',
      agent: false,
      headers: { ...authorization, 'content-type': 'application/json', 'content-length': String(bytes.length) },
    });
    req.on('response', (res) => {
      answered = true;
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') });
        req.destroy();
      });
      res.on('error', reject);
    });
    req.on('error', (e) => {
      if (answered && (e.code === 'EPIPE' || e.code === 'ECONNRESET')) return;
      reject(e);
    });
    req.write(bytes.subarray(0, 1024));
  });
}
const patch = (id, who, body, opts = {}) => send(base, `/v1/tickets/${id}`, who, { ...opts, body });
const get = (id, who) => send(base, `/v1/tickets/${id}`, who, { method: 'GET' });

/** The stored row, read on a connection of its own. */
function stored(id, tenant = 'org-a') {
  const db = new Database(path, { readOnly: true });
  try {
    return db.prepare('SELECT * FROM tickets WHERE tenant_id = ? AND id = ?').get(tenant, id);
  } finally {
    db.close();
  }
}

/** A host on the same database whose writer (or other dependencies) a test replaces. */
async function withHost(deps, fn) {
  const h = createHost({ identity: testIdentity(), policies, protections, store, directory, writer, log: (e) => logs.push(e), ...deps });
  const url = await h.listen();
  try {
    return await fn((id, who, body, opts = {}) => send(url, `/v1/tickets/${id}`, who, { ...opts, body }), url);
  } finally {
    await h.close();
  }
}

/** A writer that runs `before` (once, or every time) just before the update transaction begins. */
const writerWith = (before, { every = false } = {}) => {
  let done = false;
  return {
    ...writer,
    updateTicket: (u) => {
      if (every || !done) {
        done = true;
        before(u);
      }
      return writer.updateTicket(u);
    },
  };
};

test('an update commits the validated changes, bumps the version and answers the re-authorized, sealed ticket', async () => {
  const g = await get('w-ok', 'u-agent');
  assert.equal(g.status, 200);
  assert.equal(g.headers.get('etag'), '"1"');
  logs.length = 0;
  const r = await patch('w-ok', 'u-agent', { operationId: 'op-ok', expectedVersion: '1', patch: { status: 'resolved', title: 'renamed' } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('etag'), '"2"');
  assert.equal(r.headers.get('cache-control'), 'no-store');
  // I1-05: the receipt of the committed operation, then the item: the read profile's view of the
  // committed row (agent: id, title, status, internalNote).
  assert.deepEqual(Object.keys(r.body), ['receipt', 'item']);
  const { committedAt, ...receipt } = r.body.receipt;
  assert.deepEqual(receipt, { operationId: 'op-ok', purpose: 'ticket.update', status: 'committed', resourceType: 'Ticket', resourceId: 'w-ok', resourceVersion: '2' });
  assert.match(committedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.ok(r.text.endsWith(',"item":{"id":"w-ok","title":"renamed","status":"resolved","internalNote":"NOTE-SECRET w-ok"}}'));
  const s = stored('w-ok');
  assert.deepEqual({ ...s }, { ...row('org-a', 'w-ok'), version: 2, status: 'resolved', title: 'renamed' });
  // The other tenant's ticket with the same ID is untouched.
  assert.equal(stored('w-ok', 'org-b').version, 1);
  // The log: the result and the evidence, never an ID, a value or the patch.
  assert.equal(logs.length, 1);
  assert.deepEqual({ result: logs[0].result, retried: logs[0].retried }, { result: 'committed', retried: false });
  assert.equal(logs[0].evidence.response.outcome, 'deliver');
  const text = JSON.stringify(logs);
  for (const secret of ['w-ok', 'u-agent', 'org-a', 'renamed', 'resolved', 'NOTE-SECRET', 'op-ok']) assert.ok(!text.includes(secret), secret);
  // The next GET carries the new version.
  assert.equal((await get('w-ok', 'u-agent')).headers.get('etag'), '"2"');
});

test('a version conflict is 409 and changes nothing: an old expectedVersion, and the second of two updates from the same version', async () => {
  const a = await patch('w-conflict', 'u-agent', { expectedVersion: '1', patch: { status: 'resolved' } });
  assert.equal(a.status, 200);
  const b = await patch('w-conflict', 'u-admin', { expectedVersion: '1', patch: { status: 'closed' } });
  assert.equal(b.status, 409);
  assert.deepEqual(Object.keys(b.body), ['code', 'correlationId']);
  assert.equal(b.body.code, 'version_conflict');
  assert.equal(logs.at(-1).reason, 'conflict');
  assert.deepEqual({ status: stored('w-conflict').status, version: stored('w-conflict').version }, { status: 'resolved', version: 2 });
  // A version that never existed.
  assert.equal((await patch('w-conflict', 'u-agent', { expectedVersion: '99', patch: { status: 'closed' } })).status, 409);
  assert.equal(stored('w-conflict').version, 2);
});

test('a refused update is the same 404 as a GET of a missing ticket, and changes nothing', async () => {
  const missing = await get('w-none', 'u-agent');
  assert.equal(missing.status, 404);
  const body = { expectedVersion: '1', patch: { status: 'closed' } };
  const cases = [
    ['w-refuse', 'u-emp-a'], // the owner may read, but employees have no update grant
    ['w-refuse', 'svc-l1'], // a service without an update grant
    ['w-refuse', 'u-left'], // the membership is inactive
    ['w-restricted', 'u-admin'], // a mandatory deny
    ['w-none', 'u-agent'], // no such ticket
    ['w-refuse', 'u-other'], // another tenant (and no policy there)
  ];
  for (const [id, who] of cases) {
    const r = await patch(id, who, body);
    assert.equal(r.status, 404, `${who} ${id}`);
    assert.deepEqual(Object.keys(r.body), ['code', 'correlationId']);
    assert.equal(r.body.code, 'not_found');
  }
  // A patch with unknown fields on a ticket the principal may not update is refused at the decision,
  // before the patch is looked at: the answer does not tell that the ticket exists.
  assert.equal((await patch('w-refuse', 'u-emp-a', { expectedVersion: '1', patch: { ownerId: 'u-emp-a' } })).status, 404);
  assert.equal((await patch('w-none', 'u-agent', { expectedVersion: '1', patch: { ownerId: 'u-agent' } })).status, 404);
  assert.equal(stored('w-refuse').version, 1);
  assert.equal(stored('w-restricted').version, 1);
});

test('I05: a patch that touches tenant, id, owner, classification, version or any field outside update is refused whole (400)', async () => {
  const before_ = { ...stored('w-fields') };
  const patches = [
    { tenantId: 'org-b' }, { id: 'w-other' }, { ownerId: 'u-agent' }, { restricted: true }, { version: '9' }, { priority: 1 },
    { internalNote: 'x' }, { role: 'admin' }, { roles: ['admin'] }, { classification: 'public' },
    { status: 'closed', ownerId: 'u-agent' }, // an allowed field does not carry a forbidden one
    { title: 'x', tenantId: 'org-b' },
    { status: 1 }, { title: null }, { title: ['x'] }, { status: { eq: 'open' } }, {},
  ];
  for (const p of patches) {
    const r = await patch('w-fields', 'u-admin', { expectedVersion: '1', patch: p });
    assert.equal(r.status, 400, JSON.stringify(p));
    assert.equal(r.body.code, 'bad_request');
  }
  assert.deepEqual({ ...stored('w-fields') }, before_);
  // The writer itself refuses any change outside the writable columns, even if a host bug passed one.
  assert.throws(() => writer.updateTicket({
    tenantId: 'org-a', id: 'w-fields', principalId: 'u-admin', accessEpoch: 'x', version: '1', changes: { ownerId: 'u-admin' }, authorize: () => true,
  }), /only the writable fields/);
  assert.deepEqual({ ...stored('w-fields') }, before_);
});

test('RV-01 (DOC-17 R-02): the transaction checks the epoch, the row and the permission before it compares the versions or applies the rules', () => {
  const epoch = directory.snapshotOf('u-agent', 'org-a').accessEpoch;
  let n = 0;
  const run = (o) => {
    n += 1;
    return writer.updateTicket({
      tenantId: 'org-a', id: 'w-order', principalId: 'u-agent', accessEpoch: epoch, version: '1', expectedVersion: '1', changes: { status: 'closed' },
      authorize: () => ({ allow: true, evidence: { stub: true } }),
      operation: { operationId: `op-order-${n}`, purpose: 'ticket.update', fingerprint: `sha256:order-${n}` },
      record: { decisionId: randomUUID(), eventId: randomUUID(), at: new Date().toISOString() },
      ...o,
    });
  };
  const deny = () => ({ allow: false });
  const before_ = { ...stored('w-order') };
  for (const [what, o, want] of [
    // The host does not allow: denied, whatever the client's or the authorized version (no version told).
    ['denied, wrong expectedVersion', { authorize: deny, expectedVersion: '7' }, 'denied'],
    ['denied, the row moved since the decision', { authorize: deny, version: '9', expectedVersion: '9' }, 'denied'],
    ['denied, the change breaks the rules', { authorize: deny, changes: { status: 'archived' } }, 'denied'],
    // No such row now: denied (decided again, then 404), never a conflict.
    ['no row', { id: 'w-missing' }, 'denied'],
    ['no row, wrong expectedVersion', { id: 'w-missing', expectedVersion: '7' }, 'denied'],
    // An old epoch: stale before anything else is compared.
    ['stale, wrong expectedVersion', { accessEpoch: 'old', expectedVersion: '7' }, 'stale'],
    // Allowed: then the versions, then the rules.
    ['allowed, wrong expectedVersion', { expectedVersion: '7' }, 'conflict'],
    ['allowed, the row moved since the decision', { version: '9', expectedVersion: '9' }, 'conflict'],
    ['allowed, breaks the rules', { changes: { status: 'archived' } }, 'invalid'],
  ]) {
    assert.deepEqual(run(o), { status: want }, what);
  }
  assert.deepEqual({ ...stored('w-order') }, before_);
});

test('I05: the database refuses key changes, deletes, replacing inserts and changes that do not move the version', () => {
  const db = new Database(path);
  try {
    const raises = (sql, re) => assert.throws(() => db.exec(sql), re, sql);
    raises("UPDATE tickets SET tenant_id = 'org-b', version = version + 1 WHERE tenant_id = 'org-a' AND id = 'w-db'", /key never changes/);
    raises("UPDATE tickets SET id = 'w-db2', version = version + 1 WHERE tenant_id = 'org-a' AND id = 'w-db'", /key never changes/);
    raises("UPDATE tickets SET title = 'x' WHERE tenant_id = 'org-a' AND id = 'w-db'", /version forward/);
    raises("UPDATE tickets SET version = 1 WHERE tenant_id = 'org-a' AND id = 'w-db'", /version forward/);
    raises("DELETE FROM tickets WHERE tenant_id = 'org-a' AND id = 'w-db'", /never deleted/);
    raises("INSERT OR REPLACE INTO tickets SELECT tenant_id, id, 1, owner_id, restricted, status, priority, 'x', internal_note FROM tickets WHERE tenant_id = 'org-a' AND id = 'w-db'", /inserted once/);
    raises("INSERT INTO tickets SELECT tenant_id, id, 1, owner_id, restricted, status, priority, 'x', internal_note FROM tickets WHERE tenant_id = 'org-a' AND id = 'w-db' ON CONFLICT DO NOTHING", /inserted once/);
  } finally {
    db.close();
  }
  assert.deepEqual({ ...stored('w-db') }, row('org-a', 'w-db'));
});

test('the ticket rules on the state after the change: status in the workflow, a title of 1-200 characters without control characters', async () => {
  for (const p of [{ status: 'deleted' }, { status: 'Open' }, { title: '' }, { title: 'a\u0000b' }, { title: 'a\nb' }, { title: 'x'.repeat(201) }]) {
    const r = await patch('w-rules', 'u-agent', { expectedVersion: '1', patch: p });
    assert.equal(r.status, 400, JSON.stringify(p));
    assert.equal(logs.at(-1).reason, 'invalid');
  }
  assert.equal(stored('w-rules').version, 1);
  // 200 characters (code points, not UTF-16 units) is allowed.
  const r = await patch('w-rules', 'u-agent', { expectedVersion: '1', patch: { title: '😀'.repeat(200) } });
  assert.equal(r.status, 200);
});

// The body's depth: the body (1), patch (2), then `arrays` nested arrays and the string inside them.
const nested = (arrays) => JSON.parse('['.repeat(arrays) + '"x"' + ']'.repeat(arrays)); // depth arrays + 3

test('the body: JSON only, 1 MiB, no duplicate keys, the DTO limits, exactly operationId, expectedVersion and patch; checked before the ticket is read', async () => {
  const b = (o) => JSON.stringify({ operationId: 'op-body', ...o });
  const ok = b({ expectedVersion: '1', patch: { status: 'closed' } });
  const bad = [
    [ok, 'text/plain', 415], [ok, undefined, 415], [ok, 'application/json; charset=latin1', 415],
    ['{"operationId":"op-body","expectedVersion":"1","patch":{"status":"closed"}', 'application/json', 400], // truncated
    ['{"operationId":"op-body","expectedVersion":"1","expectedVersion":"1","patch":{"status":"closed"}}', 'application/json', 400],
    ['{"operationId":"op-body","operationId":"op-body","expectedVersion":"1","patch":{"status":"closed"}}', 'application/json', 400],
    ['{"operationId":"op-body","expectedVersion":"1","patch":{"status":"closed","status":"open"}}', 'application/json', 400],
    [`\ufeff${ok}`, 'application/json', 400], // a BOM
    [Buffer.concat([Buffer.from('{"operationId":"op-body","expectedVersion":"1","patch":{"title":"'), Buffer.from([0xc3, 0x28]), Buffer.from('"}}')]), 'application/json', 400], // not UTF-8
    [b({ expectedVersion: 1, patch: { status: 'closed' } }), 'application/json', 400],
    [b({ expectedVersion: '', patch: { status: 'closed' } }), 'application/json', 400],
    [b({ expectedVersion: '1 ', patch: { status: 'closed' } }), 'application/json', 400],
    [b({ expectedVersion: '1', patch: [] }), 'application/json', 400],
    [b({ expectedVersion: '1', patch: null }), 'application/json', 400],
    [b({ expectedVersion: '1' }), 'application/json', 400],
    [b({ patch: { status: 'closed' } }), 'application/json', 400],
    [b({ expectedVersion: '1', patch: { status: 'closed' }, reason: 'x' }), 'application/json', 400], // an extra key
    // I1-05: the operation ID is required: a visible-ASCII string of 1 to 256 characters.
    [JSON.stringify({ expectedVersion: '1', patch: { status: 'closed' } }), 'application/json', 400],
    [JSON.stringify({ operationId: 7, expectedVersion: '1', patch: { status: 'closed' } }), 'application/json', 400],
    [JSON.stringify({ operationId: '', expectedVersion: '1', patch: { status: 'closed' } }), 'application/json', 400],
    [JSON.stringify({ operationId: 'op 1', expectedVersion: '1', patch: { status: 'closed' } }), 'application/json', 400],
    [JSON.stringify({ operationId: 'x'.repeat(257), expectedVersion: '1', patch: { status: 'closed' } }), 'application/json', 400],
    [JSON.stringify({ operationId: null, expectedVersion: '1', patch: { status: 'closed' } }), 'application/json', 400],
    [JSON.stringify([{ operationId: 'op-body', expectedVersion: '1', patch: {} }]), 'application/json', 400],
    ['"x"', 'application/json', 400],
    [b({ expectedVersion: '1', patch: { title: nested(14) } }), 'application/json', 400], // depth 17
    [b({ expectedVersion: '1', patch: { title: Array.from({ length: 10000 }, () => 0) } }), 'application/json', 400], // nodes
  ];
  for (const [body, type, status] of bad) {
    const headers = type === undefined ? { 'content-type': '' } : { 'content-type': type };
    const r = await patch('w-body', 'u-agent', body, { headers });
    assert.equal(r.status, status, `${String(body).slice(0, 60)} ${type}`);
    // The same answers for a ticket that does not exist: nothing here depends on the ticket.
    assert.equal((await patch('w-none', 'u-agent', body, { headers })).status, status);
  }
  // Over 1 MiB: 413, the connection closed, the rest of the body not read (see oversized()).
  const big = b({ expectedVersion: '1', patch: { title: 'x'.repeat(1024 * 1024) } });
  for (const id of ['w-body', 'w-none']) {
    const r = await oversized(base, `/v1/tickets/${id}`, 'u-agent', big);
    assert.equal(r.status, 413, id);
    assert.equal(r.headers.connection, 'close', id);
    assert.equal(JSON.parse(r.text).code, 'payload_too_large', id);
  }
  assert.equal(stored('w-body').version, 1);
  // Authentication comes first; the method list names PATCH where a writer is configured.
  assert.equal((await patch('w-body', undefined, ok)).status, 401);
  const del = await send(base, '/v1/tickets/w-body', 'u-agent', { method: 'DELETE' });
  assert.equal(del.status, 405);
  assert.equal(del.headers.get('allow'), 'GET, PATCH');
  const listPatch = await send(base, '/v1/tickets', 'u-agent', { body: ok });
  assert.equal(listPatch.status, 405);
  assert.equal(listPatch.headers.get('allow'), 'GET');
  // Within the limits: depth 16 and 1 MiB pass the body checks (refused later by validation).
  assert.equal((await patch('w-body', 'u-agent', { expectedVersion: '1', patch: { title: nested(13) } })).status, 400);
  assert.equal(logs.at(-1).evidence.stage, 'validate');
  assert.equal(stored('w-body').version, 1);
});

test('G1-03d: the node:http entry\'s own body checks (its other types\' PATCH): strict JSON, depth 16, with a session', async () => {
  // The tickets' PATCH is the Gateway's; the same type on another path is the node:http entry's, read
  // by the host's own parser (the Gateway's limits, ADR-059 §3).
  await withHost({ resources: [{ ...ticketResource({ store, writer, protections }), path: 'direct-tickets' }] }, async (_patch, url) => {
    const b = (o) => JSON.stringify({ operationId: 'op-direct', ...o });
    for (const [body, status, stage] of [
      ['{"operationId":"op-direct","expectedVersion":"1","patch":{"status":"closed","status":"open"}}', 400, undefined],
      [b({ expectedVersion: '1', patch: { title: nested(14) } }), 400, undefined], // depth 17
      [b({ expectedVersion: '1', patch: { title: nested(13) } }), 400, 'validate'], // depth 16: refused by validation
    ]) {
      logs.length = 0;
      const r = await send(url, '/v1/direct-tickets/w-body', 'u-agent', { body });
      assert.equal(r.status, status, body.slice(0, 80));
      assert.equal(logs.at(-1).result, stage === undefined ? 'bad_body' : 'refused', body.slice(0, 80));
      if (stage !== undefined) assert.equal(logs.at(-1).evidence.stage, stage);
    }
  });
  assert.equal(stored('w-body').version, 1);
});

test('the request deadline also bounds the reading of the PATCH body: a partial body gets 503 and the connection is closed (PR #22 review)', async () => {
  const deadlineMs = 150;
  await withHost({ deadlineMs }, async (_p, url) => {
    const { port } = new URL(url);
    const body = JSON.stringify({ expectedVersion: '1', patch: { status: 'closed' } });
    const jwt = await gatewayToken(directory, tokens['u-agent']); // G1-03d: the PATCH is the Gateway's
    logs.length = 0;
    const started = performance.now();
    const answer = await new Promise((resolve, reject) => {
      const socket = connect(Number(port), '127.0.0.1');
      let received = '';
      socket.on('data', (d) => { received += d; });
      socket.on('close', () => resolve({ received, ms: performance.now() - started }));
      socket.on('error', reject);
      // The headers declare the whole body; only its first half is sent, and the client then waits.
      socket.write([
        'PATCH /v1/tickets/w-body HTTP/1.1', 'Host: 127.0.0.1', `Authorization: Bearer ${jwt}`,
        'Content-Type: application/json', `Content-Length: ${body.length}`, '', body.slice(0, body.length / 2),
      ].join('\r\n'));
      setTimeout(() => { socket.destroy(); reject(new Error('the host kept the connection past its deadline')); }, deadlineMs * 20);
    });
    assert.match(answer.received, /^HTTP\/1\.1 503 /);
    assert.match(answer.received, /\r\nconnection: close\r\n/i);
    assert.match(answer.received, /"code":"unavailable"/);
    assert.ok(answer.ms >= deadlineMs * 0.8 && answer.ms < deadlineMs * 10, `answered and closed after ${answer.ms} ms`);
    // G1-03d: the Gateway reads the body and answers; the host's handler never runs, so nothing is logged
    // (the Gateway's answer is counted as gateway_answer on the host's metrics).
    assert.deepEqual(logs.map((e) => e.result), []);
  });
  assert.equal(stored('w-body').version, 1);
});

test('I03: a revocation committed after the decision and before the transaction refuses the update; it is never committed on the old decision', async () => {
  try {
    await withHost({ writer: writerWith(() => directory.update('u-agent2', { roles: [] })) }, async (patch2) => {
      logs.length = 0;
      const r = await patch2('w-revoke', 'u-agent2', { expectedVersion: '1', patch: { status: 'closed' } });
      assert.equal(r.status, 404);
      // The transaction saw the new epoch; the second decision, on the refreshed snapshot, refused.
      assert.deepEqual(logs.map((e) => [e.result, e.reason, e.retried]), [['rejected', 'stale', false], ['refused', undefined, true]]);
      assert.equal(logs[1].evidence.stage, 'authorize');
    });
    assert.equal(stored('w-revoke').version, 1);
    assert.equal(stored('w-revoke').status, 'open');
  } finally {
    directory.update('u-agent2', { roles: ['agent'] });
  }
});

test('I03: a revocation committed right after the update commits withholds the item; the receipt says it committed', async () => {
  const g = await get('w-after', 'u-agent2');
  assert.equal(g.status, 200);
  try {
    const revokeAfter = {
      ...writer,
      updateTicket: (u) => {
        const out = writer.updateTicket(u);
        directory.update('u-agent2', { roles: [] });
        return out;
      },
    };
    await withHost({ writer: revokeAfter }, async (patch2) => {
      logs.length = 0;
      const r = await patch2('w-after', 'u-agent2', { expectedVersion: '1', patch: { status: 'resolved' } });
      // I1-05: the receipt alone (I1-04 answered 204): no item, no ETag.
      assert.equal(r.status, 200);
      assert.deepEqual(Object.keys(r.body), ['receipt']);
      assert.equal(r.body.receipt.resourceVersion, '2');
      assert.equal(r.headers.get('etag'), null);
      assert.equal(logs.at(-1).result, 'committed');
      assert.deepEqual({ outcome: logs.at(-1).evidence.response.outcome, stage: logs.at(-1).evidence.response.stage }, { outcome: 'withheld', stage: 'final_check' });
    });
    assert.equal(stored('w-after').version, 2);
    // After the revocation, the ticket is no longer readable for the principal.
    assert.equal((await get('w-after', 'u-agent2')).status, 404);
  } finally {
    directory.update('u-agent2', { roles: ['agent'] });
  }
});

/**
 * Another connection (a worker thread) runs `sql` in a BEGIN IMMEDIATE transaction and holds the
 * write lock for `holdMs` before it commits. Resolves `held` once the lock is taken.
 */
function holdWriteLock(sql, holdMs) {
  const worker = new Worker(`
    const { workerData, parentPort } = require('node:worker_threads');
    const { Database } = require('node:sqlite');
    const db = new Database(workerData.path, { timeout: 5000 });
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('BEGIN IMMEDIATE');
    db.exec(workerData.sql);
    parentPort.postMessage('held');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.holdMs);
    db.exec('COMMIT');
    db.close();
    parentPort.postMessage('committed');
  `, { eval: true, workerData: { path, sql, holdMs } });
  let onHeld;
  const held = new Promise((resolve) => { onHeld = resolve; });
  const committed = new Promise((resolve, reject) => {
    worker.on('message', (m) => (m === 'held' ? onHeld() : m === 'committed' ? resolve() : undefined));
    worker.on('error', reject);
  });
  return { held, committed, done: () => worker.terminate() };
}

test('I03 on the real database: the update waits for a revocation that holds the write lock, and is refused once it commits', async () => {
  // The revocation is a plain SQL change of another connection: the database moves the principal
  // epoch forward in the same transaction (db.mjs triggers).
  const hold = holdWriteLock("DELETE FROM role_assignments WHERE principal_id = 'u-agent2' AND tenant_id = 'org-a'", 300);
  try {
    await hold.held;
    logs.length = 0;
    const started = performance.now();
    // Decided on the last committed state (the revocation is not committed yet): an allow.
    const r = await patch('w-worker', 'u-agent2', { expectedVersion: '1', patch: { status: 'closed' } });
    const waited = performance.now() - started;
    await hold.committed;
    assert.equal(r.status, 404);
    assert.ok(waited >= 250, `the update waited ${waited} ms for the write lock`);
    assert.deepEqual(logs.map((e) => [e.result, e.reason, e.retried]), [['rejected', 'stale', false], ['refused', undefined, true]]);
    assert.equal(stored('w-worker').version, 1);
  } finally {
    await hold.done();
    directory.update('u-agent2', { roles: ['agent'] });
  }
  // With the role back, the same update commits.
  assert.equal((await patch('w-worker', 'u-agent2', { expectedVersion: '1', patch: { status: 'closed' } })).status, 200);
});

test('no write lock within the busy timeout: 503, nothing changed', async () => {
  const quick = openTicketWriter(path, { busyTimeoutMs: 50 });
  const hold = holdWriteLock("UPDATE tenants SET policy_epoch = policy_epoch + 1 WHERE tenant_id = 'org-b'", 400);
  try {
    await hold.held;
    await withHost({ writer: quick }, async (patch2) => {
      logs.length = 0;
      const r = await patch2('w-busy', 'u-agent', { expectedVersion: '1', patch: { status: 'closed' } });
      assert.equal(r.status, 503);
      assert.equal(r.body.code, 'unavailable');
      assert.deepEqual([logs.at(-1).result, logs.at(-1).reason], ['rejected', 'busy']);
    });
    await hold.committed;
  } finally {
    await hold.done();
    quick.close();
  }
  assert.equal(stored('w-busy').version, 1);
});

test('I10: another principal\'s role change never makes an update stale; the principal\'s own change and a tenant policy epoch bump do', async () => {
  const N = 20;
  let toggle = false;
  const flip = (id) => () => {
    toggle = !toggle;
    directory.update(id, { roles: toggle ? ['agent', 'auditor'] : ['agent'] });
  };
  let version = 1;
  // Unrelated: the bystander's roles change between every decision and its transaction.
  await withHost({ writer: writerWith(flip('u-bystander'), { every: true }) }, async (patch2) => {
    logs.length = 0;
    for (let i = 0; i < N; i++) {
      const r = await patch2('w-i10', 'u-agent', { expectedVersion: String(version), patch: { title: `t${i}` } });
      assert.equal(r.status, 200);
      version++;
    }
    assert.equal(logs.filter((e) => e.reason === 'stale' || e.retried).length, 0, 'STALE_CONTEXT rate of an unrelated principal');
  });
  // The principal itself (a change that keeps the permission): every update is decided again once.
  await withHost({ writer: writerWith(flip('u-agent'), { every: true }) }, async (patch2) => {
    logs.length = 0;
    // Every attempt changes the principal again, so the second attempt is stale too: refused (503).
    const r = await patch2('w-i10', 'u-agent', { expectedVersion: String(version), patch: { title: 'own' } });
    assert.equal(r.status, 503);
    assert.deepEqual(logs.map((e) => [e.reason, e.retried]), [['stale', false], ['stale', true]]);
  });
  await withHost({ writer: writerWith(flip('u-agent')) }, async (patch2) => {
    logs.length = 0;
    const r = await patch2('w-i10', 'u-agent', { expectedVersion: String(version), patch: { title: 'own' } });
    assert.equal(r.status, 200);
    version++;
    assert.deepEqual(logs.map((e) => [e.result, e.reason, e.retried]), [['rejected', 'stale', false], ['committed', undefined, true]]);
  });
  await withHost({ writer: writerWith(() => directory.bumpTenantPolicyEpoch('org-a')) }, async (patch2) => {
    logs.length = 0;
    const r = await patch2('w-i10', 'u-agent', { expectedVersion: String(version), patch: { title: 'tenant' } });
    assert.equal(r.status, 200);
    version++;
    assert.deepEqual(logs.map((e) => [e.result, e.reason, e.retried]), [['rejected', 'stale', false], ['committed', undefined, true]]);
  });
  // Another tenant's policy epoch: not stale.
  await withHost({ writer: writerWith(() => directory.bumpTenantPolicyEpoch('org-b')) }, async (patch2) => {
    logs.length = 0;
    assert.equal((await patch2('w-i10', 'u-agent', { expectedVersion: String(version), patch: { title: 'other tenant' } })).status, 200);
    version++;
    assert.deepEqual(logs.map((e) => [e.result, e.retried]), [['committed', false]]);
  });
  directory.update('u-bystander', { roles: ['agent'] });
  directory.update('u-agent', { roles: ['agent'] });
  assert.equal(stored('w-i10').version, version);
});

test('I10 on reads: another principal\'s role change between the load and the final check never makes a read stale; the reader\'s own does', async () => {
  const N = 20;
  let toggle = false;
  const flipOn = (id) => (s) => ({
    ...s,
    find: (tenant, ticket) => {
      toggle = !toggle;
      directory.update(id, { roles: toggle ? ['agent', 'auditor'] : ['agent'] });
      return s.find(tenant, ticket);
    },
  });
  // The session's snapshot first catches up with the directory (earlier tests changed the principal).
  assert.equal((await get('w-i10', 'u-agent')).status, 200);
  await withHost({ store: flipOn('u-bystander')(store) }, async (_p, url) => {
    logs.length = 0;
    for (let i = 0; i < N; i++) assert.equal((await send(url, '/v1/tickets/w-i10', 'u-agent', { method: 'GET' })).status, 200);
    // No stale retry (at authorize or at the final check), and every read confirmed by its final check.
    assert.equal(logs.length, N);
    assert.ok(logs.every((e) => e.result === 'deliver' && e.evidence.retry === undefined && e.evidence.confirmedBy === 'final_check'));
  });
  await withHost({ store: flipOn('u-agent')(store) }, async (_p, url) => {
    logs.length = 0;
    // The reader's own epoch moves at every lookup: never delivered on an old decision.
    assert.notEqual((await send(url, '/v1/tickets/w-i10', 'u-agent', { method: 'GET' })).status, 200);
    assert.ok(logs.at(-1).evidence.retry !== undefined);
  });
  directory.update('u-bystander', { roles: ['agent'] });
  directory.update('u-agent', { roles: ['agent'] });
});

test('a change of the row between the decision and the transaction is a conflict (409): only the other change is stored', async () => {
  const rw = new Database(path);
  try {
    const sneak = writerWith(() => rw.exec("UPDATE tickets SET title = 'theirs', version = version + 1 WHERE tenant_id = 'org-a' AND id = 'w-race'"));
    await withHost({ writer: sneak }, async (patch2) => {
      logs.length = 0;
      const r = await patch2('w-race', 'u-agent', { expectedVersion: '1', patch: { title: 'mine' } });
      assert.equal(r.status, 409);
      assert.equal(logs.at(-1).reason, 'conflict');
    });
  } finally {
    rw.close();
  }
  assert.deepEqual({ title: stored('w-race').title, version: stored('w-race').version }, { title: 'theirs', version: 2 });
});

test('RV-01 (N-01, N-03): on the node:http entry, a row changed after the decision is decided once more: still 409, and 400 for a validation refusal', async () => {
  const rw = new Database(path);
  const bump = (id) => rw.exec(`UPDATE tickets SET title = 'theirs', version = version + 1 WHERE tenant_id = 'org-a' AND id = '${id}'`);
  try {
    // A conflict: another update commits between the decision and the transaction (once).
    const sneak = writerWith(() => bump('w-race-direct'));
    // A validation refusal: another update commits between the load and the confirmation (once).
    let bumped = false;
    const racing = { ...store, find: (tenantId, id) => {
      const r = store.find(tenantId, id);
      if (id === 'w-vrace' && !bumped) {
        bumped = true;
        bump('w-vrace');
      }
      return r;
    } };
    await withHost({ resources: [{ ...ticketResource({ store: racing, writer: sneak, protections }), path: 'direct-tickets' }] }, async (_patch, url) => {
      const patch = (id, body) => send(url, `/v1/direct-tickets/${id}`, 'u-agent', { body });
      logs.length = 0;
      const c = await patch('w-race-direct', { expectedVersion: '1', patch: { title: 'mine' } });
      assert.deepEqual([c.status, c.body.code], [409, 'version_conflict']);
      assert.deepEqual(logs.filter((e) => e.result === 'rejected').map((e) => [e.reason, e.retried]), [['conflict', false], ['conflict', true]]);
      logs.length = 0;
      const v = await patch('w-vrace', { expectedVersion: '1', patch: { internalNote: 'x' } });
      assert.deepEqual([v.status, v.body.code], [400, 'bad_request']);
      assert.deepEqual(logs.filter((e) => e.result === 'refused').map((e) => [e.evidence.stage, e.retried]), [['validate', false], ['validate', true]]);
    });
  } finally {
    rw.close();
  }
  assert.deepEqual([stored('w-race-direct').version, stored('w-vrace').version], [2, 2]);
});

test('a policy revision activated between the decision and the transaction: the update is decided again under it (here: refused)', async () => {
  const doc = JSON.parse(readFileSync(join(fixtures, 'policy.example.json'), 'utf8'));
  // Revision 2 drops the update grant; the epoch is not bumped (the policy ref decides).
  writeFileSync(join(dir, 'policy.no-update.json'), JSON.stringify({ ...doc, revision: doc.revision + 1, grants: doc.grants.filter((g) => g.action !== 'update') }));
  const r2 = activatePolicy(join(dir, 'policy.no-update.json'), join(fixtures, 'catalog.example.json'));
  const pols = new Map(policies);
  const prots = new Map(protections);
  const swap = writerWith(() => {
    pols.set(policy.tenantId, r2.compiled);
    prots.set(policy.tenantId, activateProtection(r2.compiled, join(config, 'ticket-read.profile.json')));
  });
  await withHost({ policies: pols, protections: prots, writer: swap }, async (patch2) => {
    logs.length = 0;
    const r = await patch2('w-policy', 'u-agent', { expectedVersion: '1', patch: { status: 'closed' } });
    assert.equal(r.status, 404);
    assert.deepEqual(logs.map((e) => [e.result, e.reason, e.retried]), [['rejected', 'denied', false], ['refused', undefined, true]]);
  });
  assert.equal(stored('w-policy').version, 1);
});

test('a host error in the transaction rolls it back: 503 (outcome unknown to the client), nothing changed', async () => {
  const broken = { ...writer, updateTicket: () => { throw new Error('disk on fire'); } };
  await withHost({ writer: broken }, async (patch2) => {
    logs.length = 0;
    const r = await patch2('w-host', 'u-agent', { expectedVersion: '1', patch: { status: 'closed' } });
    assert.equal(r.status, 503);
    assert.equal(logs.at(-1).result, 'commit_unknown');
    assert.ok(!JSON.stringify(logs).includes('disk on fire'));
  });
  assert.equal(stored('w-host').version, 1);
});

test('the check after the update: a change beyond the asked columns (here a trigger) rolls the transaction back', async () => {
  const rw = new Database(path);
  rw.exec(`CREATE TRIGGER test_sneaky AFTER UPDATE OF title ON tickets WHEN NEW.id = 'w-verify'
    BEGIN UPDATE tickets SET internal_note = 'changed', version = version + 1 WHERE tenant_id = NEW.tenant_id AND id = NEW.id; END`);
  try {
    const r = await patch('w-verify', 'u-agent', { expectedVersion: '1', patch: { title: 'x' } });
    assert.equal(r.status, 503);
    assert.equal(logs.at(-1).result, 'commit_unknown');
  } finally {
    rw.exec('DROP TRIGGER test_sneaky');
    rw.close();
  }
  assert.deepEqual({ ...stored('w-verify') }, row('org-a', 'w-verify'));
});
