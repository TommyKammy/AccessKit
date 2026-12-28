// I3-04b: one list page and the confirmation after a decision (@accesskit-js/plan-kysely/list) without a
// database (part of `pnpm test`). Statements go to a driver that never connects: it answers from a
// script and the statements are captured from Kysely's log; the principal's snapshot comes from a
// function, as the host's would. The real-database behavior is list.pg.mjs and recheck.pg.mjs (pnpm
// run test:postgres).
//
// I3-04d (DOC-11): the presenter. PLAIN below shows the source's values as they are (what I3-04b's
// items were), so the page's own behavior is seen on its own; @accesskit-js/enforcement's
// listPresenterOf (a read profile and output DLP) is tried in list.pg.mjs and in enforcement's tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely';
import { compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { checkListResource, epochConfirmed, listPage, MAX_LIST_LIMIT, policyHolds, rowsChanged } from '@accesskit-js/plan-kysely/list';
import { catalog, catalogRef, policy, policyRef } from '../../../test/support/fixtures.mjs';

/** A driver whose every statement is answered by `answer(compiledQuery)` (rows), or fails when there is none. */
class Scripted extends DummyDriver {
  constructor(answer, ends = []) { super(); this.answer = answer; this.ends = ends; }
  /** How each transaction ended, in `ends`; `onCommit` (if set) runs as the commit is made. */
  async commitTransaction() { this.ends.push('commit'); this.ends.onCommit?.(); }
  async rollbackTransaction() { this.ends.push('rollback'); }
  async acquireConnection() {
    if (this.answer === undefined) throw new Error('no query expected');
    const answer = this.answer;
    return { executeQuery: async (q) => ({ rows: answer(q) }), async *streamQuery() {} };
  }
}
/** A database answered by `answer`, the statements it was sent (SQL and parameters) and how its transactions ended. */
function scripted(answer) {
  const queries = [];
  const ends = [];
  const db = new Kysely({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new Scripted(answer, ends),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    log: (e) => { if (e.level === 'query') queries.push({ sql: e.query.sql, parameters: e.query.parameters }); },
  });
  return { db, queries, ends };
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
/** A presenter that shows the source's values as they are; it shows every field of the Ticket read. */
const PLAIN = Object.freeze({ shownFields: ['id', 'title', 'status', 'internalNote'], present: ({ source }) => ({ status: 'deliver', item: { ...source.values } }) });
/** A presenter answering `answer(input)` and recording what it got, with the statements sent before each call. */
function recording(answer, queries = []) {
  const calls = [];
  return { calls, presenter: { shownFields: PLAIN.shownFields, present: (input) => { calls.push({ ...input, before: queries.length }); return answer(input); } } };
}
const REQUEST = Object.freeze({ compiled, policyEpoch: 1, tenantId: 'org-a', principalId: 'agent-1', presenter: PLAIN });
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

test('RV-05 (DOC-17 R-07): a row whose version is NULL (or not an opaque token) refuses the page (row_refused), never decided as the version "null"', async () => {
  const { principals } = principalsOf('agent-1', ['t1.p1']);
  for (const rev of [null, undefined, '', true]) {
    const { db, queries } = scripted((q) => (isPage(q) ? [row('c-1'), row('c-2', { rev })] : isRecheck(q) ? [row('c-1'), row('c-2', { rev })] : []));
    assert.deepEqual(await listPage(db, CASES, principals, REQUEST), { status: 'unavailable', reason: 'row_refused' }, String(rev));
    assert.ok(!queries.some(isRecheck), 'no confirmation');
  }
  // An integer column read as a number is its decimal string; a bigint read as a string is as read.
  for (const rev of [7, '9007199254740993']) {
    const page = [row('c-1', { rev })];
    const seen = [];
    const presenter = { shownFields: PLAIN.shownFields, present: ({ source }) => { seen.push(source.version); return { status: 'deliver', item: { ...source.values } }; } };
    const { db } = scripted((q) => (isPage(q) || isRecheck(q) ? page : []));
    assert.equal((await listPage(db, CASES, principals, { ...REQUEST, presenter })).status, 'ok', String(rev));
    assert.deepEqual(seen, [String(rev)]);
  }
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
    { presenter: undefined }, { presenter: null }, { presenter: { shownFields: [] } }, { presenter: { present: PLAIN.present } },
    { presenter: { shownFields: 'status', present: PLAIN.present } }, { presenter: { shownFields: [''], present: PLAIN.present } },
    { presenter: { ...PLAIN, signal: 'aborted' } },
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

test('listPage: each allowed row goes to the presenter after its decision and before the confirmation; the items are its answers only', async () => {
  const { principals } = principalsOf('agent-1', ['t1.p1']);
  const page = [row('c-1', { rev: 7 }), row('c-2')];
  const { db, queries } = scripted((q) => (isPage(q) ? page : isRecheck(q) ? page : []));
  const { calls, presenter } = recording(({ row: at }) => ({ status: 'deliver', item: `sealed ${at}` }), queries);
  assert.deepEqual(await listPage(db, CASES, principals, { ...REQUEST, presenter }), { status: 'ok', items: ['sealed 0', 'sealed 1'], retried: false });
  assert.equal(calls.length, 2);
  for (const [i, c] of calls.entries()) {
    assert.equal(c.row, i);
    assert.equal(c.before, 2, 'after the context and the page, before the rows are read again');
    assert.equal(c.decision.outcome, 'allow');
    assert.deepEqual(c.decision.fields, ['id', 'title', 'status', 'internalNote']);
    assert.ok(Object.isFrozen(c.source) && Object.isFrozen(c.source.values));
  }
  // The resource the decision was made for (the version as a string, as the decision has it), and
  // the values of the fields it allows that the table has.
  assert.deepEqual(calls[0].source, { type: 'Ticket', id: 'c-1', tenantId: 'org-a', version: '7', values: { id: 'c-1', title: 'case c-1', status: 'open' } });
  assert.equal(calls[0].decision.evidence.resourceVersion, '7');
  // An employee's own row: the decision allows id, title and status. In dual, the existing host's
  // fields too: the source has only what both allow.
  const own = principalsOf('emp-3', ['t1.p1'], ['employee']);
  const dual = recording(({ source }) => ({ status: 'deliver', item: source.values }));
  const r = await listPage(scripted((q) => (isPage(q) ? [row('c-1')] : isRecheck(q) ? [row('c-1')] : [])).db, CASES, own.principals,
    { ...REQUEST, principalId: 'emp-3', presenter: dual.presenter, hostReadFields: () => ['id', 'internalNote'] });
  assert.deepEqual(r, { status: 'ok', items: [{ id: 'c-1' }], retried: false });
  assert.deepEqual(dual.calls[0].decision.fields, ['id', 'title', 'status']);
});

test('listPage: a row the presenter refuses refuses the page (item_refused: its position and a code only), with no confirmation', async () => {
  const { principals } = principalsOf('agent-1', ['t1.p1']);
  const page = [row('c-1'), row('c-2'), row('c-3')];
  const answers = [
    [{ status: 'refuse', reasonCode: 'BLOCK_FINDING' }, 'BLOCK_FINDING'],
    [{ status: 'refuse', reasonCode: 'secret c-2' }, 'INVALID_PRESENTATION'],
    [{ status: 'refuse', reasonCode: 'X'.repeat(65) }, 'INVALID_PRESENTATION'],
    [{ status: 'refuse' }, 'INVALID_PRESENTATION'],
    [{ status: 'deliver' }, 'INVALID_PRESENTATION'],
    [{ status: 'ok', item: 1 }, 'INVALID_PRESENTATION'],
    [undefined, 'INVALID_PRESENTATION'],
    ['deliver', 'INVALID_PRESENTATION'],
  ];
  for (const [answer, reasonCode] of answers) {
    const { db, queries } = scripted((q) => (isPage(q) ? page : isRecheck(q) ? page : []));
    const { calls, presenter } = recording(({ row: at }) => (at === 1 ? answer : { status: 'deliver', item: at }), queries);
    assert.deepEqual(await listPage(db, CASES, principals, { ...REQUEST, presenter }), { status: 'unavailable', reason: 'item_refused', row: 1, reasonCode }, JSON.stringify(answer));
    assert.equal(calls.length, 2, 'no row after the refused one');
    assert.ok(!queries.some(isRecheck));
  }
  // An answer that is a promise; a presenter that throws rejects the page (its transaction is rolled back).
  const later = { ...PLAIN, present: async () => ({ status: 'deliver', item: 'later' }) };
  assert.deepEqual((await listPage(scripted((q) => (isPage(q) || isRecheck(q) ? page : [])).db, CASES, principals, { ...REQUEST, presenter: later })).items, ['later', 'later', 'later']);
  const throwing = { ...PLAIN, present: () => { throw new Error('presenter failed'); } };
  await assert.rejects(listPage(scripted((q) => (isPage(q) || isRecheck(q) ? page : [])).db, CASES, principals, { ...REQUEST, presenter: throwing }), /presenter failed/);
  // The presenter is called as a method of itself.
  const own = { ...PLAIN, tag: 'mine', present() { return { status: 'deliver', item: this.tag }; } };
  assert.deepEqual((await listPage(scripted((q) => (isPage(q) || isRecheck(q) ? page : [])).db, CASES, principals, { ...REQUEST, presenter: own })).items, ['mine', 'mine', 'mine']);
});

test('listPage: once the presenter\'s signal aborts, the page is refused (aborted) and no cursor is made', async () => {
  const { principals } = principalsOf('agent-1', ['t1.p1']);
  const page = [row('c-1'), row('c-2'), row('c-3')];
  // Aborted before: nothing but the context.
  const before = scripted((q) => (isPage(q) || isRecheck(q) ? page : []));
  assert.deepEqual(await listPage(before.db, CASES, principals, { ...REQUEST, presenter: { ...PLAIN, signal: { aborted: true } } }), { status: 'unavailable', reason: 'aborted' });
  assert.equal(before.queries.length, 1);
  // Aborted while the second row is presented: no confirmation.
  const signal = { aborted: false };
  const during = scripted((q) => (isPage(q) || isRecheck(q) ? page : []));
  const presenter = { ...PLAIN, signal, present: ({ source, row: at }) => { if (at === 1) signal.aborted = true; return { status: 'deliver', item: source.id }; } };
  assert.deepEqual(await listPage(during.db, CASES, principals, { ...REQUEST, limit: 2, presenter }), { status: 'unavailable', reason: 'aborted' });
  assert.ok(!during.queries.some(isRecheck));
  // Aborted during the confirmation: no cursor.
  const late = { aborted: false };
  const confirm = scripted((q) => { if (isRecheck(q)) late.aborted = true; return isPage(q) || isRecheck(q) ? page : []; });
  assert.deepEqual(await listPage(confirm.db, CASES, principals, { ...REQUEST, limit: 2, presenter: { ...PLAIN, signal: late } }), { status: 'unavailable', reason: 'aborted' });
  assert.ok(!confirm.queries.some((q) => /^insert into/.test(q.sql)));
  // Aborted while the cursor is made: the page's transaction is rolled back (the record is not kept).
  const making = { aborted: false };
  const cursor = scripted((q) => { if (/^insert into/.test(q.sql)) making.aborted = true; return isPage(q) || isRecheck(q) ? page : []; });
  assert.deepEqual(await listPage(cursor.db, CASES, principals, { ...REQUEST, limit: 2, presenter: { ...PLAIN, signal: making } }), { status: 'unavailable', reason: 'aborted' });
  assert.ok(cursor.queries.some((q) => /^insert into/.test(q.sql)));
  assert.deepEqual(cursor.ends, ['rollback']);
  // Aborted while the transaction commits: the page and its cursor are not handed out.
  const committing = { aborted: false };
  const commit = scripted((q) => (isPage(q) || isRecheck(q) ? page : []));
  commit.ends.onCommit = () => { committing.aborted = true; };
  assert.deepEqual(await listPage(commit.db, CASES, principals, { ...REQUEST, limit: 2, presenter: { ...PLAIN, signal: committing } }), { status: 'unavailable', reason: 'aborted' });
  assert.deepEqual([...commit.ends], ['commit']);
  // Not aborted: committed and handed out.
  const plain = scripted((q) => (isPage(q) || isRecheck(q) ? page : []));
  const handed = await listPage(plain.db, CASES, principals, { ...REQUEST, limit: 2, presenter: { ...PLAIN, signal: { aborted: false } } });
  assert.equal(handed.status, 'ok');
  assert.ok(handed.nextCursor !== undefined);
  assert.deepEqual(plain.ends, ['commit']);
});

test('listPage: filters at most once by name, only on fields the presenter shows; the cursor is bound to them sorted by name', async () => {
  const { principals } = principalsOf('agent-1', ['t1.p1']);
  const TWO = { ...CASES, filters: { ...CASES.filters, owner: { field: 'internalNote', attribute: 'ownerId' } } };
  const page = [row('c-1'), row('c-2'), row('c-3')];
  // The same name twice.
  assert.deepEqual(await listPage(none, TWO, principals, { ...REQUEST, filters: [{ name: 'status', value: 'open' }, { name: 'status', value: 'closed' }] }), { status: 'unsupported', reason: 'filter' });
  // A field the items do not show as stored (removed, masked or blocked by the read profile).
  const hiding = { ...PLAIN, shownFields: ['id', 'title', 'status'] };
  assert.deepEqual(await listPage(none, TWO, principals, { ...REQUEST, presenter: hiding, filters: [{ name: 'owner', value: 'emp-3' }] }), { status: 'unsupported', reason: 'filter_not_shown' });
  assert.deepEqual(await listPage(none, TWO, principals, { ...REQUEST, presenter: { ...PLAIN, shownFields: ['id'] }, filters: [{ name: 'status', value: 'open' }] }), { status: 'unsupported', reason: 'filter_not_shown' });
  // Shown: the filter goes to the page.
  const shown = scripted((q) => (isPage(q) || isRecheck(q) ? page : []));
  assert.equal((await listPage(shown.db, TWO, principals, { ...REQUEST, filters: [{ name: 'owner', value: 'emp-3' }] })).status, 'ok');
  // The cursor's filter key does not depend on the order of the filters.
  const keyOf = async (filters) => {
    const { db, queries } = scripted((q) => (isPage(q) || isRecheck(q) ? page : []));
    const r = await listPage(db, TWO, principals, { ...REQUEST, limit: 2, filters });
    assert.equal(r.status, 'ok');
    assert.ok(r.nextCursor !== undefined);
    return queries.find((q) => /^insert into/.test(q.sql)).parameters[8];
  };
  const ab = await keyOf([{ name: 'status', value: 'open' }, { name: 'owner', value: 'emp-3' }]);
  assert.equal(ab, JSON.stringify([['owner', 'emp-3'], ['status', 'open']]));
  assert.equal(await keyOf([{ name: 'owner', value: 'emp-3' }, { name: 'status', value: 'open' }]), ab);
});

test('checkListResource: a malformed descriptor is listed without a query', async () => {
  assert.deepEqual(await checkListResource(none, { ...CASES, table: 'Cases' }), { status: 'mismatch', problems: ['table_name'] });
  assert.deepEqual(await checkListResource(none, { ...CASES, versionColumn: 'a b' }), { status: 'mismatch', problems: ['column_name'] });
  assert.deepEqual(await checkListResource(none, { ...CASES, filters: { s: { field: '', attribute: 'status' } } }), { status: 'mismatch', problems: ['filter'] });
  assert.deepEqual(await checkListResource(none, CASES, { schema: 'Public' }), { status: 'mismatch', problems: ['table_name'] });
});

test('REL-14 R-40: the lookahead must agree with the plan even though only page items are presented', async () => {
  const { principals } = principalsOf('emp-3', ['t1.p1'], ['employee']);
  const rows = [row('c-1'), row('c-2', { assignee: 'emp-4' })];
  const { db, queries } = scripted(q => isPage(q) || isRecheck(q) ? rows : []);
  const { presenter, calls } = recording(PLAIN.present);
  const result = await listPage(db, CASES, principals, { ...REQUEST, principalId: 'emp-3', limit: 1, presenter });
  assert.deepEqual(result, { status: 'unavailable', reason: 'row_refused' });
  assert.deepEqual(calls.map(c => c.source.id), ['c-1']);
  assert.ok(!queries.some(q => isRecheck(q) || /^insert into/.test(q.sql)));
});

test('REL-14 R-40: a changing or missing lookahead exhausts one retry without a cursor', async () => {
  for (const fresh of [[row('c-1'), row('c-2', { rev: '2' })], [row('c-1')]]) {
    const { principals } = principalsOf('agent-1', ['t1.p1']);
    const { db, queries } = scripted(q => isPage(q) ? [row('c-1'), row('c-2')] : isRecheck(q) ? fresh : []);
    const { presenter, calls } = recording(PLAIN.present);
    const result = await listPage(db, CASES, principals, { ...REQUEST, limit: 1, presenter });
    assert.deepEqual(result, { status: 'unavailable', reason: 'stale' });
    assert.deepEqual(calls.map(c => c.source.id), ['c-1', 'c-1']);
    assert.deepEqual(queries.filter(isRecheck).map(q => q.parameters[1]), [['c-1', 'c-2'], ['c-1', 'c-2']]);
    assert.ok(!queries.some(q => /^insert into/.test(q.sql)));
  }
});
