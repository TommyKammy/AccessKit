// G1-02d (ADR-059 §8, ADR-058 §3; G05): the tickets' single GET is served by @accesskit-js/gateway only,
// with Bearer (JWT) verified by @accesskit-js/identity-jose, over real loopback HTTP and a real SQLite
// file. The answers equal those of the node:http entry for the same type on another path (the direct
// path the Gateway replaced), and no request reaches the ticket through the node:http entry. Synthetic
// principals, tickets, keys and tokens only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase, openTicketStore } from '../src/db.mjs';
import { openDirectory, principalRecords } from '../src/directory.mjs';
import { activatePolicy, activateProtection } from '../src/policy.mjs';
import { createHost } from './fixture-host.mjs';
import { ticketResource } from '../src/resources.mjs';
import { ISSUER, PROFILE_ID, issue, strangerKey, testIdentity, tokenFor } from './idp.mjs';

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

let dir, store, directory, policy, protections, logs, gatewayHost, directHost, viaGateway, direct;
const sessions = {};
const jwts = {};

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ak-reference-gateway-'));
  createDatabase(join(dir, 'tickets.sqlite'), { tickets: ROWS, tenants: { 'org-a': 1, 'org-b': 1 }, principals: principalRecords(PRINCIPALS) });
  store = openTicketStore(join(dir, 'tickets.sqlite'));
  directory = openDirectory(join(dir, 'tickets.sqlite'));
  policy = activatePolicy(join(fixtures, 'policy.example.json'), join(fixtures, 'catalog.example.json'));
  protections = new Map([[policy.tenantId, activateProtection(policy.compiled, join(config, 'ticket-read.profile.json'))]]);
  logs = [];
  const policies = new Map([[policy.tenantId, policy.compiled]]);
  // The tickets at /v1/tickets: the Gateway's route.
  gatewayHost = createHost({ policies, protections, store, directory, log: (e) => logs.push(e), identity: testIdentity() });
  viaGateway = await gatewayHost.listen();
  // The same type on another path: the node:http entry's single GET, with a session, as before G1-02d.
  directHost = createHost({ policies, protections, store, directory, log: () => {}, resources: [{ ...ticketResource({ store, protections }), path: 'direct-tickets' }] });
  direct = await directHost.listen();
  for (const p of PRINCIPALS) {
    sessions[p.id] = directory.createSession(p.id);
    jwts[p.id] = await tokenFor(directory, p.id);
  }
});

after(async () => {
  await gatewayHost.close();
  await directHost.close();
  store.close();
  directory.close();
  rmSync(dir, { recursive: true, force: true });
});

async function get(url, path, token, init = {}) {
  const headers = token === undefined ? {} : { authorization: `Bearer ${token}` };
  const res = await fetch(`${url}${path}`, { ...init, headers: { ...headers, ...(init.headers ?? {}) } });
  const bytes = Buffer.from(await res.arrayBuffer());
  const text = bytes.toString('utf8');
  return { status: res.status, headers: res.headers, bytes, text, body: text === '' ? undefined : JSON.parse(text) };
}

/** One request with a raw request target (no URL parsing on the way), on its own connection. */
function raw(url, method, target, headers = {}) {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = connect({ host: hostname, port: Number(port) });
    let data = '';
    socket.setEncoding('latin1');
    socket.on('data', (c) => { data += c; });
    socket.on('error', reject);
    socket.on('end', () => {
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(data)?.[1]);
      resolve({ status, text: data.slice(data.indexOf('\r\n\r\n') + 4) });
    });
    const lines = [`${method} ${target} HTTP/1.1`, `host: ${hostname}:${port}`, 'connection: close', ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
    // Written, not ended: the server closes the connection after its answer (connection: close).
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
  });
}

const sameAnswer = (a, b, what) => {
  assert.equal(a.status, b.status, what);
  for (const h of ['content-type', 'cache-control', 'x-content-type-options', 'etag']) assert.equal(a.headers.get(h), b.headers.get(h), `${what}: ${h}`);
  if (a.status === 200) assert.deepEqual(a.bytes, b.bytes, what);
  else assert.deepEqual({ ...a.body, correlationId: '' }, { ...b.body, correlationId: '' }, what);
};

test('parity (G1-02d): for every principal and ID, the Gateway\'s answer is the direct path\'s, byte for byte', async () => {
  const seen = { 200: 0, 404: 0 };
  for (const p of PRINCIPALS) {
    for (const id of IDS) {
      const a = await get(viaGateway, `/v1/tickets/${id}`, jwts[p.id]);
      const b = await get(direct, `/v1/direct-tickets/${id}`, sessions[p.id]);
      sameAnswer(a, b, `${p.id} ${id}`);
      seen[a.status] = (seen[a.status] ?? 0) + 1;
      if (a.status === 200) assert.match(a.headers.get('etag'), /^"[^"]+"$/);
    }
  }
  assert.ok(seen[200] >= 6 && seen[404] >= 20, JSON.stringify(seen));
});

test('the Gateway\'s route takes a verified bearer token bound to a principal; nothing else (401), and an IdP it cannot reach is 503', async () => {
  const unauthenticated = async (token, what) => {
    const r = await get(viaGateway, '/v1/tickets/t-1', token);
    assert.equal(r.status, 401, what);
    assert.deepEqual(Object.keys(r.body), ['code', 'correlationId']);
    assert.equal(r.body.code, 'unauthenticated');
    assert.equal(r.headers.get('www-authenticate'), 'Bearer');
  };
  await unauthenticated(undefined, 'no header');
  await unauthenticated(sessions['u-emp-a'], 'a session token of the node:http routes');
  await unauthenticated(await issue('sub-never-bound'), 'a verified identity bound to no principal');
  await unauthenticated(await issue('sub-1', { signer: strangerKey }), 'another key with the same kid');
  await unauthenticated(await issue('sub-1', { claims: { exp: Math.floor(Date.now() / 1000) - 600 } }), 'expired');
  await unauthenticated(await issue('sub-1', { claims: { aud: 'https://elsewhere.example.test' } }), 'another audience');
  await unauthenticated(await issue('sub-1', { claims: { iss: 'https://idp.example.test/other' } }), 'another issuer');
  const own = await get(viaGateway, '/v1/tickets/t-1', jwts['u-emp-a']);
  assert.equal(own.status, 200);
  // The same identity under another profile or issuer is another identity: not bound.
  assert.equal(directory.identity({ profileId: 'other', issuer: ISSUER, subject: 'sub-1' }), undefined);
  assert.deepEqual(Object.keys(directory.identity({ profileId: PROFILE_ID, issuer: ISSUER, subject: 'sub-1' }) ?? {}).sort(), ['principalId', 'tenantId']);

  // A host without `identity`: every request to the route is 401 (there is no other way in).
  const closed = createHost({ policies: new Map([[policy.tenantId, policy.compiled]]), protections, store, directory, log: () => {} });
  const closedUrl = await closed.listen();
  // An IdP the verifier cannot reach: 503, never an allow.
  const down = createHost({ policies: new Map([[policy.tenantId, policy.compiled]]), protections, store, directory, log: () => {}, identity: testIdentity({ jwks: 'down' }) });
  const downUrl = await down.listen();
  try {
    const r = await get(closedUrl, '/v1/tickets/t-1', jwts['u-emp-a']);
    assert.equal(r.status, 401);
    assert.equal((await get(downUrl, '/v1/tickets/t-1', jwts['u-emp-a'])).status, 503);
  } finally {
    await closed.close();
    await down.close();
  }
});

test('no direct path (G05): no request target or method reaches a ticket through the node:http entry', async () => {
  const title = 'title org-a/t-1';
  const targets = [
    '/v1/tickets/t-1', '/v1/tickets/t-1?fields=internalNote', '/v1/tickets/t-1/', '/v1/tickets//t-1', '/v1/tickets/%74-1',
    '/v1/tickets/t%2D1', '/v1/tickets/./t-1', '/v1/x/../tickets/t-1', '/v1/tickets/t-1#x', '//v1/tickets/t-1', '/V1/tickets/t-1',
    '/v1/Tickets/t-1', '/v1/tickets/t-1;x', `http://127.0.0.1/v1/tickets/t-1`, '/v1/tickets/t-1%00', '/v1/tickets/t-1%2F',
  ];
  const results = [];
  for (const target of targets) {
    for (const method of ['GET', 'HEAD', 'POST', 'PATCH']) {
      for (const [kind, token] of [['session', sessions['u-emp-a']], ['jwt', jwts['u-emp-a']]]) {
        const r = await raw(viaGateway, method, target, { authorization: `Bearer ${token}` });
        results.push({ target, method, kind, status: r.status });
        if (r.status === 200) {
          // Only the Gateway answers 200: a GET with a bearer token on a path the Gateway accepts.
          assert.deepEqual([method, kind], ['GET', 'jwt'], target);
        }
        if (!(method === 'GET' && kind === 'jwt')) assert.ok(!r.text.includes(title), `${method} ${target} ${kind}`);
      }
    }
  }
  const delivered = results.filter((r) => r.status === 200).map((r) => r.target);
  // The URL parser of the adapter resolves "." segments before the Gateway checks the path (DOC-10 (e)).
  assert.deepEqual(delivered, ['/v1/tickets/t-1', '/v1/tickets/./t-1']);
  // A session token never opens the route; the node:http entry still serves its own routes with it.
  assert.ok(results.filter((r) => r.kind === 'session' && r.method === 'GET' && r.target.startsWith('/v1/tickets/')).every((r) => r.status !== 200));
  assert.equal((await get(viaGateway, '/v1/tickets?limit=5', sessions['u-emp-a'])).status, 200);
});

test('a stale snapshot within a request is refreshed for that request only, never used for the answer', async () => {
  let n = 0;
  const policies = new Map([[policy.tenantId, policy.compiled]]);
  // The existing host's own authorization (ADR-045) allows agents only: its check in the final check
  // reads the request's snapshot, which must be the refreshed one.
  const hostAuthorization = Object.freeze({ check: ({ principal }) => (principal.roles.includes('agent') ? 'allow' : 'deny'), listClause: () => undefined });
  const changing = createHost({
    // After the request was authenticated (its snapshot read) and before the read starts, the principal
    // is promoted: its epoch moves, so the request's snapshot is stale when the read begins.
    policies: { get: (t) => { if (++n === 1) directory.update('u-emp-b', { roles: ['agent'] }); return policies.get(t); } },
    protections,
    store,
    resources: [{ ...ticketResource({ store, protections }), hostAuthorization }],
    directory,
    log: (e) => logs.push(e),
    identity: testIdentity(),
  });
  const url = await changing.listen();
  try {
    logs.length = 0;
    const r = await get(url, '/v1/tickets/t-1', jwts['u-emp-b']);
    assert.equal(r.status, 200);
    assert.ok('internalNote' in r.body); // decided on the agent's snapshot, not the employee's
    assert.equal(logs.at(-1).evidence.retry, 'authorize');
    assert.equal(logs.at(-1).evidence.decision.accessEpoch, directory.currentAccessEpoch('u-emp-b', 'org-a'));
  } finally {
    directory.update('u-emp-b', { roles: ['employee'] });
    await changing.close();
  }
});

test('an identity bound to a principal that has no snapshot in its tenant now is 401, as a session without one', async () => {
  const gone = createHost({
    policies: new Map([[policy.tenantId, policy.compiled]]), protections, store, log: () => {}, identity: testIdentity(),
    directory: { ...directory, snapshotOf: (id, t) => (id === 'u-emp-a' ? undefined : directory.snapshotOf(id, t)) },
  });
  const url = await gone.listen();
  try {
    assert.equal((await get(url, '/v1/tickets/t-1', jwts['u-emp-a'])).status, 401);
    assert.equal((await get(url, '/v1/tickets/t-1', jwts['u-agent'])).status, 200);
  } finally {
    await gone.close();
  }
});

test('the host log: the route\'s outcomes with the Gateway\'s correlation ID; a host error is 500 with nothing of it in the answer', async () => {
  logs.length = 0;
  const r = await get(viaGateway, '/v1/tickets/t-2', jwts['u-emp-a']);
  assert.equal(r.status, 404);
  assert.deepEqual(logs.map((e) => [e.route, e.result, e.correlationId]), [['GET /v1/tickets/:id', 'refused', r.body.correlationId]]);

  const failing = createHost({
    policies: new Map([[policy.tenantId, policy.compiled]]),
    protections: { get: () => { throw new Error('secret-detail'); } },
    store, directory, log: (e) => logs.push(e), identity: testIdentity(),
  });
  const url = await failing.listen();
  try {
    logs.length = 0;
    const e = await get(url, '/v1/tickets/t-1', jwts['u-emp-a']);
    assert.equal(e.status, 500);
    assert.deepEqual(e.body, { code: 'internal_error', correlationId: e.body.correlationId });
    assert.doesNotMatch(e.text, /secret/);
    assert.deepEqual(logs, [{ correlationId: e.body.correlationId, route: 'GET /v1/tickets/:id', result: 'host_error', error: 'Error' }]);
  } finally {
    await failing.close();
  }

  // A store that fails while loading: the read's refusal is logged, and the answer is the Gateway's 500.
  const loadFails = createHost({
    policies: new Map([[policy.tenantId, policy.compiled]]),
    protections, store: { find: () => { throw new Error('secret-detail'); } }, directory, log: (e) => logs.push(e), identity: testIdentity(),
  });
  const url2 = await loadFails.listen();
  try {
    logs.length = 0;
    const e = await get(url2, '/v1/tickets/t-1', jwts['u-emp-a']);
    assert.equal(e.status, 500);
    assert.deepEqual(logs.map((x) => [x.result, x.evidence?.stage, x.evidence?.reasonCode]), [['refused', 'load', 'HOST_ERROR']]);
  } finally {
    await loadFails.close();
  }
});

test('the host\'s deadline is the Gateway\'s: 100 to 60,000 ms', () => {
  const make = (deadlineMs) => createHost({ policies: new Map(), protections, store, directory, deadlineMs });
  assert.throws(() => make(99), TypeError);
  assert.throws(() => make(60001), TypeError);
  assert.doesNotThrow(() => make(100));
});

test('bindings: one principal in one tenant per identity, only where it is a member', () => {
  const id = { profileId: PROFILE_ID, issuer: ISSUER, subject: 'sub-binding-test' };
  assert.throws(() => directory.bindIdentity(id, 'u-emp-a', 'org-b'), /no membership/);
  directory.bindIdentity(id, 'u-emp-a', 'org-a');
  assert.throws(() => directory.bindIdentity(id, 'u-agent', 'org-a'), /already bound/);
  assert.deepEqual({ ...directory.identity(id) }, { principalId: 'u-emp-a', tenantId: 'org-a' });
  assert.ok(Object.isFrozen(directory.identity(id)));
});
