// I1-02 (acceptance I02, the DB part): the SQLite adapter of the plan (plan-sql.mjs) against the
// per-row path, on real SQLite results. For random valid policies and principals (test/support/
// arbitraries.mjs) and random rows in a table WITHOUT types or constraints (so that NULLs, wrong
// storage classes, integral and fractional REALs, integers beyond the safe range, BLOBs, long and
// non-ASCII strings, invalid IDs and other tenants all reach the query), with the CASL provider:
//   - the rows the WHERE clause selects are exactly the rows whose snapshot (snapshot.mjs resourceOf)
//     authorize allows;
//   - COUNT(*) under the clause is the number of allowed rows;
//   - ORDER BY id LIMIT k is the first k allowed IDs in ID order, for every k (paging prefix);
//   - every value is a bound parameter: the SQL text contains no plan value.
// Values include embedded NUL bytes in IDs and strings: SQLite's length() and GLOB stop at a NUL on
// TEXT (PR #20 review).
// Reproduce with the seed and path fast-check prints, or with AK_SEED / AK_RUNS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Database } from 'node:sqlite';
import fc from 'fast-check';
import { authorize, compilePolicy, planAccess } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { catalog, catalogRef, policy as catalogPolicy, SEED, RUNS } from '../../../test/support/fixtures.mjs';
import { validPolicy, request } from '../../../test/support/arbitraries.mjs';
import { pageQueryOf, whereOf } from '../src/plan-sql.mjs';
import { resourceOf, TICKET_PLAN_MAPPING, TICKET_SELECT } from '../src/snapshot.mjs';

const params = { seed: SEED, numRuns: Math.max(50, Math.floor(RUNS / 4)) };
const provider = createCaslProvider();
const compile = (p) => {
  const r = compilePolicy(p, { id: p.id, revision: p.revision, digest: 'sha256:test-policy', semanticsVersion: 'strict/1' }, catalog, catalogRef, provider);
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.compiled;
};

const BIG = 2n ** 60n;
const blob = new Uint8Array([0x75, 0x73, 0x65, 0x72, 0x2d, 0x61]); // the bytes of 'user-a', as a BLOB
const ID = fc.oneof(
  { arbitrary: fc.stringMatching(/^t-[0-9]{1,3}$/), weight: 12 },
  { arbitrary: fc.constantFrom('', 't 1', 't-é', 'T-1', 'a'.repeat(256), 'a'.repeat(257), '\u{1F600}', 't\n1', 7, 't-00\u0000bad', '\u0000', 't-1\u0000', 't-\u0000é'), weight: 2 },
);
const STRING = fc.constantFrom('user-a', 'user-b', 'svc-l1', 'open', 'resolved', 'closed', '', 'あ', '\u{1F600}', 'Open', 'open ', 'USER-A', 'x'.repeat(2048), 'x'.repeat(2049), 'あ'.repeat(682), 'あ'.repeat(683), 'user-a\u0000x', 'closed\u0000', '\u0000', `${'x'.repeat(2040)}\u0000${'x'.repeat(8)}`);
const VALUE = {
  owner_id: fc.oneof({ arbitrary: STRING, weight: 8 }, { arbitrary: fc.constantFrom(null, 1n, 0n, 1.5, blob), weight: 2 }),
  status: fc.oneof({ arbitrary: STRING, weight: 8 }, { arbitrary: fc.constantFrom(null, 1n, 2.0, blob), weight: 2 }),
  restricted: fc.oneof({ arbitrary: fc.constantFrom(0n, 1n), weight: 8 }, { arbitrary: fc.constantFrom(null, 2n, -1n, 1.0, 0.0, 0.5, '1', 'true', blob), weight: 2 }),
  priority: fc.oneof(
    { arbitrary: fc.constantFrom(0n, 1n, 2n, -1n, 2n ** 53n - 1n), weight: 8 },
    { arbitrary: fc.constantFrom(null, BIG, -(2n ** 53n), 2n ** 53n, -(2n ** 53n) + 1n, 1.0, 2.0, 1.5, -0.0, 1e300, '1', blob), weight: 2 },
  ),
};
const ROW = fc.record({
  tenant_id: fc.oneof({ arbitrary: fc.constant('org-a'), weight: 9 }, { arbitrary: fc.constantFrom('org-b', 'ORG-A', 'org-a '), weight: 1 }),
  id: ID,
  ...VALUE,
});
const ROWS = fc.uniqueArray(ROW, { maxLength: 40, selector: (r) => `${r.tenant_id}\u0000${String(r.id)}` });
const MANY_ROWS = fc.uniqueArray(ROW, { minLength: 20, maxLength: 60, selector: (r) => `${r.tenant_id}\u0000${String(r.id)}` });

/** A loose table: no declared types (BLOB affinity keeps every value as given), no constraints. */
function tableOf(rows) {
  const db = new Database(':memory:', { readBigInts: true });
  db.exec('CREATE TABLE tickets (tenant_id, id, version, owner_id, restricted, status, priority)');
  const insert = db.prepare('INSERT INTO tickets VALUES (?, ?, 1, ?, ?, ?, ?)');
  for (const r of rows) insert.run(r.tenant_id, typeof r.id === 'number' ? BigInt(r.id) : r.id, r.owner_id, r.restricted, r.status, r.priority);
  return db;
}

const byBinary = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));

test(`I02: on a loose SQLite table, the plan's WHERE selects, counts and pages exactly the rows authorize allows (seed ${SEED}, ${params.numRuns} runs)`, (t) => {
  const counts = { ok: 0, unsupported: 0, allowedRows: 0, refusedRows: 0, plansWithRows: 0 };
  fc.assert(
    fc.property(validPolicy, request, ROWS, (p, req, rows) => {
      const compiled = compile(p);
      const db = tableOf(rows);
      try {
        const stored = db.prepare(`SELECT ${TICKET_SELECT} FROM tickets`).all();
        const allows = (row) => authorize(compiled, { principal: req.principal, resource: resourceOf(row), action: req.action, expectedAccessEpoch: req.expectedAccessEpoch }).outcome === 'allow';
        const allowed = stored.filter(allows).map((row) => row.id).sort(byBinary);
        // The same answer from a reader that cuts strings at a NUL byte (PR #20 review).
        const cut = (v) => (typeof v === 'string' && v.includes('\u0000') ? v.slice(0, v.indexOf('\u0000')) : v);
        const cutAllowed = stored.filter((row) => allows({ ...row, owner_id: cut(row.owner_id), status: cut(row.status) })).map((row) => row.id).sort(byBinary);
        assert.deepEqual(cutAllowed, allowed);
        const plan = planAccess(compiled, req.principal, 'Ticket', req.action, req.expectedAccessEpoch);
        const where = whereOf(plan, TICKET_PLAN_MAPPING);
        if (where.status !== 'ok') {
          // Only a plan that is not ok is unsupported here; such a plan allows nothing.
          assert.equal(plan.status === 'ok' ? where.reason : 'plan_not_ok', 'plan_not_ok');
          assert.deepEqual(allowed, []);
          counts.unsupported++;
          return;
        }
        counts.ok++;
        // No plan value in the SQL text: every one is a parameter.
        for (const g of [...plan.anyGrant, ...plan.noDeny]) {
          for (const c of g) for (const v of c.op === 'eq' ? [c.value] : c.values) if (typeof v === 'string' && v.length > 0) assert.ok(!where.sql.includes(v), v);
        }
        assert.ok(!where.sql.includes(plan.tenantId));
        const selected = db.prepare(`SELECT id FROM tickets WHERE ${where.sql}`).all(...where.params).map((r) => r.id).sort(byBinary);
        assert.deepEqual(selected, allowed, JSON.stringify({ sql: where.sql }));
        const [{ n }] = db.prepare(`SELECT COUNT(*) AS n FROM tickets WHERE ${where.sql}`).all(...where.params);
        assert.equal(n, BigInt(allowed.length));
        for (const k of new Set([1, 2, 3, allowed.length, allowed.length + 1])) {
          const page = db.prepare(`SELECT id FROM tickets WHERE ${where.sql} ORDER BY id LIMIT ?`).all(...where.params, BigInt(k)).map((r) => r.id);
          assert.deepEqual(page, allowed.slice(0, k));
        }
        counts.allowedRows += allowed.length;
        counts.refusedRows += stored.length - allowed.length;
        if (allowed.length > 0) counts.plansWithRows++;
      } finally {
        db.close();
      }
    }),
    params,
  );
  // The generators reach plans with rows on both sides of the clause.
  assert.ok(counts.plansWithRows >= params.numRuns / 20, JSON.stringify(counts));
  assert.ok(counts.refusedRows > counts.allowedRows / 10, JSON.stringify(counts));
  t.diagnostic(JSON.stringify(counts));
});

test(`I04 (ADR-039): keyset pages with the status filter cover exactly the allowed rows with that status, in ID order (seed ${SEED}, ${params.numRuns} runs)`, (t) => {
  const counts = { paged: 0, multiPage: 0, notDisclosed: 0, pages: 0 };
  fc.assert(
    fc.property(validPolicy, request, MANY_ROWS, fc.integer({ min: 1, max: 2 }), fc.option(fc.oneof({ arbitrary: fc.constantFrom('open', 'resolved', 'closed'), weight: 4 }, { arbitrary: STRING, weight: 1 }), { nil: undefined, freq: 2 }), (p, req, rows, size, status) => {
      const compiled = compile(p);
      const plan = planAccess(compiled, req.principal, 'Ticket', req.action, req.expectedAccessEpoch);
      if (plan.status !== 'ok') return;
      const db = tableOf(rows);
      try {
        const stored = db.prepare(`SELECT ${TICKET_SELECT} FROM tickets`).all();
        const want = stored
          .filter((row) => authorize(compiled, { principal: req.principal, resource: resourceOf(row), action: req.action, expectedAccessEpoch: req.expectedAccessEpoch }).outcome === 'allow')
          .filter((row) => status === undefined || resourceOf(row).attributes.status === status)
          .map((row) => row.id)
          .sort(byBinary);
        const filters = status === undefined ? [] : [{ field: 'status', attribute: 'status', value: status }];
        const got = [];
        let after;
        for (;;) {
          const q = pageQueryOf(plan, TICKET_PLAN_MAPPING, { filters, after, limit: size + 1 });
          if (q.status !== 'ok') {
            // Only a filter on a field some candidate grant does not disclose is refused.
            assert.deepEqual(q, { status: 'unsupported', reason: 'filter_not_disclosed' });
            assert.ok(status !== undefined && !plan.disclosedFields.includes('status'));
            counts.notDisclosed++;
            return;
          }
          const ids = db.prepare(`SELECT id FROM tickets ${q.sql}`).all(...q.params).map((r) => r.id);
          got.push(...ids.slice(0, size));
          counts.pages++;
          if (ids.length <= size) break;
          after = ids[size - 1];
          assert.ok(counts.pages < 100000);
        }
        assert.deepEqual(got, want);
        counts.paged++;
        if (want.length > size) counts.multiPage++;
      } finally {
        db.close();
      }
    }),
    params,
  );
  assert.ok(counts.paged >= params.numRuns / 10 && counts.multiPage >= params.numRuns / 25 && counts.notDisclosed > 0, JSON.stringify(counts));
  t.diagnostic(JSON.stringify(counts));
});

test('the clause binds every value: a plan value that looks like SQL stays a parameter', () => {
  const plan = {
    status: 'ok', tenantId: "org-a' OR 1=1 --", subjectType: 'Ticket', action: 'read',
    attributes: [{ name: 'ownerId', type: 'string' }, { name: 'restricted', type: 'boolean' }, { name: 'status', type: 'string' }, { name: 'priority', type: 'integer' }],
    requiredAttributes: ['ownerId'],
    anyGrant: [[{ field: 'ownerId', op: 'eq', value: "x' OR '1'='1" }], [{ field: 'status', op: 'in', values: ['a);DROP TABLE tickets;--', 'b'] }]],
    noDeny: [[{ field: 'priority', op: 'eq', value: 1 }]],
  };
  const w = whereOf(plan, TICKET_PLAN_MAPPING);
  assert.equal(w.status, 'ok');
  assert.doesNotMatch(w.sql, /OR 1=1|'1'='1|DROP|org-a/);
  assert.ok(w.params.includes("org-a' OR 1=1 --"));
  assert.ok(w.params.includes("x' OR '1'='1"));
  // Column names come only from the mapping and must be plain identifiers.
  assert.deepEqual(whereOf(plan, { ...TICKET_PLAN_MAPPING, tenantColumn: 'tenant_id; --' }), { status: 'unsupported', reason: 'column_name' });
  // A mapping whose type differs from the catalog is not guessed at.
  const wrongType = { ...TICKET_PLAN_MAPPING, attributes: { ...TICKET_PLAN_MAPPING.attributes, priority: { column: 'priority', type: 'string' } } };
  assert.deepEqual(whereOf(plan, wrongType), { status: 'unsupported', reason: 'attribute_type' });
  // A required attribute the mapping lacks is missing from every snapshot: no row.
  const { ownerId, ...rest } = TICKET_PLAN_MAPPING.attributes;
  assert.deepEqual(whereOf(plan, { ...TICKET_PLAN_MAPPING, attributes: rest }), { status: 'ok', sql: '0', params: [] });
  // Strings compare by bytes even on a column declared with another collation.
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE tickets (tenant_id TEXT, id TEXT, owner_id TEXT COLLATE NOCASE, restricted INTEGER, status TEXT COLLATE NOCASE, priority INTEGER)');
    db.prepare('INSERT INTO tickets VALUES (?, ?, ?, 0, ?, 2)').run('org-a', 't-1', 'USER-A', 'OPEN');
    db.prepare('INSERT INTO tickets VALUES (?, ?, ?, 0, ?, 2)').run('org-a', 't-2', 'user-a', 'open');
    const own = { ...plan, tenantId: 'org-a', requiredAttributes: ['ownerId', 'restricted'], anyGrant: [[{ field: 'ownerId', op: 'eq', value: 'user-a' }], [{ field: 'status', op: 'in', values: ['open', 'x'] }]], noDeny: [] };
    const q = whereOf(own, TICKET_PLAN_MAPPING);
    assert.deepEqual(db.prepare(`SELECT id FROM tickets WHERE ${q.sql}`).all(...q.params).map((r) => r.id), ['t-2']);
  } finally {
    db.close();
  }
  // A plan that is not ok, or a condition the adapter does not know, is not turned into SQL.
  assert.deepEqual(whereOf({ status: 'deny', reasonCode: 'NO_GRANT' }, TICKET_PLAN_MAPPING), { status: 'unsupported', reason: 'plan_not_ok' });
  assert.equal(whereOf({ ...plan, anyGrant: [[{ field: 'ownerId', op: 'like', value: '%' }]] }, TICKET_PLAN_MAPPING).status, 'unsupported');
  assert.equal(whereOf({ ...plan, anyGrant: [[{ field: 'priority', op: 'eq', value: '1' }]] }, TICKET_PLAN_MAPPING).status, 'unsupported');
  assert.equal(whereOf({ ...plan, anyGrant: [] }, TICKET_PLAN_MAPPING).status, 'unsupported');
});

// I1-02 follow-up (I3-01a §7 #6): plan strings that SQLite would not receive unchanged.
const compileOne = (grant, deny) => compile({
  ...structuredClone(catalogPolicy),
  mandatoryDenies: deny === undefined ? [] : [{ id: 'd0', principalKinds: ['human'], roles: [], action: 'read', subjectType: 'Ticket', conditions: [deny] }],
  grants: [{ id: 'g0', principalKinds: ['human'], roles: [catalog.roles[0].id], action: 'read', subjectType: 'Ticket', fields: ['status'], conditions: [grant] }],
});
const principalA = { id: 'user-a', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: [catalog.roles[0].id], accessEpoch: 'e1' };
/** A typed table holding `rows` ([id, owner_id, status]) in org-a; the per-row answer of `compiled` for each. */
function typedTable(rows, compiled) {
  const db = new Database(':memory:', { readBigInts: true });
  db.exec('CREATE TABLE tickets (tenant_id TEXT, id TEXT, version INTEGER, owner_id TEXT, restricted INTEGER, status TEXT, priority INTEGER)');
  const insert = db.prepare("INSERT INTO tickets VALUES ('org-a', ?, 1, ?, 0, ?, 1)");
  for (const [id, owner, status] of rows) insert.run(id, owner, status);
  const stored = db.prepare(`SELECT ${TICKET_SELECT} FROM tickets`).all();
  const allowed = stored.filter((row) => authorize(compiled, { principal: principalA, resource: resourceOf(row), action: 'read', expectedAccessEpoch: 'e1' }).outcome === 'allow');
  return { db, stored, allowed };
}

test('a lone surrogate in a plan string is unsupported: node:sqlite binds it as U+FFFD, which authorize (===) does not equal', () => {
  // The premise, on the real driver: the parameter '\ud800' reaches SQLite as EF BF BD and equals a
  // stored U+FFFD; the stored value reads back as U+FFFD. A paired surrogate is sent unchanged.
  const probe = new Database(':memory:');
  try {
    assert.equal(probe.prepare('SELECT hex(?) AS h').get('\ud800').h, 'EFBFBD');
    assert.equal(probe.prepare('SELECT ? = ? COLLATE BINARY AS same').get('\ud800', '�').same, 1);
    assert.equal(probe.prepare('SELECT ? = ? COLLATE BINARY AS same').get('\udfff', '\ud800').same, 1);
    assert.equal(probe.prepare('SELECT hex(?) AS h').get('\u{1F600}').h, 'F09F9880');
  } finally {
    probe.close();
  }

  // A policy compilePolicy accepts, planned by planAccess: the grant value is the lone surrogate.
  const compiled = compileOne({ field: 'status', op: 'eq', value: '\ud800' });
  const plan = planAccess(compiled, principalA, 'Ticket', 'read', 'e1');
  assert.equal(plan.status, 'ok');
  assert.deepEqual(plan.anyGrant, [[{ field: 'status', op: 'eq', value: '\ud800' }]]);
  const { db, allowed } = typedTable([['t-1', 'user-a', '�'], ['t-2', 'user-a', 'open']], compiled);
  try {
    assert.deepEqual(allowed, []); // per row: '�' !== '\ud800'
    // Without the check the clause selected t-1, a row authorize refuses.
    assert.deepEqual(whereOf(plan, TICKET_PLAN_MAPPING), { status: 'unsupported', reason: 'grant_condition' });
    assert.deepEqual(pageQueryOf(plan, TICKET_PLAN_MAPPING, { limit: 10 }), { status: 'unsupported', reason: 'grant_condition' });

    // The same through a deny: a deny on '\ud800' would exclude the U+FFFD row authorize allows.
    const denied = compileOne({ field: 'status', op: 'in', values: ['open', '�'] }, { field: 'ownerId', op: 'eq', value: 'x\udc00' });
    const denyPlan = planAccess(denied, principalA, 'Ticket', 'read', 'e1');
    assert.equal(denyPlan.status, 'ok');
    assert.deepEqual(whereOf(denyPlan, TICKET_PLAN_MAPPING), { status: 'unsupported', reason: 'deny_condition' });

    // A filter value: the rows of the page would have status U+FFFD, not the value asked for.
    const open = compileOne({ field: 'status', op: 'in', values: ['open', '�'] });
    const openPlan = planAccess(open, principalA, 'Ticket', 'read', 'e1');
    const page = typedTable([['t-1', 'user-a', '�'], ['t-2', 'user-a', 'open']], open);
    try {
      assert.deepEqual(page.allowed.map((r) => r.id), ['t-1', 't-2']);
      assert.deepEqual(pageQueryOf(openPlan, TICKET_PLAN_MAPPING, { limit: 10, filters: [{ field: 'status', attribute: 'status', value: '\ud800' }] }), { status: 'unsupported', reason: 'filter_value' });
      // A well-formed filter (U+FFFD itself) is still answered, and exactly.
      const q = pageQueryOf(openPlan, TICKET_PLAN_MAPPING, { limit: 10, filters: [{ field: 'status', attribute: 'status', value: '�' }] });
      assert.deepEqual(page.db.prepare(`SELECT id FROM tickets ${q.sql}`).all(...q.params).map((r) => r.id), ['t-1']);
      // The keyset position and the tenant are bound too. planAccess refuses such a tenant
      // (INVALID_INPUT), and IDs are visible ASCII, but the adapter does not rely on either.
      assert.deepEqual(pageQueryOf(openPlan, TICKET_PLAN_MAPPING, { limit: 10, after: 't-1\ud800' }), { status: 'unsupported', reason: 'position' });
      assert.deepEqual(whereOf({ ...openPlan, tenantId: 'org-\ud83d' }, TICKET_PLAN_MAPPING), { status: 'unsupported', reason: 'tenant' });
      assert.equal(planAccess(open, { ...principalA, tenantId: 'org-\ud83d' }, 'Ticket', 'read', 'e1').status, 'error');
    } finally {
      page.db.close();
    }
  } finally {
    db.close();
  }

  // Lone surrogates in an `in` list, and the reversed pair; a paired surrogate is well-formed and answered exactly.
  const PLAN = { status: 'ok', tenantId: 'org-a', subjectType: 'Ticket', action: 'read', attributes: [{ name: 'ownerId', type: 'string' }, { name: 'restricted', type: 'boolean' }, { name: 'status', type: 'string' }, { name: 'priority', type: 'integer' }], requiredAttributes: ['status'], anyGrant: [[{ field: 'status', op: 'in', values: ['open', 'x\udfff'] }]], noDeny: [], disclosedFields: ['status'] };
  assert.deepEqual(whereOf(PLAN, TICKET_PLAN_MAPPING), { status: 'unsupported', reason: 'grant_condition' });
  assert.deepEqual(whereOf({ ...PLAN, anyGrant: [[{ field: 'status', op: 'eq', value: '\udc00\ud800' }]] }, TICKET_PLAN_MAPPING), { status: 'unsupported', reason: 'grant_condition' });
  const emoji = compileOne({ field: 'status', op: 'eq', value: '\u{1F600}' });
  const t = typedTable([['t-1', 'user-a', '\u{1F600}'], ['t-2', 'user-a', '�']], emoji);
  try {
    const w = whereOf(planAccess(emoji, principalA, 'Ticket', 'read', 'e1'), TICKET_PLAN_MAPPING);
    assert.equal(w.status, 'ok');
    assert.deepEqual(t.db.prepare(`SELECT id FROM tickets WHERE ${w.sql}`).all(...w.params).map((r) => r.id), t.allowed.map((r) => r.id));
    assert.deepEqual(t.allowed.map((r) => r.id), ['t-1']);
  } finally {
    t.db.close();
  }
});

test('a NUL in a plan string stays supported on SQLite: it is bound whole, and only NUL-free stored strings are valid rows', () => {
  // Unlike PostgreSQL text, SQLite accepts NUL in a bound TEXT parameter and compares the whole
  // value (BINARY: length and bytes). A stored string with NUL is an error row on both paths
  // (validity, snapshot.mjs), so a NUL in a grant, a deny, a filter or the position selects exactly
  // what authorize allows. planAccess refuses a tenant with NUL.
  const probe = new Database(':memory:');
  try {
    assert.equal(probe.prepare('SELECT hex(?) AS h').get('a\u0000b').h, '610062');
    assert.equal(probe.prepare('SELECT ? = ? COLLATE BINARY AS same').get('a\u0000b', 'a').same, 0);
  } finally {
    probe.close();
  }
  const rows = [['t-1', 'user-a', 'a\u0000b'], ['t-2', 'user-a', 'a'], ['t-3', 'u\u0000', 'a'], ['t-4', 'u', 'a']];
  const cases = [
    { grant: { field: 'status', op: 'in', values: ['a\u0000b', 'a'] } },
    { grant: { field: 'status', op: 'eq', value: 'a' }, deny: { field: 'ownerId', op: 'eq', value: 'u\u0000' } },
    { grant: { field: 'status', op: 'eq', value: 'a' }, after: 't-1\u0000' },
    { grant: { field: 'status', op: 'in', values: ['a', 'a\u0000b'] }, filter: 'a\u0000b' },
  ];
  for (const { grant, deny, after, filter } of cases) {
    const compiled = compileOne(grant, deny);
    const plan = planAccess(compiled, principalA, 'Ticket', 'read', 'e1');
    assert.equal(plan.status, 'ok');
    const { db, allowed } = typedTable(rows, compiled);
    try {
      const want = allowed.filter((r) => (after === undefined || byBinary(r.id, after) > 0) && (filter === undefined || resourceOf(r).attributes.status === filter)).map((r) => r.id);
      const q = pageQueryOf(plan, TICKET_PLAN_MAPPING, { limit: 10, after, filters: filter === undefined ? [] : [{ field: 'status', attribute: 'status', value: filter }] });
      assert.equal(q.status, 'ok', q.reason);
      assert.deepEqual(db.prepare(`SELECT id FROM tickets ${q.sql}`).all(...q.params).map((r) => r.id), want, JSON.stringify({ grant, deny, after, filter }));
    } finally {
      db.close();
    }
  }
  assert.equal(planAccess(compileOne(cases[0].grant), { ...principalA, tenantId: 'org-a\u0000' }, 'Ticket', 'read', 'e1').status, 'error');
});
