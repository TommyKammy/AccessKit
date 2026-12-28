// I1-01 (acceptance I01: 実DBでtenant分離。別tenant行/存在を開示しない): two tenants with an active
// policy each, and a third without one, in one SQLite database with the host's directory. A
// principal may be a member of several tenants with other roles in each; a session is bound to one
// of them. Ticket IDs repeat across tenants.
//
// The expected answers come from a model of the example policy written out here by hand (as in
// gate.test.mjs), per tenant, without @accesskit-js/core. An ID whose row exists only in another
// tenant must be answered exactly like an ID that exists nowhere: same status, body keys, headers
// and logged evidence. Synthetic principals and tickets only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Database } from 'node:sqlite';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase, openReadWrite, openTicketStore } from '../src/db.mjs';
import { openDirectory } from '../src/directory.mjs';
import { activatePolicy, activateProtection } from '../src/policy.mjs';
import { createHost } from './fixture-host.mjs';
import { forGateway, gatewayToken, testIdentity } from './idp.mjs';
// G1-02d: a GET under /v1/tickets/ is the Gateway's: the session's principal sends a bearer token (JWT) there.
const bearerOf = async (method, path, token) => (forGateway(method, path) ? gatewayToken(directory, token) : token);

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../../../docs/plan/v0.1/fixtures');
const config = join(dirname(fileURLToPath(import.meta.url)), '../config');

const PRINCIPALS = [
  { id: 'u-multi', kind: 'human', active: true, memberships: [{ tenantId: 'org-a', active: true, roles: ['employee'] }, { tenantId: 'org-b', active: true, roles: ['admin'] }] },
  { id: 'u-a-agent', kind: 'human', active: true, memberships: [{ tenantId: 'org-a', active: true, roles: ['agent'] }] },
  { id: 'u-b-agent', kind: 'human', active: true, memberships: [{ tenantId: 'org-b', active: true, roles: ['agent'] }] },
  { id: 'u-split', kind: 'human', active: true, memberships: [{ tenantId: 'org-a', active: true, roles: ['agent'] }, { tenantId: 'org-b', active: false, roles: ['agent'] }] },
  { id: 'svc-both', kind: 'service', active: true, memberships: [{ tenantId: 'org-a', active: true, roles: ['l1-responder'] }, { tenantId: 'org-b', active: true, roles: ['l1-responder'] }] },
  { id: 'u-auditor-b', kind: 'human', active: true, memberships: [{ tenantId: 'org-b', active: true, roles: ['auditor'] }] },
  { id: 'u-c', kind: 'human', active: true, memberships: [{ tenantId: 'org-c', active: true, roles: ['admin'] }] },
];
const row = (tenant_id, id, o) => ({
  tenant_id, id, version: 1, owner_id: 'u-multi', restricted: 0, status: 'open', priority: 2,
  title: `TITLE-${tenant_id}-${id}`, internal_note: `NOTE-${tenant_id}-${id}`, ...o,
});
const ROWS = [
  row('org-a', 't-1', {}),
  row('org-a', 't-2', { owner_id: 'u-x', status: 'resolved', priority: 1 }),
  row('org-a', 'a-only', { restricted: 1 }),
  row('org-b', 't-1', { status: 'closed', priority: 1 }),
  row('org-b', 't-2', { owner_id: 'u-x' }),
  row('org-b', 'b-only', {}),
  row('org-c', 't-1', {}),
];
const IDS = ['t-1', 't-2', 'a-only', 'b-only', 't-404'];
const POLICY_TENANTS = ['org-a', 'org-b']; // org-c has no active policy
const VALUES = ROWS.flatMap((r) => [r.title, r.internal_note]);

let dir, db, store, directory, host, base, logs, policies, protections;
const sessions = []; // { principal, tenantId, token }

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ak-tenant-'));
  db = join(dir, 'host.sqlite');
  createDatabase(db, { tickets: ROWS, tenants: { 'org-a': 1, 'org-b': 1, 'org-c': 1 }, principals: PRINCIPALS });
  store = openTicketStore(db);
  directory = openDirectory(db);
  // The example policy is org-a's; org-b stores its own copy (same rules, its own tenant and digest).
  const policyB = join(dir, 'policy.org-b.json');
  writeFileSync(policyB, readFileSync(join(fixtures, 'policy.example.json'), 'utf8').replace('"tenantId": "org-a"', '"tenantId": "org-b"'));
  policies = new Map();
  protections = new Map();
  for (const file of [join(fixtures, 'policy.example.json'), policyB]) {
    const p = activatePolicy(file, join(fixtures, 'catalog.example.json'));
    policies.set(p.tenantId, p.compiled);
    protections.set(p.tenantId, activateProtection(p.compiled, join(config, 'ticket-read.profile.json')));
  }
  assert.deepEqual([...policies.keys()], POLICY_TENANTS);
  logs = [];
  host = createHost({ identity: testIdentity(), policies, protections, store, directory, log: (e) => logs.push(e) });
  base = await host.listen();
  for (const p of PRINCIPALS) for (const m of p.memberships) sessions.push({ principal: p, tenantId: m.tenantId, token: directory.createSession(p.id, m.tenantId) });
});

after(async () => {
  await host.close();
  store.close();
  directory.close();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * The example policy by hand, for a session (principal in one tenant) and an ID: the body a host
 * must send, or undefined (404). Only rows of the session's tenant exist for it.
 */
function model(principal, tenantId, id, rows = ROWS) {
  const m = principal.memberships.find((x) => x.tenantId === tenantId);
  const r = rows.find((x) => x.tenant_id === tenantId && x.id === id);
  if (!POLICY_TENANTS.includes(tenantId) || r === undefined || !principal.active || !m.active || r.restricted) return undefined;
  const has = (role) => m.roles.includes(role);
  const fields = new Set();
  const add = (...names) => names.forEach((n) => fields.add(n));
  if (principal.kind === 'human' && has('employee') && r.owner_id === principal.id) add('id', 'title', 'status');
  if (principal.kind === 'human' && (has('agent') || has('admin'))) add('id', 'title', 'status', 'internalNote');
  if (principal.kind === 'human' && has('auditor') && (r.status === 'resolved' || r.status === 'closed') && r.priority === 1) add('id', 'title', 'status');
  if (principal.kind === 'service' && has('l1-responder') && r.status === 'open') add('id', 'title');
  if (fields.size === 0) return undefined;
  const value = { id: r.id, title: r.title, status: r.status, internalNote: r.internal_note };
  return Object.fromEntries(Object.entries(value).filter(([k]) => fields.has(k)));
}

async function get(token, id, url = base) {
  const res = await fetch(`${url}/v1/tickets/${id}`, { headers: { authorization: `Bearer ${await bearerOf('GET', '/v1/tickets/', token)}` } });
  const text = await res.text();
  const headers = Object.fromEntries([...res.headers].filter(([k]) => k !== 'date'));
  return { status: res.status, text, headers, log: logs.at(-1) };
}

test('I01: every session of every tenant, every ID: only its own tenant\'s rows, and another tenant\'s row looks like no row at all', async (t) => {
  const tally = { requests: 0, delivered: 0, crossTenantValues: 0, existenceSignals: 0, policyMismatches: 0 };
  for (const s of sessions) {
    // The answer to an ID that exists in no tenant: what any other tenant's row must look like.
    const none = await get(s.token, 't-404');
    for (const id of IDS) {
      const r = await get(s.token, id);
      tally.requests++;
      const where = `${s.principal.id}@${s.tenantId} ${id}`;
      const want = model(s.principal, s.tenantId, id);
      if (r.status !== (want === undefined ? 404 : 200)) tally.policyMismatches++;
      assert.equal(r.status, want === undefined ? 404 : 200, where);
      if (r.status === 200) {
        tally.delivered++;
        assert.deepEqual(JSON.parse(r.text), want, where);
      } else {
        assert.deepEqual(Object.keys(JSON.parse(r.text)), ['code', 'correlationId'], where);
      }
      // No value of another tenant's row, in any answer or log.
      for (const v of VALUES.filter((x) => !x.includes(`-${s.tenantId}-`))) {
        if (r.text.includes(v) || JSON.stringify(r.log).includes(v)) tally.crossTenantValues++;
      }
      // An ID whose row is only in other tenants is answered like an ID that exists nowhere.
      const ownRow = ROWS.some((x) => x.tenant_id === s.tenantId && x.id === id);
      if (!ownRow) {
        const same = r.status === none.status
          && JSON.stringify(Object.keys(JSON.parse(r.text))) === JSON.stringify(Object.keys(JSON.parse(none.text)))
          && JSON.parse(r.text).code === JSON.parse(none.text).code
          && JSON.stringify({ ...r.headers, 'content-length': undefined }) === JSON.stringify({ ...none.headers, 'content-length': undefined })
          && r.headers['content-length'] === none.headers['content-length']
          && JSON.stringify(r.log.evidence) === JSON.stringify(none.log.evidence)
          && r.log.result === none.log.result;
        if (!same) tally.existenceSignals++;
        assert.ok(same, `${where}: differs from an ID that does not exist`);
      }
      assert.ok(!JSON.stringify(r.log).includes(s.tenantId) && !JSON.stringify(r.log).includes(s.principal.id), `${where}: log holds an ID`);
    }
  }
  assert.deepEqual({ crossTenantValues: tally.crossTenantValues, existenceSignals: tally.existenceSignals, policyMismatches: tally.policyMismatches }, { crossTenantValues: 0, existenceSignals: 0, policyMismatches: 0 });
  assert.equal(tally.requests, sessions.length * IDS.length);
  assert.ok(tally.delivered >= 10 && tally.requests - tally.delivered >= 20, JSON.stringify(tally));
  t.diagnostic(JSON.stringify(tally));
});

test('I01: a principal\'s snapshot is per tenant: its membership and roles there, never another tenant\'s', async () => {
  const a = directory.snapshotOf('u-multi', 'org-a');
  const b = directory.snapshotOf('u-multi', 'org-b');
  assert.deepEqual({ ...a, roles: [...a.roles], accessEpoch: undefined }, { id: 'u-multi', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'], accessEpoch: undefined });
  assert.deepEqual([...b.roles], ['admin']);
  assert.equal(b.tenantId, 'org-b');
  assert.ok(Object.isFrozen(a) && Object.isFrozen(a.roles));
  // No membership: no snapshot, no epoch, no session.
  assert.equal(directory.snapshotOf('u-multi', 'org-c'), undefined);
  assert.equal(directory.currentAccessEpoch('u-a-agent', 'org-b'), undefined);
  assert.equal(directory.snapshotOf('nobody', 'org-a'), undefined);
  assert.throws(() => directory.createSession('u-a-agent', 'org-b'), /no membership/);
  assert.throws(() => directory.createSession('u-multi'), /2 memberships/);
  // The same principal reads with the roles of the session's tenant.
  const tokenA = sessions.find((s) => s.principal.id === 'u-multi' && s.tenantId === 'org-a').token;
  const tokenB = sessions.find((s) => s.principal.id === 'u-multi' && s.tenantId === 'org-b').token;
  assert.deepEqual(JSON.parse((await get(tokenA, 't-1')).text), { id: 't-1', title: 'TITLE-org-a-t-1', status: 'open' });
  assert.deepEqual(JSON.parse((await get(tokenB, 't-1')).text), { id: 't-1', title: 'TITLE-org-b-t-1', status: 'closed', internalNote: 'NOTE-org-b-t-1' });
  // A membership that is inactive in one tenant does not affect the other.
  const split = sessions.filter((s) => s.principal.id === 'u-split');
  assert.equal((await get(split.find((s) => s.tenantId === 'org-a').token, 't-2')).status, 200);
  const inactive = await get(split.find((s) => s.tenantId === 'org-b').token, 't-2');
  assert.equal(inactive.status, 404);
  assert.equal(inactive.log.evidence.reasonCode, 'INACTIVE');
});

test('the database keeps the snapshot rules: one ID namespace, no deletes, epochs that only grow and move with every change (ADR-014, ADR-016, ADR-032)', () => {
  const rw = openReadWrite(db);
  try {
    const raises = (sql, pattern, ...args) => assert.throws(() => rw.prepare(sql).run(...args), pattern, sql);
    // ADR-014: one principal ID across kinds.
    raises("INSERT INTO principals (id, kind, active) VALUES ('u-a-agent', 'service', 1)", /inserted once|UNIQUE|PRIMARY KEY/);
    // Deactivated, never deleted: an epoch value is never reused for another state.
    raises("DELETE FROM principals WHERE id = 'u-c'", /never deleted/);
    raises("DELETE FROM memberships WHERE principal_id = 'u-c'", /never deleted/);
    raises("UPDATE principals SET id = 'u-c2' WHERE id = 'u-c'", /never changes/);
    raises("UPDATE memberships SET tenant_id = 'org-a' WHERE principal_id = 'u-c'", /never changes/);
    raises("UPDATE role_assignments SET role = 'agent' WHERE principal_id = 'u-c'", /never changed/);
    raises("UPDATE principals SET epoch = 1 WHERE id = 'u-c'", /only grows/);
    raises("UPDATE tenants SET policy_epoch = 1 WHERE tenant_id = 'org-c'", /only grows/);
    // Rows belong to a tenant that exists; roles to a membership that exists.
    raises("INSERT INTO role_assignments (principal_id, tenant_id, role) VALUES ('u-c', 'org-a', 'admin')", /FOREIGN KEY/);
    raises("INSERT INTO tickets (tenant_id, id, version, restricted, status, priority, title, internal_note) VALUES ('org-z', 't-1', 1, 0, 'open', 1, 'x', 'y')", /FOREIGN KEY/);
    raises("INSERT INTO memberships (principal_id, tenant_id, active) VALUES ('u-c', 'org-z', 1)", /FOREIGN KEY/);
    // Every change of a principal moves its epoch, in the same statement; nobody else's moves.
    const epochs = () => Object.fromEntries(PRINCIPALS.flatMap((p) => p.memberships.map((m) => [`${p.id}@${m.tenantId}`, directory.currentAccessEpoch(p.id, m.tenantId)])));
    for (const sql of [
      "INSERT INTO role_assignments (principal_id, tenant_id, role) VALUES ('u-c', 'org-c', 'auditor')",
      "DELETE FROM role_assignments WHERE principal_id = 'u-c' AND role = 'auditor'",
      "UPDATE memberships SET active = 0 WHERE principal_id = 'u-c'",
      "UPDATE memberships SET active = 1 WHERE principal_id = 'u-c'",
      "UPDATE principals SET active = 0 WHERE id = 'u-c'",
      "UPDATE principals SET active = 1 WHERE id = 'u-c'",
      "INSERT INTO memberships (principal_id, tenant_id, active) VALUES ('u-c', 'org-b', 0)",
    ]) {
      const before = epochs();
      rw.prepare(sql).run();
      const after = epochs();
      for (const key of Object.keys(before)) {
        if (key === 'u-c@org-c') assert.notEqual(after[key], before[key], sql);
        else assert.equal(after[key], before[key], `${sql}: ${key}`);
      }
    }
    // An administration step that fails part-way changes nothing (one transaction): a duplicate role
    // fails after the flag and the old roles were written.
    const unchanged = directory.snapshotOf('u-c', 'org-c');
    assert.throws(() => directory.update('u-c', { tenantId: 'org-c', active: false, roles: ['auditor', 'auditor'] }), /UNIQUE|PRIMARY KEY/);
    assert.deepEqual(directory.snapshotOf('u-c', 'org-c'), unchanged);
    // A role change in one tenant moves the principal's epoch, so its sessions in every tenant refresh.
    const before = epochs();
    directory.update('u-multi', { tenantId: 'org-b', roles: ['admin', 'auditor'] });
    const after = epochs();
    assert.notEqual(after['u-multi@org-a'], before['u-multi@org-a']);
    assert.notEqual(after['u-multi@org-b'], before['u-multi@org-b']);
    assert.deepEqual([...directory.snapshotOf('u-multi', 'org-a').roles], ['employee']);
    assert.deepEqual([...directory.snapshotOf('u-multi', 'org-b').roles], ['admin', 'auditor']);
    directory.update('u-multi', { tenantId: 'org-b', roles: ['admin'] });
  } finally {
    rw.close();
  }
});

test('a replacing insert cannot reset a tenant, principal or membership behind the triggers, on any connection (ADR-032, PR #18 review)', () => {
  const state = () => JSON.stringify({
    epochs: PRINCIPALS.flatMap((p) => p.memberships.map((m) => directory.currentAccessEpoch(p.id, m.tenantId))),
    snapshots: PRINCIPALS.flatMap((p) => p.memberships.map((m) => directory.snapshotOf(p.id, m.tenantId))),
  });
  const writes = [
    // The review's example: deactivates the principal and keeps its epoch, if accepted.
    ["INSERT OR REPLACE INTO principals SELECT id, kind, 0, epoch FROM principals WHERE id = 'u-c'", /inserted once/],
    ["REPLACE INTO principals (id, kind, active, epoch) VALUES ('u-c', 'human', 0, 1)", /inserted once/],
    ["INSERT INTO principals (id, kind, active) VALUES ('u-c', 'human', 0) ON CONFLICT (id) DO UPDATE SET active = 0", /inserted once/],
    // A tenant's policy epoch would go back to 1.
    ["INSERT OR REPLACE INTO tenants (tenant_id, policy_epoch) VALUES ('org-a', 1)", /inserted once/],
    ["INSERT INTO tenants (tenant_id, policy_epoch) VALUES ('org-a', 1) ON CONFLICT (tenant_id) DO UPDATE SET policy_epoch = 1", /inserted once/],
    ["DELETE FROM tenants WHERE tenant_id = 'org-c'", /never deleted/],
    // A membership would be deleted behind memberships_no_delete.
    ["INSERT OR REPLACE INTO memberships (principal_id, tenant_id, active) VALUES ('u-c', 'org-c', 0)", /inserted once/],
    ["INSERT INTO memberships (principal_id, tenant_id, active) VALUES ('u-c', 'org-c', 0) ON CONFLICT DO UPDATE SET active = 0", /inserted once/],
  ];
  // The host's connection (recursive triggers on) and a bare one (SQLite defaults, as an external
  // administration tool would open it): the guards must not depend on the connection's pragmas.
  const rw = openReadWrite(db);
  const bare = new Database(db);
  try {
    assert.equal(Number(rw.prepare('PRAGMA recursive_triggers').get().recursive_triggers), 1);
    assert.equal(Number(bare.prepare('PRAGMA recursive_triggers').get().recursive_triggers), 0);
    for (const [name, conn] of [['host connection', rw], ['bare connection', bare]]) {
      for (const [sql, pattern] of writes) {
        const before = state();
        assert.throws(() => conn.prepare(sql).run(), pattern, `${name}: ${sql}`);
        assert.equal(state(), before, `${name}: ${sql} changed something`);
      }
    }
  } finally {
    bare.close();
    rw.close();
  }
});

test('a tenant\'s policy epoch bump moves only that tenant\'s epoch; a membership deactivated in one tenant is seen at once', async () => {
  // G1-02d: a bearer request reads its principal's snapshot in its bound tenant when it is authenticated.
  const a = sessions.find((s) => s.principal.id === 'u-a-agent').token;
  const b = sessions.find((s) => s.principal.id === 'u-b-agent').token;
  const ea = (await get(a, 't-1')).log.evidence.decision.accessEpoch;
  const eb = (await get(b, 't-1')).log.evidence.decision.accessEpoch;
  directory.bumpTenantPolicyEpoch('org-b');
  const ra = await get(a, 't-1');
  assert.equal(ra.status, 200);
  assert.equal(ra.log.evidence.decision.accessEpoch, ea);
  const rb = await get(b, 't-1');
  assert.equal(rb.status, 200);
  assert.notEqual(rb.log.evidence.decision.accessEpoch, eb);
  assert.ok(!('retry' in rb.log.evidence));
  assert.equal(JSON.parse(rb.text).title, 'TITLE-org-b-t-1');

  const multiA = sessions.find((s) => s.principal.id === 'u-multi' && s.tenantId === 'org-a').token;
  const multiB = sessions.find((s) => s.principal.id === 'u-multi' && s.tenantId === 'org-b').token;
  directory.update('u-multi', { tenantId: 'org-a', membershipActive: false });
  try {
    const gone = await get(multiA, 't-1');
    assert.equal(gone.status, 404);
    assert.deepEqual([gone.log.evidence.retry, gone.log.evidence.reasonCode], [undefined, 'INACTIVE']);
    assert.equal((await get(multiB, 't-1')).status, 200);
  } finally {
    directory.update('u-multi', { tenantId: 'org-a', membershipActive: true });
  }
});

test('a finished request keeps no deadline timer (E1-04 handoff)', async () => {
  const token = sessions.find((s) => s.principal.id === 'u-a-agent').token;
  const slow = createHost({ identity: testIdentity(), policies, protections, store, directory, deadlineMs: 60_000, log: () => {} }); // the Gateway's longest deadline
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const url = await slow.listen();
  try {
    const before = timers();
    for (let i = 0; i < 20; i++) assert.equal((await get(token, 't-1', url)).status, 200);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(timers() - before < 5, `${timers() - before} timers left`);
  } finally {
    await slow.close();
  }
});
