// I3-01d: the list page on a real PostgreSQL: the shared cursor store, the page's statements (the N+1
// of I1-02 #4 against a batched read) and the COLLATE "C" indexes (ADR-037, ADR-039, ADR-047; INV-11,
// INV-12, INV-14). Not part of `pnpm test`: run with `pnpm run test:postgres`.
//
//   - per_row and batched pages are the same, and walking the cursor gives exactly the rows
//     authorize allows, in byte order, for each principal and with the status filter;
//   - a page's statements: batched is a constant number, per_row 3 more per row;
//   - a page row changed after the rows were read (a later version): the page is not delivered with
//     its old contents (both modes);
//   - a cursor issued through one pool continues through another (a second process of the host);
//   - the cursor's refusals (the SQLite host's): unknown, expired (deleted), another principal,
//     tenant or filter (kept), a changed epoch (deleted), another plan (deleted); the table keeps
//     only the handle's digest; the per-principal bound and the sweep;
//   - a revocation committed after the page's rows were read: the page is not delivered on the old
//     decision (both modes); a policy activated then, or before the page with the old policy passed:
//     the page is refused (policy_changed), never decided again with the old policy;
//   - the page's query uses the COLLATE "C" indexes (no sort) once the clause's length guards have
//     statistics; the primary key under the database collation, or the indexes alone, do not;
//   - I3-04b: checkListResource on the live database; the product's listPage on a table the host named
//     with its own column names gives the same pages as on the tickets.
//   - I3-04d (DOC-11): with @accesskit-js/enforcement's listPresenterOf, every item is the sealed bytes
//     enforceRead gives for that row (read profile and output DLP), a filter on a field the profile
//     removes is filter_not_shown, a revocation committed while the presenter scans refuses the old
//     decision, and the rows of a page share one DLP budget.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { authorize, compilePolicy, planAccess } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { compileProtectionProfile } from '@accesskit-js/protector-json';
import { compileDlpProfile, createScanner } from '@accesskit-js/dlp';
import { enforceRead, listPresenterOf } from '@accesskit-js/enforcement';
import { attributesOf, pageOf, withAuthzContext } from '@accesskit-js/plan-kysely';
import { catalog, catalogRef, policy } from '../../../test/support/fixtures.mjs';
import { CURSOR_SCHEMA, SCHEMA, TICKET_MAPPING, TICKET_PRINCIPALS, TICKET_RESOURCE, cursorGrantsTo, grantsTo, snapshotOf } from './pg-host.mjs';
import { checkListResource, listPage as productListPage } from '@accesskit-js/plan-kysely/list';
import { checkCursorTable, cursorTableStatements, findCursor, forgetCursor, issueCursor, sweepExpired } from '@accesskit-js/plan-kysely/cursor';
import { LIST_INDEXES, LIST_SCHEMA, LIST_STATISTICS, PLAIN_PRESENTER, listPage } from './pg-list.mjs';
import { connect, createDatabase, createRole } from './pg-support.mjs';

const DATABASE = 'i301d_list';
const APP = 'ak_list_app';
const T = { timeout: 60000 };
const compiled = (() => {
  const r = compilePolicy(policy, { id: policy.id, revision: policy.revision, digest: 'sha256:test-policy', semanticsVersion: 'strict/1' }, catalog, catalogRef, createCaslProvider());
  assert.equal(r.status, 'ok');
  return r.compiled;
})();

let owner;
let appPassword;
const opened = [];
const app = (o = {}) => {
  const db = connect({ database: DATABASE, user: APP, password: appPassword, max: 1, ...o });
  opened.push(db);
  return db;
};
const PRINCIPALS = [
  ['agent-1', 'human', 'org-a', 'agent'],
  ['agent-2', 'human', 'org-a', 'agent'],
  ['emp-3', 'human', 'org-a', 'employee'],
  ['auditor-1', 'human', 'org-a', 'auditor'],
  ['svc-l1', 'service', 'org-a', 'l1-responder'],
  ['agent-b', 'human', 'org-b', 'agent'],
  ['churn-1', 'human', 'org-a', 'agent'],
];
const pad = (n) => String(n).padStart(3, '0');

before(async () => {
  owner = await createDatabase(DATABASE);
  appPassword = await createRole(owner, APP, 'nosuperuser nobypassrls');
  for (const s of [...SCHEMA, ...CURSOR_SCHEMA, ...LIST_SCHEMA, ...grantsTo(APP), ...cursorGrantsTo(APP)]) await sql.raw(s).execute(owner);
  await sql`insert into tenants (tenant_id) values ('org-a'), ('org-b')`.execute(owner);
  for (const [id, kind, tenant, role] of PRINCIPALS) {
    await sql`insert into principals (id, kind, active) values (${id}, ${kind}, true)`.execute(owner);
    await sql`insert into memberships (principal_id, tenant_id, active) values (${id}, ${tenant}, true)`.execute(owner);
    await sql`insert into role_assignments (principal_id, tenant_id, role) values (${id}, ${tenant}, ${role})`.execute(owner);
  }
  const rows = [];
  for (let i = 0; i < 450; i++) {
    rows.push(['org-a', `t-${pad(i)}`, `emp-${i % 7}`, i % 20 === 0, ['open', 'resolved', 'closed'][i % 3], `ticket ${i}`, 1 + (i % 4)]);
  }
  // Byte order: 'T-…' sorts before 't-…'; an ID outside visible ASCII is refused by the clause and by authorize.
  rows.push(['org-a', 'T-900', 'emp-3', false, 'open', 'upper', 1], ['org-a', 'é-1', 'emp-3', false, 'open', 'non-ascii', 1]);
  for (let i = 0; i < 50; i++) rows.push(['org-b', `t-${pad(i)}`, 'emp-3', false, 'open', `other ${i}`, 1]);
  for (const r of rows) {
    await sql`insert into tickets (tenant_id, id, owner_id, restricted, status, title, priority) values (${r[0]}, ${r[1]}, ${r[2]}, ${r[3]}, ${r[4]}, ${r[5]}, ${r[6]})`.execute(owner);
  }
});
after(async () => {
  for (const db of opened) await db.destroy();
  await owner?.destroy();
});

/** The rows authorize allows the principal, in byte order of the ID: what the walk must return. */
async function expected(principalId, tenantId, status) {
  const principal = await snapshotOf(owner, principalId, tenantId);
  const rows = (await sql`select * from tickets where tenant_id = ${tenantId}`.execute(owner)).rows;
  return rows
    .filter((row) => authorize(compiled, {
      principal,
      resource: { type: 'Ticket', id: row.id, tenantId: row.tenant_id, version: String(row.version), attributes: attributesOf(row, TICKET_MAPPING) },
      action: 'read', expectedAccessEpoch: principal.accessEpoch,
    }).outcome === 'allow')
    .filter((row) => status === undefined || row.status === status)
    .map((row) => row.id)
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}
/** Walks every page; the IDs in order and the pages. */
async function walk(db, o) {
  const ids = [];
  const pages = [];
  let cursor;
  for (let n = 0; n < 100; n++) {
    const page = await list(db, { compiled, ...o, cursor });
    assert.equal(page.status, 'ok', JSON.stringify(page));
    pages.push(page);
    ids.push(...page.items.map((i) => i.id));
    if (page.nextCursor === undefined) return { ids, pages };
    cursor = page.nextCursor;
  }
  throw new Error('no end');
}
/** The tenant's policy epoch now: the host loads the active policy with it (the policy document does not change here). */
const policyEpochOf = async (tenantId) => Number((await sql`select policy_epoch from tenants where tenant_id = ${tenantId}`.execute(owner)).rows[0].policy_epoch);
/** listPage with the tenant's current policy epoch (read outside the page's connection: it adds no statement to the page). */
const list = async (db, o) => listPage(db, { policyEpoch: await policyEpochOf(o.tenantId), ...o });
const digest = (handle) => createHash('sha256').update(handle).digest();
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

test('per_row and batched: the same pages, exactly the allowed rows in byte order, for each principal and with the filter', T, async () => {
  const db = app();
  const cases = [
    { tenantId: 'org-a', principalId: 'agent-1' },
    { tenantId: 'org-a', principalId: 'agent-1', filters: [{ name: 'status', value: 'open' }] },
    { tenantId: 'org-a', principalId: 'emp-3' },
    { tenantId: 'org-a', principalId: 'auditor-1' },
    { tenantId: 'org-a', principalId: 'svc-l1' },
  ];
  for (const c of cases) {
    const want = await expected(c.principalId, c.tenantId, c.filters?.[0]?.value);
    assert.ok(want.length > 0, `${c.principalId}: some rows`);
    const batched = await walk(db, { ...c, limit: 37, mode: 'batched' });
    const perRow = await walk(db, { ...c, limit: 37, mode: 'per_row' });
    assert.deepEqual(batched.ids, want, `${c.principalId} batched`);
    assert.deepEqual(perRow.ids, want, `${c.principalId} per_row`);
    assert.deepEqual(batched.pages.map((p) => p.items), perRow.pages.map((p) => p.items), `${c.principalId}: the same items`);
  }
  // The policy is org-a's: an org-b principal gets no row of either tenant.
  assert.deepEqual(await expected('agent-b', 'org-b'), []);
  for (const mode of ['batched', 'per_row']) {
    const b = await list(db, { compiled, tenantId: 'org-b', principalId: 'agent-b', mode });
    assert.ok(b.status === 'empty' || (b.status === 'ok' && b.items.length === 0), JSON.stringify(b));
  }
  // The items carry the fields the row's decision discloses: L1 sees id and title only.
  const l1 = await list(db, { compiled, tenantId: 'org-a', principalId: 'svc-l1', limit: 1 });
  assert.deepEqual(Object.keys(l1.items[0]).sort(), ['id', 'title']);
});

test('a page\'s statements: batched is a constant number; per_row is 3 more per row (the N+1)', T, async () => {
  const counts = {};
  for (const mode of ['batched', 'per_row']) {
    const count = { n: 0 };
    const db = app({ count });
    await sql`select 1`.execute(db); // the pool's connection, before counting
    for (const rows of [10, 100]) {
      count.n = 0;
      const first = await list(db, { compiled, tenantId: 'org-a', principalId: 'agent-1', limit: rows, mode });
      assert.equal(first.items.length, rows);
      const firstCount = count.n;
      count.n = 0;
      const second = await list(db, { compiled, tenantId: 'org-a', principalId: 'agent-1', limit: rows, mode, cursor: first.nextCursor });
      assert.equal(second.items.length, rows);
      counts[`${mode}.${rows}`] = { first: firstCount, next: count.n };
    }
  }
  // BEGIN, set_config, snapshot, rows, the page's confirmation (batched: one statement), snapshot, the
  // cursor's 3 statements, COMMIT; a next page also looks its cursor up.
  assert.deepEqual(counts['batched.10'], { first: 10, next: 11 });
  assert.deepEqual(counts['batched.100'], { first: 10, next: 11 });
  assert.deepEqual(counts['per_row.10'], { first: 9 + 30, next: 10 + 30 });
  assert.deepEqual(counts['per_row.100'], { first: 9 + 300, next: 10 + 300 });
});

test('the shared store: a cursor issued through one pool continues through another; the table keeps only the handle\'s digest', T, async () => {
  const a = app();
  const b = app();
  const first = await list(a, { compiled, tenantId: 'org-a', principalId: 'agent-1', limit: 50 });
  const second = await list(b, { compiled, tenantId: 'org-a', principalId: 'agent-1', limit: 50, cursor: first.nextCursor });
  assert.equal(second.status, 'ok');
  const want = await expected('agent-1', 'org-a');
  assert.deepEqual([...first.items, ...second.items].map((i) => i.id), want.slice(0, 100));
  const stored = (await sql`select * from list_cursors where handle_digest = ${digest(first.nextCursor)}`.execute(owner)).rows;
  assert.equal(stored.length, 1);
  assert.ok(!JSON.stringify(Object.values(stored[0]).map(String)).includes(first.nextCursor), 'no column holds the handle');
  assert.equal(stored[0].position, first.items.at(-1).id);
});

test('cursor refusals: unknown; another principal, tenant or filter (kept); expired (deleted); a changed epoch (deleted); another plan (deleted)', T, async () => {
  const db = app();
  const page = (o) => list(db, { compiled, tenantId: 'org-a', principalId: 'agent-1', limit: 10, ...o });
  const issued = async (o = {}) => (await page(o)).nextCursor;
  const exists = async (h) => (await sql`select count(*)::int as n from list_cursors where handle_digest = ${digest(h)}`.execute(owner)).rows[0].n === 1;

  assert.deepEqual(await page({ cursor: 'A'.repeat(43) }), { status: 'invalid_cursor', reason: 'unknown' });
  const c = await issued();
  assert.deepEqual(await page({ cursor: c, principalId: 'agent-2' }), { status: 'invalid_cursor', reason: 'actor' });
  assert.deepEqual(await page({ cursor: c, filters: [{ name: 'status', value: 'open' }] }), { status: 'invalid_cursor', reason: 'filter' });
  // Another tenant's session: the tenant policy hides the record (unknown); it is kept.
  assert.deepEqual(await list(db, { compiled, tenantId: 'org-b', principalId: 'agent-b', limit: 10, cursor: c }), { status: 'invalid_cursor', reason: 'unknown' });
  assert.equal(await exists(c), true);
  assert.equal((await page({ cursor: c })).status, 'ok', 'the owner continues');

  const wrongSort = await issued();
  await sql`update list_cursors set sort = 'title' where handle_digest = ${digest(wrongSort)}`.execute(owner);
  assert.deepEqual(await page({ cursor: wrongSort, principalId: 'agent-2' }), { status: 'invalid_cursor', reason: 'actor' });
  assert.equal(await exists(wrongSort), true);
  assert.deepEqual(await page({ cursor: wrongSort }), { status: 'invalid_cursor', reason: 'plan' });
  assert.equal(await exists(wrongSort), false);

  const short = await issued({ cursorOptions: { ttlMs: 300 } });
  await sleep(500);
  assert.deepEqual(await page({ cursor: short }), { status: 'invalid_cursor', reason: 'expired' });
  assert.equal(await exists(short), false);

  // The principal's epoch moves (a role assigned and removed): the cursor is stale and deleted.
  const churn = (o) => list(db, { compiled, tenantId: 'org-a', principalId: 'churn-1', limit: 10, ...o });
  const s = (await churn()).nextCursor;
  await sql`insert into role_assignments (principal_id, tenant_id, role) values ('churn-1', 'org-a', 'employee')`.execute(owner);
  await sql`delete from role_assignments where principal_id = 'churn-1' and role = 'employee'`.execute(owner);
  assert.deepEqual(await churn({ cursor: s }), { status: 'invalid_cursor', reason: 'stale' });
  assert.equal(await exists(s), false);
  // The tenant's policy epoch moves: stale for every principal's cursor.
  const t = await issued();
  await sql`update tenants set policy_epoch = policy_epoch + 1 where tenant_id = 'org-a'`.execute(owner);
  assert.deepEqual(await page({ cursor: t }), { status: 'invalid_cursor', reason: 'stale' });
  // The principal no longer has a plan (its only role removed): another plan, deleted.
  const p = (await churn()).nextCursor;
  await sql`delete from role_assignments where principal_id = 'churn-1'`.execute(owner);
  assert.deepEqual(await churn({ cursor: p }), { status: 'invalid_cursor', reason: 'plan' });
  assert.equal(await exists(p), false);
  await sql`insert into role_assignments (principal_id, tenant_id, role) values ('churn-1', 'org-a', 'agent')`.execute(owner);
});

test('the store\'s size: each issue trims the principal\'s oldest records beyond the bound and the tenant\'s expired ones; the sweep ends every tenant\'s', T, async () => {
  const db = app();
  const record = (principalId, tenantId = 'org-a') => ({
    tenantId, principalId, subjectType: 'Ticket', action: 'read', policyDigest: 'sha256:test-policy', policyRevision: 1,
    accessEpoch: 't1.p1', filterKey: '[]', sort: 'id', position: 't-000',
  });
  const issue = (r, o) => withAuthzContext(db, { 'accesskit.tenant_id': r.tenantId }, (t) => issueCursor(t, r, o));
  const find = (h, tenantId = 'org-a') => withAuthzContext(db, { 'accesskit.tenant_id': tenantId }, (t) => findCursor(t, h));
  await sql`delete from list_cursors`.execute(owner);
  const handles = [];
  for (let i = 0; i < 5; i++) handles.push(await issue(record('bound-1'), { maxPerPrincipal: 3 }));
  await issue(record('bound-2'), { maxPerPrincipal: 3 });
  const n = async (principalId) => (await sql`select count(*)::int as n from list_cursors where principal_id = ${principalId}`.execute(owner)).rows[0].n;
  assert.equal(await n('bound-1'), 3);
  assert.equal(await find(handles[0]), undefined, 'the oldest went first');
  assert.equal((await find(handles[4]))?.principalId, 'bound-1');
  assert.equal(await n('bound-2'), 1, 'another principal\'s records are not counted');

  // The tenant's expired records go on the next issue in that tenant; another tenant's stay until the sweep.
  await issue(record('exp-a'), { ttlMs: 1 });
  await issue(record('exp-b', 'org-b'), { ttlMs: 1 });
  await sleep(50);
  await issue(record('fresh-a'));
  assert.equal(await n('exp-a'), 0);
  assert.equal(await n('exp-b'), 1);
  assert.equal(await sweepExpired(owner), 1);
  assert.equal(await n('exp-b'), 0);
});

test('checkCursorTable (I3-04a): the serving role on the generated table passes; a role that skips RLS, a table without it or with another column type, and a missing table do not', T, async () => {
  const db = app();
  assert.deepEqual(await checkCursorTable(db), { status: 'ok' });
  const asOwner = await checkCursorTable(owner);
  assert.equal(asOwner.status, 'mismatch');
  assert.ok(asOwner.problems.includes('role_superuser') || asOwner.problems.includes('owner_bypasses:list_cursors'), JSON.stringify(asOwner));
  await sql.raw(`create table bad_cursors (handle_digest bytea primary key, tenant_id text not null, principal_id text not null, subject_type text not null,
    action text not null, policy_digest text not null, policy_revision integer not null, access_epoch text not null, filter_key text not null,
    sort text not null, issued_at timestamptz not null, expires_at timestamp not null)`).execute(owner);
  await sql.raw(`grant select on bad_cursors to ${APP}`).execute(owner);
  const bad = await checkCursorTable(db, { table: 'bad_cursors' });
  assert.deepEqual(bad, { status: 'mismatch', problems: ['column_type:policy_revision', 'column_missing:position', 'column_type:expires_at', 'rls_disabled:bad_cursors', 'no_policy:bad_cursors'] });
  const missing = await checkCursorTable(db, { table: 'no_such_cursors' });
  assert.equal(missing.problems.filter((x) => x.startsWith('column_missing:')).length, 13);
  assert.ok(missing.problems.includes('table_missing:no_such_cursors'));
});

test('a table of the host\'s own name and setting (I3-04a): the same store, under its own tenant policy', T, async () => {
  for (const s of cursorTableStatements({ table: 'page_cursors', tenantsTable: 'tenants' })) await sql.raw(s).execute(owner);
  await sql.raw(`grant select, insert, delete on page_cursors to ${APP}`).execute(owner);
  const db = app();
  assert.deepEqual(await checkCursorTable(db, { table: 'page_cursors' }), { status: 'ok' });
  const o = { table: 'page_cursors' };
  const record = { tenantId: 'org-a', principalId: 'agent-1', subjectType: 'Ticket', action: 'read', policyDigest: 'sha256:test-policy', policyRevision: 1,
    accessEpoch: 't1.p1', filterKey: '[]', sort: 'id', position: 't-010' };
  const inTenant = (tenantId, fn) => withAuthzContext(db, { 'accesskit.tenant_id': tenantId }, fn);
  const h = await inTenant('org-a', (t) => issueCursor(t, record, o));
  assert.equal((await sql`select count(*)::int as n from page_cursors where handle_digest = ${digest(h)}`.execute(owner)).rows[0].n, 1);
  assert.equal((await sql`select count(*)::int as n from list_cursors where handle_digest = ${digest(h)}`.execute(owner)).rows[0].n, 0, 'not in the default table');
  assert.deepEqual(await inTenant('org-a', (t) => findCursor(t, h, o)), { ...record, expired: false });
  assert.equal(await inTenant('org-b', (t) => findCursor(t, h, o)), undefined, 'another tenant does not see it');
  assert.equal(await inTenant('org-b', (t) => forgetCursor(t, h, o)), false, 'nor delete it');
  assert.equal(await inTenant('org-a', (t) => forgetCursor(t, h, o)), true);
  // The tenant policy refuses a record of another tenant than the session's.
  await assert.rejects(inTenant('org-b', (t) => issueCursor(t, record, o)), /row-level security/);
});

test('a revocation committed after the page\'s rows were read: the page is not delivered on the old decision (both modes)', T, async () => {
  for (const mode of ['batched', 'per_row']) {
    await sql`insert into role_assignments (principal_id, tenant_id, role) values ('churn-1', 'org-a', 'agent') on conflict do nothing`.execute(owner);
    let fired = false;
    // After the statement that returns the page's rows (the first result of more than one row), the
    // owner removes the principal's role and commits, before the page reads the epoch again.
    const db = app().withPlugin({
      transformQuery: (a) => a.node,
      transformResult: async ({ result }) => {
        if (!fired && result.rows.length > 1 && result.rows.every((r) => 'id' in r)) {
          fired = true;
          await sql`delete from role_assignments where principal_id = 'churn-1'`.execute(owner);
        }
        return result;
      },
    });
    const page = await list(db, { compiled, tenantId: 'org-a', principalId: 'churn-1', limit: 10, mode });
    assert.equal(fired, true);
    // Tried again on the new snapshot: no role, no plan, an empty list; never the rows decided before.
    assert.equal(page.status, 'empty', mode);
  }
  await sql`insert into role_assignments (principal_id, tenant_id, role) values ('churn-1', 'org-a', 'agent') on conflict do nothing`.execute(owner);
});

test('a policy activated during the page, or before it: the page is refused (policy_changed), never decided again with the old policy (both modes)', T, async () => {
  for (const mode of ['batched', 'per_row']) {
    const loadedAt = await policyEpochOf('org-a');
    let fired = false;
    // After the page's rows, the owner activates a policy (the tenant policy epoch moves) and commits.
    const db = app().withPlugin({
      transformQuery: (a) => a.node,
      transformResult: async ({ result }) => {
        if (!fired && result.rows.length > 1 && result.rows.every((r) => 'id' in r)) {
          fired = true;
          await sql`update tenants set policy_epoch = policy_epoch + 1 where tenant_id = 'org-a'`.execute(owner);
        }
        return result;
      },
    });
    const page = await listPage(db, { compiled, policyEpoch: loadedAt, tenantId: 'org-a', principalId: 'agent-1', limit: 10, mode });
    assert.equal(fired, true);
    assert.deepEqual(page, { status: 'unavailable', reason: 'policy_changed' }, mode);
    // The same old policy on the next request: refused before any row is read.
    assert.deepEqual(await listPage(app(), { compiled, policyEpoch: loadedAt, tenantId: 'org-a', principalId: 'agent-1', limit: 10, mode }), { status: 'unavailable', reason: 'policy_changed' });
    // The policy loaded again at the new epoch: the page is served.
    assert.equal((await list(app(), { compiled, tenantId: 'org-a', principalId: 'agent-1', limit: 10, mode })).status, 'ok');
  }
});

test('a page row changed after the rows were read (closed: a later version, no epoch moves): its old contents are not delivered (both modes)', T, async () => {
  for (const mode of ['batched', 'per_row']) {
    let changedId;
    // After the statement that returns the page's rows, the owner closes the first ticket (L1 sees
    // only open ones) and commits.
    const db = app().withPlugin({
      transformQuery: (a) => a.node,
      transformResult: async ({ result }) => {
        if (changedId === undefined && result.rows.length > 1 && result.rows.every((r) => 'id' in r)) {
          changedId = result.rows[0].id;
          await sql`update tickets set status = 'closed', version = version + 1 where tenant_id = 'org-a' and id = ${changedId}`.execute(owner);
        }
        return result;
      },
    });
    const page = await list(db, { compiled, tenantId: 'org-a', principalId: 'svc-l1', limit: 10, mode });
    assert.ok(changedId !== undefined);
    // batched: the confirmation sees the new version, and the second try leaves the closed ticket out.
    // per_row: the row's own load sees it closed and refuses the page.
    if (mode === 'batched') {
      assert.equal(page.status, 'ok', JSON.stringify(page));
      assert.equal(page.retried, true);
      assert.equal(page.items.some((i) => i.id === changedId), false);
      assert.equal(page.items.length, 10);
    } else {
      assert.deepEqual(page, { status: 'unavailable', reason: 'row_refused' });
    }
  }
});

test('the page\'s query uses the COLLATE "C" indexes, without a sort, once the length guards have statistics; neither the primary key under the database collation nor the indexes alone avoid the sort', T, async () => {
  const name = 'i301d_index';
  const o = await createDatabase(name);
  try {
    for (const s of SCHEMA) await sql.raw(s).execute(o);
    await sql`insert into tenants (tenant_id) values ('org-a'), ('org-b')`.execute(o);
    await sql`insert into principals (id, kind, active) values ('emp-3', 'human', true), ('agent-1', 'human', true)`.execute(o);
    await sql`insert into tickets (tenant_id, id, owner_id, restricted, status, title, priority)
      select case when i % 10 = 0 then 'org-b' else 'org-a' end, 't-' || lpad(i::text, 6, '0'), 'emp-' || (i % 100), i % 20 = 0,
        (array['open', 'resolved', 'closed'])[1 + i % 3], 'ticket ' || i, 1 + i % 4
      from generate_series(0, 29999) as i`.execute(o);
    const snap = (id, role) => Object.freeze({ id, kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: [role], accessEpoch: 't1.p1' });
    const nodes = async (principal) => {
      const plan = planAccess(compiled, principal, 'Ticket', 'read', 't1.p1');
      const page = pageOf(o.selectFrom('tickets').selectAll(), plan, TICKET_MAPPING, { limit: 101 });
      const [{ 'QUERY PLAN': [explained] }] = await page.query.explain('json');
      const out = [];
      const visit = (n) => { out.push({ type: n['Node Type'], index: n['Index Name'] }); for (const c of n.Plans ?? []) visit(c); };
      visit(explained.Plan);
      return out;
    };
    await sql`analyze tickets`.execute(o);
    const before = await nodes(snap('agent-1', 'agent'));
    assert.ok(before.some((n) => n.type === 'Sort' || n.type === 'Incremental Sort'), JSON.stringify(before));
    // The indexes alone: the length guards are estimated at 0.5% each, and the planner still sorts.
    for (const s of LIST_INDEXES) await sql.raw(s).execute(o);
    await sql`analyze tickets`.execute(o);
    const indexOnly = await nodes(snap('agent-1', 'agent'));
    assert.ok(indexOnly.some((n) => /Sort/.test(n.type)), JSON.stringify(indexOnly));
    // With the statistics on the guards: the index, no sort.
    for (const s of LIST_STATISTICS) await sql.raw(s).execute(o);
    await sql`analyze tickets`.execute(o);
    const agent = await nodes(snap('agent-1', 'agent'));
    assert.ok(agent.some((n) => n.index === 'tickets_list'), JSON.stringify(agent));
    assert.ok(!agent.some((n) => /Sort/.test(n.type)), JSON.stringify(agent));
    const employee = await nodes(snap('emp-3', 'employee'));
    assert.ok(employee.some((n) => n.index === 'tickets_owner_list'), JSON.stringify(employee));
    assert.ok(!employee.some((n) => /Sort/.test(n.type)), JSON.stringify(employee));
  } finally {
    await o.destroy();
  }
});

// I3-04b: a host's own table, named and with column names of its own, read as the same subject type.
const CASES = Object.freeze({
  table: 'support_cases',
  subjectType: 'Ticket',
  mapping: Object.freeze({
    tenantColumn: 'org_id', idColumn: 'case_id',
    attributes: Object.freeze({
      ownerId: { column: 'assignee', type: 'string', columnType: 'text' },
      restricted: { column: 'confidential', type: 'boolean', columnType: 'boolean' },
      status: { column: 'state', type: 'string', columnType: 'text' },
      priority: { column: 'prio', type: 'integer', columnType: 'bigint' },
    }),
  }),
  versionColumn: 'rev',
  fieldColumns: Object.freeze({ id: 'case_id', title: 'subject', status: 'state' }),
  filters: Object.freeze({ status: Object.freeze({ field: 'status', attribute: 'status' }) }),
});

test('I3-04b checkListResource: ok on the application role; the owner, a missing column, a missing table and a malformed descriptor are listed', T, async () => {
  assert.deepEqual(await checkListResource(app(), TICKET_RESOURCE), { status: 'ok' });
  const asOwner = await checkListResource(owner, TICKET_RESOURCE);
  assert.equal(asOwner.status, 'mismatch');
  assert.ok(asOwner.problems.includes('role_superuser'), JSON.stringify(asOwner));
  assert.deepEqual(await checkListResource(app(), { ...TICKET_RESOURCE, versionColumn: 'revision', fieldColumns: { ...TICKET_RESOURCE.fieldColumns, body: 'body' } }),
    { status: 'mismatch', problems: ['column_missing:revision', 'column_missing:body'] });
  const missing = await checkListResource(app(), { ...TICKET_RESOURCE, table: 'no_such_table' });
  assert.equal(missing.status, 'mismatch');
  assert.ok(missing.problems.includes('column_missing:tenant_id') && missing.problems.includes('table_missing:no_such_table'), JSON.stringify(missing));
  assert.deepEqual(await checkListResource(app(), { ...TICKET_RESOURCE, table: 'Tickets' }), { status: 'mismatch', problems: ['table_name'] });
  // A version read as a new object each time (a timestamp: a Date) would never compare equal: refused (PR #58 review).
  await sql.raw(`create table versioned_by_time (tenant_id text not null, id text not null, updated_at timestamptz not null, owner_id text, restricted boolean,
    status text, title text, priority bigint, primary key (tenant_id, id))`).execute(owner);
  await sql.raw(`grant select on versioned_by_time to ${APP}`).execute(owner);
  const byTime = await checkListResource(app(), { ...TICKET_RESOURCE, table: 'versioned_by_time', versionColumn: 'updated_at' });
  assert.equal(byTime.status, 'mismatch');
  assert.ok(byTime.problems.includes('column_type:updated_at') && !byTime.problems.some((p) => p.startsWith('column_missing:')), JSON.stringify(byTime));
  assert.deepEqual(await checkListResource(app(), { ...TICKET_RESOURCE, filters: { status: { field: 'status', attribute: 'nope' } } }), { status: 'mismatch', problems: ['filter'] });
  // RV-05 (DOC-17 R-07): a version column that allows NULL is listed (a row without a version could not be confirmed).
  await sql.raw(`create table versioned_nullable (tenant_id text not null, id text not null, version bigint, owner_id text, restricted boolean,
    status text, title text, priority bigint, primary key (tenant_id, id))`).execute(owner);
  await sql.raw(`alter table versioned_nullable enable row level security`).execute(owner);
  await sql.raw(`alter table versioned_nullable force row level security`).execute(owner);
  await sql.raw(`grant select on versioned_nullable to ${APP}`).execute(owner);
  const nullable = await checkListResource(app(), { ...TICKET_RESOURCE, table: 'versioned_nullable' });
  assert.equal(nullable.status, 'mismatch');
  assert.ok(nullable.problems.includes('column_nullable:version') && !nullable.problems.some((p) => p.startsWith('column_type:') || p.startsWith('column_missing:')), JSON.stringify(nullable));
});

test('I3-04b listPage on a table the host named: the same pages as on the tickets (items, order, cursors), and its own RLS', T, async () => {
  for (const s of [
    `create table support_cases (org_id text not null, case_id text not null, rev bigint not null, assignee text, confidential boolean,
      state text, subject text, prio bigint, primary key (org_id, case_id))`,
    `alter table support_cases enable row level security`,
    `create policy support_cases_tenant on support_cases using (org_id = current_setting('accesskit.tenant_id', true))`,
    `grant select on support_cases to ${APP}`,
    `insert into support_cases select tenant_id, id, version, owner_id, restricted, status, title, priority from tickets`,
  ]) await sql.raw(s).execute(owner);
  const db = app();
  assert.deepEqual(await checkListResource(db, CASES), { status: 'ok' });
  for (const o of [{ principalId: 'agent-1' }, { principalId: 'agent-1', filters: [{ name: 'status', value: 'open' }] }, { principalId: 'emp-3' }]) {
    const walkOf = async (resource) => {
      const pages = [];
      let cursor;
      for (let n = 0; n < 100; n++) {
        const page = await productListPage(db, resource, TICKET_PRINCIPALS, { compiled, policyEpoch: await policyEpochOf('org-a'), tenantId: 'org-a', limit: 37, presenter: PLAIN_PRESENTER, ...o, ...(cursor === undefined ? {} : { cursor }) });
        assert.equal(page.status, 'ok', JSON.stringify(page));
        pages.push(page.items);
        if (page.nextCursor === undefined) return pages;
        cursor = page.nextCursor;
      }
      throw new Error('no end');
    };
    const cases = await walkOf(CASES);
    assert.deepEqual(cases, await walkOf(TICKET_RESOURCE), JSON.stringify(o));
    assert.deepEqual(cases.flat().map((i) => i.id), await expected(o.principalId, 'org-a', o.filters?.[0].value), JSON.stringify(o));
  }
  // The table's own policy: a session in org-b reads only org-b's cases.
  const seen = await db.transaction().execute((trx) => withAuthzContext(trx, { 'accesskit.tenant_id': 'org-b' },
    async (t) => (await sql`select org_id, count(*)::int as n from support_cases group by org_id`.execute(t)).rows));
  assert.deepEqual(seen, [{ org_id: 'org-b', n: 50 }]);
});

// --- I3-04d: the protected presenter (DOC-11) -----------------------------------------------------
const protectionOf = (rules) => {
  const r = compileProtectionProfile(compiled, { profileId: 'ticket-read', revision: 1, resourceType: 'Ticket', action: 'read', rules });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.protection;
};
/** An output scanner whose one required detector redacts `needle` (and calls `onScan` first, if given). */
const redacting = (needle, onScan = async () => {}) => {
  const r = compileDlpProfile({ profileId: 'ticket-output', revision: 1, direction: 'output', detectors: [{ id: 'd', version: '1', required: true }], classifications: { 'contact.phone': 'redact' }, mask: '[REDACTED]' });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return createScanner(r.profile, [{
    id: 'd', version: '1', port: {
      detect: async (text) => {
        await onScan(text);
        const findings = [];
        for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) findings.push({ detectorId: 'd', detectorVersion: '1', classification: 'contact.phone', start: at, end: at + needle.length });
        return { status: 'ok', findings };
      },
    },
  }]);
};
const bytesOf = (response) => Buffer.from(response.copyBytes()).toString();
/** A principal of its own (the tenant, the principal, its membership and role), for a test that changes it. */
async function addPrincipal(id, tenantId, role) {
  await sql`insert into tenants (tenant_id) values (${tenantId}) on conflict do nothing`.execute(owner);
  await sql`insert into principals (id, kind, active) values (${id}, 'human', true) on conflict do nothing`.execute(owner);
  await sql`insert into memberships (principal_id, tenant_id, active) values (${id}, ${tenantId}, true) on conflict do nothing`.execute(owner);
  await sql`insert into role_assignments (principal_id, tenant_id, role) values (${id}, ${tenantId}, ${role}) on conflict do nothing`.execute(owner);
}

test('I3-04d listPresenterOf: every item is the sealed bytes enforceRead gives for that row; a filter on a removed field is filter_not_shown', T, async () => {
  const db = app();
  const protection = protectionOf([{ field: 'status', effect: 'remove' }]);
  const signal = new AbortController().signal;
  // The scan finds nothing: a redaction of a writable field (title, status) is refused (REDACT_WRITABLE).
  const presenter = listPresenterOf({ protection, dlp: redacting('NOT-THERE'), signal });
  assert.ok(!presenter.shownFields.includes('status'));
  const page = await productListPage(db, TICKET_RESOURCE, TICKET_PRINCIPALS, { compiled, policyEpoch: await policyEpochOf('org-a'), tenantId: 'org-a', principalId: 'agent-1', limit: 20, presenter });
  assert.equal(page.status, 'ok', JSON.stringify(page));
  assert.equal(page.items.length, 20);
  const principal = await snapshotOf(owner, 'agent-1', 'org-a');
  for (const item of page.items) {
    const body = JSON.parse(bytesOf(item));
    assert.ok(!('status' in body), 'removed by the profile');
    assert.deepEqual([...item.evidence.detectorVersions], ['d@1'], 'scanned by the output DLP');
    // The single read of the same row with the same profile and DLP gives the same bytes.
    const row = (await sql`select * from tickets where tenant_id = 'org-a' and id = ${body.id}`.execute(owner)).rows[0];
    const read = await enforceRead({
      compiled, protection, resourceId: row.id, principal, expectedAccessEpoch: principal.accessEpoch, dlp: redacting('NOT-THERE'), signal,
      load: async () => ({ resource: { type: 'Ticket', id: row.id, tenantId: row.tenant_id, version: String(row.version), attributes: attributesOf(row, TICKET_MAPPING) }, values: { id: row.id, title: row.title, status: row.status } }),
    });
    assert.equal(read.status, 'deliver');
    assert.equal(bytesOf(item), bytesOf(read.response), row.id);
  }
  // A redaction of a writable field refuses the page at that row (no value in the refusal).
  const redacted = await productListPage(db, TICKET_RESOURCE, TICKET_PRINCIPALS, { compiled, policyEpoch: await policyEpochOf('org-a'), tenantId: 'org-a', principalId: 'agent-1', limit: 20, presenter: listPresenterOf({ protection, dlp: redacting('ticket'), signal }) });
  assert.deepEqual(redacted, { status: 'unavailable', reason: 'item_refused', row: 1, reasonCode: 'REDACT_WRITABLE' });
  const filtered = await productListPage(db, TICKET_RESOURCE, TICKET_PRINCIPALS, { compiled, policyEpoch: await policyEpochOf('org-a'), tenantId: 'org-a', principalId: 'agent-1', filters: [{ name: 'status', value: 'open' }], presenter: listPresenterOf({ protection }) });
  assert.deepEqual(filtered, { status: 'unsupported', reason: 'filter_not_shown' });
});

test('I3-04d a revocation committed while the presenter scans (output DLP): the page is not delivered on the old decision', T, async () => {
  await addPrincipal('dlp-1', 'org-a', 'agent');
  let fired = false;
  // The first scan of the page: the owner removes the principal's role and commits, while the
  // page's transaction is open and before its confirmation.
  const dlp = redacting('NOT-THERE', async () => {
    if (fired) return;
    fired = true;
    await sql`delete from role_assignments where principal_id = 'dlp-1'`.execute(owner);
  });
  const presenter = listPresenterOf({ protection: protectionOf([]), dlp, signal: new AbortController().signal });
  const page = await productListPage(app(), TICKET_RESOURCE, TICKET_PRINCIPALS, { compiled, policyEpoch: await policyEpochOf('org-a'), tenantId: 'org-a', principalId: 'dlp-1', limit: 10, presenter });
  assert.equal(fired, true);
  // Tried again on the new snapshot: no role, no plan; never the items scanned on the old decision.
  assert.equal(page.status, 'empty', JSON.stringify(page));
});

test('I3-04d the rows of a page share one DLP budget (04 §5: 64 KiB of text per request): the row past it refuses the page', T, async () => {
  // An employee sees only the tickets it owns: three of its own, each with a 30 KiB title.
  await addPrincipal('emp-c', 'org-a', 'employee');
  const long = 'x'.repeat(30 * 1024);
  for (const id of ['c-1', 'c-2', 'c-3']) {
    await sql`insert into tickets (tenant_id, id, owner_id, restricted, status, title, priority) values ('org-a', ${id}, 'emp-c', false, 'open', ${long}, 1)`.execute(owner);
  }
  const request = async (presenter, limit = 10) => productListPage(app(), TICKET_RESOURCE, TICKET_PRINCIPALS, { compiled, policyEpoch: await policyEpochOf('org-a'), tenantId: 'org-a', principalId: 'emp-c', limit, presenter });
  const presenterOf = () => listPresenterOf({ protection: protectionOf([]), dlp: redacting('NOT-THERE'), signal: new AbortController().signal });
  assert.deepEqual(await request(presenterOf()), { status: 'unavailable', reason: 'item_refused', row: 2, reasonCode: 'TEXT_TOO_LARGE' });
  // Two rows fit (about 60 KiB with the IDs and statuses): a page of two, and the third on the next page with a new budget.
  const two = await request(presenterOf(), 2);
  assert.equal(two.status, 'ok', JSON.stringify(two).slice(0, 200));
  assert.equal(two.items.length, 2);
  assert.ok(two.nextCursor !== undefined);
  const rest = await productListPage(app(), TICKET_RESOURCE, TICKET_PRINCIPALS, { compiled, policyEpoch: await policyEpochOf('org-a'), tenantId: 'org-a', principalId: 'emp-c', limit: 2, cursor: two.nextCursor, presenter: presenterOf() });
  assert.equal(rest.status, 'ok', JSON.stringify(rest).slice(0, 200));
  assert.equal(rest.items.length, 1);
});

test('REL-14 R-40: a lookahead version change retries once and the cursor resumes at that row', T, async () => {
  const db = app();
  const ids = await expected('agent-1', 'org-a');
  assert.ok(ids.length > 3);
  const shown = [];
  const presenter = {
    ...PLAIN_PRESENTER,
    async present(input) {
      shown.push(input.source.id);
      if (shown.length === 1) {
        // A separate connection commits a version change to just the lookahead.
        const result = await sql`update tickets set version = version + 1 where tenant_id = 'org-a' and id = ${ids[2]}`.execute(owner);
        assert.equal(result.numAffectedRows, 1n);
      }
      return PLAIN_PRESENTER.present(input);
    },
  };
  const request = { compiled, policyEpoch: await policyEpochOf('org-a'), tenantId: 'org-a', principalId: 'agent-1', limit: 2, presenter };
  const first = await productListPage(db, TICKET_RESOURCE, TICKET_PRINCIPALS, request);
  assert.equal(first.status, 'ok');
  assert.equal(first.retried, true);
  assert.deepEqual(shown, [ids[0], ids[1], ids[0], ids[1]]);
  assert.deepEqual(first.items.map(i => i.id), ids.slice(0, 2));
  assert.ok(first.nextCursor);
  const next = await productListPage(db, TICKET_RESOURCE, TICKET_PRINCIPALS, { ...request, cursor: first.nextCursor });
  assert.equal(next.status, 'ok');
  assert.equal(next.retried, false);
  assert.deepEqual(next.items.map(i => i.id), ids.slice(2, 4));
  assert.deepEqual(shown.slice(4), ids.slice(2, 4));
});
