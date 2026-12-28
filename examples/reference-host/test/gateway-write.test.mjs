// G1-03d (ADR-060 §3, §7; contracts/11 §4; ADR-040, ADR-041): the tickets' PATCH is the Gateway's, built
// by @accesskit-js/gateway/facade's writeRoute, with Bearer (JWT). Its answers are the node:http entry's PATCH
// (before G1-03d), byte for byte: two hosts on two copies of the same database, one with the tickets on
// the Gateway (/v1/tickets), one with the same type on the node:http entry (/v1/direct-tickets, a
// session), run the same requests in the same order.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase, openTicketStore } from '../src/db.mjs';
import { openDirectory, principalRecords } from '../src/directory.mjs';
import { activatePolicy, activateProtection } from '../src/policy.mjs';
import { createHost } from './fixture-host.mjs';
import { ticketResource } from '../src/resources.mjs';
import { openTicketWriter } from '../src/write.mjs';
import { testIdentity, tokenFor } from './idp.mjs';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../../../docs/plan/v0.1/fixtures');
const config = join(dirname(fileURLToPath(import.meta.url)), '../config');

const PRINCIPALS = [
  { id: 'u-emp-a', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'] },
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
  row('org-a', 't-2', { status: 'resolved', priority: 1 }),
  row('org-a', 't-3', { restricted: 1 }),
  row('org-a', 't-4', { owner_id: null }),
  row('org-b', 't-9', { owner_id: 'u-other' }),
];
const NOW = Date.parse('2026-12-19T00:00:00.000Z');

/** A host on its own copy of the database: the tickets on the Gateway, or on the node:http entry at direct-tickets. */
async function hostOf(dir, name, viaGateway, { hostAuthorization } = {}) {
  const path = join(dir, `${name}.sqlite`);
  createDatabase(path, { tickets: ROWS, tenants: { 'org-a': 1, 'org-b': 1 }, principals: principalRecords(PRINCIPALS) });
  const store = openTicketStore(path);
  const directory = openDirectory(path);
  const writer = openTicketWriter(path);
  const policy = activatePolicy(join(fixtures, 'policy.example.json'), join(fixtures, 'catalog.example.json'));
  const policies = new Map([[policy.tenantId, policy.compiled]]);
  const protections = new Map([[policy.tenantId, activateProtection(policy.compiled, join(config, 'ticket-read.profile.json'))]]);
  const host = createHost({
    policies, protections, store, directory, writer, now: () => NOW, identity: testIdentity(),
    ...(viaGateway
      ? (hostAuthorization === undefined ? {} : { resources: [{ ...ticketResource({ store, writer, protections }), hostAuthorization }] })
      : { resources: [{ ...ticketResource({ store, writer, protections }), path: 'direct-tickets', ...(hostAuthorization === undefined ? {} : { hostAuthorization }) }] }),
  });
  const url = await host.listen();
  const sessions = {};
  const bearers = {};
  for (const p of PRINCIPALS) {
    sessions[p.id] = directory.createSession(p.id);
    bearers[p.id] = viaGateway ? await tokenFor(directory, p.id) : sessions[p.id];
  }
  const close = async () => {
    await host.close();
    store.close();
    writer.close();
    directory.close();
  };
  return { url, sessions, bearers, close, store, prefix: viaGateway ? '/v1/tickets' : '/v1/direct-tickets' };
}

let dir, gateway, direct;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ak-reference-gateway-write-'));
  gateway = await hostOf(dir, 'gateway', true);
  direct = await hostOf(dir, 'direct', false);
});
after(async () => {
  await gateway.close();
  await direct.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(h, method, path, token, body) {
  const headers = token === undefined ? {} : { authorization: `Bearer ${token}` };
  const init = { method, headers };
  if (body !== undefined) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
    headers['content-type'] = 'application/json';
  }
  const res = await fetch(`${h.url}${path}`, init);
  const bytes = Buffer.from(await res.arrayBuffer());
  const text = bytes.toString('utf8');
  return { status: res.status, headers: res.headers, bytes, text, body: text === '' ? undefined : JSON.parse(text) };
}
const patch = (h, who, id, body) => call(h, 'PATCH', `${h.prefix}/${id}`, h.bearers[who], body);

const sameAnswer = (a, b, what) => {
  assert.equal(a.status, b.status, what);
  for (const k of ['content-type', 'cache-control', 'x-content-type-options', 'etag']) assert.equal(a.headers.get(k), b.headers.get(k), `${what}: ${k}`);
  if (a.status === 200) assert.deepEqual(a.text, b.text, what);
  else assert.deepEqual({ ...a.body, correlationId: '' }, { ...b.body, correlationId: '' }, what);
};

// [who, id, body]: the same requests, in this order, on both hosts.
const STEPS = [
  ['u-agent', 't-1', { operationId: 'op-1', expectedVersion: '1', patch: { status: 'resolved' } }], // committed
  ['u-agent', 't-1', { operationId: 'op-1', expectedVersion: '1', patch: { status: 'resolved' } }], // replayed
  ['u-agent', 't-1', { operationId: 'op-1', expectedVersion: '1', patch: { status: 'closed' } }], // operation_conflict
  ['u-agent', 't-1', { operationId: 'op-2', expectedVersion: '1', patch: { status: 'closed' } }], // version_conflict
  ['u-agent', 't-1', { operationId: 'op-3', expectedVersion: '2', patch: { title: 'renamed' } }], // committed
  ['u-agent', 't-2', { operationId: 'op-4', expectedVersion: '1', patch: { internalNote: 'x' } }], // a field not allowed
  ['u-agent', 't-2', { operationId: 'op-5', expectedVersion: '1', patch: { status: 'not-a-status' } }],
  ['u-agent', 't-3', { operationId: 'op-6', expectedVersion: '1', patch: { status: 'resolved' } }],
  ['u-agent', 't-404', { operationId: 'op-7', expectedVersion: '1', patch: { status: 'resolved' } }],
  ['u-agent', 't-9', { operationId: 'op-8', expectedVersion: '1', patch: { status: 'resolved' } }], // another tenant's
  ['u-emp-a', 't-4', { operationId: 'op-9', expectedVersion: '1', patch: { status: 'resolved' } }],
  ['u-emp-a', 't-2', { operationId: 'op-10', expectedVersion: '1', patch: { title: 'mine' } }],
  ['u-auditor', 't-2', { operationId: 'op-11', expectedVersion: '1', patch: { status: 'closed' } }],
  ['svc-l1', 't-4', { operationId: 'op-12', expectedVersion: '1', patch: { status: 'resolved' } }],
  ['u-left', 't-4', { operationId: 'op-13', expectedVersion: '1', patch: { status: 'resolved' } }],
  ['u-other', 't-1', { operationId: 'op-14', expectedVersion: '3', patch: { status: 'closed' } }],
  ['u-other', 't-9', { operationId: 'op-15', expectedVersion: '1', patch: { status: 'resolved' } }],
  ['u-agent', 't-4', { expectedVersion: '1', patch: { status: 'resolved' } }], // no operationId
  ['u-agent', 't-4', { operationId: 'op-16', expectedVersion: '1', patch: { status: 'resolved' }, extra: true }],
  ['u-agent', 't-4', '{"operationId":"op-17","operationId":"op-18","expectedVersion":"1","patch":{}}'], // a duplicate key
];

test('parity: the Gateway\'s PATCH answers as the node:http entry\'s did, byte for byte, step by step', async () => {
  const seen = new Set();
  for (const [i, [who, id, body]] of STEPS.entries()) {
    const a = await patch(gateway, who, id, body);
    const b = await patch(direct, who, id, body);
    sameAnswer(a, b, `step ${i}: ${who} ${id}`);
    seen.add(a.status);
  }
  // The steps cover the table: 200 (committed, replayed), 400, 404, 409.
  assert.deepEqual([...seen].sort(), [200, 400, 404, 409]);
  // The receipts the Gateway's PATCH wrote are read at /v1/operations/:id as before (the node:http
  // entry, a session), the same on both hosts.
  for (const [who, op] of [['u-agent', 'op-1'], ['u-agent', 'op-3'], ['u-agent', 'op-2'], ['u-other', 'op-1']]) {
    sameAnswer(await call(gateway, 'GET', `/v1/operations/${op}`, gateway.sessions[who]), await call(direct, 'GET', `/v1/operations/${op}`, direct.sessions[who]), `receipt ${who} ${op}`);
  }
  // The item after the PATCHes: the same through each host's single GET.
  const read = async (h) => call(h, 'GET', `${h.prefix}/t-1`, h.bearers['u-agent']);
  sameAnswer(await read(gateway), await read(direct), 'GET t-1');
});

test('the PATCH on /v1/tickets/ is the Gateway\'s only: a session token is 401; other methods are the Gateway\'s 405', async () => {
  const body = { operationId: 'op-s', expectedVersion: '1', patch: { status: 'resolved' } };
  const bySession = await call(gateway, 'PATCH', '/v1/tickets/t-4', gateway.sessions['u-agent'], body);
  assert.deepEqual([bySession.status, bySession.body.code, bySession.headers.get('www-authenticate')], [401, 'unauthenticated', 'Bearer']);
  for (const method of ['PUT', 'POST', 'DELETE']) {
    const r = await call(gateway, method, '/v1/tickets/t-4', gateway.bearers['u-agent']);
    assert.deepEqual([r.status, r.headers.get('allow')], [405, 'GET, PATCH'], method);
  }
  // The list stays on the node:http entry, with a session.
  assert.equal((await call(gateway, 'GET', '/v1/tickets', gateway.sessions['u-agent'])).status, 200);
});

test('RV-01 (DOC-17 R-01, R-02): on a ticket AccessKit allows and the host does not, a bad patch and a wrong expectedVersion are 404, on both entries', async () => {
  // The host does not let u-agent touch t-2 (AccessKit does: an agent may update any ticket of the tenant).
  const hostAuthorization = Object.freeze({
    check: ({ principal, row }) => (principal.id === 'u-agent' && row.id === 't-2' ? 'deny' : 'allow'),
    listClause: () => undefined,
  });
  const hosts = [await hostOf(dir, 'rv01-gateway', true, { hostAuthorization }), await hostOf(dir, 'rv01-direct', false, { hostAuthorization })];
  try {
    for (const h of hosts) {
      let n = 0;
      const op = () => `op-rv01-${++n}`;
      const what = h.prefix;
      assert.equal((await call(h, 'GET', `${h.prefix}/t-2`, h.bearers['u-agent'])).status, 404, what);
      // R-01: a field the decision does not allow (validate): 404 on t-2, as on a missing ticket.
      for (const id of ['t-2', 't-404']) {
        const r = await patch(h, 'u-agent', id, { operationId: op(), expectedVersion: '1', patch: { internalNote: 'x' } });
        assert.deepEqual([r.status, r.body.code], [404, 'not_found'], `${what} ${id}`);
      }
      // R-02: every expectedVersion is 404 on t-2, its own (1) included.
      for (const v of ['0', '1', '2', '99']) {
        const r = await patch(h, 'u-agent', 't-2', { operationId: op(), expectedVersion: v, patch: { status: 'closed' } });
        assert.deepEqual([r.status, r.body.code], [404, 'not_found'], `${what} ${v}`);
      }
      // A ticket both allow keeps its answers: 400 and 409.
      assert.equal((await patch(h, 'u-agent', 't-1', { operationId: op(), expectedVersion: '1', patch: { internalNote: 'x' } })).status, 400, what);
      const c = await patch(h, 'u-agent', 't-1', { operationId: op(), expectedVersion: '99', patch: { status: 'closed' } });
      assert.deepEqual([c.status, c.body.code], [409, 'version_conflict'], what);
      assert.deepEqual([h.store.find('org-a', 't-1').version, h.store.find('org-a', 't-2').version], [1n, 1n], what);
    }
  } finally {
    for (const h of hosts) await h.close();
  }
});
