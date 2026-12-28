// I3-01a (ADR-037, the I3-01 acceptance for the list; ADR-007's added conditions): the Kysely plan
// adapter against the per-row path, on a real PostgreSQL. Run by `pnpm run test:postgres`
// (run-postgres.mjs), which starts a throwaway container; not part of `pnpm test`.
//
// For random valid policies and principals (test/support/arbitraries.mjs) and random rows, with the
// CASL provider, on two tables of the same Ticket type:
//   tickets      text, boolean and bigint columns (the C.UTF-8 database collation)
//   tickets_ci   tenant, owner and status under a non-deterministic ICU collation (case-insensitive),
//                the ID under the ICU root collation (its order differs from byte order: 'T-1' sorts
//                after 'a…' and 't-…'), the priority an integer (int4) column
// the rows reach the query with NULLs, strings over 2,048 UTF-8 bytes, non-ASCII and case variants,
// invalid IDs (empty, spaces, controls, non-ASCII, 257 characters), other tenants and integers beyond
// the safe range, and:
//   - the rows the clause selects are exactly the rows whose snapshot (attributesOf) authorize allows;
//   - COUNT(*) under the clause is the number of allowed rows;
//   - ORDER BY id LIMIT k is the first k allowed IDs in byte order, for every k (paging prefix);
//   - keyset pages with the status filter cover exactly the allowed rows with that status;
//   - every value is a bound parameter: the SQL text contains no plan value.
// Reproduce with the seed and path fast-check prints, or with AK_SEED / AK_RUNS.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import pg from 'pg';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { authorize, compilePolicy, planAccess } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { attributesOf, checkMapping, pageOf, whereOf } from '@accesskit-js/plan-kysely';
import { catalog, catalogRef, SEED, RUNS } from '../../../test/support/fixtures.mjs';
import { validPolicy, request } from '../../../test/support/arbitraries.mjs';

const params = { seed: SEED, numRuns: Math.max(40, Math.floor(RUNS / 10)) };
const provider = createCaslProvider();
const compile = (p) => {
  const r = compilePolicy(p, { id: p.id, revision: p.revision, digest: 'sha256:test-policy', semanticsVersion: 'strict/1' }, catalog, catalogRef, provider);
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.compiled;
};

const MAPPING = Object.freeze({
  tenantColumn: 'tenant_id',
  idColumn: 'id',
  attributes: {
    ownerId: { column: 'owner_id', type: 'string', columnType: 'text' },
    restricted: { column: 'restricted', type: 'boolean', columnType: 'boolean' },
    status: { column: 'status', type: 'string', columnType: 'text' },
    priority: { column: 'priority', type: 'integer', columnType: 'bigint' },
  },
});
const MAPPING_CI = Object.freeze({ ...MAPPING, attributes: { ...MAPPING.attributes, priority: { column: 'priority', type: 'integer', columnType: 'integer' } } });
const TABLES = [['tickets', MAPPING], ['tickets_ci', MAPPING_CI]];

let pool;
let db;
before(async () => {
  for (const k of ['AK_PG_HOST', 'AK_PG_PORT', 'AK_PG_USER', 'AK_PG_PASSWORD', 'AK_PG_DATABASE']) assert.ok(process.env[k], `${k} (run through pnpm run test:postgres)`);
  pool = new pg.Pool({ host: process.env.AK_PG_HOST, port: Number(process.env.AK_PG_PORT), user: process.env.AK_PG_USER, password: process.env.AK_PG_PASSWORD, database: process.env.AK_PG_DATABASE, max: 1 });
  db = new Kysely({ dialect: new PostgresDialect({ pool }) });
  await sql`create collation if not exists ci (provider = icu, locale = 'und-u-ks-level2', deterministic = false)`.execute(db);
  await sql`create table tickets (tenant_id text, id text, version bigint not null default 1, owner_id text, restricted boolean, status text, priority bigint)`.execute(db);
  await sql`create table tickets_ci (tenant_id text collate ci, id text collate "und-x-icu", version bigint not null default 1, owner_id text collate ci, restricted boolean, status text collate ci, priority integer)`.execute(db);
});
after(async () => {
  await db?.destroy();
});

const ID = fc.oneof(
  { arbitrary: fc.stringMatching(/^t-[0-9]{1,3}$/), weight: 12 },
  { arbitrary: fc.constantFrom('', 't 1', 't-é', 'T-1', 'a'.repeat(256), 'a'.repeat(257), '\u{1F600}', 't\n1', '\t', 't-\u007f', 'ｔ-1', null), weight: 2 },
);
const STRING = fc.constantFrom('user-a', 'user-b', 'svc-l1', 'open', 'resolved', 'closed', '', 'あ', '\u{1F600}', 'Open', 'open ', 'USER-A', 'OPEN', 'x'.repeat(2048), 'x'.repeat(2049), 'あ'.repeat(682), 'あ'.repeat(683));
const MAYBE = (arb) => fc.oneof({ arbitrary: arb, weight: 9 }, { arbitrary: fc.constant(null), weight: 1 });
const BIGINT = fc.oneof(
  { arbitrary: fc.constantFrom('0', '1', '2', '-1', String(2 ** 53 - 1)), weight: 8 },
  { arbitrary: fc.constantFrom(null, String(2n ** 60n), String(-(2n ** 53n)), String(2n ** 53n), String(-(2n ** 53n) + 1n)), weight: 2 },
);
const INT4 = fc.oneof({ arbitrary: fc.constantFrom('0', '1', '2', '-1', '2147483647'), weight: 9 }, { arbitrary: fc.constant(null), weight: 1 });
const rowOf = (priority) => fc.record({
  tenant_id: fc.oneof({ arbitrary: fc.constant('org-a'), weight: 9 }, { arbitrary: fc.constantFrom('org-b', 'ORG-A', 'org-a '), weight: 1 }),
  id: ID,
  owner_id: MAYBE(STRING),
  status: MAYBE(STRING),
  restricted: MAYBE(fc.boolean()),
  priority,
});
const rowsOf = (priority, min) => fc.uniqueArray(rowOf(priority), { minLength: min, maxLength: min + 40, selector: (r) => `${r.tenant_id}\u0000${String(r.id)}` });

async function fill(table, rows) {
  await sql`truncate ${sql.table(table)}`.execute(db);
  if (rows.length > 0) await db.insertInto(table).values(rows).execute();
  return (await db.selectFrom(table).selectAll().execute());
}
const byBinary = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const snapshotOf = (row, mapping) => ({ type: 'Ticket', id: row.id, tenantId: row.tenant_id, version: String(row.version), attributes: attributesOf(row, mapping) });
const ids = (rows) => rows.map((r) => r.id);

for (const [table, mapping] of TABLES) {
  const priority = mapping.attributes.priority.columnType === 'bigint' ? BIGINT : INT4;

  test(`I02 on PostgreSQL (${table}): the clause selects, counts and pages exactly the rows authorize allows (seed ${SEED}, ${params.numRuns} runs)`, async (t) => {
    const counts = { ok: 0, notOk: 0, allowedRows: 0, refusedRows: 0, plansWithRows: 0 };
    await fc.assert(
      fc.asyncProperty(validPolicy, request, rowsOf(priority, 0), async (p, req, rows) => {
        const compiled = compile(p);
        const stored = await fill(table, rows);
        const allows = (row) => authorize(compiled, { principal: req.principal, resource: snapshotOf(row, mapping), action: req.action, expectedAccessEpoch: req.expectedAccessEpoch }).outcome === 'allow';
        const allowed = ids(stored.filter(allows)).sort(byBinary);
        const plan = planAccess(compiled, req.principal, 'Ticket', req.action, req.expectedAccessEpoch);
        const where = whereOf(plan, mapping);
        if (where.status !== 'ok') {
          assert.equal(plan.status === 'ok' ? where.reason : 'plan_not_ok', 'plan_not_ok');
          assert.deepEqual(allowed, []);
          counts.notOk++;
          return;
        }
        counts.ok++;
        const q = db.selectFrom(table).select('id').where(where.where);
        const compiledSql = q.compile();
        for (const g of [...plan.anyGrant, ...plan.noDeny]) {
          for (const c of g) for (const v of c.op === 'eq' ? [c.value] : c.values) if (typeof v === 'string' && v.length > 0) assert.ok(!compiledSql.sql.includes(v), v);
        }
        assert.ok(!compiledSql.sql.includes(plan.tenantId));
        assert.deepEqual(ids(await q.execute()).sort(byBinary), allowed);
        const [{ n }] = await db.selectFrom(table).select(sql`count(*)::int`.as('n')).where(where.where).execute();
        assert.equal(n, allowed.length);
        for (const k of new Set([1, 2, 3, allowed.length, allowed.length + 1])) {
          if (k < 1) continue;
          const page = pageOf(db.selectFrom(table).select('id'), plan, mapping, { limit: Math.min(k, 101) });
          assert.equal(page.status, 'ok');
          assert.deepEqual(ids(await page.query.execute()), allowed.slice(0, k));
        }
        counts.allowedRows += allowed.length;
        counts.refusedRows += stored.length - allowed.length;
        if (allowed.length > 0) counts.plansWithRows++;
      }),
      params,
    );
    assert.ok(counts.plansWithRows >= params.numRuns / 20, JSON.stringify(counts));
    assert.ok(counts.refusedRows > counts.allowedRows / 10, JSON.stringify(counts));
    t.diagnostic(JSON.stringify(counts));
  });

  test(`I04 on PostgreSQL (${table}): keyset pages with the status filter cover exactly the allowed rows with that status (seed ${SEED}, ${params.numRuns} runs)`, async (t) => {
    const counts = { paged: 0, multiPage: 0, notDisclosed: 0, pages: 0 };
    await fc.assert(
      fc.asyncProperty(validPolicy, request, rowsOf(priority, 20), fc.integer({ min: 1, max: 2 }), fc.option(fc.oneof({ arbitrary: fc.constantFrom('open', 'resolved', 'closed'), weight: 4 }, { arbitrary: STRING, weight: 1 }), { nil: undefined, freq: 2 }), async (p, req, rows, size, status) => {
        const compiled = compile(p);
        const plan = planAccess(compiled, req.principal, 'Ticket', req.action, req.expectedAccessEpoch);
        if (plan.status !== 'ok') return;
        const stored = await fill(table, rows);
        const want = ids(stored
          .filter((row) => authorize(compiled, { principal: req.principal, resource: snapshotOf(row, mapping), action: req.action, expectedAccessEpoch: req.expectedAccessEpoch }).outcome === 'allow')
          .filter((row) => status === undefined || attributesOf(row, mapping).status === status))
          .sort(byBinary);
        const filters = status === undefined ? [] : [{ field: 'status', attribute: 'status', value: status }];
        const got = [];
        let position;
        for (;;) {
          const page = pageOf(db.selectFrom(table).select('id'), plan, mapping, { filters, ...(position === undefined ? {} : { after: position }), limit: size + 1 });
          if (page.status !== 'ok') {
            assert.deepEqual(page, { status: 'unsupported', reason: 'filter_not_disclosed' });
            assert.ok(status !== undefined && !plan.disclosedFields.includes('status'));
            counts.notDisclosed++;
            return;
          }
          const got1 = ids(await page.query.execute());
          got.push(...got1.slice(0, size));
          counts.pages++;
          if (got1.length <= size) break;
          position = got1[size - 1];
          assert.ok(counts.pages < 100000);
        }
        assert.deepEqual(got, want);
        counts.paged++;
        if (want.length > size) counts.multiPage++;
      }),
      params,
    );
    assert.ok(counts.paged >= params.numRuns / 10 && counts.multiPage >= params.numRuns / 25 && counts.notDisclosed > 0, JSON.stringify(counts));
    t.diagnostic(JSON.stringify(counts));
  });
}

const PLAN = Object.freeze({
  status: 'ok', tenantId: 'org-a', subjectType: 'Ticket', action: 'read',
  attributes: [{ name: 'ownerId', type: 'string' }, { name: 'restricted', type: 'boolean' }, { name: 'status', type: 'string' }, { name: 'priority', type: 'integer' }],
  requiredAttributes: ['ownerId', 'restricted'],
  anyGrant: [[{ field: 'ownerId', op: 'eq', value: 'user-a' }]],
  noDeny: [[{ field: 'restricted', op: 'eq', value: true }]],
  disclosedFields: ['id', 'status'],
});
const run = async (table, where) => ids(await db.selectFrom(table).select('id').where(where).orderBy(sql`id collate "C"`).execute());

test('strings compare by bytes under a non-deterministic collation; an integer beyond int4 compares as unequal on an int4 column', async () => {
  await fill('tickets_ci', [
    { tenant_id: 'org-a', id: 't-1', owner_id: 'USER-A', restricted: false, status: 'OPEN', priority: '2' },
    { tenant_id: 'org-a', id: 't-2', owner_id: 'user-a', restricted: false, status: 'open', priority: '2' },
    { tenant_id: 'ORG-A', id: 't-3', owner_id: 'user-a', restricted: false, status: 'open', priority: '2' },
  ]);
  // The column's own collation finds both rows for 'user-a'; the plan's clause only the byte-equal one.
  assert.deepEqual(await run('tickets_ci', sql`owner_id = ${'user-a'}`), ['t-1', 't-2', 't-3']);
  const w = whereOf(PLAN, MAPPING_CI);
  assert.deepEqual(await run('tickets_ci', w.where), ['t-2']);
  const big = whereOf({ ...PLAN, anyGrant: [[{ field: 'priority', op: 'in', values: [2 ** 40, 2 ** 53 - 1] }]] }, MAPPING_CI);
  assert.deepEqual(await run('tickets_ci', big.where), []);
  const two = whereOf({ ...PLAN, anyGrant: [[{ field: 'priority', op: 'in', values: [2 ** 40, 2] }]] }, MAPPING_CI);
  assert.deepEqual(await run('tickets_ci', two.where), ['t-1', 't-2']);
  // A filter compares by bytes too.
  const page = pageOf(db.selectFrom('tickets_ci').select('id'), { ...PLAN, anyGrant: [[]] }, MAPPING_CI, { filters: [{ field: 'status', attribute: 'status', value: 'OPEN' }], limit: 10 });
  assert.deepEqual(ids(await page.query.execute()), ['t-1']);
});

test('plan values that look like SQL stay parameters; the host condition is ANDed before LIMIT', async () => {
  await fill('tickets', [
    { tenant_id: "org-a' OR 1=1 --", id: 't-1', owner_id: "x' OR '1'='1", restricted: false, status: 'open', priority: '1' },
    { tenant_id: "org-a' OR 1=1 --", id: 't-2', owner_id: "x' OR '1'='1", restricted: false, status: 'open', priority: '1' },
    { tenant_id: 'org-a', id: 't-3', owner_id: "x' OR '1'='1", restricted: false, status: 'open', priority: '1' },
  ]);
  const plan = { ...PLAN, tenantId: "org-a' OR 1=1 --", anyGrant: [[{ field: 'ownerId', op: 'eq', value: "x' OR '1'='1" }], [{ field: 'status', op: 'in', values: ['a);drop table tickets;--', 'b'] }]] };
  const w = whereOf(plan, MAPPING);
  const compiled = db.selectFrom('tickets').select('id').where(w.where).compile();
  assert.doesNotMatch(compiled.sql, /OR 1=1|'1'='1|drop|org-a/);
  assert.ok(compiled.parameters.includes("org-a' OR 1=1 --") && compiled.parameters.includes("x' OR '1'='1"));
  assert.deepEqual(await run('tickets', w.where), ['t-1', 't-2']);
  // The host's own condition removes t-1 before the LIMIT: the one row of the page is t-2.
  const page = pageOf(db.selectFrom('tickets').select('id'), plan, MAPPING, { limit: 1, host: sql`id <> ${'t-1'}` });
  assert.deepEqual(ids(await page.query.execute()), ['t-2']);
  // A host condition with OR is one operand of the AND: it cannot widen the plan's set (t-3 is another tenant).
  const wide = pageOf(db.selectFrom('tickets').select('id'), plan, MAPPING, { limit: 10, host: sql`id <> ${'t-1'} or true` });
  assert.deepEqual(ids(await wide.query.execute()), ['t-1', 't-2']);
  assert.equal((await db.selectFrom('tickets').select(sql`count(*)::int`.as('n')).executeTakeFirst()).n, 3);
});

test('a lone surrogate would reach PostgreSQL as U+FFFD and a NUL fails the query, so the plan is unsupported; a mapped attribute outside the catalog too', async () => {
  await fill('tickets', [{ tenant_id: 'org-a', id: 't-1', owner_id: 'user-a', restricted: false, status: '�', priority: '1' }]);
  const plan = { ...PLAN, anyGrant: [[{ field: 'status', op: 'eq', value: '\ud800' }]] };
  // The defect the check prevents: the driver's UTF-8 encoding turns the parameter into U+FFFD, so the
  // database compares equal, while authorize compares '\ud800' === '�' (false).
  assert.deepEqual(await run('tickets', sql`status collate "C" = cast(${'\ud800'} as text)`), ['t-1']);
  assert.notEqual('\ud800', (await db.selectFrom('tickets').select('status').executeTakeFirst()).status);
  assert.deepEqual(whereOf(plan, MAPPING), { status: 'unsupported', reason: 'grant_condition' });
  assert.deepEqual(whereOf({ ...PLAN, noDeny: [[{ field: 'status', op: 'in', values: ['ok', '\udc00'] }]] }, MAPPING), { status: 'unsupported', reason: 'deny_condition' });
  assert.deepEqual(whereOf({ ...PLAN, tenantId: 'org-\ud800' }, MAPPING), { status: 'unsupported', reason: 'tenant' });
  assert.deepEqual(pageOf(db.selectFrom('tickets').select('id'), PLAN, MAPPING, { limit: 10, after: 't-\ud800' }), { status: 'unsupported', reason: 'position' });
  assert.deepEqual(pageOf(db.selectFrom('tickets').select('id'), PLAN, MAPPING, { limit: 10, filters: [{ field: 'status', attribute: 'status', value: '\ud800' }] }), { status: 'unsupported', reason: 'filter_value' });
  // NUL: PostgreSQL refuses it in a text parameter, so a clause with it could only fail; refused before.
  await assert.rejects(run('tickets', sql`status collate "C" = cast(${'a\u0000b'} as text)`));
  assert.deepEqual(whereOf({ ...PLAN, anyGrant: [[{ field: 'status', op: 'eq', value: 'a\u0000b' }]] }, MAPPING), { status: 'unsupported', reason: 'grant_condition' });
  assert.deepEqual(whereOf({ ...PLAN, noDeny: [[{ field: 'status', op: 'eq', value: '\u0000' }]] }, MAPPING), { status: 'unsupported', reason: 'deny_condition' });
  assert.deepEqual(whereOf({ ...PLAN, tenantId: 'org-a\u0000' }, MAPPING), { status: 'unsupported', reason: 'tenant' });
  assert.deepEqual(pageOf(db.selectFrom('tickets').select('id'), PLAN, MAPPING, { limit: 10, after: 't-\u0000' }), { status: 'unsupported', reason: 'position' });
  assert.deepEqual(pageOf(db.selectFrom('tickets').select('id'), PLAN, MAPPING, { limit: 10, filters: [{ field: 'status', attribute: 'status', value: '\u0000' }] }), { status: 'unsupported', reason: 'filter_value' });
  // A well-formed string outside the BMP (a surrogate pair) round-trips and stays supported.
  await fill('tickets', [{ tenant_id: 'org-a', id: 't-1', owner_id: 'user-a', restricted: false, status: '\u{1F600}', priority: '1' }]);
  assert.deepEqual(await run('tickets', whereOf({ ...PLAN, anyGrant: [[{ field: 'status', op: 'eq', value: '\u{1F600}' }]] }, MAPPING).where), ['t-1']);
  // An attribute the mapping has but the catalog does not: authorize answers INVALID_INPUT for the row.
  const drift = { ...MAPPING, attributes: { ...MAPPING.attributes, team: { column: 'team', type: 'string', columnType: 'text' } } };
  assert.deepEqual(whereOf(PLAN, drift), { status: 'unsupported', reason: 'attribute_not_in_catalog' });
});

test('checkMapping: the server encoding and each mapped column type are checked against the live database', async () => {
  assert.deepEqual(await checkMapping(db, 'tickets', MAPPING), { status: 'ok' });
  assert.deepEqual(await checkMapping(db, 'tickets_ci', MAPPING_CI), { status: 'ok' });
  // The int4 column declared as bigint, and the reverse.
  assert.deepEqual(await checkMapping(db, 'tickets_ci', MAPPING), { status: 'mismatch', problems: ['column_type:priority'] });
  await sql`create table loose (tenant_id varchar(64), id text, owner_id json, restricted boolean, status text, priority numeric)`.execute(db);
  assert.deepEqual(await checkMapping(db, 'loose', MAPPING), { status: 'mismatch', problems: ['column_type:owner_id', 'column_type:priority'] });
  assert.deepEqual(await checkMapping(db, 'missing', MAPPING), { status: 'mismatch', problems: ['column_missing:tenant_id', 'column_missing:id', 'column_missing:owner_id', 'column_missing:restricted', 'column_missing:status', 'column_missing:priority'] });
  assert.deepEqual(await checkMapping(db, 'tickets; drop table tickets', MAPPING), { status: 'mismatch', problems: ['table_name'] });
  // A database whose encoding is not UTF8.
  await sql`create database ascii_db encoding 'SQL_ASCII' template template0 lc_collate 'C' lc_ctype 'C'`.execute(db);
  const asciiPool = new pg.Pool({ host: process.env.AK_PG_HOST, port: Number(process.env.AK_PG_PORT), user: process.env.AK_PG_USER, password: process.env.AK_PG_PASSWORD, database: 'ascii_db', max: 1 });
  const ascii = new Kysely({ dialect: new PostgresDialect({ pool: asciiPool }) });
  try {
    await sql`create table tickets (tenant_id text, id text, owner_id text, restricted boolean, status text, priority bigint)`.execute(ascii);
    assert.deepEqual(await checkMapping(ascii, 'tickets', MAPPING), { status: 'mismatch', problems: ['server_encoding'] });
  } finally {
    await ascii.destroy();
  }
});
