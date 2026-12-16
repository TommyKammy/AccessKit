// I3-04b: one list page and the confirmation after a decision (@accesskit/plan-kysely/list) without a
// database (part of `pnpm test`). Statements go to a driver that never connects: it answers from a
// script and the statements are captured from Kysely's log; the principal's snapshot comes from a
// function, as the host's would. The real-database behavior is list.pg.mjs and recheck.pg.mjs (pnpm
// run test:postgres).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely';
import { compilePolicy } from '@accesskit/core';
import { createCaslProvider } from '@accesskit/provider-casl';
import { checkListResource, epochConfirmed, listPage, MAX_LIST_LIMIT, policyHolds, rowsChanged } from '@accesskit/plan-kysely/list';
import { catalog, catalogRef, policy, policyRef } from '../../../test/support/fixtures.mjs';

/** A driver whose every statement is answered by `answer(compiledQuery)` (rows), or fails when there is none. */
class Scripted extends DummyDriver {
  constructor(answer) { super(); this.answer = answer; }
  async acquireConnection() {
    if (this.answer === undefined) throw new Error('no query expected');
    const answer = this.answer;
    return { executeQuery: async (q) => ({ rows: answer(q) }), async *streamQuery() {} };
  }
}
/** A database answered by `answer`, and the statements it was sent (SQL and parameters). */
function scripted(answer) {
  const queries = [];
  const db = new Kysely({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new Scripted(answer),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    log: (e) => { if (e.level === 'query') queries.push({ sql: e.query.sql, parameters: e.query.parameters }); },
  });
  return { db, queries };
}
const none = scripted(undefined).db;

const compiled = (() => {
  const r = compilePolicy(policy, policyRef, catalog, catalogRef, createCaslProvider());
  assert.equal(r.status, 'ok');
  return r.compiled;
})();

// A host's table with names of its own, read as the Ticket type.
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
const row = (id, o = {}) => ({ org_id: 'org-a', case_id: id, rev: '1', assignee: 'emp-3', confidential: false, state: 'open', subject: `case ${id}`, prio: '1', ...o });
const snapshot = (id, accessEpoch, roles = ['agent']) => Object.freeze({ id, kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: Object.freeze(roles), accessEpoch });
/** A principal source answering `epochs` in turn (the last one again once they run out), and its calls. */
function principalsOf(id, epochs, roles) {
  const calls = [];
  return {
    calls,
    principals: { snapshotOf: async (t, principalId, tenantId) => { calls.push([principalId, tenantId]); return snapshot(id, epochs[Math.min(calls.length - 1, epochs.length - 1)], roles); } },
  };
}
const REQUEST = Object.freeze({ compiled, policyEpoch: 1, tenantId: 'org-a', principalId: 'agent-1' });
const isPage = (q) => / limit \$\d+$/.test(q.sql);
const isRecheck = (q) => /= any\(cast\(\$\d+ as text\[\]\)\)$/.test(q.sql);

test('policyHolds: the access epoch starts with t<policy epoch>. (the whole number, not a prefix)', () => {
  assert.equal(policyHolds({ accessEpoch: 't1.p4' }, 1), true);
  assert.equal(policyHolds({ accessEpoch: 't2.p4' }, 1), false);
  assert.equal(policyHolds({ accessEpoch: 't12.p1' }, 1), false);
  assert.equal(policyHolds({ accessEpoch: 't1' }, 1), false);
  assert.equal(MAX_LIST_LIMIT, 100);
});

test('rowsChanged: one statement on the host\'s names; gone, another version or no longer matching a filter is a change; no rows, no statement', async () => {
  assert.equal(await rowsChanged(none, CASES, { tenantId: 'org-a', rows: [] }), false);
  const current = [row('c-1', { rev: '3' }), row('c-2', { state: 'closed' })];
  const { db, queries } = scripted(() => current);
  assert.equal(await rowsChanged(db, CASES, { tenantId: 'org-a', rows: [{ id: 'c-1', version: '3' }, { id: 'c-2', version: '1' }] }), false);
  assert.deepEqual(queries, [{
    sql: 'select "org_id", "case_id", "rev", "assignee", "confidential", "state", "prio" from "support_cases"\n    where "org_id" = $1 and "case_id" = any(cast($2 as text[]))',
    parameters: ['org-a', ['c-1', 'c-2']],
  }]);
  assert.equal(await rowsChanged(db, CASES, { tenantId: 'org-a', rows: [{ id: 'c-1', version: '2' }] }), true, 'another version');
  assert.equal(await rowsChanged(db, CASES, { tenantId: 'org-a', rows: [{ id: 'c-1', version: 3 }] }), true, 'the version as read, not a number equal to it');
  assert.equal(await rowsChanged(db, CASES, { tenantId: 'org-a', rows: [{ id: 'c-3', version: '1' }] }), true, 'gone');
  assert.equal(await rowsChanged(db, CASES, { tenantId: 'org-a', rows: [{ id: 'c-1', version: '3' }], filters: [{ attribute: 'status', value: 'open' }] }), false);
  assert.equal(await rowsChanged(db, CASES, { tenantId: 'org-a', rows: [{ id: 'c-2', version: '1' }], filters: [{ attribute: 'status', value: 'open' }] }), true, 'no longer matching');
  // Refused before any query: a malformed descriptor or argument.
  for (const [resource, o] of [
    [{ ...CASES, table: 'Support_cases' }, {}], [{ ...CASES, table: 'cases"; drop table x; --' }, {}], [{ ...CASES, versionColumn: 'rev"' }, {}],
    [{ ...CASES, mapping: { ...CASES.mapping, idColumn: '' } }, {}], [{ ...CASES, fieldColumns: { id: 'case id' } }, {}],
    [{ ...CASES, subjectType: '' }, {}], [{ ...CASES, filters: { status: { field: 'status', attribute: 'nope' } } }, {}], [null, {}],
    [CASES, { tenantId: '' }], [CASES, { tenantId: 'org-\u0000' }], [CASES, { rows: [{ id: 7, version: '1' }] }], [CASES, { rows: 'c-1' }], [CASES, { filters: {} }],
  ]) {
    await assert.rejects(rowsChanged(none, resource, { tenantId: 'org-a', rows: [{ id: 'c-1', version: '1' }], ...o }), TypeError, JSON.stringify([resource?.table, o]));
  }
});

test('epochConfirmed: held, changed (another epoch, no principal), policy_changed only when the policy epoch is given; the host\'s policyHolds', async () => {
  const t = {};
  const at = (epoch) => ({ snapshotOf: async (trx, principalId, tenantId) => { assert.equal(trx, t); assert.deepEqual([principalId, tenantId], ['u-1', 'org-a']); return epoch === undefined ? undefined : snapshot('u-1', epoch); } });
  const o = { tenantId: 'org-a', principalId: 'u-1', accessEpoch: 't1.p2' };
  assert.equal(await epochConfirmed(t, at('t1.p2'), o), 'held');
  assert.equal(await epochConfirmed(t, at('t1.p2'), { ...o, policyEpoch: 1 }), 'held');
  assert.equal(await epochConfirmed(t, at('t1.p3'), { ...o, policyEpoch: 1 }), 'changed');
  assert.equal(await epochConfirmed(t, at(undefined), { ...o, policyEpoch: 1 }), 'changed');
  assert.equal(await epochConfirmed(t, at('t2.p2'), { ...o, policyEpoch: 1 }), 'policy_changed');
  assert.equal(await epochConfirmed(t, at('t2.p2'), o), 'changed', 'without the policy epoch in use: a change like any other');
  const own = { ...at('v9/1'), policyHolds: (s, e) => s.accessEpoch.startsWith(`v${e}/`) };
  assert.equal(await epochConfirmed(t, own, { ...o, accessEpoch: 'v9/1', policyEpoch: 9 }), 'held');
  assert.equal(await epochConfirmed(t, own, { ...o, accessEpoch: 'v9/1', policyEpoch: 1 }), 'policy_changed');
  await assert.rejects(epochConfirmed(t, {}, o), TypeError);
});

test('listPage: the statements of a first page on the host\'s names (context, page, rows again); the snapshot read again after the rows', async () => {
  const { principals, calls } = principalsOf('agent-1', ['t1.p1']);
  const page = [row('c-1'), row('c-2'), row('c-3')];
  const { db, queries } = scripted((q) => (isPage(q) ? page : isRecheck(q) ? page : []));
  const result = await listPage(db, CASES, principals, { ...REQUEST, limit: 3 });
  assert.deepEqual(result, {
    status: 'ok', retried: false,
    items: [{ id: 'c-1', title: 'case c-1', status: 'open' }, { id: 'c-2', title: 'case c-2', status: 'open' }, { id: 'c-3', title: 'case c-3', status: 'open' }],
  });
  assert.deepEqual(calls, [['agent-1', 'org-a'], ['agent-1', 'org-a']], 'the snapshot, then its confirmation');
  assert.equal(queries.length, 3);
  assert.deepEqual(queries[0], { sql: 'select set_config($1, $2, true)', parameters: ['accesskit.tenant_id', 'org-a'] });
  assert.match(queries[1].sql, /^select "org_id", "case_id", "rev", "assignee", "confidential", "state", "prio", "subject" from "support_cases" where \(.*\) order by "case_id" collate "C" limit \$\d+$/s);
  assert.equal(queries[1].parameters.at(-1), 4, 'one more row than the page, to know whether a next page exists');
  assert.ok(isRecheck(queries[2]));
  assert.deepEqual(queries[2].parameters, ['org-a', ['c-1', 'c-2', 'c-3']]);
  // A filter and the existing host's condition go into the page's clause; its own tenant setting.
  queries.length = 0;
  await listPage(db, CASES, principals, { ...REQUEST, limit: 3, tenantSetting: 'app.org', filters: [{ name: 'status', value: 'open' }], host: (p) => sql`"assignee" = ${p.id}` });
  assert.deepEqual(queries[0].parameters, ['app.org', 'org-a']);
  assert.match(queries[1].sql, /\("assignee" = \$\d+\) and "state" collate "C" = cast\(\$\d+ as text\)/);
  assert.ok(queries[1].parameters.includes('agent-1') && queries[1].parameters.includes('open'));
});

test('listPage: a row the plan selected that authorize does not allow refuses the page (row_refused), with no confirmation', async () => {
  const { principals } = principalsOf('emp-3', ['t1.p1'], ['employee']);
  const { db, queries } = scripted((q) => (isPage(q) ? [row('c-1'), row('c-2', { assignee: 'emp-4' })] : []));
  assert.deepEqual(await listPage(db, CASES, principals, { ...REQUEST, principalId: 'emp-3' }), { status: 'unavailable', reason: 'row_refused' });
  assert.ok(!queries.some(isRecheck));
});

test('listPage: a change at the confirmation is tried once more, then stale; a policy epoch moved is never tried again', async () => {
  const page = [row('c-1')];
  const answer = (rows) => (q) => (isPage(q) ? page : isRecheck(q) ? rows : []);
  // The epoch moves once: the second try passes (retried).
  let p = principalsOf('agent-1', ['t1.p1', 't1.p2', 't1.p2', 't1.p2']);
  assert.deepEqual(await listPage(scripted(answer(page)).db, CASES, p.principals, REQUEST), { status: 'ok', items: [{ id: 'c-1', title: 'case c-1', status: 'open' }], retried: true });
  assert.equal(p.calls.length, 4);
  // It keeps moving: stale after the second try.
  p = principalsOf('agent-1', ['t1.p1', 't1.p2', 't1.p2', 't1.p3']);
  assert.deepEqual(await listPage(scripted(answer(page)).db, CASES, p.principals, REQUEST), { status: 'unavailable', reason: 'stale' });
  assert.equal(p.calls.length, 4);
  // A row at another version each time: stale.
  p = principalsOf('agent-1', ['t1.p1']);
  assert.deepEqual(await listPage(scripted(answer([row('c-1', { rev: '2' })])).db, CASES, p.principals, REQUEST), { status: 'unavailable', reason: 'stale' });
  // The policy epoch moved during the page, or before it: refused at once.
  p = principalsOf('agent-1', ['t1.p1', 't2.p1']);
  assert.deepEqual(await listPage(scripted(answer(page)).db, CASES, p.principals, REQUEST), { status: 'unavailable', reason: 'policy_changed' });
  assert.equal(p.calls.length, 2);
  p = principalsOf('agent-1', ['t2.p1']);
  const before = scripted(answer(page));
  assert.deepEqual(await listPage(before.db, CASES, p.principals, REQUEST), { status: 'unavailable', reason: 'policy_changed' });
  assert.equal(before.queries.length, 1, 'only the context');
  // No principal; a handle that is not one (refused without a lookup).
  assert.deepEqual(await listPage(scripted(answer(page)).db, CASES, { snapshotOf: async () => undefined }, REQUEST), { status: 'empty', reasonCode: 'NO_PRINCIPAL' });
  const bad = scripted(answer(page));
  assert.deepEqual(await listPage(bad.db, CASES, p.principals, { ...REQUEST, cursor: 'not-a-handle' }), { status: 'invalid_cursor', reason: 'unknown' });
  assert.equal(bad.queries.length, 1);
});

test('listPage: malformed requests are refused before any query; a filter not allowed is unsupported', async () => {
  const { principals } = principalsOf('agent-1', ['t1.p1']);
  for (const o of [
    { policyEpoch: 0 }, { policyEpoch: 1.5 }, { policyEpoch: '1' }, { limit: 0 }, { limit: 101 }, { limit: 2.5 },
    { tenantId: '' }, { tenantId: 7 }, { principalId: '\ud800' }, { tenantSetting: 'tenant' }, { tenantSetting: "a.b', true) --" },
    { host: 'owner_id = 1' }, { hostReadFields: ['id'] },
  ]) {
    await assert.rejects(listPage(none, CASES, principals, { ...REQUEST, ...o }), TypeError, JSON.stringify(o));
  }
  await assert.rejects(listPage(none, { ...CASES, table: 'Cases' }, principals, REQUEST), TypeError);
  await assert.rejects(listPage(none, CASES, {}, REQUEST), TypeError);
  for (const filters of [[{ name: 'priority', value: 1 }], [{ name: 'status', value: { $ne: 1 } }], [{ name: 'status', value: 2 ** 60 }], [{ name: '__proto__', value: 'x' }], [null], 'status']) {
    assert.deepEqual(await listPage(none, CASES, principals, { ...REQUEST, filters }), { status: 'unsupported', reason: 'filter' }, JSON.stringify(filters));
  }
  // A value of another type than the attribute: the page's clause refuses it (pageOf).
  const { db } = scripted(() => []);
  assert.deepEqual(await listPage(db, CASES, principals, { ...REQUEST, filters: [{ name: 'status', value: 1 }] }), { status: 'unsupported', reason: 'filter_value' });
});

test('checkListResource: a malformed descriptor is listed without a query', async () => {
  assert.deepEqual(await checkListResource(none, { ...CASES, table: 'Cases' }), { status: 'mismatch', problems: ['table_name'] });
  assert.deepEqual(await checkListResource(none, { ...CASES, versionColumn: 'a b' }), { status: 'mismatch', problems: ['column_name'] });
  assert.deepEqual(await checkListResource(none, { ...CASES, filters: { s: { field: '', attribute: 'status' } } }), { status: 'mismatch', problems: ['filter'] });
  assert.deepEqual(await checkListResource(none, CASES, { schema: 'Public' }), { status: 'mismatch', problems: ['table_name'] });
});
