// I3-02a: Shadow Evaluation and Dual Enforcement on a real PostgreSQL, against a stand-in of an
// existing business host (pg-shadow.mjs; DOC-01 D17, ADR-054, ADR-045; INV-01, INV-11, INV-12, INV-14).
// Not part of `pnpm test`: run with `pnpm run test:postgres`.
//
//   - the composition: shadow answers with the host's outcome, dual with the AND of both; never OR;
//   - the host's rule in its two forms (one row, the list's clause) selects the same rows;
//   - shadow: every read, list and update answers and commits exactly as the host alone; a difference
//     is recorded exactly where the outcomes (or, both allowing, the field names) differ, without any
//     value of a row; AccessKit failing (an exception, a failed SQL statement in the host's
//     transaction) changes nothing but the record (`error`); the update writes no receipt or event;
//   - dual: allowed exactly when both allow, with their common fields; the list is the intersection,
//     composed in SQL before LIMIT; AccessKit failing refuses;
//   - the host's own data (an assignment) moves the principal's epoch: a dual cursor is refused after it;
//   - dual read: a revocation or a ticket change committed between the decision and the confirmation
//     is decided again; the shadow list compares the plan only with rows at the version decided;
//   - update: AccessKit's allow covers the change only with every changed field.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { authorize, compilePolicy } from '@accesskit/core';
import { createCaslProvider } from '@accesskit/provider-casl';
import { attributesOf, withAuthzContext } from '@accesskit/plan-kysely';
import { catalog, catalogRef, policy } from '../../../test/support/fixtures.mjs';
import { SCHEMA, TICKET_MAPPING, grantsTo, snapshotOf } from './pg-host.mjs';
import { CURSOR_SCHEMA, cursorGrantsTo } from './pg-cursor.mjs';
import { LIST_SCHEMA, listPage } from './pg-list.mjs';
import { HOST_SCHEMA, admits, differenceOf, dualUpdate, hostCheck, hostGrantsTo, hostListClause, listTickets, readTicket, shadowCounts, shadowUpdate } from './pg-shadow.mjs';
import { connect, createDatabase, createRole } from './pg-support.mjs';
import { createObserver, kindOf, summarize } from './observation.mjs';

const DATABASE = 'i302a_shadow';
const APP = 'ak_shadow_app';
const T = { timeout: 60000 };
const compiled = (() => {
  const r = compilePolicy(policy, { id: policy.id, revision: policy.revision, digest: 'sha256:test-policy', semanticsVersion: 'strict/1' }, catalog, catalogRef, createCaslProvider());
  assert.equal(r.status, 'ok');
  return r.compiled;
})();
const HOST_FIELDS = ['id', 'title', 'status'];
const COLUMN_FIELDS = new Set(HOST_FIELDS);

let owner;
let appPassword;
const opened = [];
const app = () => {
  const db = connect({ database: DATABASE, user: APP, password: appPassword, max: 1 });
  opened.push(db);
  return db;
};
const PRINCIPALS = [
  ['agent-1', 'human', 'org-a', 'agent'],
  ['emp-3', 'human', 'org-a', 'employee'],
  ['emp-4', 'human', 'org-a', 'employee'],
  ['auditor-1', 'human', 'org-a', 'auditor'],
  ['svc-l1', 'service', 'org-a', 'l1-responder'],
  ['agent-b', 'human', 'org-b', 'agent'],
];
const READERS = ['agent-1', 'emp-3', 'auditor-1', 'svc-l1'];
const pad = (n) => String(n).padStart(3, '0');
const STATUSES = ['open', 'resolved', 'closed'];

before(async () => {
  owner = await createDatabase(DATABASE);
  appPassword = await createRole(owner, APP, 'nosuperuser nobypassrls');
  for (const s of [...SCHEMA, ...CURSOR_SCHEMA, ...LIST_SCHEMA, ...HOST_SCHEMA, ...grantsTo(APP), ...cursorGrantsTo(APP), ...hostGrantsTo(APP)]) await sql.raw(s).execute(owner);
  await sql`insert into tenants (tenant_id) values ('org-a'), ('org-b')`.execute(owner);
  for (const [id, kind, tenant, role] of PRINCIPALS) {
    await sql`insert into principals (id, kind, active) values (${id}, ${kind}, true)`.execute(owner);
    await sql`insert into memberships (principal_id, tenant_id, active) values (${id}, ${tenant}, true)`.execute(owner);
    await sql`insert into role_assignments (principal_id, tenant_id, role) values (${id}, ${tenant}, ${role})`.execute(owner);
  }
  for (let i = 0; i < 60; i++) {
    await sql`insert into tickets (tenant_id, id, owner_id, restricted, status, title, priority)
      values ('org-a', ${`t-${pad(i)}`}, ${`emp-${i % 7}`}, ${i % 10 === 0}, ${STATUSES[i % 3]}, ${`ticket title ${i}`}, ${1 + (i % 4)})`.execute(owner);
  }
  for (let i = 0; i < 5; i++) {
    await sql`insert into tickets (tenant_id, id, owner_id, restricted, status, title, priority) values ('org-b', ${`t-${pad(i)}`}, 'emp-3', false, 'open', ${`other title ${i}`}, 1)`.execute(owner);
  }
  // The host's own data: emp-3 is assigned two tickets it does not own (one restricted).
  for (const id of ['t-001', 't-010']) await sql`insert into ticket_assignees (tenant_id, ticket_id, principal_id) values ('org-a', ${id}, 'emp-3')`.execute(owner);
});
after(async () => {
  for (const db of opened) await db.destroy();
  await owner?.destroy();
});

const policyEpochOf = async (tenantId) => Number((await sql`select policy_epoch from tenants where tenant_id = ${tenantId}`.execute(owner)).rows[0].policy_epoch);
const rowsOf = async (tenantId) => (await sql`select * from tickets where tenant_id = ${tenantId} order by id collate "C"`.execute(owner)).rows;
const byteOrder = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
/** AccessKit alone, outside the paths under test: its outcome ('allow' or not) and its fields within the host's columns. */
function accessKitOf(principal, row, action) {
  const d = authorize(compiled, {
    principal,
    resource: { type: 'Ticket', id: row.id, tenantId: row.tenant_id, version: String(row.version), attributes: attributesOf(row, TICKET_MAPPING) },
    action,
    expectedAccessEpoch: principal.accessEpoch,
  });
  return { allow: d.outcome === 'allow', fields: d.outcome === 'allow' ? [...d.fields] : [] };
}
/** The host alone (its own check, on the owner's connection in the tenant). */
const hostOf = (principal, row, action) => withAuthzContext(owner, { 'accesskit.tenant_id': row.tenant_id }, (t) => hostCheck(t, { principal, action, row }));
const project = (row, fields) => Object.fromEntries(fields.filter((f) => COLUMN_FIELDS.has(f)).map((f) => [f, row[f]]));
/** The difference a record must carry, by outcome kind (allow or not) and field names. */
const shapeOf = (r) => ({ resourceId: r.resourceId, accesskitAllows: r.accesskit === 'allow', host: r.host, fields: r.fields });
const recorder = () => {
  const entries = [];
  return { entries, record: (e) => entries.push(structuredClone(e)) };
};
/** No value of a row in a record: no title, status value or priority of any ticket. */
async function assertNoValues(entries) {
  const values = new Set();
  for (const r of [...(await rowsOf('org-a')), ...(await rowsOf('org-b'))]) values.add(r.title), values.add(r.status);
  const strings = [];
  const walk = (v) => (typeof v === 'string' ? strings.push(v) : v !== null && typeof v === 'object' ? Object.values(v).forEach(walk) : undefined);
  entries.forEach(walk);
  assert.deepEqual(strings.filter((s) => values.has(s)), [], 'a record carries no value of a row');
  for (const e of entries) {
    const keys = Object.keys(e).filter((k) => !['path', 'mode', 'resourceType', 'resourceId', 'principalId', 'action', 'accesskit', 'host', 'fields', 'plan_mismatch', 'planSelects'].includes(k));
    assert.deepEqual(keys, [], 'only the record\'s own keys');
  }
}

test('composition: shadow answers with the host\'s outcome, dual with the AND; never OR', () => {
  const outcomes = ['allow', 'DENIED_BY_MANDATORY', 'deny', 'error'];
  for (const accesskit of outcomes) {
    for (const host of ['allow', 'deny', 'error']) {
      assert.equal(admits('shadow', { accesskit, host }), host === 'allow');
      assert.equal(admits('off', { accesskit, host }), host === 'allow');
      assert.equal(admits('dual', { accesskit, host }), accesskit === 'allow' && host === 'allow');
    }
  }
  assert.throws(() => admits('or', { accesskit: 'allow', host: 'allow' }), TypeError);
  assert.throws(() => admits(undefined, { accesskit: 'allow', host: 'allow' }), TypeError);
  assert.equal(differenceOf({ accesskit: 'allow', host: 'allow', accesskitFields: ['id', 'title'], hostFields: ['title', 'id'] }), undefined);
  assert.deepEqual(differenceOf({ accesskit: 'allow', host: 'deny' }), { accesskit: 'allow', host: 'deny' });
  assert.deepEqual(differenceOf({ accesskit: 'error', host: 'allow' }), { accesskit: 'error', host: 'allow' });
  assert.equal(differenceOf({ accesskit: 'error', host: 'deny' }), undefined, 'both refuse: no difference of outcome');
  assert.deepEqual(differenceOf({ accesskit: 'allow', host: 'allow', accesskitFields: ['id', 'title'], hostFields: ['id', 'title', 'status'] }),
    { accesskit: 'allow', host: 'allow', fields: { accesskitOnly: [], hostOnly: ['status'] } });
});

test('the host\'s rule: its check of one row and its list clause select the same rows, for each principal', T, async () => {
  const db = app();
  for (const principalId of [...READERS, 'emp-4']) {
    const rows = await rowsOf('org-a');
    const principal = await snapshotOf(owner, principalId, 'org-a');
    const byCheck = [];
    for (const row of rows) if ((await hostOf(principal, row, 'read')) === 'allow') byCheck.push(row.id);
    const byClause = await withAuthzContext(db, { 'accesskit.tenant_id': 'org-a' }, async (t) => (await sql`select id from tickets
      where tenant_id = 'org-a' and ${hostListClause({ principal, action: 'read' })} order by id collate "C"`.execute(t)).rows.map((r) => r.id));
    assert.deepEqual(byClause, byCheck, principalId);
  }
  // Each principal kind shows something on each side, so the comparisons below have differences.
  assert.equal(hostListClause({ principal: await snapshotOf(owner, 'agent-1', 'org-a'), action: 'update' }), undefined);
});

test('read: shadow answers exactly as the host alone and records exactly the differences; dual allows exactly when both allow', T, async () => {
  const db = app();
  const policyEpoch = await policyEpochOf('org-a');
  const ids = [...(await rowsOf('org-a')).map((r) => r.id), 'missing-1'];
  let differences = 0;
  for (const principalId of READERS) {
    const principal = await snapshotOf(owner, principalId, 'org-a');
    const shadow = recorder();
    const dual = recorder();
    const want = [];
    for (const id of ids) {
      const row = (await rowsOf('org-a')).find((r) => r.id === id);
      const host = row === undefined ? 'deny' : await hostOf(principal, row, 'read');
      const ak = row === undefined ? { allow: false, fields: [] } : accessKitOf(principal, row, 'read');
      const diff = row === undefined ? undefined : differenceOf({ accesskit: ak.allow ? 'allow' : 'no', host, accesskitFields: ak.fields, hostFields: host === 'allow' ? HOST_FIELDS : [] });
      if (diff !== undefined) want.push(shapeOf({ resourceId: id, ...diff }));

      const s = await readTicket(db, { mode: 'shadow', compiled, policyEpoch, tenantId: 'org-a', principalId, id, recordDifference: shadow.record });
      assert.deepEqual(s, host === 'allow' ? { status: 'ok', item: project(row, HOST_FIELDS) } : { status: 'not_found' }, `${principalId} ${id} shadow`);
      const d = await readTicket(db, { mode: 'dual', compiled, policyEpoch, tenantId: 'org-a', principalId, id, recordDifference: dual.record });
      assert.deepEqual(d, host === 'allow' && ak.allow ? { status: 'ok', item: project(row, ak.fields) } : { status: 'not_found' }, `${principalId} ${id} dual`);
    }
    assert.deepEqual(shadow.entries.map(shapeOf), want, `${principalId}: shadow records`);
    assert.deepEqual(dual.entries.map(shapeOf), want, `${principalId}: dual records the same differences`);
    assert.ok(shadow.entries.every((e) => e.mode === 'shadow' && e.path === 'read' && e.principalId === principalId && e.resourceType === 'Ticket'));
    await assertNoValues([...shadow.entries, ...dual.entries]);
    differences += want.length;
  }
  assert.ok(differences > 0);
  // Each kind of difference is present: host only (agent on restricted, emp-3 on its assignment),
  // AccessKit only (auditor), and fields (L1: the host also shows status).
  const kinds = async (principalId, id) => {
    const r = recorder();
    await readTicket(db, { mode: 'shadow', compiled, policyEpoch, tenantId: 'org-a', principalId, id, recordDifference: r.record });
    return r.entries.map(shapeOf)[0];
  };
  assert.deepEqual(await kinds('agent-1', 't-000'), { resourceId: 't-000', accesskitAllows: false, host: 'allow', fields: undefined });
  assert.deepEqual(await kinds('emp-3', 't-001'), { resourceId: 't-001', accesskitAllows: false, host: 'allow', fields: undefined });
  assert.deepEqual(await kinds('auditor-1', 't-008'), { resourceId: 't-008', accesskitAllows: true, host: 'deny', fields: undefined });
  assert.deepEqual(await kinds('svc-l1', 't-003'), { resourceId: 't-003', accesskitAllows: true, host: 'allow', fields: { accesskitOnly: [], hostOnly: ['status'] } });
});

test('AccessKit failing (an exception, a failed SQL statement) changes nothing in shadow and refuses in dual', T, async () => {
  const db = app();
  const policyEpoch = await policyEpochOf('org-a');
  const failures = {
    throws: async () => { throw new Error('accesskit failed'); },
    // A failed statement in the host's transaction: without the savepoint the transaction would be aborted.
    sql: async (t) => { await sql`select 1 / 0`.execute(t); },
    shape: async () => ({ outcome: undefined }),
  };
  for (const [name, accesskit] of Object.entries(failures)) {
    for (const principalId of ['agent-1', 'emp-3']) {
      const principal = await snapshotOf(owner, principalId, 'org-a');
      for (const row of (await rowsOf('org-a')).slice(0, 12)) {
        const host = await hostOf(principal, row, 'read');
        const shadow = recorder();
        const s = await readTicket(db, { mode: 'shadow', compiled, policyEpoch, tenantId: 'org-a', principalId, id: row.id, recordDifference: shadow.record, accesskit });
        assert.deepEqual(s, host === 'allow' ? { status: 'ok', item: project(row, HOST_FIELDS) } : { status: 'not_found' }, `${name} ${principalId} ${row.id}`);
        assert.deepEqual(shadow.entries.map((e) => [e.accesskit, e.host]), host === 'allow' ? [['error', 'allow']] : []);
        const d = await readTicket(db, { mode: 'dual', compiled, policyEpoch, tenantId: 'org-a', principalId, id: row.id, recordDifference: () => {}, accesskit });
        assert.deepEqual(d, { status: 'not_found' }, `${name} dual`);
      }
    }
    // The list: the same page as the host alone; every row recorded as an AccessKit error.
    const r = recorder();
    const page = await listTickets(db, { mode: 'shadow', compiled, policyEpoch, tenantId: 'org-a', principalId: 'agent-1', limit: 20, recordDifference: r.record, accesskit });
    const baseline = await listTickets(db, { mode: 'shadow', compiled, policyEpoch, tenantId: 'org-a', principalId: 'agent-1', limit: 20, recordDifference: () => {} });
    assert.deepEqual(page, baseline, `${name}: list`);
    assert.ok(r.entries.length === 20 && r.entries.every((e) => e.accesskit === 'error' && e.host === 'allow'));
  }
});

test('list: shadow pages are the host\'s own, with each row\'s difference; dual is the intersection, composed in SQL', T, async () => {
  const db = app();
  const policyEpoch = await policyEpochOf('org-a');
  for (const principalId of READERS) {
    const principal = await snapshotOf(owner, principalId, 'org-a');
    const rows = await rowsOf('org-a');
    const hostIds = [];
    const bothIds = [];
    const want = [];
    for (const row of rows) {
      const host = await hostOf(principal, row, 'read');
      const ak = accessKitOf(principal, row, 'read');
      if (host === 'allow') {
        hostIds.push(row.id);
        const diff = differenceOf({ accesskit: ak.allow ? 'allow' : 'no', host, accesskitFields: ak.fields, hostFields: HOST_FIELDS });
        if (diff !== undefined) want.push(shapeOf({ resourceId: row.id, ...diff }));
        if (ak.allow) bothIds.push(row.id);
      }
    }
    hostIds.sort(byteOrder);
    bothIds.sort(byteOrder);

    const r = recorder();
    const shadowIds = [];
    let afterId;
    for (let n = 0; n < 20; n++) {
      const page = await listTickets(db, { mode: 'shadow', compiled, policyEpoch, tenantId: 'org-a', principalId, after: afterId, limit: 7, recordDifference: r.record });
      assert.equal(page.status, 'ok');
      for (const item of page.items) assert.deepEqual(Object.keys(item), HOST_FIELDS);
      shadowIds.push(...page.items.map((i) => i.id));
      if (page.next === undefined) break;
      afterId = page.next;
    }
    assert.deepEqual(shadowIds, hostIds, `${principalId}: shadow list is the host's`);
    assert.deepEqual(r.entries.filter((e) => !e.plan_mismatch).map(shapeOf).sort((a, b) => byteOrder(a.resourceId, b.resourceId)), want, `${principalId}: list records`);
    assert.deepEqual(r.entries.filter((e) => e.plan_mismatch), [], `${principalId}: the plan's clause and authorize agree`);
    await assertNoValues(r.entries);

    const dualIds = [];
    let cursor;
    for (let n = 0; n < 20; n++) {
      const page = await listTickets(db, { mode: 'dual', compiled, policyEpoch, tenantId: 'org-a', principalId, cursor, limit: 7 });
      if (bothIds.length === 0) {
        assert.ok(page.status === 'ok' || page.status === 'empty', JSON.stringify(page));
        if (page.status === 'empty') break;
      } else {
        assert.equal(page.status, 'ok', JSON.stringify(page));
      }
      dualIds.push(...page.items.map((i) => i.id));
      // Every row of a full page is one both allow: the page is filled before LIMIT, not filtered after it.
      if (page.nextCursor !== undefined) assert.equal(page.items.length, 7);
      if (page.nextCursor === undefined) break;
      cursor = page.nextCursor;
    }
    assert.deepEqual(dualIds, bothIds, `${principalId}: dual list is the intersection`);
  }
});

test('the host\'s data moves the epoch: an assignment added or removed changes the principal\'s epoch; a dual cursor is refused after it', T, async () => {
  const db = app();
  const policyEpoch = await policyEpochOf('org-a');
  const epochOf = async () => (await snapshotOf(owner, 'emp-4', 'org-a')).accessEpoch;
  const first = await listPage(db, { compiled, policyEpoch, tenantId: 'org-a', principalId: 'emp-4', limit: 3, host: (principal) => hostListClause({ principal, action: 'read' }) });
  assert.equal(first.status, 'ok', JSON.stringify(first));
  assert.ok(first.nextCursor !== undefined);
  // A cursor of the dual list is not one of the list without the host's clause.
  const plain = await listPage(db, { compiled, policyEpoch, tenantId: 'org-a', principalId: 'emp-4', limit: 3, cursor: first.nextCursor });
  assert.equal(plain.status, 'invalid_cursor');

  const before = await epochOf();
  await sql`insert into ticket_assignees (tenant_id, ticket_id, principal_id) values ('org-a', 't-005', 'emp-4')`.execute(owner);
  const added = await epochOf();
  assert.notEqual(added, before);
  const again = await listPage(db, { compiled, policyEpoch, tenantId: 'org-a', principalId: 'emp-4', limit: 3, cursor: first.nextCursor, host: (principal) => hostListClause({ principal, action: 'read' }) });
  assert.equal(again.status, 'invalid_cursor', JSON.stringify(again));
  // Shadow: the host now shows the assigned ticket; AccessKit does not know the assignment (a difference).
  const r = recorder();
  assert.equal((await readTicket(db, { mode: 'shadow', compiled, policyEpoch, tenantId: 'org-a', principalId: 'emp-4', id: 't-005', recordDifference: r.record })).status, 'ok');
  assert.deepEqual(r.entries.map(shapeOf), [{ resourceId: 't-005', accesskitAllows: false, host: 'allow', fields: undefined }]);
  assert.deepEqual(await readTicket(db, { mode: 'dual', compiled, policyEpoch, tenantId: 'org-a', principalId: 'emp-4', id: 't-005', recordDifference: () => {} }), { status: 'not_found' });

  await assert.rejects(sql`update ticket_assignees set principal_id = 'emp-3' where ticket_id = 't-005'`.execute(owner), /never changed/);
  await sql`delete from ticket_assignees where tenant_id = 'org-a' and ticket_id = 't-005' and principal_id = 'emp-4'`.execute(owner);
  assert.notEqual(await epochOf(), added);
  // The application role reads assignments only in its tenant.
  const other = await withAuthzContext(db, { 'accesskit.tenant_id': 'org-b' }, async (t) => (await sql`select count(*)::int as n from ticket_assignees`.execute(t)).rows[0].n);
  assert.equal(other, 0);
});

test('update: shadow commits exactly what the host decides and writes no receipt or event; dual needs both, with AccessKit\'s receipt', T, async () => {
  const db = app();
  const policyEpoch = await policyEpochOf('org-a');
  const ticket = async (id) => (await sql`select version::int as version, status from tickets where tenant_id = 'org-a' and id = ${id}`.execute(owner)).rows[0];
  const count = async () => (await sql`select (select count(*) from operation_receipts)::int as r, (select count(*) from audit_outbox)::int as e`.execute(owner)).rows[0];
  // t-005 closed (host refuses, AccessKit allows); t-030 restricted and open (host allows, AccessKit's
  // mandatory deny); t-004 resolved (both allow); t-020 restricted and closed (both refuse).
  const cases = { 't-005': ['deny', false], 't-030': ['allow', false], 't-004': ['allow', true], 't-020': ['deny', false] };
  const principal = await snapshotOf(owner, 'agent-1', 'org-a');
  for (const [id, [host]] of Object.entries(cases)) {
    assert.equal(await hostOf(principal, (await rowsOf('org-a')).find((r) => r.id === id), 'update'), host, id);
  }

  // shadow
  const counted = await count();
  const shadow = recorder();
  for (const [id, [host]] of Object.entries(cases)) {
    const before = await ticket(id);
    const r = await shadowUpdate(db, { compiled, policyEpoch, tenantId: 'org-a', principalId: 'agent-1', id, status: 'resolved', recordDifference: shadow.record });
    assert.equal(r.status, host === 'allow' ? 'committed' : 'denied', id);
    assert.equal((await ticket(id)).version, host === 'allow' ? before.version + 1 : before.version);
  }
  // AccessKit failing in the host's transaction: the host's write still commits.
  const failed = recorder();
  const v = (await ticket('t-004')).version;
  const r = await shadowUpdate(db, { compiled, policyEpoch, tenantId: 'org-a', principalId: 'agent-1', id: 't-004', status: 'open', recordDifference: failed.record, accesskit: async (t) => { await sql`select 1 / 0`.execute(t); } });
  assert.deepEqual(r, { status: 'committed', version: v + 1 });
  assert.deepEqual(failed.entries.map((e) => [e.accesskit, e.host]), [['error', 'allow']]);
  assert.deepEqual(await count(), counted, 'shadow writes no receipt and no event');
  assert.deepEqual(shadow.entries.map((e) => [e.resourceId, e.accesskit === 'allow', e.host]).sort(), [['t-005', true, 'deny'], ['t-030', false, 'allow']]);
  await assertNoValues([...shadow.entries, ...failed.entries]);

  // dual (t-030 is resolved now: still restricted)
  let n = 0;
  const dual = recorder();
  const run = async (id, accesskit) => {
    const fresh = await snapshotOf(owner, 'agent-1', 'org-a');
    const t = await ticket(id);
    n++;
    return dualUpdate(db, {
      compiled, policyEpoch, recordDifference: dual.record, accesskit,
      tenantId: 'org-a', id, principalId: 'agent-1', accessEpoch: fresh.accessEpoch, version: String(t.version), changes: { status: 'open' },
      operation: { operationId: `op-${n}`, purpose: 'ticket.update', fingerprint: `sha256:${n}` },
      record: { decisionId: `decision-${n}`, eventId: `event-${n}`, at: new Date().toISOString() },
    });
  };
  assert.equal((await run('t-005')).status, 'denied', 'closed: the host refuses');
  assert.equal((await run('t-030')).status, 'denied', 'restricted: AccessKit refuses');
  assert.equal((await run('t-020')).status, 'denied');
  assert.equal((await run('t-004', async () => { throw new Error('accesskit failed'); })).status, 'denied', 'AccessKit failing refuses');
  const ok = await run('t-004');
  assert.equal(ok.status, 'committed', JSON.stringify(ok));
  assert.deepEqual(await count(), { r: counted.r + 1, e: counted.e + 1 }, 'dual: AccessKit\'s receipt and event for the one commit');
  assert.deepEqual(dual.entries.map((e) => [e.resourceId, e.accesskit === 'allow', e.host]),
    [['t-005', true, 'deny'], ['t-030', false, 'allow'], ['t-004', false, 'allow']]);
  assert.equal(dual.entries.at(-1).accesskit, 'error');
});

test('dual read: a revocation committed after the decision and before the confirmation is not answered on the old decision', T, async () => {
  const db = app();
  const policyEpoch = await policyEpochOf('org-a');
  // emp-4 owns t-011 (not restricted): both allow.
  const allowed = await readTicket(db, { mode: 'dual', compiled, policyEpoch, tenantId: 'org-a', principalId: 'emp-4', id: 't-011', recordDifference: () => {} });
  assert.equal(allowed.status, 'ok');
  let calls = 0;
  const accesskit = async (_t, principal, row) => {
    calls++;
    // The membership is deactivated and committed while the read is between its decision and its confirmation.
    if (calls === 1) await sql`update memberships set active = false where principal_id = 'emp-4' and tenant_id = 'org-a'`.execute(owner);
    const d = accessKitOf(principal, row, 'read');
    return { outcome: d.allow ? 'allow' : 'deny', fields: d.fields };
  };
  try {
    const r = await readTicket(db, { mode: 'dual', compiled, policyEpoch, tenantId: 'org-a', principalId: 'emp-4', id: 't-011', recordDifference: () => {}, accesskit });
    assert.deepEqual(r, { status: 'not_found' });
    assert.equal(calls, 2, 'decided again on the new snapshot');
  } finally {
    await sql`update memberships set active = true where principal_id = 'emp-4' and tenant_id = 'org-a'`.execute(owner);
  }
});

test('dual read: a ticket change committed after the decision and before the confirmation is not answered on the old row (PR #43 review)', T, async () => {
  const db = app();
  const policyEpoch = await policyEpochOf('org-a');
  // svc-l1 reads open tickets on both sides; t-003 is open and not restricted.
  assert.equal((await readTicket(db, { mode: 'dual', compiled, policyEpoch, tenantId: 'org-a', principalId: 'svc-l1', id: 't-003', recordDifference: () => {} })).status, 'ok');
  let calls = 0;
  const accesskit = async (_t, principal, row) => {
    calls++;
    // The ticket is closed and committed between the decision and the confirmation: no epoch moves.
    if (calls === 1) await sql`update tickets set status = 'closed', version = version + 1 where tenant_id = 'org-a' and id = 't-003'`.execute(owner);
    const d = accessKitOf(principal, row, 'read');
    return { outcome: d.allow ? 'allow' : 'deny', fields: d.fields };
  };
  try {
    const r = await readTicket(db, { mode: 'dual', compiled, policyEpoch, tenantId: 'org-a', principalId: 'svc-l1', id: 't-003', recordDifference: () => {}, accesskit });
    assert.deepEqual(r, { status: 'not_found' });
    assert.equal(calls, 2, 'decided again on the closed ticket');
  } finally {
    await sql`update tickets set status = 'open', version = version + 1 where tenant_id = 'org-a' and id = 't-003'`.execute(owner);
  }
});

test('shadow list: a page row changed after the host read it is not compared with the plan on another state (no false plan_mismatch; PR #43 review)', T, async () => {
  const policyEpoch = await policyEpochOf('org-a');
  let changedId;
  const db = app().withPlugin({
    transformQuery: (a) => a.node,
    transformResult: async ({ result }) => {
      // After the host's page (rows with their titles), one open ticket on it is closed and committed.
      if (changedId === undefined && result.rows.length > 1 && result.rows.every((r) => 'title' in r)) {
        changedId = result.rows.find((r) => r.restricted !== true).id;
        await sql`update tickets set status = 'closed', version = version + 1 where tenant_id = 'org-a' and id = ${changedId}`.execute(owner);
      }
      return result;
    },
  });
  const r = recorder();
  try {
    const page = await listTickets(db, { mode: 'shadow', compiled, policyEpoch, tenantId: 'org-a', principalId: 'svc-l1', limit: 10, recordDifference: r.record });
    assert.ok(changedId !== undefined);
    // The host's page is its own read (the ticket as it was); AccessKit decided the same row.
    assert.equal(page.items.find((i) => i.id === changedId)?.status, 'open');
    assert.deepEqual(r.entries.filter((e) => e.plan_mismatch), []);
    assert.deepEqual(r.entries.filter((e) => e.resourceId === changedId).map(shapeOf), [{ resourceId: changedId, accesskitAllows: true, host: 'allow', fields: { accesskitOnly: [], hostOnly: ['status'] } }]);
  } finally {
    if (changedId !== undefined) await sql`update tickets set status = 'open', version = version + 1 where tenant_id = 'org-a' and id = ${changedId}`.execute(owner);
  }
});

test('update: AccessKit\'s allow covers the change only with every changed field (a policy narrowed to title; PR #43 review)', T, async () => {
  const db = app();
  const policyEpoch = await policyEpochOf('org-a');
  const narrowed = structuredClone(policy);
  narrowed.grants.find((g) => g.id === 'agent-update').fields = ['title'];
  const c = compilePolicy(narrowed, { id: narrowed.id, revision: narrowed.revision, digest: 'sha256:test-narrowed', semanticsVersion: 'strict/1' }, catalog, catalogRef, createCaslProvider());
  assert.equal(c.status, 'ok');
  const ticket = async (id) => (await sql`select version, status, title from tickets where tenant_id = 'org-a' and id = ${id}`.execute(owner)).rows[0];
  const dual = recorder();
  let n = 0;
  const run = async (id, changes) => {
    const fresh = await snapshotOf(owner, 'agent-1', 'org-a');
    n++;
    return dualUpdate(db, {
      compiled: c.compiled, policyEpoch, recordDifference: dual.record,
      tenantId: 'org-a', id, principalId: 'agent-1', accessEpoch: fresh.accessEpoch, version: (await ticket(id)).version, changes,
      operation: { operationId: `narrow-${n}`, purpose: 'ticket.update', fingerprint: `sha256:narrow-${n}` },
      record: { decisionId: `narrow-decision-${n}`, eventId: `narrow-event-${n}`, at: new Date().toISOString() },
    });
  };
  // t-007 is resolved and not restricted: the host allows the update.
  const before = await ticket('t-007');
  assert.equal((await run('t-007', { status: 'open' })).status, 'denied', 'status is not among AccessKit\'s fields');
  assert.equal((await run('t-007', { title: 'renamed', status: 'open' })).status, 'denied', 'one field outside refuses the whole change');
  assert.deepEqual(await ticket('t-007'), before);
  assert.equal((await run('t-007', { title: 'renamed' })).status, 'committed');
  assert.deepEqual(dual.entries.map((e) => [e.resourceId, e.accesskit, e.host]), [['t-007', 'fields', 'allow'], ['t-007', 'fields', 'allow']]);
  // shadow: the host's write commits; the difference is recorded.
  const shadow = recorder();
  assert.equal((await shadowUpdate(db, { compiled: c.compiled, policyEpoch, tenantId: 'org-a', principalId: 'agent-1', id: 't-007', status: 'resolved', recordDifference: shadow.record })).status, 'committed');
  assert.deepEqual(shadow.entries.map((e) => [e.resourceId, e.accesskit, e.host]), [['t-007', 'fields', 'allow']]);
});

test('shadow preserves reads, pages and a single committed update when difference delivery fails', async () => {
  const db = app();
  const options = { mode: 'shadow', compiled, policyEpoch: await policyEpochOf('org-a'), tenantId: 'org-a', principalId: 'agent-1',
    accesskit: async () => { throw new Error('evaluation unavailable'); } };
  const recordDifference = () => { throw new Error('recorder unavailable'); };
  const baseline = { ...options, recordDifference: () => {} };
  const id = 't-013';
  assert.deepEqual(await readTicket(db, { ...options, id, recordDifference }), await readTicket(db, { ...baseline, id }));
  assert.deepEqual(await listTickets(db, { ...options, limit: 2, recordDifference }), await listTickets(db, { ...baseline, limit: 2 }));
  const ticket = async () => (await sql`select version::int, status from tickets where tenant_id = 'org-a' and id = ${id}`.execute(owner)).rows[0];
  const before = await ticket();
  assert.deepEqual(await shadowUpdate(db, { ...options, id, status: 'resolved', recordDifference }), { status: 'committed', version: before.version + 1 });
  assert.deepEqual(await ticket(), { status: 'resolved', version: before.version + 1 });
});


test('shadow metrics count evaluation errors on a host denial and failed async deliveries per path', async () => {
  const db = app();
  const options = { mode: 'shadow', compiled, policyEpoch: await policyEpochOf('org-a'), tenantId: 'org-a',
    accesskit: async () => { throw new Error('unavailable'); },
    recordDifference: async () => { throw new Error('offline'); } };
  await new Promise(setImmediate);
  const before = shadowCounts();
  await readTicket(db, { ...options, principalId: 'auditor-1', id: 't-003' });
  await listTickets(db, { ...options, principalId: 'agent-1', limit: 2 });
  await shadowUpdate(db, { ...options, principalId: 'agent-1', id: 't-013', status: 'resolved' });
  await new Promise(setImmediate);
  const after = shadowCounts();
  for (const [path, evaluations, failures] of [['read', 1, 0], ['list', 2, 2], ['update', 1, 1]]) {
    assert.equal(after[path].evaluated - before[path].evaluated, evaluations);
    assert.equal(after[path].evaluationErrors - before[path].evaluationErrors, evaluations);
    assert.equal(after[path].recordFailures - before[path].recordFailures, failures);
    assert.equal(after[path].pendingRecords, 0);
  }
});

test('dual intersects both field grants on the same principal and row for a read and a page', async () => {
  const db = app();
  const id = 't-003';
  const principalId = 'svc-l1';
  // On this row L1 can see title only through AccessKit, and status only through the host.
  const hostReadFields = (principal, row) => principal.id === principalId && row.id === id ? ['id', 'status'] : HOST_FIELDS;
  const options = { compiled, policyEpoch: await policyEpochOf('org-a'), tenantId: 'org-a', principalId, hostReadFields, recordDifference() {} };
  const row = (await rowsOf('org-a')).find((r) => r.id === id);
  assert.equal(typeof row.title, 'string');
  assert.equal(row.status, 'open');
  assert.deepEqual((await readTicket(db, { ...options, mode: 'shadow', id })).item, { id, status: 'open' });
  assert.deepEqual((await readTicket(db, { ...options, mode: 'dual', id })).item, { id });
  const page = await listTickets(db, { ...options, mode: 'dual' });
  assert.equal(page.status, 'ok');
  assert.deepEqual(page.items.find((r) => r.id === id), { id });
  const other = page.items.find((r) => r.id !== id);
  assert.deepEqual(Object.keys(other).sort(), ['id', 'title']);
});

test('off (the baseline before AccessKit, I3-02c): answers and commits exactly as shadow, never evaluates AccessKit, records and counts nothing', T, async () => {
  const db = app();
  const policyEpoch = await policyEpochOf('org-a');
  let called = 0;
  const accesskit = async () => { called++; throw new Error('not evaluated in off'); };
  const before = shadowCounts();
  const r = recorder();
  for (const principalId of READERS) {
    for (const row of (await rowsOf('org-a')).slice(0, 15)) {
      const off = await readTicket(db, { mode: 'off', compiled, policyEpoch, tenantId: 'org-a', principalId, id: row.id, recordDifference: r.record, accesskit });
      const shadow = await readTicket(db, { mode: 'shadow', compiled, policyEpoch, tenantId: 'org-a', principalId, id: row.id, recordDifference: () => {} });
      assert.deepEqual(off, shadow, `${principalId} ${row.id}`);
    }
    let after;
    let shadowAfter;
    for (let i = 0; i < 4; i++) {
      const off = await listTickets(db, { mode: 'off', compiled, policyEpoch, tenantId: 'org-a', principalId, after, limit: 7, recordDifference: r.record, accesskit });
      const shadow = await listTickets(db, { mode: 'shadow', compiled, policyEpoch, tenantId: 'org-a', principalId, after: shadowAfter, limit: 7, recordDifference: () => {} });
      assert.deepEqual(off, shadow, `${principalId} page ${i}`);
      after = off.next;
      shadowAfter = shadow.next;
    }
  }
  assert.equal(called, 0, 'AccessKit is not evaluated');
  // The shadow calls above counted their own evaluations (their deliveries may still be pending: only
  // the evaluation counters are compared); the off calls add nothing.
  const evaluations = () => Object.fromEntries(Object.entries(shadowCounts()).map(([path, c]) => [path, [c.evaluated, c.evaluationErrors]]));
  const shadowOnly = evaluations();
  for (const path of ['read', 'list']) assert.ok(shadowOnly[path][0] > before[path].evaluated);
  // An update in off commits as the host decides, with no evaluation and no record.
  for (const [id, expected] of [['t-004', 'committed'], ['t-005', 'denied']]) {
    const v = (await rowsOf('org-a')).find((x) => x.id === id).version;
    const u = await shadowUpdate(db, { mode: 'off', compiled, policyEpoch, tenantId: 'org-a', principalId: 'agent-1', id, status: 'resolved', recordDifference: r.record, accesskit });
    assert.equal(u.status, expected, id);
    if (expected === 'committed') assert.equal(u.version, Number(v) + 1);
  }
  assert.equal(called, 0);
  assert.deepEqual(evaluations(), shadowOnly, 'off counts nothing');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(r.entries, [], 'off records nothing');
  await assert.rejects(() => shadowUpdate(db, { mode: 'dual', compiled, policyEpoch, tenantId: 'org-a', principalId: 'agent-1', id: 't-002', status: 'open', recordDifference: () => {} }), TypeError);
});

test('observation (I3-02d): the aggregate of a window equals an independent count of the shadow paths\' records and evaluations', T, async () => {
  const db = app();
  const policyEpoch = await policyEpochOf('org-a');
  let minute = 0;
  const at = () => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();
  const observer = createObserver({ counts: shadowCounts, instance: 'host-1', now: at, sampleLimit: 1000 });
  const snapshots = [];
  // Earlier tests ran in this process: the observer's first export is not its start, so the window
  // begins after an export (its counts before are the base).
  snapshots.push({ ...observer.snapshot(), seq: 0 });
  minute = 1;
  snapshots.push(observer.snapshot());
  const tee = [];
  const sink = (e) => { tee.push(structuredClone(e)); observer.record(e); };
  minute = 2;
  const expected = { read: 0, list: 0, update: 0 };
  for (const principalId of READERS) {
    const principal = await snapshotOf(owner, principalId, 'org-a');
    for (const row of (await rowsOf('org-a')).slice(20, 35)) {
      await readTicket(db, { mode: 'shadow', compiled, policyEpoch, tenantId: 'org-a', principalId, id: row.id, recordDifference: sink });
      if (principal !== undefined) expected.read++;
    }
    let after;
    for (let i = 0; i < 3; i++) {
      const page = await listTickets(db, { mode: 'shadow', compiled, policyEpoch, tenantId: 'org-a', principalId, after, limit: 9, recordDifference: sink });
      expected.list += page.items.length;
      after = page.next;
      if (after === undefined) break;
    }
  }
  for (const id of ['t-004', 't-005', 't-030']) {
    await shadowUpdate(db, { compiled, policyEpoch, tenantId: 'org-a', principalId: 'agent-1', id, status: 'open', recordDifference: sink });
    expected.update++;
  }
  // A dual read records into the same sink (mode dual): kept apart by mode. The auditor on a ticket
  // AccessKit allows it (the host allows it nothing).
  const auditor = await snapshotOf(owner, 'auditor-1', 'org-a');
  const audited = (await rowsOf('org-a')).find((row) => accessKitOf(auditor, row, 'read').allow);
  assert.ok(audited !== undefined);
  await readTicket(db, { mode: 'dual', compiled, policyEpoch, tenantId: 'org-a', principalId: 'auditor-1', id: audited.id, recordDifference: sink });
  // The deliveries run after each commit: let them finish before the export.
  await new Promise((resolve) => setImmediate(resolve));
  minute = 3;
  snapshots.push(observer.snapshot());
  minute = 4;
  snapshots.push(observer.snapshot({ final: true }));

  const r = summarize(snapshots, { from: new Date(Date.UTC(2026, 11, 1, 0, 1)).toISOString(), to: new Date(Date.UTC(2026, 11, 1, 0, 3)).toISOString(), sampleLimit: 1000 });
  assert.deepEqual(r.problems, []);
  for (const path of ['read', 'list', 'update']) assert.equal(r.counts[path].evaluated, expected[path], path);
  assert.ok(expected.read > 0 && expected.list > 0);
  // Independently: the tee'd records grouped by the same names.
  const independent = new Map();
  for (const e of tee) {
    const k = JSON.stringify([e.mode, e.path, kindOf(e), e.resourceType, e.action]);
    const v = independent.get(k) ?? { count: 0, ids: new Set() };
    v.count++;
    v.ids.add(e.resourceId);
    independent.set(k, v);
  }
  assert.deepEqual(
    r.differences.map((d) => [JSON.stringify([d.mode, d.path, d.kind, d.resourceType, d.action]), d.count, d.sampleIds]),
    [...independent].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, v.count, [...v.ids].sort()]),
  );
  assert.ok(['host_only', 'accesskit_only', 'fields'].every((k) => r.totals[k] > 0), JSON.stringify(r.totals));
  assert.ok(r.differences.some((d) => d.mode === 'dual'));
  // No value of a row in the aggregate or the snapshots (titles, statuses): only names, counts and IDs.
  const values = new Set((await rowsOf('org-a')).flatMap((row) => [row.title, row.status]));
  const strings = [];
  const walk = (v) => (typeof v === 'string' ? strings.push(v) : v !== null && typeof v === 'object' ? Object.values(v).forEach(walk) : undefined);
  walk([r, snapshots]);
  assert.deepEqual(strings.filter((x) => values.has(x)), []);
  // Not ready until each difference is explained; ready when all are (no error in this window).
  assert.equal(r.gate.explained, false);
  const explanations = r.differences.map((d) => ({ mode: d.mode, path: d.path, kind: d.kind, resourceType: d.resourceType, action: d.action, reason: 'policy_intent' }));
  const ready = summarize(snapshots, { from: r.window.from, to: r.window.to, explanations });
  assert.deepEqual(ready.gate, { evaluated: true, noEvaluationErrors: true, noRecordProblems: true, complete: true, explained: true, ready: true });
});
