// I1-03 (acceptance I04, and the cursor part of I10): keyset paging with server-side cursors and the
// allow-listed status filter, over real loopback HTTP and a real SQLite file (ADR-039; 03 §5).
//   - Following nextCursor gives exactly the single GET bodies of the visible (and filtered) tickets
//     in ID order, each page at most `limit`, the last one without a cursor.
//   - A cursor is refused (400 invalid_cursor, one body for every reason) for another principal or
//     tenant, other filters, a changed epoch or policy, after it expires, or when unknown.
//   - Another principal's role change does not invalidate a cursor (I10).
//   - The filter is accepted only on a field every candidate grant discloses.
// Synthetic principals and tickets only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Database } from 'node:sqlite';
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
  { id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'] },
  { id: 'u-admin', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['admin'] },
  { id: 'u-auditor', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['auditor'] },
  { id: 'u-mixed', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee', 'auditor'] },
  { id: 'svc-l1', kind: 'service', tenantId: 'org-a', active: true, membershipActive: true, roles: ['l1-responder'] },
  { id: 'u-other', kind: 'human', tenantId: 'org-b', active: true, membershipActive: true, roles: ['agent'] },
];
const STATUSES = ['open', 'resolved', 'closed'];
const ROWS = [];
for (let n = 1; n <= 30; n++) {
  const id = `t-${String(n).padStart(2, '0')}`;
  ROWS.push({
    tenant_id: 'org-a', id, version: 1,
    owner_id: n % 3 === 0 ? 'u-emp-a' : n % 7 === 0 ? null : 'u-emp-b',
    restricted: n % 5 === 0 ? 1 : 0,
    status: STATUSES[n % 3],
    priority: n % 4 === 0 ? 2 : 1,
    title: `title ${id}`, internal_note: `NOTE-SECRET ${id}`,
  });
}
ROWS.push({ tenant_id: 'org-b', id: 't-00', version: 1, owner_id: 'u-other', restricted: 0, status: 'open', priority: 1, title: 'other', internal_note: 'NOTE-SECRET other' });
const IDS = ROWS.filter((r) => r.tenant_id === 'org-a').map((r) => r.id).sort();

let dir, store, directory, host, base, logs, policy, protections, clock;
const tokens = {};

const hostWith = (o = {}) => createHost({ identity: testIdentity(),
  policies: new Map([[policy.tenantId, policy.compiled]]), protections, store, directory, log: (e) => logs.push(e), now: () => clock, ...o,
});

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ak-reference-host-cursor-'));
  createDatabase(join(dir, 'tickets.sqlite'), { tickets: ROWS, tenants: { 'org-a': 1, 'org-b': 1 }, principals: principalRecords(PRINCIPALS) });
  store = openTicketStore(join(dir, 'tickets.sqlite'));
  directory = openDirectory(join(dir, 'tickets.sqlite'));
  policy = activatePolicy(join(fixtures, 'policy.example.json'), join(fixtures, 'catalog.example.json'));
  protections = new Map([[policy.tenantId, activateProtection(policy.compiled, join(config, 'ticket-read.profile.json'))]]);
  logs = [];
  clock = 1_000_000;
  host = hostWith();
  base = await host.listen();
  for (const p of PRINCIPALS) tokens[p.id] = directory.createSession(p.id);
});

after(async () => {
  await host.close();
  store.close();
  directory.close();
  rmSync(dir, { recursive: true, force: true });
});

const fetchAs = async (url, path, who) => {
  const res = await fetch(`${url}${path}`, { headers: { authorization: `Bearer ${await bearerOf('GET', path, tokens[who] ?? who)}` } });
  const text = await res.text();
  return { status: res.status, text, body: text === '' ? undefined : JSON.parse(text) };
};
const get = (path, who) => fetchAs(base, path, who);
const listPath = ({ limit, status, cursor } = {}) => {
  const q = [limit === undefined ? undefined : `limit=${limit}`, status === undefined ? undefined : `status=${encodeURIComponent(status)}`, cursor === undefined ? undefined : `cursor=${cursor}`].filter(Boolean);
  return q.length === 0 ? '/v1/tickets' : `/v1/tickets?${q.join('&')}`;
};
/** The page bodies' items, without the page frame. */
const itemsText = (text) => text.replace(/^\{"items":\[/, '').replace(/\](,"nextCursor":"[A-Za-z0-9_-]{43}")?\}$/, '');

/** The visible tickets by single GET, in ID order: [{ id, text, status }]. */
async function visible(who) {
  const out = [];
  for (const id of IDS) {
    const r = await get(`/v1/tickets/${id}`, who);
    if (r.status === 200) out.push({ id, text: r.text, status: r.body.status });
  }
  return out;
}

/** Follows nextCursor from the first page; returns the pages. */
async function allPages(who, { limit, status }, url = base) {
  const pages = [];
  let cursor;
  do {
    const r = await fetchAs(url, listPath({ limit, status, cursor }), who);
    assert.equal(r.status, 200, `${who} ${limit} ${status} page ${pages.length}: ${r.text}`);
    pages.push(r);
    cursor = r.body.nextCursor;
    assert.ok(pages.length <= 40);
  } while (cursor !== undefined);
  return pages;
}

test('I04: following nextCursor gives exactly the visible (and filtered) tickets in ID order, page by page', async () => {
  let paged = 0;
  for (const who of ['u-emp-a', 'u-agent', 'u-auditor', 'u-mixed', 'svc-l1']) {
    const seen = await visible(who);
    for (const limit of [1, 2, 3, 7, undefined]) {
      for (const status of [undefined, 'open', 'resolved', 'closed', 'Open']) {
        if (who === 'svc-l1' && status !== undefined) continue; // not disclosed: 400 (below)
        const want = seen.filter((v) => status === undefined || v.status === status);
        const pages = await allPages(who, { limit, status });
        const size = limit ?? 20;
        // Every page is full except the last; only the last has no cursor; no empty trailing page.
        pages.forEach((p, i) => {
          const last = i === pages.length - 1;
          assert.equal(p.body.items.length, last ? want.length - size * (pages.length - 1) : size);
          assert.equal('nextCursor' in p.body, !last);
          assert.deepEqual(Object.keys(p.body), last ? ['items'] : ['items', 'nextCursor']);
        });
        assert.ok(want.length === 0 ? pages[0].body.items.length === 0 : pages.at(-1).body.items.length > 0);
        // The concatenated items are the single GET bodies, byte for byte.
        assert.equal(pages.map((p) => itemsText(p.text)).filter((t) => t !== '').join(','), want.map((v) => v.text).join(','), `${who} ${limit} ${status}`);
        if (pages.length > 1) paged++;
      }
    }
  }
  assert.ok(paged > 30, `${paged}`);
});

test('I04: a cursor is refused for another principal or tenant, other filters, or an unknown handle; one body for every reason', async () => {
  const first = await get(listPath({ limit: 2, status: 'open' }), 'u-agent');
  const cursor = first.body.nextCursor;
  assert.ok(cursor);
  const refusals = [
    ['u-admin', listPath({ limit: 2, status: 'open', cursor }), 'actor'], // same grants, another principal
    ['u-other', listPath({ limit: 2, status: 'open', cursor }), 'actor'], // another tenant
    ['u-agent', listPath({ limit: 2, cursor }), 'filter'], // the filter left out
    ['u-agent', listPath({ limit: 2, status: 'closed', cursor }), 'filter'],
    ['u-agent', listPath({ limit: 2, status: 'open', cursor: `${cursor.slice(0, 42)}${cursor[42] === 'A' ? 'B' : 'A'}` }), 'unknown'],
  ];
  for (const [who, path, reason] of refusals) {
    logs.length = 0;
    const r = await get(path, who);
    assert.equal(r.status, 400, `${who} ${path}`);
    assert.deepEqual(Object.keys(r.body), ['code', 'correlationId']);
    assert.equal(r.body.code, 'invalid_cursor');
    assert.deepEqual({ result: logs.at(-1).result, reason: logs.at(-1).reason }, { result: 'cursor_refused', reason });
  }
  // The handle and the IDs never reach the log.
  assert.doesNotMatch(JSON.stringify(logs), new RegExp(`${cursor.slice(0, 20)}|t-0|t-1|u-agent|org-a`));
  // A refused use by someone else does not spend the owner's cursor; the page size may change.
  const own = await get(listPath({ limit: 3, status: 'open', cursor }), 'u-agent');
  assert.equal(own.status, 200);
  const openRows = (await visible('u-agent')).filter((v) => v.status === 'open');
  assert.deepEqual(own.body.items.map((i) => i.id), openRows.slice(2, 5).map((v) => v.id));
  // A cursor is not a single GET route or a filter: malformed handles are a bad request.
  for (const q of ['cursor=', 'cursor=abc', `cursor=${cursor}&cursor=${cursor}`, `cursor=${cursor}=`]) assert.equal((await get(`/v1/tickets?${q}`, 'u-agent')).status, 400, q);
});

test('I04/I10: a cursor is refused once the principal\'s epoch or the tenant policy epoch moves; another principal\'s change leaves it valid', async () => {
  tokens.paged = directory.createSession('u-mixed');
  const c1 = (await get(listPath({ limit: 1 }), 'paged')).body.nextCursor;
  // I10: another principal's role change does not move this principal's epoch.
  directory.update('u-auditor', { roles: ['auditor', 'employee'] });
  try {
    const r = await get(listPath({ limit: 1, cursor: c1 }), 'paged');
    assert.equal(r.status, 200);
    // The principal's own role change: refused, and the record is gone.
    directory.update('u-mixed', { roles: ['auditor'] });
    logs.length = 0;
    const stale = await get(listPath({ limit: 1, cursor: c1 }), 'paged');
    assert.equal(stale.status, 400);
    assert.equal(stale.body.code, 'invalid_cursor');
    assert.equal(logs.at(-1).reason, 'stale');
    directory.update('u-mixed', { roles: ['employee', 'auditor'] }); // the same roles again: a new epoch, the cursor still gone
    logs.length = 0;
    assert.equal((await get(listPath({ limit: 1, cursor: c1 }), 'paged')).status, 400);
    assert.equal(logs.at(-1).reason, 'unknown');
    // A tenant policy epoch bump: every cursor of the tenant is refused.
    const c2 = (await get(listPath({ limit: 1 }), 'u-agent')).body.nextCursor;
    directory.bumpTenantPolicyEpoch('org-a');
    logs.length = 0;
    assert.equal((await get(listPath({ limit: 1, cursor: c2 }), 'u-agent')).status, 400);
    assert.equal(logs.at(-1).reason, 'stale');
    // Starting again without the cursor works on the new epoch.
    assert.equal((await get(listPath({ limit: 1 }), 'u-agent')).status, 200);
  } finally {
    directory.update('u-auditor', { roles: ['auditor'] });
  }
});

test('I04: a cursor is refused once the tenant\'s active policy is another revision, even with the same epoch', async () => {
  const policies = new Map([[policy.tenantId, policy.compiled]]);
  const prots = new Map(protections);
  const h = hostWith({ policies, protections: prots });
  const url = await h.listen();
  try {
    const c = (await fetchAs(url, listPath({ limit: 1 }), 'u-agent')).body.nextCursor;
    // The same rules published as revision 2 (no epoch bump: the cursor's policy ref decides).
    const doc = JSON.parse(readFileSync(join(fixtures, 'policy.example.json'), 'utf8'));
    writeFileSync(join(dir, 'policy.r2.json'), JSON.stringify({ ...doc, revision: doc.revision + 1 }));
    const r2 = activatePolicy(join(dir, 'policy.r2.json'), join(fixtures, 'catalog.example.json'));
    assert.notEqual(r2.compiled.policyRef.revision, policy.compiled.policyRef.revision);
    policies.set(policy.tenantId, r2.compiled);
    prots.set(policy.tenantId, activateProtection(r2.compiled, join(config, 'ticket-read.profile.json')));
    logs.length = 0;
    const r = await fetchAs(url, listPath({ limit: 1, cursor: c }), 'u-agent');
    assert.equal(r.status, 400);
    assert.equal(logs.at(-1).reason, 'stale');
    assert.equal((await fetchAs(url, listPath({ limit: 1 }), 'u-agent')).status, 200);
  } finally {
    await h.close();
  }
});

test('I04: when the epoch moves while a continued page is read, the rebuilt page is not passed off as the cursor\'s continuation', async () => {
  let armed = false;
  let bumped = false;
  const metrics = { increment: (name) => { if (armed && name === 'enforcement_result' && !bumped) { bumped = true; directory.bumpTenantPolicyEpoch('org-a'); } } };
  const h = hostWith({ metrics });
  const url = await h.listen();
  try {
    const c = (await fetchAs(url, listPath({ limit: 2 }), 'u-agent')).body.nextCursor;
    armed = true; // the first row of the continued page moves the tenant epoch
    logs.length = 0;
    const r = await fetchAs(url, listPath({ limit: 2, cursor: c }), 'u-agent');
    assert.ok(bumped);
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'invalid_cursor');
    assert.equal(logs.at(-1).reason, 'stale');
  } finally {
    await h.close();
  }
});

test('I04: a cursor expires after 5 minutes (04 §5); the store keeps at most maxCursors', async () => {
  const c = (await get(listPath({ limit: 1 }), 'u-agent')).body.nextCursor;
  clock += 5 * 60 * 1000 - 1;
  assert.equal((await get(listPath({ limit: 1, cursor: c }), 'u-agent')).status, 200);
  const c2 = (await get(listPath({ limit: 1 }), 'u-agent')).body.nextCursor;
  clock += 5 * 60 * 1000;
  logs.length = 0;
  assert.equal((await get(listPath({ limit: 1, cursor: c2 }), 'u-agent')).status, 400);
  assert.equal(logs.at(-1).reason, 'expired');
  // At most two records: the oldest goes first.
  const small = hostWith({ maxCursors: 2 });
  const url = await small.listen();
  try {
    const issued = [];
    for (let i = 0; i < 3; i++) issued.push((await fetchAs(url, listPath({ limit: 1 }), 'u-agent')).body.nextCursor);
    assert.equal((await fetchAs(url, listPath({ limit: 1, cursor: issued[0] }), 'u-agent')).status, 400);
    assert.equal((await fetchAs(url, listPath({ limit: 1, cursor: issued[2] }), 'u-agent')).status, 200);
  } finally {
    await small.close();
  }
});

test('keyset position: rows that change between pages neither repeat nor shift the next page', async () => {
  const rw = new Database(join(dir, 'tickets.sqlite'));
  try {
    const p1 = await get(listPath({ limit: 3 }), 'u-agent');
    const ids1 = p1.body.items.map((i) => i.id);
    // Hide a row of page 1 and add a row before the position: the next page starts after page 1's last row.
    rw.prepare("UPDATE tickets SET restricted = 1, version = version + 1 WHERE tenant_id = 'org-a' AND id = ?").run(ids1[0]);
    rw.prepare("INSERT INTO tickets VALUES ('org-a', 't-00a', 1, 'u-emp-b', 0, 'open', 1, 'new', 'NOTE-SECRET new')").run();
    const p2 = await get(listPath({ limit: 3, cursor: p1.body.nextCursor }), 'u-agent');
    assert.equal(p2.status, 200);
    const all = (await visible('u-agent')).map((v) => v.id);
    assert.deepEqual(p2.body.items.map((i) => i.id), all.filter((id) => id > ids1.at(-1)).slice(0, 3));
    assert.ok(p2.body.items.every((i) => !ids1.includes(i.id)));
  } finally {
    // Tickets are never deleted and versions only move forward (db.mjs, I1-04): the added row is
    // hidden from every principal (restricted: a mandatory deny) and the hidden one shown again.
    rw.prepare("UPDATE tickets SET restricted = 1, version = version + 1 WHERE tenant_id = 'org-a' AND id = 't-00a'").run();
    rw.prepare("UPDATE tickets SET restricted = 0, version = version + 1 WHERE tenant_id = 'org-a' AND id = 't-01'").run();
    rw.close();
  }
});

test('the status filter: only on a field every candidate grant discloses; strict values', async () => {
  // svc-l1's grant does not disclose status: a filter would reveal it through which rows come back.
  logs.length = 0;
  const r = await get(listPath({ status: 'open' }), 'svc-l1');
  assert.equal(r.status, 400);
  assert.deepEqual(r.body.code, 'bad_request');
  assert.equal(logs.at(-1).reason, 'filter_not_disclosed');
  assert.equal((await get(listPath({ status: 'closed' }), 'svc-l1')).status, 400); // the same for any value
  assert.equal((await get(listPath({}), 'svc-l1')).status, 200);
  // Rows outside the plan take no place: the auditor's closed-and-priority-1 tickets only.
  const auditorClosed = (await visible('u-auditor')).filter((v) => v.status === 'closed').map((v) => v.id);
  assert.deepEqual((await get(listPath({ status: 'closed', limit: 100 }), 'u-auditor')).body.items.map((i) => i.id), auditorClosed);
  assert.equal((await get(listPath({ status: 'open', limit: 100 }), 'u-auditor')).text, '{"items":[]}');
  // Values: exact bytes, percent-decoded, non-empty, no NUL, once. (The 2,048-byte cap on a value is
  // a second limit: the URL cap, 2,048 characters, is reached first.)
  for (const q of ['status=', 'status=%ZZ', 'status=%00', 'status=open&status=open', 'status', 'priority=1', 'status=open&x=1']) {
    assert.equal((await get(`/v1/tickets?${q}`, 'u-agent')).status, 400, q);
  }
  assert.equal((await get(`/v1/tickets?status=${'x'.repeat(2049)}`, 'u-agent')).status, 414);
  assert.equal((await get(`/v1/tickets?status=${'x'.repeat(1900)}`, 'u-agent')).text, '{"items":[]}');
  assert.equal((await get('/v1/tickets?status=op%65n&limit=1', 'u-agent')).body.items[0].status, 'open');
  // The order of the parameters does not matter.
  assert.deepEqual((await get('/v1/tickets?limit=2&status=open', 'u-agent')).body.items, (await get('/v1/tickets?status=open&limit=2', 'u-agent')).body.items);
});

test('the status filter is refused when the read profile removes or blocks status, even though the grants disclose it (PR #21 review)', async () => {
  for (const effect of ['remove', 'block']) {
    const path = join(dir, `ticket-read.${effect}.json`);
    writeFileSync(path, JSON.stringify({ profileId: `ticket-read-${effect}`, revision: 1, resourceType: 'Ticket', action: 'read', rules: [{ field: 'status', effect }] }));
    const h = hostWith({ protections: new Map([[policy.tenantId, activateProtection(policy.compiled, path)]]) });
    const url = await h.listen();
    try {
      logs.length = 0;
      const r = await fetchAs(url, listPath({ status: 'open' }), 'u-agent');
      assert.equal(r.status, 400, effect);
      assert.equal(r.body.code, 'bad_request');
      assert.equal(logs.at(-1).reason, 'filter_not_shown');
      assert.equal((await fetchAs(url, listPath({ status: 'closed' }), 'u-agent')).status, 400);
      // Without the filter the list works (remove: no status in the items; block: every row is refused).
      const plain = await fetchAs(url, listPath({ limit: 2 }), 'u-agent');
      if (effect === 'remove') {
        assert.equal(plain.status, 200);
        assert.ok(plain.body.items.length > 0 && plain.body.items.every((i) => !('status' in i)));
      } else {
        assert.equal(plain.status, 503);
      }
    } finally {
      await h.close();
    }
  }
});

test('a row that leaves the filter after the listing and before its load is not returned against the filter (PR #21 review)', async () => {
  const openIds = (await visible('u-agent')).filter((v) => v.status === 'open').map((v) => v.id);
  const [first, second, third] = openIds;
  const rw = new Database(join(dir, 'tickets.sqlite'));
  const original = rw.prepare("SELECT status FROM tickets WHERE tenant_id = 'org-a' AND id = ?").get(second);
  try {
    let changed = false;
    const h = hostWith({
      store: {
        ...store,
        find: (tenant, id) => {
          // While the first row is read, the second listed row is closed (a new version).
          if (!changed && id === first) {
            changed = true;
            rw.prepare("UPDATE tickets SET status = 'closed', version = version + 1 WHERE tenant_id = 'org-a' AND id = ?").run(second);
          }
          return store.find(tenant, id);
        },
      },
    });
    const url = await h.listen();
    try {
      logs.length = 0;
      const r = await fetchAs(url, listPath({ status: 'open', limit: 2 }), 'u-agent');
      assert.ok(changed);
      assert.equal(r.status, 200);
      assert.ok(r.body.items.every((i) => i.status === 'open'));
      assert.deepEqual(r.body.items.map((i) => i.id), [first, third]);
      assert.equal(logs.at(-1).retried, true);
    } finally {
      await h.close();
    }
  } finally {
    rw.prepare("UPDATE tickets SET status = ?, version = version + 1 WHERE tenant_id = 'org-a' AND id = ?").run(original.status, second);
    rw.close();
  }
});
