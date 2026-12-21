// I1-08a: the host's resource descriptors (resources.mjs). The Ticket descriptor given explicitly
// serves exactly what the default host serves; a second descriptor gets its own item and list routes
// with its own read profiles and no update; a descriptor that is not well formed, or two with the same
// path or type, refuse the host at creation. The Ticket behaviour itself is covered, unchanged, by
// the other host tests. Synthetic data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase, openTicketStore } from '../src/db.mjs';
import { openDirectory, principalRecords } from '../src/directory.mjs';
import { activatePolicy, activateProtection } from '../src/policy.mjs';
import { createHost } from './fixture-host.mjs';
import { checkResource, ticketResource } from '../src/resources.mjs';
import { openTicketWriter } from '../src/write.mjs';
import { forGateway, gatewayToken, testIdentity } from './idp.mjs';
// G1-02d: a GET under /v1/tickets/ is the Gateway's: the session's principal sends a bearer token (JWT) there.
const bearerOf = async (method, path, token) => (forGateway(method, path) ? gatewayToken(directory, token) : token);

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../../../docs/plan/v0.1/fixtures');
const config = join(dirname(fileURLToPath(import.meta.url)), '../config');
const PRINCIPALS = [
  { id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'] },
  { id: 'u-emp-a', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'] },
];
const row = (id, o = {}) => ({
  tenant_id: 'org-a', id, version: 1, owner_id: 'u-emp-a', restricted: 0, status: 'open', priority: 2, title: `title ${id}`, internal_note: `NOTE ${id}`, ...o,
});

let dir, path, store, directory, writer, policies, protections, tokens;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'ak-reference-host-resources-'));
  path = join(dir, 'tickets.sqlite');
  createDatabase(path, { tickets: [row('t-1'), row('t-2', { status: 'resolved' }), row('t-3')], tenants: { 'org-a': 1 }, principals: principalRecords(PRINCIPALS) });
  store = openTicketStore(path);
  directory = openDirectory(path);
  writer = openTicketWriter(path);
  const policy = activatePolicy(join(fixtures, 'policy.example.json'), join(fixtures, 'catalog.example.json'));
  policies = new Map([[policy.tenantId, policy.compiled]]);
  protections = new Map([[policy.tenantId, activateProtection(policy.compiled, join(config, 'ticket-read.profile.json'))]]);
  tokens = Object.fromEntries(PRINCIPALS.map((p) => [p.id, directory.createSession(p.id)]));
});
after(() => {
  store.close();
  writer.close();
  directory.close();
  rmSync(dir, { recursive: true, force: true });
});

async function withHost(deps, fn) {
  const logs = [];
  const host = createHost({ identity: testIdentity(), policies, protections, store, directory, log: (e) => logs.push(e), ...deps });
  const base = await host.listen();
  try {
    return await fn(base, logs);
  } finally {
    await host.close();
  }
}
const call = async (base, p, who, { method = 'GET', body } = {}) => {
  const headers = { authorization: `Bearer ${await bearerOf(method, p, tokens[who])}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, allow: res.headers.get('allow'), etag: res.headers.get('etag'), body: text === '' ? undefined : JSON.parse(text) };
};
const strip = (r) => ({ ...r, body: r.body === undefined ? undefined : JSON.parse(JSON.stringify(r.body, (k, v) => (k === 'correlationId' || k === 'nextCursor' ? undefined : v))) });

test('the Ticket descriptor given explicitly serves what the default host serves', async () => {
  const requests = [
    ['/v1/tickets/t-1', 'u-agent'], ['/v1/tickets/t-1', 'u-emp-a'], ['/v1/tickets/t-9', 'u-agent'],
    ['/v1/tickets?limit=2', 'u-agent'], ['/v1/tickets?status=resolved', 'u-agent'], ['/v1/tickets?bad=1', 'u-agent'], ['/v1/tickets/t-1/x', 'u-agent'],
  ];
  const run = (deps) => withHost(deps, async (base) => {
    const out = [];
    for (const [p, who] of requests) out.push(strip(await call(base, p, who)));
    out.push(strip(await call(base, '/v1/tickets/t-1', 'u-agent', { method: 'PATCH', body: { operationId: 'x', expectedVersion: '1', patch: {} } })));
    return out;
  });
  const byDefault = await run({});
  const explicit = await run({ resources: [ticketResource({ store, writer: undefined, protections })] });
  assert.deepEqual(explicit, byDefault);
  assert.deepEqual(byDefault.map((r) => r.status), [200, 200, 404, 200, 200, 400, 404, 405]);
  // With a writer, PATCH is offered on the Ticket routes and an update commits as before.
  await withHost({ resources: [ticketResource({ store, writer, protections })] }, async (base, logs) => {
    const r = await call(base, '/v1/tickets/t-3', 'u-agent', { method: 'PATCH', body: { operationId: `op-${randomUUID()}`, expectedVersion: '1', patch: { title: 'changed' } } });
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.receipt.purpose, r.body.receipt.resourceType, r.body.receipt.resourceVersion, r.body.item.title], ['ticket.update', 'Ticket', '2', 'changed']);
    assert.equal(logs.at(-1).route, 'PATCH /v1/tickets/:id');
  });
});

test('a second descriptor gets its own routes, read profiles and no update; the Ticket routes are unaffected', async () => {
  const seen = [];
  const archive = {
    path: 'archived-tickets',
    type: 'ArchivedTicket',
    protections: new Map(), // no read profile for any tenant: every read is refused as no_policy
    listFilters: {},
    find: (tenantId, id) => { seen.push(['find', tenantId, id]); return undefined; },
    listIds: () => ({ status: 'ok', ids: [] }),
    resourceOf: () => { throw new Error('not reached'); },
    valuesOf: () => { throw new Error('not reached'); },
  };
  await withHost({ resources: [ticketResource({ store, writer, protections }), archive] }, async (base, logs) => {
    const item = await call(base, '/v1/archived-tickets/t-1', 'u-agent');
    assert.equal(item.status, 404);
    assert.deepEqual([logs.at(-1).route, logs.at(-1).result], ['GET /v1/archived-tickets/:id', 'no_policy']);
    const list = await call(base, '/v1/archived-tickets?limit=5', 'u-agent');
    assert.equal(list.status, 404);
    assert.deepEqual([logs.at(-1).route, logs.at(-1).result], ['GET /v1/archived-tickets', 'no_policy']);
    // Its own filters only: the Ticket filter is not one of them.
    assert.equal((await call(base, '/v1/archived-tickets?status=open', 'u-agent')).status, 400);
    const patch = await call(base, '/v1/archived-tickets/t-1', 'u-agent', { method: 'PATCH', body: { operationId: 'x', expectedVersion: '1', patch: {} } });
    assert.deepEqual([patch.status, patch.allow], [405, 'GET']);
    assert.deepEqual(seen, []); // nothing was looked up without a profile
    // The Ticket routes, side by side.
    assert.equal((await call(base, '/v1/tickets/t-1', 'u-agent')).status, 200);
    assert.equal((await call(base, '/v1/tickets/t-1', 'u-agent', { method: 'PATCH', body: { operationId: 'x', expectedVersion: '1', patch: {} } })).status, 400);
    // A path that only starts like a served one is not a route.
    assert.equal((await call(base, '/v1/ticketsx', 'u-agent')).status, 404);
    assert.equal((await call(base, '/v1/archived', 'u-agent')).status, 404);
  });
});

test('descriptors that are not well formed, or that share a path or a type, refuse the host at creation', () => {
  const ticket = ticketResource({ store, writer, protections });
  const make = (resources) => createHost({ identity: testIdentity(), policies, protections, store, directory, resources });
  for (const bad of [
    { ...ticket, path: 'Tickets' }, { ...ticket, path: 'a/b' }, { ...ticket, path: '' }, { ...ticket, find: undefined },
    { ...ticket, protections: {} }, { ...ticket, listFilters: null }, { ...ticket, update: () => undefined, updatePurpose: undefined }, null,
  ]) {
    assert.throws(() => checkResource(bad), TypeError);
    assert.throws(() => make([bad]), TypeError);
  }
  assert.throws(() => make([]), /at least one/);
  assert.throws(() => make([ticket, { ...ticket, type: 'Other' }]), /distinct/);
  assert.throws(() => make([ticket, { ...ticket, path: 'other' }]), /distinct/);
  assert.ok(Object.isFrozen(ticket));
  assert.equal(ticketResource({ store, protections }).update, undefined);
});
