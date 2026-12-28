// I3-04a: the shared cursor store (@accesskit-js/plan-kysely/cursor) without a database (part of
// `pnpm test`). The statements are compiled with Kysely's PostgreSQL compiler over a driver that never
// connects and are captured from Kysely's log; the real-database behavior is list.pg.mjs (pnpm run
// test:postgres).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import {
  checkCursorTable, cursorTableStatements, findCursor, forgetCursor, issueCursor, refusalAfterPlan, refusalBeforePlan, sweepExpired,
} from '@accesskit-js/plan-kysely/cursor';

const dialect = (Driver) => ({
  createAdapter: () => new PostgresAdapter(),
  createDriver: () => new Driver(),
  createIntrospector: (k) => new PostgresIntrospector(k),
  createQueryCompiler: () => new PostgresQueryCompiler(),
});
/** A database that answers every query with no rows, and the statements it was sent. */
function capturing() {
  const queries = [];
  const db = new Kysely({ dialect: dialect(DummyDriver), log: (e) => { if (e.level === 'query') queries.push(e.query); } });
  return { db, queries };
}
// A driver that fails any query: none is made for refused input.
class NoQuery extends DummyDriver { async acquireConnection() { throw new Error('no query expected'); } }
const none = new Kysely({ dialect: dialect(NoQuery) });

const RECORD = Object.freeze({
  tenantId: 'org-a', principalId: 'u-1', subjectType: 'Ticket', action: 'read', policyDigest: 'sha256:abc', policyRevision: 3,
  accessEpoch: 't1.p2', filterKey: '[]', sort: 'id', position: 't-0042',
});
const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest();

test('cursorTableStatements: the table, its indexes and its tenant policy; names are checked and quoted', () => {
  const s = cursorTableStatements();
  assert.equal(s.length, 6);
  assert.match(s[0], /^create table "list_cursors" \(handle_digest bytea primary key check \(octet_length\(handle_digest\) = 32\),\s+tenant_id text not null, /);
  assert.equal(s[1], 'create index "list_cursors_expiry" on "list_cursors" (tenant_id, expires_at)');
  assert.equal(s[2], 'create index "list_cursors_principal" on "list_cursors" (tenant_id, principal_id, issued_at)');
  assert.deepEqual(s.slice(3, 5), ['alter table "list_cursors" enable row level security', 'alter table "list_cursors" force row level security']);
  assert.equal(s[5], `create policy "list_cursors_tenant" on "list_cursors" using (tenant_id = current_setting('accesskit.tenant_id', true)) with check (tenant_id = current_setting('accesskit.tenant_id', true))`);
  assert.ok(Object.isFrozen(s));
  const named = cursorTableStatements({ table: 'page_cursors', tenantSetting: 'app.tenant', tenantsTable: 'orgs' });
  assert.match(named[0], /^create table "page_cursors" \(.*\s+tenant_id text not null references "orgs", /s);
  assert.match(named[5], /^create policy "page_cursors_tenant" on "page_cursors" using \(tenant_id = current_setting\('app\.tenant', true\)\)/);
  // The longest table name leaves room for the suffixes within 63 bytes.
  assert.equal(cursorTableStatements({ table: 'c'.repeat(53) }).length, 6);
  for (const o of [{ table: 'Cursors' }, { table: 'c; drop table x' }, { table: 'c'.repeat(54) }, { table: '' }, { table: 7 },
    { tenantSetting: 'tenant' }, { tenantSetting: "a.b', true) or (true" }, { tenantsTable: 'Orgs' }, { tenantsTable: 'orgs"; --' }]) {
    assert.throws(() => cursorTableStatements(o), TypeError, JSON.stringify(o));
  }
});

test('issueCursor: three statements in the record\'s tenant; the handle is 43 base64url characters and only its SHA-256 is stored', async () => {
  const { db, queries } = capturing();
  const seen = new Set();
  for (let i = 0; i < 20; i++) {
    queries.length = 0;
    const handle = await issueCursor(db, RECORD);
    assert.match(handle, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(Buffer.from(handle, 'base64url').length, 32);
    assert.ok(!seen.has(handle));
    seen.add(handle);
    assert.equal(queries.length, 3);
    const [expired, beyond, insert] = queries;
    assert.match(expired.sql, /^delete from "list_cursors" where handle_digest in \(select handle_digest from "list_cursors"\s+where tenant_id = \$1 and expires_at <= clock_timestamp\(\) limit \$2\)$/);
    assert.deepEqual(expired.parameters, ['org-a', 100]);
    assert.match(beyond.sql, /where tenant_id = \$1 and principal_id = \$2\s+order by issued_at desc, handle_digest offset \$3\)$/);
    assert.deepEqual(beyond.parameters, ['org-a', 'u-1', 99]);
    assert.match(insert.sql, /^insert into "list_cursors" \(handle_digest, tenant_id, /);
    assert.equal(insert.sql.match(/clock_timestamp\(\)/g)?.length, 1);
    assert.match(insert.sql, /issued_at, expires_at\)/);
    const [digest, ...rest] = insert.parameters;
    // Web Crypto's digest is the SHA-256 of the handle's UTF-8 bytes; the handle itself is never a parameter.
    assert.ok(digest instanceof Uint8Array && digest.length === 32);
    assert.deepEqual(Buffer.from(digest), sha256(handle));
    assert.deepEqual(rest, ['org-a', 'u-1', 'Ticket', 'read', 'sha256:abc', 3, 't1.p2', '[]', 'id', 't-0042', 300000]);
    assert.ok(!insert.parameters.includes(handle));
  }
  queries.length = 0;
  await issueCursor(db, RECORD, { table: 'page_cursors', ttlMs: 1000, maxPerPrincipal: 1, sweepBatch: 5 });
  assert.ok(queries.every((q) => q.sql.includes('"page_cursors"') && !q.sql.includes('list_cursors')));
  assert.deepEqual(queries[0].parameters, ['org-a', 5]);
  assert.deepEqual(queries[1].parameters, ['org-a', 'u-1', 0]);
  assert.equal(queries[2].parameters.at(-1), 1000);
});

test('issueCursor refuses a malformed record or option before any query', async () => {
  for (const o of [{ ttlMs: 0 }, { ttlMs: 2 ** 31 }, { ttlMs: 1.5 }, { maxPerPrincipal: 0 }, { sweepBatch: -1 }, { table: 'Cursors' }, { table: 'c'.repeat(54) }]) {
    await assert.rejects(issueCursor(none, RECORD, o), TypeError, JSON.stringify(o));
  }
  for (const [field, value] of [['tenantId', ''], ['principalId', 7], ['accessEpoch', 'x\u0000'], ['position', '\ud800'], ['filterKey', undefined],
    ['policyRevision', -1], ['policyRevision', 0], ['policyRevision', '3'], ['policyRevision', 1.5]]) {
    await assert.rejects(issueCursor(none, { ...RECORD, [field]: value }), TypeError, `${field}: ${String(value)}`);
  }
  await assert.rejects(issueCursor(none, null), TypeError);
  // RV-05 (DOC-17 R-12 item 5): a policy's revision is 1 or more (policy.schema.json); 0 is refused with the bound named.
  await assert.rejects(issueCursor(none, { ...RECORD, policyRevision: 0 }), { name: 'TypeError', message: /policyRevision is a positive integer/ });
});

test('findCursor, forgetCursor and sweepExpired: one statement by the digest; a string that is not a handle queries nothing', async () => {
  for (const h of [undefined, 7, '', 'a'.repeat(42), 'a'.repeat(44), `${'a'.repeat(42)}=`, `${'a'.repeat(42)}+`]) {
    assert.equal(await findCursor(none, h), undefined);
    assert.equal(await forgetCursor(none, h), false);
  }
  const handle = 'A'.repeat(43);
  const { db, queries } = capturing();
  assert.equal(await findCursor(db, handle), undefined);
  assert.equal(await forgetCursor(db, handle), false);
  assert.equal(queries.length, 2);
  assert.match(queries[0].sql, /^select tenant_id, .* from "list_cursors" where handle_digest = \$1$/s);
  assert.match(queries[1].sql, /^delete from "list_cursors" where handle_digest = \$1$/);
  for (const q of queries) assert.deepEqual(Buffer.from(q.parameters[0]), sha256(handle));
  queries.length = 0;
  assert.equal(await sweepExpired(db, { table: 'page_cursors', limit: 10 }), 0);
  assert.match(queries[0].sql, /^delete from "page_cursors" where handle_digest in \(select handle_digest from "page_cursors"\s+where expires_at <= clock_timestamp\(\) limit \$1\)$/);
  assert.deepEqual(queries[0].parameters, [10]);
  for (const o of [{ limit: 0 }, { table: 'X' }]) await assert.rejects(sweepExpired(none, o), TypeError);
  await assert.rejects(findCursor(none, handle, { table: 'X' }), TypeError);
  await assert.rejects(forgetCursor(none, handle, { table: 'X' }), TypeError);
});

test('checkCursorTable refuses a malformed name without querying', async () => {
  for (const o of [{ table: 'Cursors' }, { table: 'c'.repeat(54) }, { schema: 'public; --' }, { table: 7 }]) {
    assert.deepEqual(await checkCursorTable(none, o), { status: 'mismatch', problems: ['table_name'] });
  }
});

test('the refusals: before the plan (unknown, expired, actor, filter) and against it (plan, stale); only codes', () => {
  const found = Object.freeze({ ...RECORD, expired: false });
  const ctx = { tenantId: 'org-a', principalId: 'u-1', filterKey: '[]' };
  assert.deepEqual(refusalBeforePlan(undefined, ctx), { reason: 'unknown', forget: false });
  assert.deepEqual(refusalBeforePlan({ ...found, expired: true, principalId: 'u-2' }, ctx), { reason: 'expired', forget: true });
  assert.deepEqual(refusalBeforePlan(found, { ...ctx, tenantId: 'org-b' }), { reason: 'actor', forget: false });
  assert.deepEqual(refusalBeforePlan(found, { ...ctx, principalId: 'u-2' }), { reason: 'actor', forget: false });
  assert.deepEqual(refusalBeforePlan(found, { ...ctx, filterKey: '[["status","open"]]' }), { reason: 'filter', forget: false });
  assert.equal(refusalBeforePlan(found, ctx), undefined);
  const plan = {
    status: 'ok', tenantId: 'org-a', principalId: 'u-1', subjectType: 'Ticket', action: 'read', accessEpoch: 't1.p2',
    policyRef: { id: 'tickets', revision: 3, digest: 'sha256:abc' },
  };
  assert.equal(refusalAfterPlan(found, plan), undefined);
  assert.deepEqual(refusalAfterPlan({ ...found, sort: 'title' }, plan), { reason: 'plan', forget: true });
  assert.deepEqual(refusalAfterPlan(found, { ...plan, tenantId: 'org-b' }), { reason: 'plan', forget: true });
  for (const p of [{ status: 'deny', reasonCode: 'NO_MATCHING_GRANT' }, { ...plan, principalId: 'u-2' }, { ...plan, subjectType: 'Project' }, { ...plan, action: 'update' }]) {
    assert.deepEqual(refusalAfterPlan(found, p), { reason: 'plan', forget: true });
  }
  for (const p of [{ ...plan, accessEpoch: 't1.p3' }, { ...plan, policyRef: { ...plan.policyRef, digest: 'sha256:def' } }, { ...plan, policyRef: { ...plan.policyRef, revision: 4 } }]) {
    assert.deepEqual(refusalAfterPlan(found, p), { reason: 'stale', forget: true });
  }
});
