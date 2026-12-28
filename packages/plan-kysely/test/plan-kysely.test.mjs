// I3-01a: the Kysely plan adapter without a database (part of `pnpm test`). The clause's text is
// compiled with Kysely's PostgreSQL compiler over a driver that never connects; the real-database
// equivalence is equivalence.pg.mjs (pnpm run test:postgres).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely';
import { attributesOf, checkMapping, checkRls, pageOf, whereOf, withAuthzContext } from '@accesskit-js/plan-kysely';

const db = new Kysely({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (k) => new PostgresIntrospector(k),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});
const MAPPING = Object.freeze({
  tenantColumn: 'tenant_id',
  idColumn: 'id',
  attributes: {
    ownerId: { column: 'owner_id', type: 'string', columnType: 'text' },
    restricted: { column: 'restricted', type: 'boolean', columnType: 'boolean' },
    status: { column: 'status', type: 'string', columnType: 'varchar' },
    priority: { column: 'priority', type: 'integer', columnType: 'bigint' },
  },
});
const PLAN = Object.freeze({
  status: 'ok', tenantId: "org-a' OR 1=1 --", subjectType: 'Ticket', action: 'read',
  attributes: [{ name: 'ownerId', type: 'string' }, { name: 'restricted', type: 'boolean' }, { name: 'status', type: 'string' }, { name: 'priority', type: 'integer' }],
  requiredAttributes: ['ownerId'],
  anyGrant: [[{ field: 'ownerId', op: 'eq', value: "x' OR '1'='1" }], [{ field: 'status', op: 'in', values: ['a);DROP TABLE tickets;--', 'b'] }]],
  noDeny: [[{ field: 'priority', op: 'eq', value: 1 }]],
  disclosedFields: ['id', 'status'],
});
const compiled = (where) => db.selectFrom('tickets').select('id').where(where).compile();

test('every plan value is a typed parameter; identifiers come from the mapping, quoted', () => {
  const w = whereOf(PLAN, MAPPING);
  assert.equal(w.status, 'ok');
  const q = compiled(w.where);
  assert.doesNotMatch(q.sql, /OR 1=1|'1'='1|DROP|org-a/);
  assert.deepEqual(q.parameters, ["org-a' OR 1=1 --", "x' OR '1'='1", 'a);DROP TABLE tickets;--', 'b', 1]);
  assert.match(q.sql, /"tenant_id" collate "C" = cast\(\$1 as text\)/);
  assert.match(q.sql, /"owner_id" collate "C" = cast\(\$2 as text\)/);
  assert.match(q.sql, /"status" collate "C" in \(cast\(\$3 as text\), cast\(\$4 as text\)\)/);
  assert.match(q.sql, /not \(\("priority" = cast\(\$5 as bigint\)\)\)/);
  assert.match(q.sql, /"priority" is null or "priority" between -9007199254740991 and 9007199254740991/);
  assert.match(q.sql, /"owner_id" is not null/);
  // An empty grant group is true; a required attribute the mapping lacks makes the clause false.
  assert.match(compiled(whereOf({ ...PLAN, anyGrant: [[]] }, MAPPING).where).sql, /and \(true\)/);
  const { ownerId, ...rest } = MAPPING.attributes;
  assert.match(compiled(whereOf(PLAN, { ...MAPPING, attributes: rest }).where).sql, /where false$/);
});

test('a plan or mapping the adapter cannot express is unsupported, never a broader clause', () => {
  const reason = (plan, mapping = MAPPING) => { const w = whereOf(plan, mapping); return w.status === 'ok' ? 'ok' : w.reason; };
  assert.equal(reason({ status: 'deny', reasonCode: 'NO_GRANT' }), 'plan_not_ok');
  assert.equal(reason(PLAN, { ...MAPPING, tenantColumn: 'tenant_id; --' }), 'column_name');
  assert.equal(reason(PLAN, { ...MAPPING, idColumn: 'Id' }), 'column_name');
  assert.equal(reason(PLAN, { ...MAPPING, attributes: { ...MAPPING.attributes, priority: { column: 'priority', type: 'string', columnType: 'text' } } }), 'attribute_type');
  assert.equal(reason(PLAN, { ...MAPPING, attributes: { ...MAPPING.attributes, priority: { column: 'priority', type: 'integer', columnType: 'numeric' } } }), 'attribute_type');
  assert.equal(reason(PLAN, { ...MAPPING, attributes: { ...MAPPING.attributes, ownerId: { column: 'owner_id', type: 'string', columnType: 'json' } } }), 'attribute_type');
  assert.equal(reason({ ...PLAN, anyGrant: [] }), 'grant_condition');
  assert.equal(reason({ ...PLAN, anyGrant: [[{ field: 'unknown', op: 'eq', value: 'x' }]] }), 'grant_condition');
  assert.equal(reason({ ...PLAN, anyGrant: [[{ field: 'ownerId', op: 'in', values: [] }]] }), 'grant_condition');
  assert.equal(reason({ ...PLAN, anyGrant: [[{ field: 'ownerId', op: 'like', value: 'x%' }]] }), 'grant_condition');
  assert.equal(reason({ ...PLAN, anyGrant: [[{ field: 'priority', op: 'eq', value: 2 ** 53 }]] }), 'grant_condition');
  assert.equal(reason({ ...PLAN, anyGrant: [[{ field: 'priority', op: 'eq', value: '1' }]] }), 'grant_condition');
  assert.equal(reason({ ...PLAN, noDeny: [[{ field: 'restricted', op: 'eq', value: 1 }]] }), 'deny_condition');
  // A string the driver would not send unchanged (a lone surrogate becomes U+FFFD in UTF-8).
  assert.equal(reason({ ...PLAN, anyGrant: [[{ field: 'status', op: 'eq', value: '\ud800' }]] }), 'grant_condition');
  assert.equal(reason({ ...PLAN, anyGrant: [[{ field: 'status', op: 'in', values: ['open', 'x\udfff'] }]] }), 'grant_condition');
  assert.equal(reason({ ...PLAN, noDeny: [[{ field: 'ownerId', op: 'eq', value: '\udc00\ud800' }]] }), 'deny_condition');
  assert.equal(reason({ ...PLAN, tenantId: 'org-\ud83d' }), 'tenant');
  assert.equal(reason({ ...PLAN, anyGrant: [[{ field: 'status', op: 'eq', value: '\u{1F600}' }]] }), 'ok'); // a pair is well-formed
  // NUL: PostgreSQL text cannot hold it, so the query would fail.
  assert.equal(reason({ ...PLAN, anyGrant: [[{ field: 'status', op: 'eq', value: 'a\u0000b' }]] }), 'grant_condition');
  assert.equal(reason({ ...PLAN, noDeny: [[{ field: 'status', op: 'in', values: ['x', '\u0000'] }]] }), 'deny_condition');
  assert.equal(reason({ ...PLAN, tenantId: 'org-a\u0000' }), 'tenant');
  // A mapped attribute outside the plan's catalog (authorize answers INVALID_INPUT for it).
  assert.equal(reason(PLAN, { ...MAPPING, attributes: { ...MAPPING.attributes, team: { column: 'team', type: 'string', columnType: 'text' } } }), 'attribute_not_in_catalog');
  assert.equal(reason({ ...PLAN, attributes: PLAN.attributes.filter((a) => a.name !== 'priority'), noDeny: [] }), 'attribute_not_in_catalog');
});

test('pageOf: keyset position, filters on disclosed fields only, bounded limit, the host condition', () => {
  const query = db.selectFrom('tickets').select('id');
  const page = (spec, plan = PLAN) => pageOf(query, plan, MAPPING, spec);
  // A host condition with OR stays one operand of the AND (parenthesized).
  const ok = page({ filters: [{ field: 'status', attribute: 'status', value: 'open' }], after: "t-1' --", limit: 101, host: sql`team = ${'support'} or 1 = 1` });
  assert.equal(ok.status, 'ok');
  const q = ok.query.compile();
  assert.match(q.sql, /and \(team = \$6 or 1 = 1\) and "status" collate "C" = cast\(\$7 as text\) and "id" collate "C" > cast\(\$8 as text\)\) order by "id" collate "C" limit \$9$/);
  assert.deepEqual(q.parameters.slice(5), ['support', 'open', "t-1' --", 101]);
  assert.deepEqual(page({ limit: 0 }), { status: 'unsupported', reason: 'limit' });
  assert.deepEqual(page({ limit: 102 }), { status: 'unsupported', reason: 'limit' });
  assert.deepEqual(page({ limit: 1.5 }), { status: 'unsupported', reason: 'limit' });
  assert.deepEqual(page({ limit: 10, filters: [{ field: 'ownerId', attribute: 'ownerId', value: 'x' }] }), { status: 'unsupported', reason: 'filter_not_disclosed' });
  assert.deepEqual(page({ limit: 10, filters: [{ field: 'status', attribute: 'nope', value: 'x' }] }), { status: 'unsupported', reason: 'filter_attribute' });
  assert.deepEqual(page({ limit: 10, filters: [{ field: 'status', attribute: 'status', value: 1 }] }), { status: 'unsupported', reason: 'filter_value' });
  assert.deepEqual(page({ limit: 10, after: 7 }), { status: 'unsupported', reason: 'position' });
  assert.deepEqual(page({ limit: 10, after: 't-\ud800' }), { status: 'unsupported', reason: 'position' });
  assert.deepEqual(page({ limit: 10, filters: [{ field: 'status', attribute: 'status', value: 'open\udc00' }] }), { status: 'unsupported', reason: 'filter_value' });
  assert.deepEqual(page({ limit: 10, after: 't-\u0000' }), { status: 'unsupported', reason: 'position' });
  assert.deepEqual(page({ limit: 10, filters: [{ field: 'status', attribute: 'status', value: '\u0000' }] }), { status: 'unsupported', reason: 'filter_value' });
  assert.deepEqual(page({ limit: 10, host: 'team = 1' }), { status: 'unsupported', reason: 'host_condition' });
  assert.deepEqual(page({ limit: 10 }, { status: 'error', reasonCode: 'INVALID_INPUT' }), { status: 'unsupported', reason: 'plan_not_ok' });
});

test('attributesOf: the conversion the clause assumes (NULL missing, int8 strings in the safe range become numbers)', () => {
  const row = { tenant_id: 'org-a', id: 't-1', owner_id: 'user-a', restricted: false, status: null, priority: '9007199254740991' };
  assert.deepEqual(attributesOf(row, MAPPING), { ownerId: 'user-a', restricted: false, priority: 9007199254740991 });
  assert.deepEqual(attributesOf({ ...row, priority: '9007199254740992' }, MAPPING).priority, 9007199254740992n);
  assert.deepEqual(attributesOf({ ...row, priority: '-9007199254740992' }, MAPPING).priority, -9007199254740992n);
  assert.deepEqual(attributesOf({ ...row, priority: 5n }, MAPPING).priority, 5);
  assert.deepEqual(attributesOf({ ...row, priority: 7 }, MAPPING).priority, 7);
  assert.deepEqual(attributesOf({ ...row, priority: '1.5' }, MAPPING).priority, '1.5'); // not an integer: authorize rejects it
  assert.deepEqual(attributesOf({ ...row, owner_id: undefined }, MAPPING).ownerId, undefined);
});

test('checkMapping refuses a malformed mapping or table name without querying', async () => {
  // A driver that fails any query: none is made for a malformed mapping.
  class NoQuery extends DummyDriver { async acquireConnection() { throw new Error('no query expected'); } }
  const none = new Kysely({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => new NoQuery(), createIntrospector: (k) => new PostgresIntrospector(k), createQueryCompiler: () => new PostgresQueryCompiler() } });
  assert.deepEqual(await checkMapping(none, 'tickets', { ...MAPPING, idColumn: 'id; --' }), { status: 'mismatch', problems: ['column_name'] });
  assert.deepEqual(await checkMapping(none, 'Tickets', MAPPING), { status: 'mismatch', problems: ['table_name'] });
  assert.deepEqual(await checkMapping(none, 'tickets', MAPPING, { schema: 'public; --' }), { status: 'mismatch', problems: ['table_name'] });
  // I3-01b: checkRls and withAuthzContext refuse malformed input the same way.
  for (const tables of [[], ['Tickets'], ['tickets; --'], 'tickets', [1]]) assert.deepEqual(await checkRls(none, tables), { status: 'mismatch', problems: ['table_name'] });
  assert.deepEqual(await checkRls(none, ['tickets'], { schema: 'Public' }), { status: 'mismatch', problems: ['table_name'] });
  for (const ctx of [{}, null, { tenant: 'org-a' }, { 'a.b; --': 'x' }, { 'a.b': '' }, { 'a.b': 'x\u0000' }, { 'a.b': '\udfff' }, { 'a.b': 7 }]) {
    await assert.rejects(withAuthzContext(none, ctx, async () => 'never'), TypeError);
  }
  await assert.rejects(withAuthzContext(none, { 'a.b': 'x' }, 'not a function'), TypeError);
});
