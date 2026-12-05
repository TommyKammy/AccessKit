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
import { authorize, compilePolicy, planAccess } from '@accesskit/core';
import { createCaslProvider } from '@accesskit/provider-casl';
import { catalog, catalogRef, SEED, RUNS } from '../../../test/support/fixtures.mjs';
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
