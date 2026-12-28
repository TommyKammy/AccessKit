// G1-03c (ADR-060 §5-§7; G04, G05): the reference host's Gateway routes are @accesskit-js/gateway/facade's, and a
// type read from a registered upstream endpoint (upstreamLoad over @accesskit-js/gateway/upstream) is
// served at GET /v1/remote-tickets/:id. A loopback mock upstream serves the same synthetic tickets as
// the SQLite store, as JSON; the answers equal the store's route's. The Gateway's answers are counted
// on the host port (gateway_answer).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createUpstream } from '@accesskit-js/gateway/upstream';
import { upstreamLoad } from '@accesskit-js/gateway/facade';
import { createDatabase, openTicketStore } from '../src/db.mjs';
import { openDirectory, principalRecords } from '../src/directory.mjs';
import { activatePolicy, activateProtection } from '../src/policy.mjs';
import { createHost } from './fixture-host.mjs';
import { ticketResource } from '../src/resources.mjs';
import { upstreamTicketOf } from '../src/upstream.mjs';
import { testIdentity, tokenFor } from './idp.mjs';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../../../docs/plan/v0.1/fixtures');
const config = join(dirname(fileURLToPath(import.meta.url)), '../config');

const PRINCIPALS = [
  { id: 'u-emp-a', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'] },
  { id: 'u-emp-b', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'] },
  { id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'] },
  { id: 'u-auditor', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['auditor'] },
  { id: 'svc-l1', kind: 'service', tenantId: 'org-a', active: true, membershipActive: true, roles: ['l1-responder'] },
  { id: 'u-left', kind: 'human', tenantId: 'org-a', active: true, membershipActive: false, roles: ['agent'] },
  { id: 'u-other', kind: 'human', tenantId: 'org-b', active: true, membershipActive: true, roles: ['admin'] },
];
const row = (tenant_id, id, o) => ({
  tenant_id, id, version: 1, owner_id: 'u-emp-a', restricted: 0, status: 'open', priority: 2,
  title: `title ${tenant_id}/${id}`, internal_note: `NOTE-SECRET ${tenant_id}/${id}`, ...o,
});
const ROWS = [
  row('org-a', 't-1', {}),
  row('org-a', 't-2', { owner_id: 'u-emp-b', status: 'resolved', priority: 1 }),
  row('org-a', 't-3', { restricted: 1 }),
  row('org-a', 't-4', { owner_id: null }),
  row('org-a', 't-6', { status: 'closed', priority: 1, owner_id: 'u-other' }),
  row('org-b', 't-1', { owner_id: 'u-other' }),
  row('org-b', 't-9', { owner_id: 'u-other' }),
];
const IDS = ['t-1', 't-2', 't-3', 't-4', 't-6', 't-9', 't-404'];

/** A store row as the mock upstream's JSON (the same ticket, the same version). */
const asJson = (r) => ({
  id: r.id, tenantId: r.tenant_id, version: String(r.version), ...(r.owner_id === null ? {} : { ownerId: r.owner_id }),
  restricted: r.restricted === 1, status: r.status, priority: r.priority, title: r.title, internalNote: r.internal_note,
});

/** RV-04: upstream answers with one attribute or field of the wrong JSON type (or null), by ticket ID. */
const MISTYPED = Object.freeze({
  't-bad-priority': { priority: '2' }, // an attribute no condition of the agent's grant references
  't-bad-restricted': { restricted: 'no' },
  't-bad-owner': { ownerId: 42 },
  't-null-status': { status: null },
  't-bad-title': { title: 123 }, // a field
  't-bad-note': { internalNote: { text: 'NOTE-SECRET' } },
});
let dir, store, directory, policies, protections, logs, counted, host, url, mock;
// RV-02: run once right after the directory's next snapshotOf (the Gateway's authentication reads the
// principal's snapshot with it), so the principal changes between authentication and the host's setup.
let afterSnapshot;
const hooked = (d) => new Proxy(d, {
  get(target, key) {
    const v = Reflect.get(target, key, target);
    if (typeof v !== 'function') return v;
    if (key !== 'snapshotOf') return v.bind(target);
    return (...args) => {
      const snapshot = v.apply(target, args);
      const f = afterSnapshot;
      afterSnapshot = undefined;
      f?.();
      return snapshot;
    };
  },
});

/** The mock upstream: /api/tenants/:tenant/tickets/:id from ROWS, and a few ids that misbehave. */
async function startMock() {
  const seen = [];
  const hooks = new Map(); // id -> (n) => void, run before the n-th answer for that id
  const server = createServer((req, res) => {
    seen.push(req.url);
    const m = /^\/api\/tenants\/([^/]+)\/tickets\/([^/]+)$/.exec(req.url);
    const [, tenant, id] = m ?? [];
    const n = seen.filter((u) => u === req.url).length;
    hooks.get(id)?.(n);
    if (id === 't-err') return void res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"secret-detail"}');
    if (id === 't-foreign') {
      // A faulty upstream: another tenant's ticket under this tenant's path.
      const bytes = Buffer.from(JSON.stringify(asJson(row('org-b', 't-foreign', { owner_id: 'u-other' }))));
      return void res.writeHead(200, { 'content-type': 'application/json', 'content-length': bytes.length }).end(bytes);
    }
    if (Object.hasOwn(MISTYPED, id)) {
      // RV-04: the ticket t-1 of the principal's tenant, under this ID, with one value of the wrong JSON type.
      const bytes = Buffer.from(JSON.stringify({ ...asJson(row(tenant, id, {})), ...MISTYPED[id] }));
      return void res.writeHead(200, { 'content-type': 'application/json', 'content-length': bytes.length }).end(bytes);
    }
    if (id === 't-gzip') {
      const b = gzipSync(JSON.stringify(asJson(row('org-a', 't-gzip', {}))));
      return void res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': b.length }).end(b);
    }
    const r = ROWS.find((x) => x.tenant_id === tenant && x.id === id);
    if (r === undefined) return void res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
    const bytes = Buffer.from(JSON.stringify(asJson(r)));
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': bytes.length }).end(bytes);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, seen, hooks, origin: `http://127.0.0.1:${server.address().port}` };
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ak-reference-upstream-'));
  createDatabase(join(dir, 'tickets.sqlite'), { tickets: ROWS, tenants: { 'org-a': 1, 'org-b': 1 }, principals: principalRecords(PRINCIPALS) });
  store = openTicketStore(join(dir, 'tickets.sqlite'));
  directory = openDirectory(join(dir, 'tickets.sqlite'));
  const policy = activatePolicy(join(fixtures, 'policy.example.json'), join(fixtures, 'catalog.example.json'));
  policies = new Map([[policy.tenantId, policy.compiled]]);
  protections = new Map([[policy.tenantId, activateProtection(policy.compiled, join(config, 'ticket-read.profile.json'))]]);
  mock = await startMock();
  const upstream = createUpstream({
    endpoints: { ticket: { origin: mock.origin, internal: true, path: '/api/tenants/:tenant/tickets/:id', contentType: 'application/json', statuses: { 200: 'ok', 404: 'not_found' } } },
    fetch: globalThis.fetch,
  });
  logs = [];
  counted = [];
  host = createHost({
    policies, protections, store, directory: hooked(directory), log: (e) => logs.push(e), identity: testIdentity(),
    hostMetrics: { increment: (name, labels) => counted.push([name, labels]) },
    upstreamResources: [{
      path: 'remote-tickets', type: 'Ticket', protections,
      load: upstreamLoad(upstream, 'ticket', upstreamTicketOf, { params: ({ id, principal }) => ({ tenant: principal.tenantId, id }) }),
    }],
  });
  url = await host.listen();
});

after(async () => {
  await host.close();
  mock.server.close();
  store.close();
  directory.close();
  rmSync(dir, { recursive: true, force: true });
});

const jwts = {};
const jwt = async (id) => (jwts[id] ??= await tokenFor(directory, id));
async function get(path, token) {
  const res = await fetch(`${url}${path}`, { headers: token === undefined ? {} : { authorization: `Bearer ${token}` } });
  const bytes = Buffer.from(await res.arrayBuffer());
  const text = bytes.toString('utf8');
  return { status: res.status, headers: res.headers, bytes, text, body: text === '' ? undefined : JSON.parse(text) };
}

test('parity: for every principal and ID, the upstream type answers as the store\'s route does, byte for byte', async () => {
  const seen = { 200: 0, 404: 0 };
  for (const p of PRINCIPALS) {
    for (const id of IDS) {
      const a = await get(`/v1/remote-tickets/${id}`, await jwt(p.id));
      const b = await get(`/v1/tickets/${id}`, await jwt(p.id));
      const what = `${p.id} ${id}`;
      assert.equal(a.status, b.status, what);
      for (const h of ['content-type', 'cache-control', 'x-content-type-options', 'etag']) assert.equal(a.headers.get(h), b.headers.get(h), `${what}: ${h}`);
      if (a.status === 200) assert.deepEqual(a.bytes, b.bytes, what);
      else assert.deepEqual({ ...a.body, correlationId: '' }, { ...b.body, correlationId: '' }, what);
      seen[a.status] = (seen[a.status] ?? 0) + 1;
    }
  }
  assert.ok(seen[200] >= 6 && seen[404] >= 20, JSON.stringify(seen));
});

test('a principal no grant can allow is 404 without calling the upstream; the reason is in the log only', async () => {
  const before = mock.seen.length;
  logs.length = 0;
  const r = await get('/v1/remote-tickets/t-1', await jwt('u-left'));
  assert.equal(r.status, 404);
  assert.deepEqual(r.body, { code: 'not_found', correlationId: r.body.correlationId });
  assert.equal(mock.seen.length, before);
  assert.deepEqual(logs.map((e) => [e.route, e.result, e.upstream, e.reason, e.correlationId]), [['GET /v1/remote-tickets/:id', 'refused', 'refused_before_call', 'INACTIVE', r.body.correlationId]]);
  // A principal of another tenant (no policy there) is 404 before any upstream call too.
  assert.equal((await get('/v1/remote-tickets/t-1', await jwt('u-other'))).status, 404);
  assert.equal(mock.seen.length, before);
});

test('RV-02 (DOC-17 R-05): a principal revoked after the Gateway authenticated it is 404 with no upstream call', async () => {
  const before = mock.seen.length;
  // The request's snapshot is u-agent's as authenticated; the directory then moves its epoch. The plan
  // before the call is stale; refreshed, the principal is refused: no call (before RV-02, the upstream
  // was called and the refusal came after it).
  for (const [change, reason] of [[{ active: false }, 'INACTIVE'], [{ membershipActive: false }, 'INACTIVE'], [{ roles: [] }, 'NO_GRANT']]) {
    logs.length = 0;
    afterSnapshot = () => directory.update('u-agent', change);
    try {
      const r = await get('/v1/remote-tickets/t-1', await jwt('u-agent'));
      assert.equal(r.status, 404, reason);
      assert.deepEqual(r.body, { code: 'not_found', correlationId: r.body.correlationId });
      assert.deepEqual(logs.map((e) => [e.result, e.upstream, e.reason]), [['refused', 'refused_before_call', reason]], JSON.stringify(change));
    } finally {
      afterSnapshot = undefined;
      directory.update('u-agent', { active: true, membershipActive: true, roles: ['agent'] });
    }
  }
  assert.equal(mock.seen.length, before);
  // A stale epoch whose refreshed principal is still allowed: one call, decided on the refreshed snapshot.
  logs.length = 0;
  afterSnapshot = () => directory.update('u-agent', { roles: ['agent'] });
  try {
    const r = await get('/v1/remote-tickets/t-1', await jwt('u-agent'));
    assert.equal(r.status, 200);
    assert.ok('internalNote' in r.body);
    assert.equal(mock.seen.length, before + 1);
    assert.deepEqual([logs.at(-1).upstream, logs.at(-1).evidence.retry, logs.at(-1).evidence.decision.accessEpoch], ['ok', undefined, directory.currentAccessEpoch('u-agent', 'org-a')]);
  } finally {
    afterSnapshot = undefined;
  }
});

test('an upstream that is unavailable is 503, with nothing of its answer; not_found is 404', async () => {
  for (const [id, status, use] of [['t-err', 503, 'unavailable'], ['t-gzip', 503, 'unavailable'], ['t-404', 404, 'not_found']]) {
    logs.length = 0;
    const r = await get(`/v1/remote-tickets/${id}`, await jwt('u-agent'));
    assert.equal(r.status, status, id);
    assert.deepEqual(Object.keys(r.body), ['code', 'correlationId'], id);
    assert.doesNotMatch(r.text, /secret/, id);
    assert.deepEqual([logs.at(-1).upstream, logs.at(-1).evidence.stage], [use, 'load'], id);
  }
});

test('an upstream answer of another tenant or ID is no such ticket: 404, before any decision on it', async () => {
  logs.length = 0;
  const r = await get('/v1/remote-tickets/t-foreign', await jwt('u-agent'));
  assert.equal(r.status, 404);
  assert.deepEqual([logs.at(-1).upstream, logs.at(-1).evidence.stage, logs.at(-1).evidence.reasonCode], ['ok', 'load', 'NOT_FOUND']);
  assert.equal(upstreamTicketOf({ ...asJson(ROWS[0]), id: 't-2' }, { id: 't-1', principal: { tenantId: 'org-a' } }), undefined);
  assert.equal(upstreamTicketOf([], { id: 't-1', principal: { tenantId: 'org-a' } }), undefined);
  assert.equal(upstreamTicketOf({ ...asJson(ROWS[0]), version: 1 }, { id: 't-1', principal: { tenantId: 'org-a' } }), undefined);
});

test('RV-04 (DOC-17 R-04): an upstream value of the wrong type is passed on, and the read is refused as a whole, not answered without it', async () => {
  for (const [id, stage, reasonCode] of [
    ['t-bad-priority', 'authorize', 'INVALID_INPUT'],
    ['t-bad-restricted', 'authorize', 'INVALID_INPUT'],
    ['t-bad-owner', 'authorize', 'INVALID_INPUT'],
    ['t-null-status', 'authorize', 'INVALID_INPUT'],
    ['t-bad-title', 'protect', 'INVALID_SOURCE'],
    ['t-bad-note', 'protect', 'INVALID_SOURCE'],
  ]) {
    logs.length = 0;
    const r = await get(`/v1/remote-tickets/${id}`, await jwt('u-agent'));
    assert.equal(r.status, 404, id);
    assert.deepEqual(r.body, { code: 'not_found', correlationId: r.body.correlationId }, id);
    assert.doesNotMatch(r.text, /NOTE-SECRET|title/, id);
    assert.deepEqual([logs.at(-1).upstream, logs.at(-1).evidence.stage, logs.at(-1).evidence.reasonCode], ['ok', stage, reasonCode], id);
  }
  // The mapping passes every present value on as it is, and leaves out only an absent one.
  const request = { id: 't-1', principal: { tenantId: 'org-a' } };
  const loaded = upstreamTicketOf({ ...asJson(ROWS[0]), priority: '2', restricted: null, title: 123 }, request);
  assert.deepEqual(loaded.resource.attributes, { ownerId: 'u-emp-a', restricted: null, status: 'open', priority: '2' });
  assert.deepEqual(loaded.values, { id: 't-1', title: 123, status: 'open', internalNote: 'NOTE-SECRET org-a/t-1' });
  const { ownerId, ...noOwner } = asJson(ROWS[0]);
  assert.equal(Object.hasOwn(upstreamTicketOf(noOwner, request).resource.attributes, 'ownerId'), false);
});

test('G04: the principal\'s epoch moves during the upstream call: the final check is stale and the upstream is read once more', async () => {
  const path = '/api/tenants/org-a/tickets/t-2';
  const before = mock.seen.filter((u) => u === path).length;
  // u-emp-b reads its own t-2 as an employee; while the first call is answered, it becomes an agent (its
  // epoch moves). The bytes decided on the employee's snapshot are discarded, and the second read is the
  // agent's (with the internal note).
  mock.hooks.set('t-2', (n) => { if (n === before + 1) directory.update('u-emp-b', { roles: ['agent'] }); });
  try {
    logs.length = 0;
    const r = await get('/v1/remote-tickets/t-2', await jwt('u-emp-b'));
    assert.equal(r.status, 200);
    assert.ok('internalNote' in r.body);
    assert.equal(mock.seen.filter((u) => u === path).length, before + 2);
    assert.equal(logs.at(-1).evidence.retry, 'final_check');
    assert.equal(logs.at(-1).evidence.decision.accessEpoch, directory.currentAccessEpoch('u-emp-b', 'org-a'));
  } finally {
    mock.hooks.delete('t-2');
    directory.update('u-emp-b', { roles: ['employee'] });
  }
  // Without a change, one call and the employee's fields only.
  const again = mock.seen.filter((u) => u === path).length;
  const r = await get('/v1/remote-tickets/t-2', await jwt('u-emp-b'));
  assert.equal(r.status, 200);
  assert.equal('internalNote' in r.body, false);
  assert.equal(mock.seen.filter((u) => u === path).length, again + 1);
});

test('gateway_answer: every answer of the Gateway on the host port, by registered route (or "unmatched") and status', async () => {
  counted.length = 0;
  await get('/v1/tickets/t-1', await jwt('u-agent'));
  await get('/v1/remote-tickets/t-1', await jwt('u-agent'));
  await get('/v1/remote-tickets/t-err', await jwt('u-agent'));
  await get('/v1/tickets/t-1');
  await get('/v1/tickets/a/b', await jwt('u-agent'));
  const answers = counted.filter(([name]) => name === 'gateway_answer').map(([, labels]) => labels);
  assert.deepEqual(answers, [
    { route: 'GET /v1/tickets/:id', status: '200' },
    { route: 'GET /v1/remote-tickets/:id', status: '200' },
    { route: 'GET /v1/remote-tickets/:id', status: '503' },
    { route: 'GET /v1/tickets/:id', status: '401' },
    { route: 'unmatched', status: '404' },
  ]);
  // The node:http entry's routes are not the Gateway's: the list is counted as a host request only.
  counted.length = 0;
  await get('/v1/tickets?limit=1', directory.createSession('u-agent'));
  assert.deepEqual(counted.filter(([name]) => name === 'gateway_answer'), []);
});

test('upstreamResources are checked when the host is made', () => {
  const load = upstreamLoad(
    createUpstream({ endpoints: { t: { origin: 'https://upstream.test', path: '/t/:id', contentType: 'application/json', statuses: { 200: 'ok' } } }, fetch: globalThis.fetch }), 't', () => undefined);
  const make = (r) => createHost({ policies, protections, store, directory, upstreamResources: [r] });
  for (const bad of [
    undefined, { path: 'tickets', type: 'Ticket', protections, load }, { path: 'Remote', type: 'Ticket', protections, load },
    { path: 'remote', type: 'Ticket', protections, load: () => undefined }, { path: 'remote', type: 'Ticket', load },
    { path: 'remote', type: 'Ticket', protections, load, dlp: { output: {} } },
  ]) assert.throws(() => make(bad), TypeError, JSON.stringify(bad));
  assert.doesNotThrow(() => make({ path: 'remote', type: 'Ticket', protections, load }));
  // A path of a type the old entry serves: the Gateway would take its GETs (the Gateway's own overlap
  // check sees only its routes, so this is the host's check).
  const direct = { ...ticketResource({ store, protections }), path: 'archived-tickets', type: 'ArchivedTicket' };
  assert.throws(
    () => createHost({ policies, protections, store, directory, resources: [ticketResource({ store, protections }), direct], upstreamResources: [{ path: 'archived-tickets', type: 'Ticket', protections, load }] }),
    /upstreamResources: paths distinct/,
  );
  // The host's own routes (PR #89 review): GET /v1/operations/:id and GET /v1/policies/active stay theirs,
  // with or without a writer or a PAP.
  for (const path of ['operations', 'policies']) {
    assert.throws(() => make({ path, type: 'Ticket', protections, load }), /the path of the host's own routes/, path);
  }
});

test('the Gateway\'s ticket GET with a host authorization: an answer only when both allow; each difference is logged (I1-08c)', async () => {
  // The existing host refuses t-1 to everyone and allows every other row.
  const hostAuthorization = { check: ({ row: r }) => (r.id === 't-1' ? 'deny' : 'allow'), listClause: () => ({ status: 'none' }) };
  const shadowLogs = [];
  const composed = createHost({
    policies, protections, store, directory, log: (e) => shadowLogs.push(e), identity: testIdentity(),
    resources: [{ ...ticketResource({ store, protections }), hostAuthorization }],
  });
  const at = await composed.listen();
  try {
    const read = async (id, who) => {
      const before = shadowLogs.length;
      const res = await fetch(`${at}/v1/tickets/${id}`, { headers: { authorization: `Bearer ${await jwt(who)}` } });
      await res.arrayBuffer();
      const diffs = shadowLogs.slice(before).filter((e) => e.result === 'shadow_diff')
        .map(({ resourceType, resourceId, principalId, action, accesskit, host: h }) => ({ resourceType, resourceId, principalId, action, accesskit, host: h }));
      return { status: res.status, diffs };
    };
    // AccessKit allows, the host refuses at the final check: 404, logged.
    assert.deepEqual(await read('t-1', 'u-agent'), { status: 404, diffs: [{ resourceType: 'Ticket', resourceId: 't-1', principalId: 'u-agent', action: 'read', accesskit: 'allow', host: 'deny' }] });
    // AccessKit refuses (a restricted ticket of another owner), the host would allow: 404, logged.
    const refused = await read('t-3', 'u-emp-b');
    assert.equal(refused.status, 404);
    assert.equal(refused.diffs.length, 1);
    assert.deepEqual([refused.diffs[0].resourceId, refused.diffs[0].host], ['t-3', 'allow']);
    assert.notEqual(refused.diffs[0].accesskit, 'allow');
    // Both allow: 200, nothing logged. Both refuse: 404, nothing logged.
    assert.deepEqual(await read('t-2', 'u-agent'), { status: 200, diffs: [] });
    assert.deepEqual(await read('t-1', 'u-emp-b'), { status: 404, diffs: [] });
  } finally {
    await composed.close();
  }
});
