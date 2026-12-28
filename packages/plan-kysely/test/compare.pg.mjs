// I3-02b: the comparison report on a real PostgreSQL (pg-compare.mjs; ADR-054 §5 3, ADR-045 §4; INV-01,
// INV-12, INV-14). Not part of `pnpm test`: run with `pnpm run test:postgres`.
//
//   - for each principal and action, the report is exactly an independent row-by-row comparison of
//     authorize and the host's check: the counts, each side's outcomes, the IDs only one side allows,
//     the field-set groups of the rows both allow; for a read, both list forms agree with their per-row
//     forms;
//   - a host whose list clause and check disagree is reported (`listConsistent.host: false`, the IDs);
//     a host check that throws or whose statement fails counts as `error`, and the report goes on;
//   - one state: commits during the report (a ticket closed, an assignment added) change nothing in
//     it; a report after them shows them;
//   - read only: a host check that writes fails (and counts as `error`), and nothing is written;
//   - bounded ID lists with complete counts; no principal, another policy epoch; only the tenant's
//     rows, also on a connection that bypasses RLS; no value of a row.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { authorize, compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { attributesOf, withAuthzContext } from '@accesskit-js/plan-kysely';
import { catalog, catalogRef, policy } from '../../../test/support/fixtures.mjs';
import { SCHEMA, TICKET_MAPPING, grantsTo, snapshotOf } from './pg-host.mjs';
import { HOST_SCHEMA, hostCheck, hostGrantsTo, hostListClause } from './pg-shadow.mjs';
import { compareAccess } from './pg-compare.mjs';
import { connect, createDatabase, createRole } from './pg-support.mjs';

const DATABASE = 'i302b_compare';
const APP = 'ak_compare_app';
const T = { timeout: 60000 };
const compiled = (() => {
  const r = compilePolicy(policy, { id: policy.id, revision: policy.revision, digest: `sha256:${'a'.repeat(64)}`, semanticsVersion: 'strict/1' }, catalog, catalogRef, createCaslProvider());
  assert.equal(r.status, 'ok');
  return r.compiled;
})();
const HOST_FIELDS = Object.freeze(['id', 'title', 'status']);
const HOST = Object.freeze({ check: hostCheck, listClause: hostListClause, fields: (_p, _r, action) => (action === 'read' ? HOST_FIELDS : []) });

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
  ['auditor-1', 'human', 'org-a', 'auditor'],
  ['svc-l1', 'service', 'org-a', 'l1-responder'],
  ['agent-b', 'human', 'org-b', 'agent'],
];
const pad = (n) => String(n).padStart(3, '0');
const STATUSES = ['open', 'resolved', 'closed'];

before(async () => {
  owner = await createDatabase(DATABASE);
  appPassword = await createRole(owner, APP, 'nosuperuser nobypassrls');
  for (const s of [...SCHEMA, ...HOST_SCHEMA, ...grantsTo(APP), ...hostGrantsTo(APP)]) await sql.raw(s).execute(owner);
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
  // Byte order: 'T-…' sorts before 't-…'.
  await sql`insert into tickets (tenant_id, id, owner_id, restricted, status, title, priority) values ('org-a', 'T-900', 'emp-3', false, 'open', 'upper title', 1)`.execute(owner);
  for (let i = 0; i < 5; i++) {
    await sql`insert into tickets (tenant_id, id, owner_id, restricted, status, title, priority) values ('org-b', ${`t-${pad(i)}`}, 'emp-3', false, 'open', ${`other title ${i}`}, 1)`.execute(owner);
  }
  for (const id of ['t-001', 't-010']) await sql`insert into ticket_assignees (tenant_id, ticket_id, principal_id) values ('org-a', ${id}, 'emp-3')`.execute(owner);
});
after(async () => {
  for (const db of opened) await db.destroy();
  await owner?.destroy();
});

const policyEpochOf = async (tenantId) => Number((await sql`select policy_epoch from tenants where tenant_id = ${tenantId}`.execute(owner)).rows[0].policy_epoch);
const byteOrder = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const report = async (db, o) => compareAccess(db, { compiled, policyEpoch: await policyEpochOf(o.tenantId ?? 'org-a'), tenantId: 'org-a', host: HOST, ...o });

/** The comparison computed independently: row by row, on the owner's connection. */
async function expected(principalId, tenantId, action) {
  const principal = await snapshotOf(owner, principalId, tenantId);
  const rows = (await sql`select * from tickets where tenant_id = ${tenantId}`.execute(owner)).rows;
  const out = { both: [], accesskitOnly: [], hostOnly: [], accesskit: {}, host: {}, fields: new Map() };
  for (const row of rows) {
    const d = authorize(compiled, {
      principal,
      resource: { type: 'Ticket', id: row.id, tenantId: row.tenant_id, version: String(row.version), attributes: attributesOf(row, TICKET_MAPPING) },
      action, expectedAccessEpoch: principal.accessEpoch,
    });
    const ak = d.outcome === 'allow' ? 'allow' : d.reasonCode;
    const h = await withAuthzContext(owner, { 'accesskit.tenant_id': tenantId }, (t) => hostCheck(t, { principal, action, row }));
    out.accesskit[ak] = (out.accesskit[ak] ?? 0) + 1;
    out.host[h] = (out.host[h] ?? 0) + 1;
    if (ak === 'allow' && h === 'allow') {
      out.both.push(row.id);
      const hf = HOST.fields(principal, row, action);
      const a = d.fields.filter((f) => !hf.includes(f)).sort();
      const b = hf.filter((f) => !d.fields.includes(f)).sort();
      if (a.length + b.length > 0) {
        const k = JSON.stringify([a, b]);
        if (!out.fields.has(k)) out.fields.set(k, { accesskitOnly: a, hostOnly: b, ids: [] });
        out.fields.get(k).ids.push(row.id);
      }
    } else if (ak === 'allow') out.accesskitOnly.push(row.id);
    else if (h === 'allow') out.hostOnly.push(row.id);
  }
  for (const k of ['both', 'accesskitOnly', 'hostOnly']) out[k].sort(byteOrder);
  return { principal, rows: rows.length, ...out, fields: [...out.fields.values()].map((g) => ({ ...g, ids: g.ids.sort(byteOrder) })) };
}
/** No value of a row in the report: no title or status value of any ticket. */
async function assertNoValues(r) {
  const values = new Set((await sql`select title, status from tickets`.execute(owner)).rows.flatMap((x) => [x.title, x.status]));
  const strings = [];
  const walk = (v) => (typeof v === 'string' ? strings.push(v) : v !== null && typeof v === 'object' ? Object.values(v).forEach(walk) : undefined);
  walk(r);
  assert.deepEqual(strings.filter((s) => values.has(s)), []);
}

test('the report is exactly the row-by-row comparison, for each principal and action; both list forms agree for a read', T, async () => {
  const db = app();
  const policyEpoch = await policyEpochOf('org-a');
  let differences = 0;
  for (const principalId of ['agent-1', 'emp-3', 'auditor-1', 'svc-l1']) {
    for (const action of ['read', 'update']) {
      const want = await expected(principalId, 'org-a', action);
      const r = await report(db, { principalId, action });
      assert.equal(r.status, 'ok');
      assert.deepEqual(r.asOf, { policyId: policy.id, policyRevision: policy.revision, policyDigest: `sha256:${'a'.repeat(64)}`, policyEpoch, accessEpoch: want.principal.accessEpoch });
      assert.equal(r.rows, want.rows);
      assert.deepEqual(r.counts, { both: want.both.length, accesskitOnly: want.accesskitOnly.length, hostOnly: want.hostOnly.length }, `${principalId} ${action}`);
      assert.deepEqual(r.accesskit, want.accesskit);
      assert.deepEqual(r.host, want.host);
      assert.deepEqual(r.accesskitOnly, { ids: want.accesskitOnly, truncated: false });
      assert.deepEqual(r.hostOnly, { ids: want.hostOnly, truncated: false });
      assert.deepEqual(r.fields.map((g) => ({ accesskitOnly: g.accesskitOnly, hostOnly: g.hostOnly, ids: g.ids })), want.fields, `${principalId} ${action} fields`);
      assert.ok(r.fields.every((g) => g.rows === g.ids.length && g.truncated === false));
      if (action === 'read') {
        assert.equal(r.listConsistent.accesskit, true, `${principalId}: plan and authorize`);
        assert.equal(r.listConsistent.host, true, `${principalId}: the host's clause and check`);
      } else {
        assert.equal(r.listConsistent, undefined, 'no list for an update');
      }
      await assertNoValues(r);
      differences += want.accesskitOnly.length + want.hostOnly.length + want.fields.length;
    }
  }
  assert.ok(differences > 0);
  // The kinds the stand-in has (ADR-054 §5 1): the agent's restricted rows are the host's only,
  // the auditor's are AccessKit's only; the agent's both-allowed rows show internalNote on
  // AccessKit's side only, the L1 service's status on the host's side only.
  const agent = await report(db, { principalId: 'agent-1', action: 'read' });
  assert.ok(agent.hostOnly.ids.length > 0 && agent.hostOnly.ids.every((id) => Number(id.slice(2)) % 10 === 0));
  assert.deepEqual(agent.fields.map((g) => [g.accesskitOnly, g.hostOnly, g.rows]), [[['internalNote'], [], agent.counts.both]]);
  const l1 = await report(db, { principalId: 'svc-l1', action: 'read' });
  assert.deepEqual(l1.fields.map((g) => [g.accesskitOnly, g.hostOnly, g.rows]), [[[], ['status'], l1.counts.both]]);
  const auditor = await report(db, { principalId: 'auditor-1', action: 'read' });
  assert.equal(auditor.counts.both, 0);
  assert.ok(auditor.accesskitOnly.ids.length > 0);
  const emp = await report(db, { principalId: 'emp-3', action: 'read' });
  assert.ok(['t-001', 't-010'].every((id) => emp.hostOnly.ids.includes(id)), 'the assignments are the host\'s only');
});

test('a host whose list clause and check disagree is reported; a failing host check counts as error and the report goes on', T, async () => {
  const db = app();
  // The list clause without the assignments.
  const narrow = { ...HOST, listClause: ({ principal, action }) => (action === 'read' ? sql`owner_id = ${principal.id}` : undefined) };
  const r = await report(db, { principalId: 'emp-3', action: 'read', host: narrow });
  assert.equal(r.listConsistent.host, false);
  assert.equal(r.listConsistent.accesskit, true);
  // t-001 is assigned to emp-3, not its own (t-010 is both: its owner is emp-3).
  assert.deepEqual(r.listConsistent.hostRowOnly, { ids: ['t-001'], truncated: false });
  assert.deepEqual(r.listConsistent.hostSqlOnly, { ids: [], truncated: false });

  // A check that throws on some rows, and one whose statement fails (without the savepoint the
  // transaction would be aborted and every later statement refused).
  const want = await expected('agent-1', 'org-a', 'read');
  for (const failing of [
    async (t, c) => { if (c.row.id.endsWith('7')) throw new Error('host failed'); return hostCheck(t, c); },
    async (t, c) => { if (c.row.id.endsWith('7')) await sql`select 1 / 0`.execute(t); return hostCheck(t, c); },
    async (t, c) => (c.row.id.endsWith('7') ? 'maybe' : hostCheck(t, c)),
  ]) {
    const f = await report(db, { principalId: 'agent-1', action: 'read', host: { ...HOST, check: failing } });
    assert.equal(f.status, 'ok');
    const sevens = want.rows - (await sql`select count(*)::int as n from tickets where tenant_id = 'org-a' and id not like '%7'`.execute(owner)).rows[0].n;
    assert.equal(f.host.error, sevens);
    assert.equal(f.host.allow, want.host.allow - sevens);
    // The rows the host now refuses with an error and AccessKit allows are AccessKit's only; the clause still lists them.
    assert.ok(f.accesskitOnly.ids.every((id) => id.endsWith('7')));
    assert.equal(f.listConsistent.host, false);
    assert.ok(f.listConsistent.hostSqlOnly.ids.every((id) => id.endsWith('7')));
  }
});

test('one state: commits during the report change nothing in it; a report after them shows them', T, async () => {
  const before = await report(app(), { principalId: 'emp-3', action: 'read' });
  let changed = false;
  const db = app().withPlugin({
    transformQuery: (a) => a.node,
    transformResult: async ({ result }) => {
      // After the report has read the tenant's rows: emp-3's own open ticket is closed, and emp-3 is
      // assigned another ticket (which moves its epoch).
      if (!changed && result.rows.length > 1 && result.rows.every((r) => 'title' in r)) {
        changed = true;
        await sql`update tickets set status = 'closed', version = version + 1 where tenant_id = 'org-a' and id = 'T-900'`.execute(owner);
        await sql`insert into ticket_assignees (tenant_id, ticket_id, principal_id) values ('org-a', 't-020', 'emp-3')`.execute(owner);
      }
      return result;
    },
  });
  try {
    const during = await report(db, { principalId: 'emp-3', action: 'read' });
    assert.ok(changed);
    assert.deepEqual(during, before, 'the report is the state it started on');
    const afterward = await report(app(), { principalId: 'emp-3', action: 'read' });
    assert.notEqual(afterward.asOf.accessEpoch, before.asOf.accessEpoch);
    assert.ok(afterward.hostOnly.ids.includes('t-020'));
    assert.equal(afterward.listConsistent.host, true);
    assert.equal(afterward.listConsistent.accesskit, true);
  } finally {
    await sql`delete from ticket_assignees where tenant_id = 'org-a' and ticket_id = 't-020' and principal_id = 'emp-3'`.execute(owner);
    await sql`update tickets set status = 'open', version = version + 1 where tenant_id = 'org-a' and id = 'T-900'`.execute(owner);
  }
});

test('read only: a host check that writes fails (counted as error) and nothing is written', T, async () => {
  // The application role may not write assignments anyway; the owner's connection may, so the
  // transaction's READ ONLY is what refuses it here.
  const writes = async (t, c) => {
    await sql`insert into ticket_assignees (tenant_id, ticket_id, principal_id) values ('org-a', ${c.row.id}, 'auditor-1')`.execute(t);
    return 'allow';
  };
  const r = await compareAccess(owner, { compiled, policyEpoch: await policyEpochOf('org-a'), tenantId: 'org-a', principalId: 'auditor-1', action: 'read', host: { ...HOST, check: writes } });
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.host, { error: r.rows });
  assert.equal((await sql`select count(*)::int as n from ticket_assignees where principal_id = 'auditor-1'`.execute(owner)).rows[0].n, 0);
});

test('bounded ID lists with complete counts; no principal; another policy epoch; another tenant', T, async () => {
  const db = app();
  const full = await report(db, { principalId: 'agent-1', action: 'read' });
  const capped = await report(db, { principalId: 'agent-1', action: 'read', maxIds: 2 });
  assert.deepEqual(capped.counts, full.counts);
  assert.deepEqual(capped.hostOnly, { ids: full.hostOnly.ids.slice(0, 2), truncated: full.hostOnly.ids.length > 2 });
  assert.ok(capped.hostOnly.truncated);
  assert.ok(capped.fields.every((g, i) => g.rows === full.fields[i].rows && g.ids.length <= 2));
  await assert.rejects(report(db, { principalId: 'agent-1', action: 'read', maxIds: -1 }), TypeError);

  assert.deepEqual(await report(db, { principalId: 'nobody', action: 'read' }), { status: 'no_principal' });
  assert.deepEqual(await report(db, { principalId: 'agent-1', action: 'read', policyEpoch: (await policyEpochOf('org-a')) + 1 }), { status: 'policy_changed' });
  // org-b: only its own rows are compared; the policy (org-a's) allows none of them.
  const b = await compareAccess(db, { compiled, policyEpoch: await policyEpochOf('org-b'), tenantId: 'org-b', principalId: 'agent-b', action: 'read', host: HOST });
  assert.equal(b.rows, 5);
  assert.equal(b.counts.both, 0);
  assert.equal(b.counts.hostOnly, 5);
  // On a connection that bypasses RLS (an operator's, the owner here), the report still compares the
  // tenant's rows only: its own condition, not only the session's policy.
  const asOwner = await compareAccess(owner, { compiled, policyEpoch: await policyEpochOf('org-a'), tenantId: 'org-a', principalId: 'agent-1', action: 'read', host: HOST });
  const tenantRows = (await sql`select count(*)::int as n from tickets where tenant_id = 'org-a'`.execute(owner)).rows[0].n;
  assert.equal(asOwner.rows, tenantRows);
  assert.deepEqual(asOwner, full);
});
