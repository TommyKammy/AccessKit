// @accesskit-js/gateway/facade (G1-03c; ADR-060 §2, §3, §5; DOC-10 (a), (b); G04, G05): readRoute composes
// enforceRead into a marked Gateway route and answers from a closed table; upstreamLoad plans before it
// calls a registered upstream; fixedRoute answers bytes fixed at registration.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { setTimeout as sleep } from 'node:timers/promises';
import { compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { compileProtectionProfile } from '@accesskit-js/protector-json';
import { compileDlpProfile, createScanner } from '@accesskit-js/dlp';
import { createGateway } from '@accesskit-js/gateway';
import { createUpstream } from '@accesskit-js/gateway/upstream';
import * as facade from '@accesskit-js/gateway/facade';
import { MAX_FIXED_BYTES, UPSTREAM_USES, fixedRoute, readRoute, upstreamLoad } from '@accesskit-js/gateway/facade';
import { typedCatalog, typedCatalogRef, typedPolicy, typedPolicyRef } from '../../../test/support/typed-catalog.mjs';

const compiledOf = () => {
  const r = compilePolicy(typedPolicy, typedPolicyRef, typedCatalog, typedCatalogRef, createCaslProvider());
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.compiled;
};
const compiled = compiledOf();
const protection = (() => {
  const r = compileProtectionProfile(compiled, { profileId: 'ticket-read', revision: 1, resourceType: 'Ticket', action: 'read', rules: [] });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.protection;
})();

const PRINCIPALS = Object.freeze({
  agent: { id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'], accessEpoch: 'e1' },
  emp: { id: 'u-emp', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'], accessEpoch: 'e1' },
  other: { id: 'u-other', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'], accessEpoch: 'e1' },
  none: { id: 'u-none', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: [], accessEpoch: 'e1' },
  inactive: { id: 'u-gone', kind: 'human', tenantId: 'org-a', active: false, membershipActive: true, roles: ['agent'], accessEpoch: 'e1' },
  foreign: { id: 'u-far', kind: 'human', tenantId: 'org-b', active: true, membershipActive: true, roles: ['agent'], accessEpoch: 'e1' },
});
const SECRET = 'SYNTH-INTERNAL-NOTE';
const rowOf = (id = 't-1', version = '7', title = 'Printer on fire') => ({
  resource: { type: 'Ticket', id, tenantId: 'org-a', version, attributes: { ownerId: 'u-emp', restricted: false, status: 'open', priority: 2 } },
  values: { id, title, status: 'open', internalNote: SECRET, priority: 2, escalated: false, secretKey: 'KEY-SECRET' },
});

const authenticate = async (headers) => {
  const m = /^Bearer ([a-z]+)$/.exec(headers.get('authorization') ?? '');
  return m !== null && Object.hasOwn(PRINCIPALS, m[1]) ? { status: 'authenticated', principal: m[1] } : { status: 'rejected' };
};
const get = (gateway, path, who = 'agent') => gateway.fetch(new Request(`http://facade.test${path}`, { headers: who === null ? {} : { authorization: `Bearer ${who}` } }));

/** A setup whose functions record their calls; `o` overrides any of them. */
function setupOf(who, o = {}, calls = []) {
  return {
    compiled, protection, principal: PRINCIPALS[who], expectedAccessEpoch: PRINCIPALS[who].accessEpoch,
    load: async () => { calls.push('load'); return rowOf(); },
    finalCheck: async (c) => { calls.push(['finalCheck', c.policyRef.revision, c.accessEpoch, c.resourceVersion]); return true; },
    ...o,
  };
}
/** A gateway with one readRoute whose prepare gives setupOf(principal, o()); outcomes collected. */
function gatewayOf(o = () => ({}), extra = {}) {
  const calls = [];
  const outcomes = [];
  const requests = [];
  const route = readRoute({
    path: '/v1/tickets/:id',
    prepare: (request) => {
      requests.push(request);
      const s = o(request, calls);
      return s === undefined ? undefined : setupOf(request.principal, { settled: (x) => outcomes.push(x), ...s }, calls);
    },
    ...extra,
  });
  const events = [];
  const gateway = createGateway({ routes: [route], authenticate, log: (e) => events.push(e), limits: { deadlineMs: 2000 } });
  return { gateway, route, calls, outcomes, requests, events };
}
/** Calls a route's handle directly, as the Gateway would, with the given signal. */
const handleOf = (route, { who = 'agent', id = 't-1', signal = new AbortController().signal } = {}) =>
  route.handle(Object.freeze({ principal: who, params: { id }, query: {}, body: undefined, signal, correlationId: 'c-test' }));
const json = async (r) => JSON.parse(await r.text());

test('the public surface: the builders and closed constants (G1-03d: writeRoute, COMMIT_REJECTIONS)', () => {
  assert.deepEqual(Object.keys(facade).sort(), ['COMMIT_REJECTIONS', 'MAX_FIXED_BYTES', 'UPSTREAM_USES', 'fixedRoute', 'listRoute', 'readRoute', 'receiptRoute', 'upstreamLoad', 'writeRoute']);
  assert.deepEqual([...UPSTREAM_USES], ['refused_before_call', 'ok', 'not_found', 'unavailable', 'deadline', 'aborted']);
  assert.equal(Object.isFrozen(UPSTREAM_USES), true);
  assert.equal(MAX_FIXED_BYTES, 64 * 1024);
});

test('ADR-063: callers can mutate only a copy of a completed answer', async () => {
  const { route } = gatewayOf();
  const answer = await handleOf(route);
  assert.equal(Object.isFrozen(answer), true);
  const first = answer.bytes;
  const expected = first.slice();
  first.fill(0);
  assert.deepEqual(answer.bytes, expected);
});

test('deliver: 200 with exactly the sealed bytes and the decision\'s version as ETag (DOC-10 (b))', async () => {
  const { gateway, calls, outcomes, requests } = gatewayOf();
  const r = await get(gateway, '/v1/tickets/t-1');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('etag'), '"7"');
  assert.equal(r.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.deepEqual(await json(r), { id: 't-1', title: 'Printer on fire', status: 'open', internalNote: SECRET, priority: 2, escalated: false });
  assert.deepEqual(calls, ['load', ['finalCheck', 1, 'e1', '7']]);
  // prepare got the Gateway's principal, the path's ID, the request's signal and correlation ID.
  assert.deepEqual(Object.keys(requests[0]), ['principal', 'id', 'signal', 'correlationId']);
  assert.equal(requests[0].principal, 'agent');
  assert.equal(requests[0].id, 't-1');
  assert.equal(Object.isFrozen(requests[0]), true);
  assert.equal(outcomes.length, 1);
  const [out] = outcomes;
  assert.deepEqual(Object.keys(out), ['route', 'correlationId', 'status', 'evidence']);
  assert.equal(out.route, 'GET /v1/tickets/:id');
  assert.equal(out.status, 200);
  assert.equal(out.evidence.outcome, 'deliver');
  assert.equal(out.evidence.confirmedBy, 'final_check');
  assert.equal(Object.isFrozen(out), true);
  // An employee sees the fields of their grant only: the protection is enforceRead's, not the host's.
  const emp = await get(gateway, '/v1/tickets/t-1', 'emp');
  assert.deepEqual(await json(emp), { id: 't-1', title: 'Printer on fire', status: 'open' });
});

test('every refusal is the same 404: no row, another owner, a foreign tenant, the final check, a stale read twice', async () => {
  const cases = [
    ['no row', 'agent', { load: async () => undefined }, 'load', 'NOT_FOUND'],
    ['another row', 'agent', { load: async () => rowOf('t-2') }, 'load', 'RESOURCE_MISMATCH'],
    ['not the owner', 'other', {}, 'authorize', 'NO_GRANT'],
    ['no grant', 'none', {}, 'authorize', 'NO_GRANT'],
    ['inactive', 'inactive', {}, 'authorize', 'INACTIVE'],
    ['foreign tenant', 'foreign', {}, 'authorize', 'TENANT_MISMATCH'],
    ['final check false', 'agent', { finalCheck: async () => false }, 'final_check', 'FINAL_CHECK_FAILED'],
    ['final check throws', 'agent', { finalCheck: async () => { throw new Error('secret-detail'); } }, 'final_check', 'HOST_ERROR'],
    ['final check odd', 'agent', { finalCheck: async () => 'yes' }, 'final_check', 'FINAL_CHECK_FAILED'],
    ['stale twice', 'agent', { finalCheck: async () => 'stale' }, 'final_check', 'STALE_CONTEXT'],
  ];
  for (const [what, who, o, stage, reasonCode] of cases) {
    const { gateway, outcomes } = gatewayOf(() => o);
    const r = await get(gateway, '/v1/tickets/t-1', who);
    assert.equal(r.status, 404, what);
    const body = await json(r);
    assert.deepEqual(Object.keys(body), ['code', 'correlationId'], what);
    assert.equal(body.code, 'not_found', what);
    assert.equal(r.headers.get('etag'), null, what);
    assert.equal(outcomes.length, 1, what);
    assert.equal(outcomes[0].status, 404, what);
    assert.equal(outcomes[0].correlationId, body.correlationId, what);
    assert.equal(outcomes[0].evidence.stage, stage, what);
    assert.equal(outcomes[0].evidence.reasonCode, reasonCode, what);
    assert.ok(!JSON.stringify(outcomes[0]).includes('secret-detail'), what);
  }
});

test('a stale final check reads once more, then delivers the second read\'s bytes (G04)', async () => {
  let n = 0;
  const { gateway, calls, outcomes } = gatewayOf((request, calls) => ({
    load: async () => { calls.push('load'); n++; return rowOf('t-1', String(6 + n), `title ${n}`); },
    finalCheck: async (c) => { calls.push(['finalCheck', c.resourceVersion]); return c.resourceVersion === '7' ? 'stale' : true; },
    refreshPrincipal: async () => { calls.push('refresh'); return { principal: PRINCIPALS.agent, expectedAccessEpoch: 'e1' }; },
  }));
  const r = await get(gateway, '/v1/tickets/t-1');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('etag'), '"8"');
  assert.equal((await json(r)).title, 'title 2');
  assert.deepEqual(calls, ['load', ['finalCheck', '7'], 'refresh', 'load', ['finalCheck', '8']]);
  assert.equal(outcomes[0].evidence.retry, 'final_check');
});

test('500 for a host error while loading or preparing; the error text never leaves', async () => {
  const cases = [
    ['load throws', () => ({ load: async () => { throw new Error('secret-detail'); } }), true],
    ['load throws synchronously', () => ({ load: () => { throw new Error('secret-detail'); } }), true],
    ['prepare throws', () => { throw new Error('secret-detail'); }, false],
    ['no final check', () => ({ finalCheck: undefined }), false],
    ['load is not a function', () => ({ load: 'row' }), false],
    ['refresh is not a function', () => ({ refreshPrincipal: 1 }), false],
    ['no protection', () => ({ protection: undefined }), false],
  ];
  for (const [what, o, ran] of cases) {
    const { gateway, outcomes, events } = gatewayOf(o);
    const r = await get(gateway, '/v1/tickets/t-1');
    assert.equal(r.status, 500, what);
    const text = await r.text();
    assert.equal(JSON.parse(text).code, 'internal_error', what);
    assert.ok(!text.includes('secret-detail'), what);
    assert.deepEqual(events, [{ kind: 'handler_error', route: 'GET /v1/tickets/:id' }], what);
    assert.equal(outcomes.length, ran ? 1 : 0, what);
    if (ran) assert.deepEqual([outcomes[0].status, outcomes[0].evidence.stage, outcomes[0].evidence.reasonCode], [500, 'load', 'HOST_ERROR'], what);
  }
});

test('prepare giving undefined is 404 with no run; an ID over 256 characters is 404 with no host call', async () => {
  const { gateway, outcomes, requests } = gatewayOf(() => undefined);
  const r = await get(gateway, '/v1/tickets/t-1');
  assert.equal(r.status, 404);
  assert.equal((await json(r)).code, 'not_found');
  assert.equal(outcomes.length, 0);
  assert.equal(requests.length, 1);
  const long = gatewayOf();
  assert.equal((await get(long.gateway, `/v1/tickets/${'x'.repeat(257)}`)).status, 404);
  assert.equal(long.requests.length, 0);
  assert.equal((await get(long.gateway, `/v1/tickets/${'x'.repeat(256)}`)).status, 404); // load: another row
  assert.equal(long.requests.length, 1);
});

test('the deadline while loading is 503; the request\'s abort stops the run and calls nothing more', async () => {
  const calls = [];
  const route = readRoute({
    path: '/v1/tickets/:id',
    prepare: () => setupOf('agent', { load: (c) => new Promise(() => { calls.push(c.signal.aborted); }) }, calls),
  });
  const deadline = new AbortController();
  const pending = handleOf(route, { signal: deadline.signal });
  await sleep(10);
  deadline.abort(new DOMException('The request deadline passed', 'TimeoutError'));
  const a = await pending;
  assert.deepEqual(a, { status: 503, body: { code: 'unavailable', correlationId: 'c-test' } });
  assert.deepEqual(calls, [false]); // the final check never ran
  // The client going away: enforceRead's ABORTED, answered 404 (the Gateway sends nothing then).
  const gone = new AbortController();
  const p2 = handleOf(route, { signal: gone.signal });
  await sleep(10);
  gone.abort();
  assert.equal((await p2).status, 404);
});

test('output DLP that could not run is 503 only when confirm says the decision stands now; else 404', async () => {
  const r = compileDlpProfile({ profileId: 'ticket-output', revision: 1, direction: 'output', detectors: [{ id: 'bad', version: '1', required: true }], classifications: { 'secret.key': 'block' }, mask: '[REDACTED]' });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  const dlp = createScanner(r.profile, [{ id: 'bad', version: '1', port: { detect: async () => ({ status: 'error', code: 'synthetic failure' }) } }]);
  const seen = [];
  for (const [what, confirm, want] of [
    ['confirmed', async (c) => { seen.push([c.policyRef.revision, c.accessEpoch, c.resourceVersion, c.signal instanceof AbortSignal]); return true; }, 503],
    ['not confirmed', async () => false, 404],
    ['confirm odd', async () => 'true', 404],
    ['confirm throws', async () => { throw new Error('secret-detail'); }, 404],
    ['no confirm', undefined, 404],
  ]) {
    const { gateway, outcomes } = gatewayOf(() => ({ dlp, ...(confirm === undefined ? {} : { confirm }) }));
    const res = await get(gateway, '/v1/tickets/t-1');
    assert.equal(res.status, want, what);
    assert.equal((await json(res)).code, want === 503 ? 'unavailable' : 'not_found', what);
    assert.deepEqual([outcomes[0].evidence.stage, outcomes[0].evidence.reasonCode, outcomes[0].status], ['dlp_output', 'DETECTOR_FAILED', want], what);
  }
  assert.deepEqual(seen, [[1, 'e1', '7', true]]);
});

test('settled that throws changes nothing; the run\'s metrics go to the route\'s port', async () => {
  const counted = [];
  const route = readRoute({
    path: '/v1/tickets/:id',
    prepare: () => setupOf('agent', { settled: () => { throw new Error('log down'); } }),
    metrics: { increment: (name, labels) => counted.push([name, labels.outcome]) },
  });
  const gateway = createGateway({ routes: [route], authenticate });
  assert.equal((await get(gateway, '/v1/tickets/t-1')).status, 200);
  assert.ok(counted.some(([name, outcome]) => name === 'enforcement_result' && outcome === 'deliver'), JSON.stringify(counted));
});

test('readRoute, upstreamLoad and fixedRoute check their arguments when made', () => {
  const prepare = () => undefined;
  const bad = [
    () => readRoute(),
    () => readRoute({ path: '/v1/tickets', prepare }),
    () => readRoute({ path: '/v1/:a/:b', prepare }),
    () => readRoute({ path: '/v1/tickets/:Id', prepare }),
    () => readRoute({ path: 1, prepare }),
    () => readRoute({ path: '/v1/tickets/:id' }),
    () => readRoute({ path: '/v1/tickets/:id', prepare, metrics: {} }),
    () => readRoute({ path: '/v1/tickets/:id', prepare, status: 200 }),
    () => fixedRoute({ path: '/v1/:id', body: {} }),
    () => fixedRoute({ path: '/v1/health', body: new Date(0) }),
    () => fixedRoute({ path: '/v1/health', body: { f: () => 1 } }),
    () => fixedRoute({ path: '/v1/health', body: [Number.NaN] }),
    () => fixedRoute({ path: '/v1/health', body: undefined }),
    () => fixedRoute({ path: '/v1/health', body: new (class Health {})() }),
    () => fixedRoute({ path: '/v1/health', body: 'x'.repeat(MAX_FIXED_BYTES) }),
    () => fixedRoute({ path: '/v1/health', body: {}, status: 503 }),
  ];
  for (const [i, f] of bad.entries()) assert.throws(f, TypeError, `case ${i}`);
  const upstream = createUpstream({ endpoints: { ticket: { origin: 'https://upstream.test', path: '/tickets/:id', contentType: 'application/json', statuses: { 200: 'ok', 404: 'not_found' } } }, fetch: async () => new Response('{}') });
  for (const f of [
    () => upstreamLoad(undefined, 'ticket', () => undefined),
    () => upstreamLoad({ call: () => {} }, 'ticket', () => undefined),
    () => upstreamLoad(upstream, 'other', () => undefined),
    () => upstreamLoad(upstream, 'ticket'),
    () => upstreamLoad(upstream, 'ticket', () => undefined, { params: 'id' }),
    () => upstreamLoad(upstream, 'ticket', () => undefined, { query: () => ({}) }),
  ]) assert.throws(f, TypeError);
  const load = upstreamLoad(upstream, 'ticket', () => undefined);
  assert.equal(Object.isFrozen(load), true);
  assert.deepEqual({ ...load }, { kind: 'upstream' });
});

test('the routes are marked: createGateway takes them, and not a copy of them', async () => {
  const read = readRoute({ path: '/v1/tickets/:id', prepare: () => undefined });
  const health = fixedRoute({ path: '/v1/health', body: { ok: true } });
  assert.equal(Object.isFrozen(read), true);
  createGateway({ routes: [read, health], authenticate });
  assert.throws(() => createGateway({ routes: [{ ...read }], authenticate }), TypeError);
  assert.throws(() => createGateway({ routes: [{ method: 'GET', path: '/v1/raw', handle: read.handle }], authenticate }), TypeError);
});

test('fixedRoute: the bytes fixed at registration, for every request; authentication still first', async () => {
  const body = { status: 'ok', checks: ['db'] };
  const route = fixedRoute({ path: '/v1/health', body });
  body.status = 'changed';
  body.checks.push('secret');
  const gateway = createGateway({ routes: [route], authenticate });
  for (let i = 0; i < 2; i++) {
    const r = await get(gateway, '/v1/health');
    assert.equal(r.status, 200);
    assert.deepEqual(await json(r), { status: 'ok', checks: ['db'] });
    assert.equal(r.headers.get('etag'), null);
  }
  assert.equal((await get(gateway, '/v1/health', null)).status, 401);
  // The answer is the same object each time, and the Gateway copies its bytes: changing them is not possible from a request.
  const a = await route.handle({});
  assert.equal(a, await route.handle({ principal: 'agent', params: {}, query: { x: '1' } }));
  assert.equal(Object.isFrozen(a), true);
});

// --- upstreamLoad over a loopback upstream (G1-03b's client and Node's fetch) ---

const servers = [];
after(() => { for (const s of servers) s.close(); });
/** A loopback upstream: `answer(req, res)` per request; every request's path is recorded. */
async function upstreamOf(answer) {
  const seen = [];
  const sockets = new Set();
  const server = createServer((req, res) => { seen.push(req.url); answer(req, res, seen.length); });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  servers.push(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, seen, sockets };
}
const sendJson = (res, status, value, headers = {}) => {
  const bytes = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': bytes.length, ...headers });
  res.end(bytes);
};
/** The upstream's ticket JSON, mapped to a LoadedResource by toLoaded. */
const upstreamTicket = (id, version = '7', title = 'Printer on fire') => ({ id, tenantId: 'org-a', version, ownerId: 'u-emp', title, note: SECRET });
const toLoaded = (value, { id }) => (value.id !== id ? undefined : {
  resource: { type: 'Ticket', id: value.id, tenantId: value.tenantId, version: value.version, attributes: { ownerId: value.ownerId, restricted: false, status: 'open', priority: 2 } },
  values: { id: value.id, title: value.title, status: 'open', internalNote: value.note, priority: 2, escalated: false, secretKey: 'KEY-SECRET' },
});
function upstreamGateway(origin, o = {}, endpointLimits = {}) {
  const outcomes = [];
  const observed = [];
  const upstream = createUpstream({
    endpoints: { ticket: { origin, internal: true, path: '/api/tenants/:tenant/tickets/:id', contentType: 'application/json', statuses: { 200: 'ok', 404: 'not_found' }, limits: { deadlineMs: 300, ...endpointLimits } } },
    fetch: globalThis.fetch,
    observe: (e) => observed.push(e.outcome),
  });
  const load = upstreamLoad(upstream, 'ticket', o.toLoaded ?? toLoaded, { params: ({ id, principal }) => ({ tenant: principal.tenantId, id }) });
  const route = readRoute({
    path: '/v1/remote-tickets/:id',
    prepare: async (request) => {
      await o.beforeSetup?.();
      return setupOf(request.principal, { load, settled: (x) => outcomes.push(x), ...(o.setup?.(request) ?? {}) });
    },
  });
  return { gateway: createGateway({ routes: [route], authenticate, limits: { deadlineMs: o.deadlineMs ?? 2000 } }), route, outcomes, observed };
}

test('upstreamLoad: the upstream\'s value through enforceRead; the tenant and ID are the only parameters', async () => {
  const up = await upstreamOf((req, res) => sendJson(res, 200, upstreamTicket('t-1')));
  const { gateway, outcomes, observed } = upstreamGateway(up.origin);
  const r = await get(gateway, '/v1/remote-tickets/t-1');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('etag'), '"7"');
  assert.deepEqual(await json(r), { id: 't-1', title: 'Printer on fire', status: 'open', internalNote: SECRET, priority: 2, escalated: false });
  assert.deepEqual(up.seen, ['/api/tenants/org-a/tickets/t-1']);
  assert.deepEqual([outcomes[0].status, outcomes[0].upstream], [200, 'ok']);
  assert.deepEqual(observed, ['ok']);
  // The employee's grant decides its fields here too.
  assert.deepEqual(await json(await get(gateway, '/v1/remote-tickets/t-1', 'emp')), { id: 't-1', title: 'Printer on fire', status: 'open' });
});

test('upstreamLoad: a principal no grant can allow is 404 without calling the upstream (ADR-060 §5, S24)', async () => {
  const up = await upstreamOf((req, res) => sendJson(res, 200, upstreamTicket('t-1')));
  const { gateway, outcomes } = upstreamGateway(up.origin);
  for (const [who, reasonCode] of [['none', 'NO_GRANT'], ['inactive', 'INACTIVE'], ['foreign', 'TENANT_MISMATCH']]) {
    const r = await get(gateway, '/v1/remote-tickets/t-1', who);
    assert.equal(r.status, 404, who);
    assert.equal((await json(r)).code, 'not_found', who);
    const out = outcomes.at(-1);
    assert.deepEqual([out.status, out.upstream, out.planReasonCode, out.evidence.stage, out.evidence.reasonCode], [404, 'refused_before_call', reasonCode, 'load', 'NOT_FOUND'], who);
  }
  assert.deepEqual(up.seen, []);
  // A row-dependent refusal (another owner's ticket) does call it, and is the same 404.
  const r = await get(gateway, '/v1/remote-tickets/t-1', 'other');
  assert.equal(r.status, 404);
  assert.deepEqual(up.seen, ['/api/tenants/org-a/tickets/t-1']);
  assert.deepEqual([outcomes.at(-1).upstream, outcomes.at(-1).evidence.reasonCode], ['ok', 'NO_GRANT']);
});

test('RV-02 (DOC-17 R-05): a stale epoch is planned again on the refreshed principal before the call; enforceRead decides on it', async () => {
  const up = await upstreamOf((req, res) => sendJson(res, 200, upstreamTicket('t-1')));
  const refreshed = [];
  const { gateway, outcomes } = upstreamGateway(up.origin, {
    setup: () => ({
      expectedAccessEpoch: 'e0', // the host's cached epoch is behind the snapshot's
      refreshPrincipal: async (c) => { refreshed.push(c.signal instanceof AbortSignal); return { principal: PRINCIPALS.agent, expectedAccessEpoch: 'e1' }; },
    }),
  });
  const r = await get(gateway, '/v1/remote-tickets/t-1');
  assert.equal(r.status, 200);
  // Refreshed once, before the one call; enforceRead decided on the fresh subject (no stale retry of its own).
  assert.deepEqual(refreshed, [true]);
  assert.equal(up.seen.length, 1);
  assert.deepEqual([outcomes[0].upstream, outcomes[0].evidence.retry, outcomes[0].evidence.decision.accessEpoch], ['ok', undefined, 'e1']);
});

test('RV-02 (DOC-17 R-05): a stale context hides no refusal: a revoked, foreign or grantless principal is 404 with no upstream call', async () => {
  // The upstream would fail (503): before RV-02 a stale epoch reached it, and the answer was 503, not 404.
  const up = await upstreamOf((req, res) => sendJson(res, 500, { secret: 'secret-detail' }));
  const cases = [
    // [what, the setup's subject, refreshPrincipal, the plan's reason]
    ['revoked: the fresh principal is inactive', 'inactive', async () => ({ principal: PRINCIPALS.inactive, expectedAccessEpoch: 'e1' }), 'INACTIVE'],
    ['another tenant', 'foreign', async () => ({ principal: PRINCIPALS.foreign, expectedAccessEpoch: 'e1' }), 'TENANT_MISMATCH'],
    ['no grant', 'none', async () => ({ principal: PRINCIPALS.none, expectedAccessEpoch: 'e1' }), 'NO_GRANT'],
    ['the fresh principal is stale too', 'agent', async () => ({ principal: PRINCIPALS.agent, expectedAccessEpoch: 'e9' }), 'STALE_CONTEXT'],
    ['no refreshPrincipal', 'inactive', undefined, 'STALE_CONTEXT'],
    ['refresh gives nothing', 'inactive', async () => undefined, 'STALE_CONTEXT'],
    ['refresh throws', 'inactive', async () => { throw new Error('secret-detail'); }, 'STALE_CONTEXT'],
    ['refresh gives another shape', 'inactive', async () => ({ principal: PRINCIPALS.agent }), 'STALE_CONTEXT'],
    // RV-02's re-check (M-02, M-03): null, a null principal, a getter that throws
    ['refresh gives null', 'inactive', async () => null, 'STALE_CONTEXT'],
    ['refresh gives a null principal', 'inactive', async () => ({ principal: null, expectedAccessEpoch: 'e1' }), 'STALE_CONTEXT'],
    ['refresh gives a throwing getter', 'inactive', async () => ({ get principal() { throw new Error('secret-detail'); }, expectedAccessEpoch: 'e1' }), 'STALE_CONTEXT'],
    ['refresh throws synchronously', 'inactive', () => { throw new Error('secret-detail'); }, 'STALE_CONTEXT'],
  ];
  for (const [what, who, refreshPrincipal, reasonCode] of cases) {
    const { gateway, outcomes } = upstreamGateway(up.origin, {
      setup: () => ({
        principal: PRINCIPALS[who], expectedAccessEpoch: 'e0', // stale: the snapshot's epoch is e1
        ...(refreshPrincipal === undefined ? {} : { refreshPrincipal }),
      }),
    });
    const r = await get(gateway, '/v1/remote-tickets/t-1');
    const text = await r.text();
    assert.deepEqual([r.status, JSON.parse(text).code], [404, 'not_found'], what);
    assert.ok(!text.includes('secret-detail'), what);
    assert.deepEqual([outcomes[0].status, outcomes[0].upstream, outcomes[0].planReasonCode], [404, 'refused_before_call', reasonCode], what);
  }
  assert.deepEqual(up.seen, []);
});

/** Waits until `outcomes` has n entries (the route's settled runs after the Gateway's answer on a deadline). */
async function settledOf(outcomes, n = 1, ms = 1500) {
  const until = Date.now() + ms;
  while (outcomes.length < n && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
  return outcomes;
}

test('RV-02 (re-check M-01): the refresh before the call runs under the request\'s signal: not after the deadline, not waited for past it', async () => {
  const up = await upstreamOf((req, res) => sendJson(res, 200, upstreamTicket('t-1')));
  // The deadline passes while the host prepares: refreshPrincipal is never called, and the run ends on the deadline.
  {
    const refreshed = [];
    const { gateway, outcomes } = upstreamGateway(up.origin, {
      deadlineMs: 100,
      beforeSetup: () => new Promise((r) => setTimeout(r, 180)),
      setup: () => ({ expectedAccessEpoch: 'e0', refreshPrincipal: async () => { refreshed.push(true); return { principal: PRINCIPALS.agent, expectedAccessEpoch: 'e1' }; } }),
    });
    const r = await get(gateway, '/v1/remote-tickets/t-1');
    assert.equal(r.status, 503);
    await settledOf(outcomes);
    assert.deepEqual(refreshed, []);
    assert.deepEqual([outcomes[0].status, outcomes[0].evidence.stage, outcomes[0].evidence.reasonCode, outcomes[0].upstream], [503, 'load', 'DEADLINE_EXCEEDED', undefined]);
  }
  // A refreshPrincipal that never settles: the run ends on the deadline, and settled still reports it.
  {
    const { gateway, outcomes } = upstreamGateway(up.origin, {
      deadlineMs: 120,
      setup: () => ({ expectedAccessEpoch: 'e0', refreshPrincipal: () => new Promise(() => {}) }),
    });
    const r = await get(gateway, '/v1/remote-tickets/t-1');
    assert.equal(r.status, 503);
    await settledOf(outcomes);
    assert.deepEqual([outcomes.length, outcomes[0]?.status, outcomes[0]?.evidence.reasonCode], [1, 503, 'DEADLINE_EXCEEDED']);
  }
  assert.deepEqual(up.seen, []);
});

test('RV-02 (re-check M-03): a stale epoch and then G04 in one request: at most two refreshes; a refused second refresh makes no second call', async () => {
  const up = await upstreamOf((req, res) => sendJson(res, 200, upstreamTicket('t-1')));
  for (const [what, second, status, calls] of [
    ['still allowed', { principal: PRINCIPALS.agent, expectedAccessEpoch: 'e1' }, 200, 2],
    ['revoked during the call', { principal: PRINCIPALS.inactive, expectedAccessEpoch: 'e1' }, 404, 1],
    ['stale again', { principal: PRINCIPALS.agent, expectedAccessEpoch: 'e9' }, 404, 1],
  ]) {
    const before = up.seen.length;
    const refreshed = [];
    let checks = 0;
    const { gateway, outcomes } = upstreamGateway(up.origin, {
      setup: () => ({
        expectedAccessEpoch: 'e0',
        refreshPrincipal: async () => (refreshed.push(true), refreshed.length === 1 ? { principal: PRINCIPALS.agent, expectedAccessEpoch: 'e1' } : second),
        finalCheck: async () => (++checks === 1 ? 'stale' : true), // the epoch moved during the first call (G04)
      }),
    });
    const r = await get(gateway, '/v1/remote-tickets/t-1');
    assert.equal(r.status, status, what);
    assert.equal(refreshed.length, 2, what);
    assert.equal(up.seen.length - before, calls, what);
    if (status === 404) assert.deepEqual([outcomes[0].upstream, outcomes[0].evidence.retry], ['refused_before_call', 'final_check'], what);
  }
});

test('RV-02: a read from the host\'s own load is not refreshed before enforceRead; enforceRead refreshes it (retry authorize)', async () => {
  const refreshed = [];
  const { gateway, calls, outcomes } = gatewayOf(() => ({
    expectedAccessEpoch: 'e0',
    refreshPrincipal: async () => { refreshed.push(true); return { principal: PRINCIPALS.agent, expectedAccessEpoch: 'e1' }; },
  }));
  const r = await get(gateway, '/v1/tickets/t-1');
  assert.equal(r.status, 200);
  assert.deepEqual(refreshed, [true]);
  assert.equal(calls.filter((c) => c === 'load').length, 1);
  assert.deepEqual([outcomes[0].evidence.retry, outcomes[0].upstream], ['authorize', undefined]);
});

test('upstreamLoad: not_found is 404; unavailable, bad encoding and the endpoint\'s deadline are 503', async () => {
  const cases = [
    ['not found', (req, res) => sendJson(res, 404, {}), 404, 'not_found'],
    ['server error', (req, res) => sendJson(res, 500, { secret: 'secret-detail' }), 503, 'unavailable'],
    ['redirect', (req, res) => { res.writeHead(302, { location: 'http://127.0.0.1:1/elsewhere' }); res.end(); }, 503, 'unavailable'],
    ['gzip', (req, res) => { const b = gzipSync(JSON.stringify(upstreamTicket('t-1'))); res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': b.length }); res.end(b); }, 503, 'unavailable'],
    ['not JSON', (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"id":'); }, 503, 'unavailable'],
    ['too slow', () => {}, 503, 'deadline'],
  ];
  for (const [what, answer, status, use] of cases) {
    const up = await upstreamOf(answer);
    const { gateway, outcomes } = upstreamGateway(up.origin);
    const r = await get(gateway, '/v1/remote-tickets/t-1');
    assert.equal(r.status, status, what);
    const text = await r.text();
    assert.equal(JSON.parse(text).code, status === 404 ? 'not_found' : 'unavailable', what);
    assert.ok(!text.includes('secret-detail'), what);
    assert.deepEqual([outcomes[0].status, outcomes[0].upstream, outcomes[0].evidence.stage], [status, use, 'load'], what);
    for (const s of up.sockets) s.destroy();
  }
});

test('upstreamLoad: toLoaded giving undefined is 404, a throwing one 500 (the host\'s mistake)', async () => {
  const up = await upstreamOf((req, res) => sendJson(res, 200, upstreamTicket('t-1')));
  const none = upstreamGateway(up.origin, { toLoaded: () => undefined });
  assert.equal((await get(none.gateway, '/v1/remote-tickets/t-1')).status, 404);
  assert.deepEqual([none.outcomes[0].upstream, none.outcomes[0].evidence.reasonCode], ['ok', 'NOT_FOUND']);
  const throws = upstreamGateway(up.origin, { toLoaded: () => { throw new Error('secret-detail'); } });
  const r = await get(throws.gateway, '/v1/remote-tickets/t-1');
  assert.equal(r.status, 500);
  assert.ok(!(await r.text()).includes('secret-detail'));
});

test('G04: a change during the upstream call makes the final check stale: the upstream is called once more', async () => {
  const up = await upstreamOf((req, res, n) => sendJson(res, 200, upstreamTicket('t-1', String(6 + n), `title ${n}`)));
  const checks = [];
  const { gateway, outcomes } = upstreamGateway(up.origin, {
    setup: () => ({
      finalCheck: async (c) => { checks.push(c.resourceVersion); return c.resourceVersion === '7' ? 'stale' : true; },
      refreshPrincipal: async () => ({ principal: PRINCIPALS.agent, expectedAccessEpoch: 'e1' }),
    }),
  });
  const r = await get(gateway, '/v1/remote-tickets/t-1');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('etag'), '"8"');
  assert.equal((await json(r)).title, 'title 2'); // the first answer's bytes were discarded
  assert.deepEqual(checks, ['7', '8']);
  assert.equal(up.seen.length, 2);
  assert.deepEqual([outcomes[0].upstream, outcomes[0].evidence.retry], ['ok', 'final_check']);
  // Stale twice: refused, and the upstream was called twice, no more.
  const twice = await upstreamOf((req, res) => sendJson(res, 200, upstreamTicket('t-1')));
  const t = upstreamGateway(twice.origin, { setup: () => ({ finalCheck: async () => 'stale', refreshPrincipal: async () => ({ principal: PRINCIPALS.agent, expectedAccessEpoch: 'e1' }) }) });
  assert.equal((await get(t.gateway, '/v1/remote-tickets/t-1')).status, 404);
  assert.equal(twice.seen.length, 2);
});

test('G04: the read once more plans with the refreshed principal: one no longer allowed is refused before the second call', async () => {
  const up = await upstreamOf((req, res) => sendJson(res, 200, upstreamTicket('t-1')));
  const { gateway, outcomes } = upstreamGateway(up.origin, {
    setup: () => ({
      finalCheck: async () => 'stale', // the principal changed during the first call
      refreshPrincipal: async () => ({ principal: PRINCIPALS.inactive, expectedAccessEpoch: 'e1' }),
    }),
  });
  assert.equal((await get(gateway, '/v1/remote-tickets/t-1')).status, 404);
  assert.equal(up.seen.length, 1);
  assert.deepEqual([outcomes[0].upstream, outcomes[0].planReasonCode, outcomes[0].evidence.retry], ['refused_before_call', 'INACTIVE', 'final_check']);
});

test('G04: the request\'s abort reaches the upstream, and an answer after it is not used', async () => {
  let hold;
  const up = await upstreamOf((req, res) => { hold = res; });
  const { route } = upstreamGateway(up.origin, {}, { deadlineMs: 5000 });
  const request = new AbortController();
  const pending = handleOf(route, { signal: request.signal });
  for (let i = 0; i < 100 && hold === undefined; i++) await sleep(5);
  assert.notEqual(hold, undefined, 'the upstream got the request');
  const started = performance.now();
  request.abort(new DOMException('The request deadline passed', 'TimeoutError'));
  const a = await pending;
  assert.ok(performance.now() - started < 500);
  assert.equal(a.status, 503);
  // The upstream's connection is closed by the abort: an answer it would send later goes nowhere.
  for (let i = 0; i < 100 && up.sockets.size > 0; i++) await sleep(5);
  assert.equal(up.sockets.size, 0);
});

// ADR-063. Deliberately inconsistent host selections exercise the check
// between planning and sealing, independently of the PostgreSQL compiler.
function listGateway(rows, finish, checkItem = () => true) {
  const route = facade.listRoute({ path: '/tickets', statuses: ['open', 'closed'],
    prepare: ({ principal }) => ({
      ...setupOf(principal), checkItem, finish,
      select(plan) {
        assert.equal(plan.principalId, PRINCIPALS[principal].id);
        return { status: 'ok', rows };
      },
    }),
  });
  return createGateway({ authenticate, routes: [route] });
}

test('listRoute passes the Gateway deadline to prepare and finalizes an expired empty page as unavailable', async () => {
  let now = 0;
  const outcomes = [];
  const route = facade.listRoute({ path: '/tickets', statuses: ['open'],
    prepare: ({ principal, signal, deadlineExpired }) => ({
      ...setupOf(principal), checkItem: () => true,
      select() {
        now = 5000;
        return { status: 'ok', rows: [] };
      },
      finish(status) {
        outcomes.push({ status, aborted: signal.aborted, expired: deadlineExpired() });
        return { status };
      },
    }),
  });
  const gateway = createGateway({ authenticate, routes: [route], monotonicNow: () => now });
  assert.equal((await get(gateway, '/tickets')).status, 503);
  assert.deepEqual(outcomes, [{ status: 503, aborted: false, expired: true }]);
});

test('listRoute refuses disagreement even on lookahead and cannot promote a failure', async () => {
  const restricted = rowOf('t-2');
  restricted.resource.attributes.restricted = true;
  const foreign = rowOf('t-2');
  foreign.resource.tenantId = 'org-b';
  const wrongId = rowOf('t-2');
  wrongId.values.id = 't-3';
  const wrongStatus = rowOf('t-2');
  wrongStatus.values.status = 'closed';
  for (const tail of [[restricted], [foreign], [wrongId], [wrongStatus], [rowOf()], [rowOf('t-0')],
    [rowOf('t-2'), rowOf('t-3')]]) {
    const outcomes = [];
    const gateway = listGateway([rowOf(), ...tail], status => {
      outcomes.push(status);
      return { status: 200, nextCursor: 'x'.repeat(43) };
    });
    const r = await get(gateway, '/tickets?limit=1&status=open');
    assert.equal(r.status, 503);
    assert.deepEqual(Object.keys(await r.json()).sort(), ['code', 'correlationId']);
    assert.deepEqual(outcomes, [503]);
  }
});

test('listRoute requires exactly one valid continuation on nonterminal pages and none at end', async () => {
  for (const [rows, nextCursor] of [
    [[rowOf(), rowOf('t-2')], undefined], [[rowOf(), rowOf('t-2')], '"'.repeat(43)], [[rowOf()], 'x'.repeat(43)],
  ]) {
    const r = await get(listGateway(rows, status => ({ status, nextCursor })), '/tickets?limit=1');
    assert.equal(r.status, 503);
    assert.equal((await r.json()).code, 'unavailable');
  }
});

test('a pending refusal audit holds the gateway slot beyond the response deadline', async t => {
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const recorded = [];
  const { route, outcomes, requests } = gatewayOf(() => ({
    load: async () => undefined,
    recordRefusal(status) { recorded.push(status); return release.promise; },
  }));
  const gateway = createGateway({ routes: [route], authenticate, limits: { maxConcurrent: 1, deadlineMs: 150 } });
  const read = () => get(gateway, '/v1/tickets/t-1');
  assert.equal((await read()).status, 503);
  assert.deepEqual(recorded, [404]);
  assert.equal((await read()).status, 503);
  assert.equal(requests.length, 1);
  release.resolve();
  await settledOf(outcomes);
  assert.equal((await read()).status, 404);
  assert.equal(requests.length, 2);
});

test('REL-14 R-31: a rejected notification cannot change the answer or escape', async () => {
  let notified = 0;
  const { gateway } = gatewayOf(() => ({ async settled() { notified++; throw new Error('log unavailable'); } }));
  assert.equal((await get(gateway, '/v1/tickets/t-1')).status, 200);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(notified, 1);
});
