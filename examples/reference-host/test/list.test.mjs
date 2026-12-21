// I1-02 (acceptance I02, the HTTP part): GET /v1/tickets?limit=N over real loopback HTTP and a real
// SQLite file. The page is exactly the single GET bodies of the session's visible tickets, in ID
// order, the plan applied in SQL before LIMIT; every row still goes through enforceRead; any row not
// delivered refuses the whole page. Synthetic principals and tickets only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { Database } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase, openTicketStore } from '../src/db.mjs';
import { openDirectory, principalRecords } from '../src/directory.mjs';
import { activatePolicy, activateProtection } from '../src/policy.mjs';
import { createHost } from './fixture-host.mjs';
import { forGateway, gatewayToken, testIdentity } from './idp.mjs';
// G1-02d: a GET under /v1/tickets/ is the Gateway's: the session's principal sends a bearer token (JWT) there.
const bearerOf = async (method, path, token) => (forGateway(method, path) ? gatewayToken(directory, token) : token);

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../../../docs/plan/v0.1/fixtures');
const config = join(dirname(fileURLToPath(import.meta.url)), '../config');

const PRINCIPALS = [
  { id: 'u-emp-a', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'] },
  { id: 'u-emp-b', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'] },
  { id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'] },
  { id: 'u-admin', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['admin', 'ghost-role'] },
  { id: 'u-auditor', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['auditor'] },
  { id: 'u-mixed', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee', 'auditor'] },
  { id: 'svc-l1', kind: 'service', tenantId: 'org-a', active: true, membershipActive: true, roles: ['l1-responder'] },
  { id: 'u-left', kind: 'human', tenantId: 'org-a', active: true, membershipActive: false, roles: ['agent'] },
  { id: 'u-ghost', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['ghost-role'] },
  { id: 'u-other', kind: 'human', tenantId: 'org-b', active: true, membershipActive: true, roles: ['agent'] },
];

const row = (tenant_id, id, o) => ({
  tenant_id, id, version: 1, owner_id: 'u-emp-a', restricted: 0, status: 'open', priority: 2,
  title: `title ${tenant_id}/${id}`, internal_note: `NOTE-SECRET ${tenant_id}/${id}`, ...o,
});
const ROWS = [
  row('org-a', 't-01', {}),
  row('org-a', 't-02', { owner_id: 'u-emp-b', status: 'resolved', priority: 1 }),
  row('org-a', 't-03', { restricted: 1 }),
  row('org-a', 't-04', { owner_id: null }), // NULL attribute: missing in the snapshot
  row('org-a', 't-05', { priority: 2 ** 60 }), // beyond the safe-integer range: an error row
  row('org-a', 't-06', { status: 'closed', priority: 1, owner_id: 'u-other' }),
  row('org-a', 't-07', { status: 'closed', owner_id: 'u-emp-b' }),
  row('org-a', 't-08', { status: 'closed', priority: 1, restricted: 1 }),
  row('org-a', 't-09', { owner_id: 'u-emp-a', status: 'resolved', priority: 1 }),
  row('org-a', 't-10', { owner_id: 'svc-l1' }),
  row('org-a', 't-11', { owner_id: null, status: 'resolved', priority: 1 }), // auditor: ownerId not required; employee+auditor: required
  row('org-a', 't-00\u0000bad', {}), // an embedded NUL: authorize refuses the ID; sorts first (PR #20 review)
  row('org-a', 't-12', { owner_id: 'u-emp-a\u0000x' }), // an embedded NUL in a string attribute: an error row (PR #20 review)
  row('org-b', 't-01', { owner_id: 'u-other' }), // same ID in another tenant
  row('org-b', 't-00', { owner_id: 'u-other' }), // sorts first, another tenant
];
const ORG_A_IDS = ROWS.filter((r) => r.tenant_id === 'org-a').map((r) => r.id).sort();

let dir, store, directory, host, base, logs, policy, protections;
const tokens = {};

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ak-reference-host-list-'));
  createDatabase(join(dir, 'tickets.sqlite'), { tickets: ROWS, tenants: { 'org-a': 1, 'org-b': 1 }, principals: principalRecords(PRINCIPALS) });
  store = openTicketStore(join(dir, 'tickets.sqlite'));
  directory = openDirectory(join(dir, 'tickets.sqlite'));
  policy = activatePolicy(join(fixtures, 'policy.example.json'), join(fixtures, 'catalog.example.json'));
  logs = [];
  protections = new Map([[policy.tenantId, activateProtection(policy.compiled, join(config, 'ticket-read.profile.json'))]]);
  host = createHost({ identity: testIdentity(), policies: new Map([[policy.tenantId, policy.compiled]]), protections, store, directory, log: (e) => logs.push(e) });
  base = await host.listen();
  for (const p of PRINCIPALS) tokens[p.id] = directory.createSession(p.id);
});

after(async () => {
  await host.close();
  store.close();
  directory.close();
  rmSync(dir, { recursive: true, force: true });
});

const fetchAs = async (url, path, who, init = {}) => {
  const headers = who === undefined ? {} : { authorization: `Bearer ${await bearerOf(init.method, path, tokens[who] ?? who)}` };
  const res = await fetch(`${url}${path}`, { ...init, headers: { ...headers, ...(init.headers ?? {}) } });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, body: text === '' ? undefined : JSON.parse(text) };
};
const get = (path, who, init) => fetchAs(base, path, who, init);

async function withHost(storeOf, run, o = {}) {
  const h = createHost({ identity: testIdentity(), policies: new Map([[policy.tenantId, policy.compiled]]), protections, store: storeOf(store), directory, log: (e) => logs.push(e), ...o });
  const url = await h.listen();
  try {
    await run((path, who) => fetchAs(url, path, who));
  } finally {
    await h.close();
  }
}

/** The expected page: the single GET bodies of the visible tickets, in ID order, at most `limit`. */
async function expectedPage(who, limit) {
  const bodies = [];
  for (const id of ORG_A_IDS) {
    const r = await get(`/v1/tickets/${id}`, who);
    if (r.status === 200) bodies.push({ id, text: r.text });
    else assert.equal(r.status, 404, `${who} ${id}`);
  }
  const page = bodies.slice(0, limit);
  return { ids: page.map((b) => b.id), text: `{"items":[${page.map((b) => b.text).join(',')}]}`, visible: bodies.length };
}

test('I02: for every session and limit, the page is exactly the single GET bodies of the first visible tickets in ID order', async () => {
  let nonEmpty = 0;
  for (const who of PRINCIPALS.filter((p) => p.tenantId === 'org-a').map((p) => p.id)) {
    for (const limit of [1, 2, 3, 5, 20, 100, undefined]) {
      const exp = await expectedPage(who, limit ?? 20);
      logs.length = 0;
      const r = await get(limit === undefined ? '/v1/tickets' : `/v1/tickets?limit=${limit}`, who);
      assert.equal(r.status, 200, `${who} ${limit}`);
      assert.equal(r.headers.get('content-type'), 'application/json; charset=utf-8');
      assert.equal(r.headers.get('cache-control'), 'no-store');
      // I1-03: a page with more rows after it ends with an opaque nextCursor.
      const more = exp.visible > (limit ?? 20);
      const text = more ? r.text.replace(/,"nextCursor":"[A-Za-z0-9_-]{43}"\}$/, '}') : r.text;
      assert.equal(text, exp.text, `${who} limit=${limit}`);
      assert.deepEqual(Object.keys(r.body), more ? ['items', 'nextCursor'] : ['items']); // no total count (03 §5)
      if (exp.ids.length > 0) nonEmpty++;
    }
  }
  assert.ok(nonEmpty > 20, `${nonEmpty}`);
});

test('I02: rows outside the plan take no place in the page (authorization before LIMIT)', async () => {
  // The agent sees every unrestricted row with a valid priority: t-03 (restricted), t-05 (out of
  // range) and the ID with a NUL byte are skipped, not counted, and a row of another tenant that
  // sorts first is never listed.
  const ids = (r) => r.body.items.map((i) => i.id);
  assert.deepEqual(ids(await get('/v1/tickets?limit=3', 'u-agent')), ['t-01', 't-02', 't-04']);
  assert.deepEqual(ids(await get('/v1/tickets?limit=5', 'u-agent')), ['t-01', 't-02', 't-04', 't-06', 't-07']);
  // The employee: own tickets only (t-03 restricted, t-05 an error row).
  assert.deepEqual(ids(await get('/v1/tickets?limit=1', 'u-agent')), ['t-01']);
  assert.deepEqual(ids(await get('/v1/tickets?limit=1', 'u-emp-a')), ['t-01']);
  assert.deepEqual(ids(await get('/v1/tickets', 'u-emp-a')), ['t-01', 't-09']);
  // Fields are decided per row, as in the single GET: no internal note for an employee.
  assert.ok((await get('/v1/tickets', 'u-emp-a')).body.items.every((i) => !('internalNote' in i)));
  assert.ok((await get('/v1/tickets', 'u-agent')).body.items.every((i) => 'internalNote' in i));
  // A tenant with no active policy: 404, as for the single GET (its rows are never listed).
  assert.equal((await get('/v1/tickets', 'u-other')).status, 404);
  assert.equal((await get('/v1/tickets/t-00', 'u-other')).status, 404);
});

test('a plan that is not ok is an empty page; its reason only in the log, with no ID', async () => {
  for (const who of ['u-left', 'u-ghost']) {
    logs.length = 0;
    const r = await get('/v1/tickets?limit=100', who);
    assert.equal(r.status, 200);
    assert.equal(r.text, '{"items":[]}');
    assert.equal(logs.at(-1).result, 'empty');
  }
  assert.deepEqual(logs.at(-1).plan, { status: 'deny', reasonCode: 'NO_GRANT' });
  assert.doesNotMatch(JSON.stringify(logs), /u-ghost|u-left|org-a|t-0|t-1|NOTE-SECRET/);
});

test('query, authentication and method: only ?limit=1..100, a session, and GET', async () => {
  for (const q of ['?limit=0', '?limit=101', '?limit=01', '?limit=-1', '?limit=1.5', '?limit=', '?limit=a', '?', '?limit=1&limit=2', '?limit=1&cursor=x', '?cursor=x', '?offset=1', '?fields=internalNote', '?limit=%31']) {
    const r = await get(`/v1/tickets${q}`, 'u-agent');
    assert.equal(r.status, 400, q);
    assert.deepEqual(Object.keys(r.body), ['code', 'correlationId']);
  }
  assert.equal((await get('/v1/tickets')).status, 401);
  assert.equal((await get('/v1/tickets', 'not-a-session')).status, 401);
  for (const method of ['POST', 'PATCH', 'DELETE', 'PUT']) {
    const r = await get('/v1/tickets', 'u-agent', { method });
    assert.equal(r.status, 405, method);
    assert.equal(r.headers.get('allow'), 'GET');
  }
  assert.equal((await get('/v1/tickets/', 'u-agent')).status, 404);
  assert.equal((await get('/v1/ticketsx', 'u-agent')).status, 404);
});

test('a stale session snapshot is refreshed before the plan; the page is the current role\'s', async () => {
  tokens.promoted = directory.createSession('u-emp-b');
  assert.deepEqual((await get('/v1/tickets', 'promoted')).body.items.map((i) => i.id), ['t-02', 't-07']);
  directory.update('u-emp-b', { roles: ['agent'] });
  try {
    const exp = await expectedPage('u-agent', 20);
    logs.length = 0;
    const r = await get('/v1/tickets', 'promoted');
    assert.equal(r.text, exp.text); // the same rows and fields as an agent's
    assert.equal(logs.at(-1).result, 'deliver');
    directory.update('u-emp-b', { roles: [] });
    assert.equal((await get('/v1/tickets', 'promoted')).text, '{"items":[]}');
  } finally {
    directory.update('u-emp-b', { roles: ['employee'] });
  }
});

test('an epoch change while the rows are read: the page is made once more on the new epoch, then refused if it keeps changing', async () => {
  // Once, during the first page: the page is rebuilt and delivered.
  let bumped = false;
  await withHost((s) => ({
    ...s,
    find: (tenant, id) => {
      if (!bumped && id === 't-02') {
        bumped = true;
        directory.bumpTenantPolicyEpoch('org-a');
      }
      return s.find(tenant, id);
    },
  }), async (get2) => {
    logs.length = 0;
    const r = await get2('/v1/tickets?limit=5', 'u-agent');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.items.map((i) => i.id), ['t-01', 't-02', 't-04', 't-06', 't-07']);
    assert.equal(logs.at(-1).result, 'deliver');
  });
  // On every lookup: no page.
  await withHost((s) => ({
    ...s,
    find: (tenant, id) => {
      directory.bumpTenantPolicyEpoch('org-a');
      return s.find(tenant, id);
    },
  }), async (get2) => {
    logs.length = 0;
    const r = await get2('/v1/tickets?limit=5', 'u-agent');
    assert.equal(r.status, 503);
    assert.deepEqual(Object.keys(r.body), ['code', 'correlationId']);
    assert.equal(logs.at(-1).result, 'page_refused');
  });
});

test('a revocation after the last row is delivered and before the answer: the page is made again on the new epoch', async () => {
  tokens.late = directory.createSession('u-emp-b');
  directory.update('u-emp-b', { roles: ['agent'] });
  directory.refreshSession(tokens.late);
  try {
    // The metrics port is told of each row's result after its final check: the second row's is the
    // moment between the last row and the page's own check.
    let results = 0;
    const metrics = { increment: (name) => { if (name === 'enforcement_result' && ++results === 2) directory.update('u-emp-b', { roles: [] }); } };
    await withHost((s) => s, async (get2) => {
      logs.length = 0;
      const r = await get2('/v1/tickets?limit=2', 'late');
      assert.equal(results, 2); // the first page's two rows; the rebuilt plan has no grant
      assert.equal(r.status, 200);
      assert.equal(r.text, '{"items":[]}');
      assert.equal(logs.at(-1).result, 'empty');
    }, { metrics });
    // Revoked after every page's last row: refused after the one rebuild.
    directory.update('u-emp-b', { roles: ['agent'] });
    let n = 0;
    const flapping = { increment: (name) => { if (name === 'enforcement_result' && ++n % 2 === 0) directory.bumpTenantPolicyEpoch('org-a'); } };
    await withHost((s) => s, async (get2) => {
      logs.length = 0;
      const r = await get2('/v1/tickets?limit=2', 'late');
      assert.equal(r.status, 503);
      assert.equal(n, 4);
      assert.deepEqual({ result: logs.at(-1).result, reason: logs.at(-1).reason }, { result: 'page_refused', reason: 'stale' });
    }, { metrics: flapping });
  } finally {
    directory.update('u-emp-b', { roles: ['employee'] });
  }
});

test('a row already in the page that changes while a later row is read is not sent on its old decision (03 §4, INV-11)', async () => {
  // The first row becomes restricted (a new version) while the second is read: the page is made again.
  const rw = new Database(join(dir, 'tickets.sqlite'));
  // A ticket's version only moves forward (db.mjs, I1-04): restoring is one more change.
  const restore = () => rw.prepare("UPDATE tickets SET restricted = 0, version = version + 1 WHERE tenant_id = 'org-a' AND id = 't-01'").run();
  try {
    let changed = false;
    await withHost((s) => ({
      ...s,
      find: (tenant, id) => {
        if (!changed && id === 't-02') {
          changed = true;
          rw.prepare("UPDATE tickets SET restricted = 1, version = version + 1 WHERE tenant_id = 'org-a' AND id = 't-01'").run();
        }
        return s.find(tenant, id);
      },
    }), async (get2) => {
      logs.length = 0;
      const r = await get2('/v1/tickets?limit=2', 'u-agent');
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.items.map((i) => i.id), ['t-02', 't-04']);
      assert.equal(logs.at(-1).result, 'deliver');
      assert.equal(logs.at(-1).retried, true);
    });
    restore();
    // A row that changes on every page: refused after the one rebuild.
    await withHost((s) => ({
      ...s,
      find: (tenant, id) => {
        if (id === 't-02') rw.prepare("UPDATE tickets SET version = version + 1 WHERE tenant_id = 'org-a' AND id = 't-01'").run();
        return s.find(tenant, id);
      },
    }), async (get2) => {
      logs.length = 0;
      const r = await get2('/v1/tickets?limit=2', 'u-agent');
      assert.equal(r.status, 503);
      assert.deepEqual({ result: logs.at(-1).result, reason: logs.at(-1).reason }, { result: 'page_refused', reason: 'stale' });
    });
  } finally {
    restore();
    rw.close();
  }
  assert.deepEqual((await get('/v1/tickets?limit=2', 'u-agent')).body.items.map((i) => i.id), ['t-01', 't-02']);
});

test('a string attribute with an embedded NUL byte is an error row on both paths, whatever the SQLite reader does with it', async () => {
  // Single GET: refused for everyone (authorize rejects the attribute). List: never listed.
  for (const who of ['u-emp-a', 'u-agent', 'u-auditor']) assert.equal((await get('/v1/tickets/t-12', who)).status, 404, who);
  for (const who of ['u-emp-a', 'u-agent']) assert.ok(!(await get('/v1/tickets?limit=100', who)).body.items.some((i) => i.id === 't-12'), who);
  // The lookup tells the snapshot about the NUL from the stored bytes, so a reader that cuts the
  // string at the NUL (the value is then 'u-emp-a') does not make the row valid.
  const stored = store.find('org-a', 't-12');
  assert.equal(stored.nul_owner_id, 1n);
  const { resourceOf } = await import('../src/snapshot.mjs');
  assert.equal(resourceOf({ ...stored, owner_id: 'u-emp-a' }).attributes.ownerId, -1n);
  assert.throws(() => resourceOf({ ...stored, nul_owner_id: undefined }), /TICKET_SELECT/);
});

test('a listed row that is not delivered refuses the whole page (503), logged by position only', async () => {
  // The row disappears between the list and its read (or the plan and authorize disagree).
  await withHost((s) => ({ ...s, find: (tenant, id) => (id === 't-04' ? undefined : s.find(tenant, id)) }), async (get2) => {
    logs.length = 0;
    const r = await get2('/v1/tickets?limit=5', 'u-agent');
    assert.equal(r.status, 503);
    assert.deepEqual(Object.keys(r.body), ['code', 'correlationId']);
    const e = logs.at(-1);
    assert.equal(e.result, 'page_refused');
    assert.equal(e.row, 2);
    assert.equal(e.rows, 5);
    assert.equal(e.evidence.reasonCode, 'NOT_FOUND');
    assert.doesNotMatch(JSON.stringify(logs), /t-0|NOTE-SECRET|u-agent|org-a/);
  });
  // A store that lists a row authorize refuses (a broken adapter): refused, never a partial page.
  await withHost((s) => ({ ...s, listIds: () => ({ status: 'ok', ids: ['t-01', 't-03'] }) }), async (get2) => {
    logs.length = 0;
    const r = await get2('/v1/tickets', 'u-agent');
    assert.equal(r.status, 503);
    assert.equal(logs.at(-1).evidence.reasonCode, 'MANDATORY_DENY');
  });
  // An adapter that cannot express the plan: 404, the same as any refusal of the route.
  await withHost((s) => ({ ...s, listIds: () => ({ status: 'unsupported', reason: 'grant_condition' }) }), async (get2) => {
    logs.length = 0;
    const r = await get2('/v1/tickets', 'u-agent');
    assert.equal(r.status, 404);
    assert.equal(logs.at(-1).result, 'unsupported');
  });
});

test('the page is at most maxPageBytes (1 MiB by default): a larger one is refused, not cut', async () => {
  const full = await get('/v1/tickets?limit=100', 'u-agent');
  const size = Buffer.byteLength(full.text);
  await withHost((s) => s, async (get2) => {
    assert.equal((await get2('/v1/tickets?limit=100', 'u-agent')).status, 200);
  }, { maxPageBytes: size });
  await withHost((s) => s, async (get2) => {
    logs.length = 0;
    assert.equal((await get2('/v1/tickets?limit=100', 'u-agent')).status, 503);
    assert.equal(logs.at(-1).result, 'page_too_large');
  }, { maxPageBytes: size - 1 });
});

test('the deadline passes while the rows are read: 503, no page', async () => {
  const late = [];
  await withHost((s) => ({ ...s, find: (tenant, id) => { const p = new Promise((resolve) => setTimeout(() => resolve(s.find(tenant, id)), 200)); late.push(p); return p; } }), async (get2) => {
    logs.length = 0;
    const r = await get2('/v1/tickets?limit=5', 'u-agent');
    assert.equal(r.status, 503);
    assert.equal(logs.at(-1).result, 'page_refused');
    assert.equal(logs.at(-1).evidence.reasonCode, 'DEADLINE_EXCEEDED');
    const logged = logs.length;
    await Promise.all(late); // the late lookups end; nothing of them is answered or logged
    assert.equal(logs.length, logged);
  }, { deadlineMs: 100 }); // G1-02d: the host's deadline is also the Gateway's (100 ms at least)
});
