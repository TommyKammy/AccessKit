// I0-01 (acceptance I00): the reference host serves GET /v1/tickets/:id over real loopback HTTP,
// from a real SQLite file, deciding with @accesskit-js/core + @accesskit-js/provider-casl and the frozen
// example policy and catalog. Since D1-01/D1-02 the response body is the sealed bytes of
// protectRead (@accesskit-js/protector-json). Synthetic principals and tickets only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { authorize } from '@accesskit-js/core';
import { createDatabase, openTicketStore } from '../src/db.mjs';
import { openDirectory, principalRecords } from '../src/directory.mjs';
import { activatePolicy, activateProtection, readDocument } from '../src/policy.mjs';
import { testIdentity, tokenFor } from './idp.mjs';
import { createHost } from './fixture-host.mjs';
import { resourceOf } from '../src/snapshot.mjs';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../../../docs/plan/v0.1/fixtures');
const config = join(dirname(fileURLToPath(import.meta.url)), '../config');

const PRINCIPALS = [
  { id: 'u-emp-a', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'] },
  { id: 'u-emp-b', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'] },
  { id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'] },
  { id: 'u-admin', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['admin', 'ghost-role'] },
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
  row('org-a', 't-4', { owner_id: null }), // NULL attribute: missing in the snapshot
  row('org-a', 't-5', { priority: 2 ** 60 }), // beyond the safe-integer range
  row('org-a', 't-6', { status: 'closed', priority: 1, owner_id: 'u-other' }),
  row('org-b', 't-1', { owner_id: 'u-other' }), // same ID in another tenant
  row('org-b', 't-9', { owner_id: 'u-other' }),
];

let dir, store, directory, host, base, logs, policy, protections;
const tokens = {};

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ak-reference-host-'));
  createDatabase(join(dir, 'tickets.sqlite'), { tickets: ROWS, tenants: { 'org-a': 1, 'org-b': 1 }, principals: principalRecords(PRINCIPALS) });
  store = openTicketStore(join(dir, 'tickets.sqlite'));
  directory = openDirectory(join(dir, 'tickets.sqlite'));
  policy = activatePolicy(join(fixtures, 'policy.example.json'), join(fixtures, 'catalog.example.json'));
  logs = [];
  protections = new Map([[policy.tenantId, activateProtection(policy.compiled, join(config, 'ticket-read.profile.json'))]]);
  host = createHost({ policies: new Map([[policy.tenantId, policy.compiled]]), protections, store, directory, log: (e) => logs.push(e), identity: testIdentity() });
  base = await host.listen();
  // G1-02d: the single GET is the Gateway's, with Bearer (JWT): each principal's token from the test IdP.
  for (const p of PRINCIPALS) tokens[p.id] = await tokenFor(directory, p.id);
});

after(async () => {
  await host.close();
  store.close();
  directory.close();
  rmSync(dir, { recursive: true, force: true });
});

async function get(path, who, init = {}) {
  const headers = who === undefined ? {} : { authorization: `Bearer ${tokens[who] ?? who}` };
  const res = await fetch(`${base}${path}`, { ...init, headers: { ...headers, ...(init.headers ?? {}) } });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, body: text === '' ? undefined : JSON.parse(text) };
}

test('the host listens on the IPv4 loopback address only', () => {
  assert.equal(host.server.address().address, '127.0.0.1');
});

test('allow: the response holds exactly the allowed fields, never attributes', async () => {
  const own = await get('/v1/tickets/t-1', 'u-emp-a');
  assert.equal(own.status, 200);
  assert.deepEqual(own.body, { id: 't-1', title: 'title org-a/t-1', status: 'open' });
  assert.equal(own.headers.get('cache-control'), 'no-store');
  assert.match(own.headers.get('content-type'), /^application\/json/);

  const agent = await get('/v1/tickets/t-2', 'u-agent');
  assert.deepEqual(Object.keys(agent.body), ['id', 'title', 'status', 'internalNote']);

  const auditor = await get('/v1/tickets/t-2', 'u-auditor'); // status in (resolved, closed), priority = 1
  assert.equal(auditor.status, 200);

  const service = await get('/v1/tickets/t-1', 'svc-l1'); // service: open tickets, id and title
  assert.deepEqual(service.body, { id: 't-1', title: 'title org-a/t-1' });

  for (const r of [own, agent, auditor, service]) {
    assert.doesNotMatch(r.text, /ownerId|owner_id|restricted|priority|u-emp/);
  }
});

test('deny, error, unknown row and other tenant all give the same 404 body', async () => {
  const cases = [
    ['/v1/tickets/t-2', 'u-emp-a'], // NO_GRANT: not the owner
    ['/v1/tickets/t-3', 'u-admin'], // MANDATORY_DENY: restricted
    ['/v1/tickets/t-9', 'u-admin'], // row exists only in org-b: not read at all
    ['/v1/tickets/t-404', 'u-admin'], // no such row
    ['/v1/tickets/t-4', 'u-emp-a'], // NULL owner: INVALID_INPUT
    ['/v1/tickets/t-5', 'u-agent'], // priority beyond the safe range: INVALID_INPUT
    ['/v1/tickets/t-1', 'u-left'], // INACTIVE membership
    ['/v1/tickets/t-1', 'u-other'], // org-b session: no org-b policy on this host
    ['/v1/tickets/%E0%A4%A', 'u-admin'], // malformed escape
    ['/v1/tickets/%20', 'u-admin'], // not an opaque token
  ];
  for (const [path, who] of cases) {
    const r = await get(path, who);
    assert.equal(r.status, 404, `${path} ${who}`);
    assert.deepEqual(Object.keys(r.body), ['code', 'correlationId'], path);
    assert.equal(r.body.code, 'not_found');
    assert.doesNotMatch(r.text, /NOTE-SECRET|title|MANDATORY|NO_GRANT|INVALID|INACTIVE/);
  }
});

function assertSafeReadLogs(logs) {
  for (const { correlationId, ...event } of logs) {
    // Only the Gateway's top-level ID is random. Its 16 bytes encode to 22 unpadded base64url characters.
    assert.match(correlationId, /^[A-Za-z0-9_-]{21}[AQgw]$/);
    assert.doesNotMatch(JSON.stringify(event), /NOTE-SECRET|title org|u-emp|u-admin|u-agent|org-a|t-1|t-3|t-4|t-5|t-9|ghost-role/);
  }
}

test('E03: a ticket ID substring is allowed only in a valid top-level Gateway correlation ID', () => {
  const correlationId = 'A'.repeat(18) + 't-9Q';
  const entry = { correlationId, route: 'GET /v1/tickets/:id', evidence: { outcome: 'refused' } };
  assertSafeReadLogs([entry, { ...entry, correlationId: 'A'.repeat(22) }]);
  for (const leak of [
    { correlationId: 't-9' },
    { correlationId: 'A'.repeat(21) + '!' },
    { route: 'GET /v1/tickets/t-9' },
    { evidence: { correlationId } },
    { evidence: { detail: 'NOTE-SECRET' } },
  ]) {
    assert.throws(() => assertSafeReadLogs([entry, { ...entry, ...leak }]), assert.AssertionError);
  }
});

test('the host log is the run\'s evidence by correlation ID: outcome and reason, without request values or IDs (E03)', async () => {
  logs.length = 0;
  const r = await get('/v1/tickets/t-3', 'u-admin');
  const entry = logs.find((e) => e.correlationId === r.body.correlationId);
  assert.deepEqual(Object.keys(entry), ['correlationId', 'route', 'result', 'evidence']);
  assert.equal(entry.result, 'refused');
  const { decision, ...rest } = entry.evidence;
  assert.deepEqual(rest, { operation: 'read', outcome: 'refused', stage: 'authorize', reasonCode: 'MANDATORY_DENY', metricsFailures: 0 });
  // A deny and an error are told apart by the decision's outcome (E1-01 handoff).
  assert.equal(decision.outcome, 'deny');
  assert.deepEqual({ ...decision.policyRef }, { ...policy.compiled.policyRef });
  await get('/v1/tickets/t-1', 'u-emp-a');
  assert.equal(logs.at(-1).evidence.protection.outcome, 'allow');
  assert.equal(logs.at(-1).evidence.confirmedBy, 'final_check');
  await get('/v1/tickets/t-4', 'u-emp-a');
  assert.equal(logs.at(-1).evidence.reasonCode, 'INVALID_INPUT');
  assert.equal(logs.at(-1).evidence.decision.outcome, 'error');
  await get('/v1/tickets/t-5', 'u-agent');
  assert.equal(logs.at(-1).evidence.reasonCode, 'INVALID_INPUT');
  // The SQL lookup is tenant-scoped: another tenant's row is never read, so never decided on.
  await get('/v1/tickets/t-9', 'u-admin');
  assert.equal(logs.at(-1).evidence.stage, 'load');
  assert.equal(logs.at(-1).evidence.reasonCode, 'NOT_FOUND');
  assert.ok(!('decision' in logs.at(-1).evidence));
  assertSafeReadLogs(logs);
});

test('authentication, routes and methods: nothing outside the two routes passes', async () => {
  assert.equal((await get('/v1/tickets/t-1')).status, 401);
  assert.equal((await get('/v1/tickets/t-1', 'not-a-session')).status, 401);
  assert.equal((await get('/v1/tickets/t-1', undefined, { headers: { authorization: `Basic ${tokens['u-admin']}` } })).status, 401);
  // GET /v1/tickets is the I1-02 list (list.test.mjs).
  for (const path of ['/v1/tickets/', '/v1/ticketsx','/v1/tickets/t-1/', '/v1/tickets/t-1/x', '/v2/tickets/t-1', '/']) {
    assert.equal((await get(path, 'u-admin')).status, 404, path);
  }
  // G1-02d: the Gateway refuses a query the route does not declare (ADR-059 §3) as a bad request.
  assert.equal((await get('/v1/tickets/t-1?fields=internalNote', 'u-admin')).status, 400);
  for (const method of ['POST', 'PATCH', 'DELETE', 'PUT']) {
    const r = await get('/v1/tickets/t-1', 'u-admin', { method });
    assert.equal(r.status, 405, method);
    assert.equal(r.headers.get('allow'), 'GET');
  }
  assert.equal((await get(`/v1/tickets/${'a'.repeat(3000)}`, 'u-admin')).status, 414);
});

test('a role change after the token was issued: each request decides on the principal as it is now', async () => {
  // G1-02d: a bearer request reads the bound principal's snapshot when it is authenticated; nothing is
  // cached across requests (a stale snapshot within one request is refreshed: gateway.test.mjs).
  const token = await tokenFor(directory, 'u-emp-b');
  tokens.late = token;
  assert.equal((await get('/v1/tickets/t-1', 'late')).status, 404); // employee, not the owner
  directory.update('u-emp-b', { roles: ['agent'] }); // bumps the principal epoch
  logs.length = 0;
  const promoted = await get('/v1/tickets/t-1', 'late');
  assert.equal(promoted.status, 200);
  assert.ok('internalNote' in promoted.body);
  assert.ok(!('retry' in logs.at(-1).evidence));
  directory.update('u-emp-b', { roles: [] }); // revoked
  assert.equal((await get('/v1/tickets/t-1', 'late')).status, 404);
  assert.equal((await get('/v1/tickets/t-2', 'late')).status, 404);
});

test('a tenant policy epoch bump: the next request decides at the new epoch', async () => {
  const before = directory.currentAccessEpoch('u-emp-a', 'org-a');
  directory.bumpTenantPolicyEpoch('org-a');
  logs.length = 0;
  assert.equal((await get('/v1/tickets/t-1', 'u-emp-a')).status, 200);
  assert.ok(!('retry' in logs.at(-1).evidence));
  assert.notEqual(logs.at(-1).evidence.decision.accessEpoch, before);
  assert.equal(logs.at(-1).evidence.decision.accessEpoch, directory.currentAccessEpoch('u-emp-a', 'org-a'));
});

test('parity: for every session and row of its tenant, HTTP equals authorize on the same snapshots', async () => {
  const seen = { allow: 0, other: 0 };
  for (const p of PRINCIPALS.filter((x) => x.tenantId === 'org-a')) {
    for (const r of ROWS.filter((x) => x.tenant_id === 'org-a')) {
      const principal = directory.snapshotOf(p.id, 'org-a');
      const stored = store.find('org-a', r.id);
      const d = authorize(policy.compiled, { principal, resource: resourceOf(stored), action: 'read', expectedAccessEpoch: directory.currentAccessEpoch(p.id, 'org-a') });
      const res = await get(`/v1/tickets/${r.id}`, p.id);
      seen[d.outcome === 'allow' ? 'allow' : 'other']++;
      if (d.outcome === 'allow') {
        assert.equal(res.status, 200, `${p.id} ${r.id}`);
        assert.deepEqual(Object.keys(res.body), [...d.fields]);
        for (const f of d.fields) assert.equal(res.body[f], { id: r.id, title: r.title, status: r.status, internalNote: r.internal_note }[f]);
      } else {
        assert.equal(res.status, 404, `${p.id} ${r.id} ${d.reasonCode}`);
      }
    }
  }
  assert.ok(seen.allow >= 10 && seen.other >= 10, JSON.stringify(seen));
});

test('a row the projection rejects is answered with the same 404, and the reason is logged (D1-01)', async () => {
  // A store whose row breaks the catalog: title is not a string, internal_note holds a lone surrogate.
  const t1 = store.find('org-a', 't-1');
  const t2 = store.find('org-a', 't-2');
  const bad = createHost({
    policies: new Map([[policy.tenantId, policy.compiled]]),
    protections,
    store: { find: (tenant, id) => (id === 't-2' ? { ...t2, title: 42 } : id === 't-1' ? { ...t1, internal_note: 'x\uD800' } : undefined) },
    directory,
    log: (e) => logs.push(e),
    identity: testIdentity(),
  });
  const url = await bad.listen();
  try {
    for (const [id, who] of [['t-2', 'u-agent'], ['t-1', 'u-agent']]) {
      logs.length = 0;
      const res = await fetch(`${url}/v1/tickets/${id}`, { headers: { authorization: `Bearer ${tokens[who]}` } });
      const body = await res.json();
      assert.equal(res.status, 404, id);
      assert.deepEqual(Object.keys(body), ['code', 'correlationId']);
      assert.equal(logs.at(-1).evidence.stage, 'protect'); // allowed, then refused by the projection
      assert.deepEqual({ ...logs.at(-1).evidence.protection }, { outcome: 'error', reasonCode: 'INVALID_SOURCE', profileId: 'ticket-read', revision: 1 });
    }
    // The owner (employee) is allowed id/title/status only: the bad internal_note is never read.
    const own = await fetch(`${url}/v1/tickets/t-1`, { headers: { authorization: `Bearer ${tokens['u-emp-a']}` } });
    assert.equal(own.status, 200);
    assert.deepEqual(Object.keys(await own.json()), ['id', 'title', 'status']);
  } finally {
    await bad.close();
  }
});

test('the 200 body is exactly the sealed bytes; a tenant profile masks and blocks (D1-02)', async () => {
  // Default profile (no rules): the body equals the sealed bytes, byte for byte, with their length.
  const own = await fetch(`${base}/v1/tickets/t-1`, { headers: { authorization: `Bearer ${tokens['u-emp-a']}` } });
  const raw = Buffer.from(await own.arrayBuffer());
  assert.equal(Number(own.headers.get('content-length')), raw.length);
  assert.equal(raw.toString('utf8'), '{"id":"t-1","title":"title org-a/t-1","status":"open"}');
  // No metadata beyond the fixed headers (and Node's connection headers) is added to the sealed body.
  // I1-04: the ETag is the version the bytes were authorized at (a PATCH sends it back).
  const allowed = new Set(['content-type', 'content-length', 'cache-control', 'x-content-type-options', 'date', 'connection', 'keep-alive', 'etag']);
  assert.equal(own.headers.get('etag'), '"1"');
  for (const name of own.headers.keys()) assert.ok(allowed.has(name), name);

  const profile = join(dir, 'masking.profile.json');
  writeFileSync(profile, JSON.stringify({
    profileId: 'ticket-read-masked', revision: 2, resourceType: 'Ticket', action: 'read', mask: '[withheld]',
    rules: [{ field: 'internalNote', effect: 'mask' }],
  }));
  const blocking = join(dir, 'blocking.profile.json');
  writeFileSync(blocking, JSON.stringify({ profileId: 'ticket-read-blocked', revision: 1, resourceType: 'Ticket', action: 'read', rules: [{ field: 'internalNote', effect: 'block' }] }));
  for (const [file, check] of [
    [profile, async (agentRes, empRes) => {
      assert.equal(agentRes.status, 200);
      assert.deepEqual(await agentRes.json(), { id: 't-1', title: 'title org-a/t-1', status: 'open', internalNote: '[withheld]' });
      assert.equal(logs.at(-2).evidence.protection.outcome, 'redact');
      assert.deepEqual(Object.keys(await empRes.json()), ['id', 'title', 'status']);
      assert.equal(logs.at(-1).evidence.protection.outcome, 'allow');
    }],
    [blocking, async (agentRes, empRes) => {
      assert.equal(agentRes.status, 404); // blocked: withheld like any other non-allow
      assert.deepEqual(Object.keys(await agentRes.json()), ['code', 'correlationId']);
      assert.equal(logs.at(-2).evidence.protection.reasonCode, 'BLOCKED_FIELD');
      assert.equal(logs.at(-2).evidence.protection.outcome, 'blocked');
      assert.equal(empRes.status, 200); // the employee is not allowed internalNote: nothing to block
      await empRes.arrayBuffer();
    }],
  ]) {
    const masked = createHost({
      policies: new Map([[policy.tenantId, policy.compiled]]),
      protections: new Map([[policy.tenantId, activateProtection(policy.compiled, file)]]),
      store, directory, log: (e) => logs.push(e), identity: testIdentity(),
    });
    const url = await masked.listen();
    try {
      logs.length = 0;
      const a = await fetch(`${url}/v1/tickets/t-1`, { headers: { authorization: `Bearer ${tokens['u-agent']}` } });
      const e = await fetch(`${url}/v1/tickets/t-1`, { headers: { authorization: `Bearer ${tokens['u-emp-a']}` } });
      await check(a, e);
      assert.doesNotMatch(JSON.stringify(logs), /NOTE-SECRET|withheld/);
    } finally {
      await masked.close();
    }
  }

  // A profile that does not compile is never activated; a tenant without one gets the same 404.
  writeFileSync(profile, JSON.stringify({ profileId: 'bad', revision: 1, resourceType: 'Ticket', action: 'read', mask: '*', rules: [{ field: 'title', effect: 'mask' }] }));
  assert.throws(() => activateProtection(policy.compiled, profile), /mask_writable/);
  const none = createHost({ policies: new Map([[policy.tenantId, policy.compiled]]), protections: new Map(), store, directory, log: (e) => logs.push(e), identity: testIdentity() });
  const url = await none.listen();
  try {
    const r = await fetch(`${url}/v1/tickets/t-1`, { headers: { authorization: `Bearer ${tokens['u-emp-a']}` } });
    assert.equal(r.status, 404);
    await r.arrayBuffer();
    assert.equal(logs.at(-1).result, 'no_policy');
  } finally {
    await none.close();
  }
});

test('policy activation (ADR-024): digests are over the stored bytes; duplicate keys, BOM and invalid UTF-8 are refused', () => {
  const doc = readDocument(join(fixtures, 'policy.example.json'));
  assert.match(doc.digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(policy.compiled.policyRef.digest, doc.digest);
  const dup = join(dir, 'dup.json');
  writeFileSync(dup, '{"id":"ticket-policy","grants":[],"grants":[]}');
  assert.throws(() => readDocument(dup), /not strict JSON/); // G1-02d: @accesskit-js/gateway/json
  writeFileSync(dup, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"id":"x"}')]));
  assert.throws(() => readDocument(dup), /BOM/);
  writeFileSync(dup, Buffer.concat([Buffer.from('{"id":"'), Buffer.from([0xc3, 0x28]), Buffer.from('"}')]));
  assert.throws(() => readDocument(dup), /not strict JSON/); // invalid UTF-8, not replaced with U+FFFD
});

/** A second host on the same data, whose store runs `onFind` before each lookup (E1-02). */
async function withHost(storeOf, run, o = {}) {
  const h = createHost({ policies: new Map([[policy.tenantId, policy.compiled]]), protections, store: storeOf(store), directory, log: (e) => logs.push(e), identity: testIdentity(), ...o });
  const url = await h.listen();
  try {
    await run(async (path, who) => {
      const res = await fetch(`${url}${path}`, { headers: { authorization: `Bearer ${tokens[who] ?? who}` } });
      return { status: res.status, body: await res.json() };
    });
  } finally {
    await h.close();
  }
}

test('E02: a revocation between the load and the answer: the final check sees the new epoch, and the old bytes are not sent', async () => {
  const token = await tokenFor(directory, 'u-emp-b');
  tokens.revoked = token;
  directory.update('u-emp-b', { roles: ['agent'] });
  directory.refreshSession(token);
  let finds = 0;
  await withHost((s) => ({
    find: (tenant, id) => {
      // Right after the first read of the row, the agent role is taken away.
      if (finds++ === 0) queueMicrotask(() => directory.update('u-emp-b', { roles: [] }));
      return s.find(tenant, id);
    },
  }), async (get2) => {
    logs.length = 0;
    const r = await get2('/v1/tickets/t-1', 'revoked');
    assert.equal(r.status, 404);
    // Decided again on the refreshed session and a new row: no grant now.
    const { decision, ...rest } = logs.at(-1).evidence;
    assert.deepEqual(rest, { operation: 'read', outcome: 'refused', stage: 'authorize', reasonCode: 'NO_GRANT', retry: 'final_check', metricsFailures: 0 });
    assert.equal(decision.outcome, 'deny');
  });
});

test('E02: a row changed between the load and the answer is read once more, and the answer is the new row', async () => {
  const t1 = store.find('org-a', 't-1');
  let finds = 0;
  await withHost(() => ({
    // The first lookup sees version 1; every later one (the final check, the retry) version 2.
    find: (tenant, id) => (id !== 't-1' ? undefined : finds++ === 0 ? t1 : { ...t1, version: 2, title: 'changed' }),
  }), async (get2) => {
    logs.length = 0;
    const r = await get2('/v1/tickets/t-1', 'u-agent');
    assert.equal(r.status, 200);
    assert.equal(r.body.title, 'changed');
    assert.equal(logs.at(-1).evidence.retry, 'final_check');
    assert.equal(logs.at(-1).evidence.decision.resourceVersion, '2'); // the confirmed version
    // Always changing: refused after the one retry.
    let v = 10;
    // (Bounded: a host that retried more than once would run out of versions and answer at load.)
    await withHost(() => ({ find: (tenant, id) => (id === 't-1' && v < 20 ? { ...t1, version: v++ } : undefined) }), async (get3) => {
      logs.length = 0;
      assert.equal((await get3('/v1/tickets/t-1', 'u-agent')).status, 404);
      assert.equal(logs.at(-1).evidence.stage, 'final_check');
      assert.equal(logs.at(-1).evidence.reasonCode, 'STALE_CONTEXT');
    });
  });
});

test('E04: the deadline passes while loading: 503, and the late row is not used', async () => {
  let resolved = false;
  let lateLoad;
  await withHost((s) => ({
    find: (tenant, id) => (lateLoad = new Promise((resolve) => setTimeout(() => { resolved = true; resolve(s.find(tenant, id)); }, 600))),
  }), async (get2) => {
    logs.length = 0;
    const started = Date.now();
    const r = await get2('/v1/tickets/t-1', 'u-agent');
    assert.equal(r.status, 503);
    assert.deepEqual(Object.keys(r.body), ['code', 'correlationId']);
    assert.ok(Date.now() - started < 500, 'answered before the slow load ends');
    assert.equal(resolved, false);
    assert.equal(logs.at(-1).evidence.stage, 'load');
    assert.equal(logs.at(-1).evidence.reasonCode, 'DEADLINE_EXCEEDED');
    // The load that ignored the deadline still ends; nothing of it reaches the answer or the log.
    const logged = logs.length;
    await lateLoad;
    assert.equal(resolved, true);
    assert.equal(logs.length, logged);
  }, { deadlineMs: 100 }); // G1-02d: the Gateway's shortest deadline (ADR-059 §4)
});

test('E02: a revocation while the final check reads the row: the check sees it after the lookup', async () => {
  const token = await tokenFor(directory, 'u-emp-b');
  tokens.revokedLate = token;
  directory.update('u-emp-b', { roles: ['agent'] });
  directory.refreshSession(token);
  let finds = 0;
  await withHost((s) => ({
    find: async (tenant, id) => {
      const row = s.find(tenant, id);
      // The second lookup is the final check's: the role is taken away while it is pending.
      if (++finds === 2) {
        await new Promise((resolve) => setImmediate(resolve));
        directory.update('u-emp-b', { roles: [] });
      }
      return row;
    },
  }), async (get2) => {
    logs.length = 0;
    const r = await get2('/v1/tickets/t-1', 'revokedLate');
    assert.equal(r.status, 404);
    assert.equal(logs.at(-1).evidence.reasonCode, 'NO_GRANT');
    assert.equal(logs.at(-1).evidence.retry, 'final_check');
  });
});

test('E05: the metrics port counts each answer by outcome and reason, without IDs; a failing port changes no answer (ADR-018)', async () => {
  const counted = [];
  const metrics = { increment: (name, labels) => { counted.push([name, { ...labels }]); } };
  const answers = {};
  await withHost((s) => s, async (get2) => {
    for (const [id, who] of [['t-1', 'u-agent'], ['t-3', 'u-admin'], ['t-9', 'u-admin'], ['t-4', 'u-emp-a']]) answers[id] = await get2(`/v1/tickets/${id}`, who);
  }, { metrics });
  const results = counted.filter(([n]) => n === 'enforcement_result').map(([, l]) => `${l.outcome}:${l.stage ?? ''}:${l.reasonCode ?? ''}`);
  assert.deepEqual(results, ['deliver::', 'refused:authorize:MANDATORY_DENY', 'refused:load:NOT_FOUND', 'refused:authorize:INVALID_INPUT']);
  assert.deepEqual(counted.filter(([n]) => n === 'authz_decision').map(([, l]) => l.reasonCode ?? l.outcome), ['allow', 'MANDATORY_DENY', 'INVALID_INPUT']);
  assert.doesNotMatch(JSON.stringify(counted), /u-agent|u-admin|u-emp|org-a|t-1|t-3|t-4|t-9|title/);
  // The same requests with a port that throws, or returns a rejecting promise: the same answers.
  for (const failing of [{ increment: () => { throw new Error('metrics down'); } }, { increment: () => Promise.reject(new Error('metrics down')) }]) {
    await withHost((s) => s, async (get2) => {
      for (const [id, who] of [['t-1', 'u-agent'], ['t-3', 'u-admin'], ['t-9', 'u-admin'], ['t-4', 'u-emp-a']]) {
        const r = await get2(`/v1/tickets/${id}`, who);
        assert.equal(r.status, answers[id].status, id);
        assert.deepEqual({ ...r.body, correlationId: undefined }, { ...answers[id].body, correlationId: undefined }, id);
      }
    }, { metrics: failing });
  }
});
