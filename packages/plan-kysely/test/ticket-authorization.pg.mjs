// V2-15. Compare raw Ticket facts with the real provider and the generated SQL.
// Deliberately no RLS on this isolated table: it must not hide a missing tenant predicate.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fc from 'fast-check';
import { sql } from 'kysely';
import { authorize, compilePolicy, planAccess } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { attributesOf, pageOf, whereOf } from '@accesskit-js/plan-kysely';
import { ticketReadContract } from '../../../examples/reference-host/src/ticket-detail/store.mjs';
import { ticketMapping as mapping } from '../../../examples/reference-host/src/ticket-detail/pg-host.mjs';
import { SEED, RUNS } from '../../../test/support/runs.mjs';
import { createDatabase } from './pg-support.mjs';

const agent = {
  id: 'staff', kind: 'human', roles: ['agent'], tenantId: 'org-a',
  active: true, membershipActive: true, accessEpoch: 't1.p1',
};
const { compiled, def } = ticketReadContract();

// Test-only variation: an assigned row has id, a non-closed row adds title,
// and owning that assigned row adds status. A mandatory deny still wins.
function partialRead() {
  const base = { action: 'read', subjectType: 'Ticket', principalKinds: ['human'], roles: ['agent'] };
  const assigned = { field: 'assigneeId', op: 'eqPrincipalId' };
  const policy = {
    id: 'partial', revision: 1, tenantId: 'org-a', schemaVersion: 1, semanticsVersion: 'strict/1',
    mandatoryDenies: [{ ...base, id: 'restricted', roles: [], conditions: [{ field: 'restricted', op: 'eq', value: true }] }],
    grants: [
      { ...base, id: 'assigned', fields: ['id'], conditions: [assigned] },
      { ...base, id: 'own', fields: ['id', 'status'], conditions: [assigned, { field: 'ownerId', op: 'eqPrincipalId' }] },
      { ...base, id: 'active', fields: ['id', 'title'], conditions: [assigned,
        { field: 'status', op: 'in', values: ['open', 'resolved'] }] },
    ],
  };
  const result = compilePolicy(policy, { ...compiled.policyRef, id: 'partial', digest: 'sha256:partial' },
    def.catalog, compiled.catalogRef, createCaslProvider());
  assert.equal(result.status, 'ok');
  return result.compiled;
}

// This oracle consumes neither the policy nor the mapping/plan/attribute conversion.
function expected(row, action, partial) {
  if (row.tenant_id !== 'org-a') return ['deny', 'TENANT_MISMATCH'];
  if (row.assignee_id === null || row.restricted === null ||
      (partial && (row.owner_id === null || row.status === null))) return ['error', 'INVALID_INPUT'];
  if (row.restricted) return ['deny', 'MANDATORY_DENY'];
  if (row.assignee_id !== 'staff') return ['deny', 'NO_GRANT'];
  if (action === 'update') return ['allow', ['title', 'status']];
  if (!partial) return ['allow', ['id', 'title', 'status']];
  const fields = ['id'];
  if (row.status === 'open' || row.status === 'resolved') fields.push('title');
  if (row.owner_id === 'staff') fields.push('status');
  return ['allow', fields];
}

function cases() {
  const rows = [];
  // Include the full cross-product so every run covers NULL in a deny and
  // a grant, overlapping grants, a hidden field, and an unrelated tenant.
  for (const tenant_id of ['org-a', 'org-b'])
    for (const assignee_id of ['staff', 'other', null])
      for (const restricted of [false, true, null])
        for (const owner_id of ['staff', 'other', null])
          for (const status of ['open', 'closed', null])
            rows.push({ tenant_id, assignee_id, restricted, owner_id, status });
  const generated = fc.record({
    tenant_id: fc.constantFrom('org-a', 'org-a', 'org-a', 'org-b', 'ORG-A'),
    owner_id: fc.constantFrom('staff', 'other', null),
    assignee_id: fc.constantFrom('staff', 'staff', 'other', 'Staff', null),
    restricted: fc.constantFrom(false, false, true, null),
    status: fc.constantFrom('open', 'resolved', 'closed', null),
  });
  rows.push(...fc.sample(generated, { seed: SEED, numRuns: RUNS }));
  return rows.map((row, i) => ({ ...row, id: 'r-' + String(i).padStart(7, '0') }));
}

test('V2-15 raw facts, CASL decisions and real PG sets agree for Ticket read, update and partial fields', async t => {
  const db = await createDatabase('v215_authz');
  t.after(() => db.destroy());
  await sql`CREATE TABLE authz_rows (
    tenant_id text NOT NULL, id text PRIMARY KEY, owner_id text, assignee_id text, restricted boolean, status text
  )`.execute(db);
  const rows = cases();
  for (let i = 0; i < rows.length; i += 1000) await db.insertInto('authz_rows').values(rows.slice(i, i + 1000)).execute();
  const stored = await db.selectFrom('authz_rows').selectAll().orderBy('id').execute();
  assert.deepEqual(stored, rows);
  const select = () => db.selectFrom('authz_rows').select('id');
  for (const [candidate, action, partial] of [[compiled, 'read', false], [compiled, 'update', false], [partialRead(), 'read', true]]) {
    const plan = planAccess(candidate, agent, 'Ticket', action, agent.accessEpoch);
    assert.equal(plan.status, 'ok');
    assert.deepEqual(plan.requiredAttributes, partial
      ? ['ownerId', 'assigneeId', 'restricted', 'status'] : ['assigneeId', 'restricted']);
    assert.deepEqual(plan.disclosedFields, partial ? ['id'] : action === 'read' ? ['id', 'title', 'status'] : ['title', 'status']);
    const ids = [];
    for (const row of stored) {
      const want = expected(row, action, partial);
      const result = authorize(candidate, {
        principal: agent, expectedAccessEpoch: agent.accessEpoch, action,
        resource: { type: 'Ticket', id: row.id, tenantId: row.tenant_id, version: '1', attributes: attributesOf(row, mapping) },
      });
      assert.deepEqual([result.outcome, result.fields ?? result.reasonCode], want, row.id);
      if (want[0] === 'allow') ids.push(row.id);
    }
    const clause = whereOf(plan, mapping);
    assert.equal(clause.status, 'ok');
    const query = select().where(clause.where).orderBy('id');
    const statement = query.compile();
    assert.doesNotMatch(statement.sql, /org-a|staff|open|resolved/);
    assert.deepEqual([...statement.sql.matchAll(/\$(\d+)/g)].map(m => Number(m[1])),
      statement.parameters.map((_, i) => i + 1));
    assert.deepEqual((await query.execute()).map(row => row.id), ids);
    assert.ok(ids.length > 1 && ids.length < stored.length);
    const page = pageOf(select(), plan, mapping, { limit: 2, after: ids[0] });
    assert.equal(page.status, 'ok');
    assert.deepEqual((await page.query.execute()).map(row => row.id), ids.slice(1, 3));
    if (partial) {
      const filtered = pageOf(select(), plan, mapping, {
        limit: 1, filters: [{ field: 'status', attribute: 'status', value: 'open' }],
      });
      assert.deepEqual(filtered, { status: 'unsupported', reason: 'filter_not_disclosed' });
    }
    t.diagnostic(JSON.stringify({ seed: SEED, action, partial, total: stored.length, allowed: ids.length }));
  }

  const plan = planAccess(compiled, agent, 'Ticket', 'read', agent.accessEpoch);
  const { restricted, ...remaining } = mapping.attributes;
  const missing = whereOf(plan, { ...mapping, attributes: remaining });
  assert.equal(missing.status, 'ok');
  assert.deepEqual(await select().where(missing.where).execute(), []);
  const unknown = whereOf(plan, { ...mapping, attributes: { ...mapping.attributes, unknown: restricted } });
  assert.equal(unknown.status, 'unsupported');
  const stale = planAccess(compiled, agent, 'Ticket', 'read', 'old');
  assert.deepEqual(whereOf(stale, mapping), { status: 'unsupported', reason: 'plan_not_ok' });
});
