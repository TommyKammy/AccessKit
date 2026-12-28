// I1-02: planAccess - the list plan (contracts/11 §2, 03 §5; ADR-007, ADR-038). Acceptance I02 (the
// plan part; the DB and HTTP parts are in examples/reference-host). Runs against the built package.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authorize, compilePolicy, planAccess } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { policy, catalog, policyRef, catalogRef } from '../../../test/support/fixtures.mjs';
import { referenceProvider } from '../../../test/support/reference-provider.mjs';
import { inPlan } from '../../../test/support/plan-evaluator.mjs';

const compileWith = (provider, p = policy) => {
  const r = compilePolicy(p, { ...policyRef, id: p.id, revision: p.revision }, catalog, catalogRef, provider);
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.compiled;
};
const compiled = compileWith(createCaslProvider());
const principal = (over = {}) => ({ id: 'user-a', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'], accessEpoch: 'e1', ...over });
const plan = (p = principal(), action = 'read', c = compiled, epoch = p.accessEpoch) => planAccess(c, p, 'Ticket', action, epoch);
const isDeepFrozen = (v) => typeof v !== 'object' || v === null || (Object.isFrozen(v) && Object.values(v).every(isDeepFrozen));
const ATTRIBUTES = [
  { name: 'ownerId', type: 'string' }, { name: 'restricted', type: 'boolean' }, { name: 'status', type: 'string' }, { name: 'priority', type: 'integer' },
];

test('an employee\'s read plan: own tickets, eqPrincipalId bound to the principal, the restricted deny, every referenced attribute required', () => {
  const p = plan();
  assert.ok(isDeepFrozen(p));
  assert.deepEqual({ ...p, attributes: [...p.attributes] }, {
    status: 'ok',
    tenantId: 'org-a',
    subjectType: 'Ticket',
    action: 'read',
    attributes: ATTRIBUTES,
    requiredAttributes: ['ownerId', 'restricted'],
    anyGrant: [[{ field: 'ownerId', op: 'eq', value: 'user-a' }]],
    noDeny: [[{ field: 'restricted', op: 'eq', value: true }]],
    disclosedFields: ['id', 'title', 'status'],
    accessEpoch: 'e1',
    policyRef: compiled.policyRef,
    catalogRef: compiled.catalogRef,
    principalId: 'user-a',
  });
});

test('candidates are selected as in authorize: kind, registered roles, action, type; roles: [] only for denies', () => {
  // agent: one unconditional grant (an empty group matches every row), the restricted deny.
  const agent = plan(principal({ roles: ['agent', 'ghost'] }));
  assert.deepEqual(agent.anyGrant, [[]]);
  assert.deepEqual(agent.requiredAttributes, ['restricted']);
  // auditor + employee: two groups, in policy order; status and priority required too.
  const both = plan(principal({ roles: ['auditor', 'employee'] }));
  assert.deepEqual(both.anyGrant, [
    [{ field: 'ownerId', op: 'eq', value: 'user-a' }],
    [{ field: 'status', op: 'in', values: ['resolved', 'closed'] }, { field: 'priority', op: 'eq', value: 1 }],
  ]);
  assert.deepEqual(both.requiredAttributes, ['ownerId', 'restricted', 'status', 'priority']);
  // A service with a human role gets no human grant (ADR-014): no grant -> deny NO_GRANT.
  assert.deepEqual({ ...plan(principal({ id: 'svc-x', kind: 'service', roles: ['agent'] })) }, { status: 'deny', reasonCode: 'NO_GRANT' });
  // The l1 service: its own grant, which does not disclose status (ADR-039).
  const l1 = plan(principal({ id: 'svc-l1', kind: 'service', roles: ['l1-responder'] }));
  assert.deepEqual(l1.anyGrant, [[{ field: 'status', op: 'eq', value: 'open' }]]);
  assert.deepEqual(l1.disclosedFields, ['id', 'title']);
  // disclosedFields: the fields in every candidate grant (agent discloses internalNote; with
  // employee, internalNote is not in every candidate any more).
  assert.deepEqual(agent.disclosedFields, ['id', 'title', 'status', 'internalNote']);
  assert.deepEqual(both.disclosedFields, ['id', 'title', 'status']);
  assert.deepEqual(plan(principal({ roles: ['agent', 'employee'] })).disclosedFields, ['id', 'title', 'status']);
  // update: the update grant and the update deny only.
  const upd = plan(principal({ roles: ['agent'] }), 'update');
  assert.deepEqual(upd.anyGrant, [[]]);
  assert.deepEqual(upd.noDeny, [[{ field: 'restricted', op: 'eq', value: true }]]);
  // Unregistered roles only: no grant.
  assert.equal(plan(principal({ roles: ['Admin', 'ghost'] })).reasonCode, 'NO_GRANT');
});

test('row-independent ranks come first, in the order of contracts/11 §1.2', () => {
  const r = (p) => ({ ...p });
  assert.deepEqual(r(plan(principal({ kind: 'robot' }))), { status: 'error', reasonCode: 'INVALID_INPUT' });
  assert.deepEqual(r(plan(principal({ roles: Array.from({ length: 257 }, (_, i) => `r${i}`) }))), { status: 'error', reasonCode: 'LIMIT_EXCEEDED' });
  assert.deepEqual(r(planAccess(compiled, principal(), 'Ticket', 'read', 'e 1')), { status: 'error', reasonCode: 'INVALID_INPUT' });
  assert.deepEqual(r(planAccess(compiled, principal(), 'Ticket.x', 'read', 'e1')), { status: 'error', reasonCode: 'INVALID_INPUT' });
  assert.deepEqual(r(planAccess({ ...compiled }, principal(), 'Ticket', 'read', 'e1')), { status: 'error', reasonCode: 'INVALID_POLICY' });
  assert.deepEqual(r(planAccess(compiled, principal(), 'Project', 'read', 'e1')), { status: 'error', reasonCode: 'INVALID_INPUT' });
  assert.deepEqual(r(planAccess(compiled, principal(), 'Ticket', 'delete', 'e1')), { status: 'error', reasonCode: 'INVALID_INPUT' });
  assert.deepEqual(r(plan(principal(), 'read', compiled, 'e0')), { status: 'deny', reasonCode: 'STALE_CONTEXT' });
  // Staleness before tenant, tenant before inactive.
  assert.deepEqual(r(plan(principal({ tenantId: 'org-b', active: false }), 'read', compiled, 'e0')), { status: 'deny', reasonCode: 'STALE_CONTEXT' });
  assert.deepEqual(r(plan(principal({ tenantId: 'org-b', active: false }))), { status: 'deny', reasonCode: 'TENANT_MISMATCH' });
  assert.deepEqual(r(plan(principal({ membershipActive: false }))), { status: 'deny', reasonCode: 'INACTIVE' });
  // Shape problems that authorize also refuses at rank 1.
  for (const bad of [null, [], { ...principal(), extra: 1 }, { ...principal(), roles: [''] }, { ...principal(), id: '' }, Object.create(principal())]) {
    assert.deepEqual(r(planAccess(compiled, bad, 'Ticket', 'read', 'e1')), { status: 'error', reasonCode: 'INVALID_INPUT' });
  }
  const getter = principal();
  Object.defineProperty(getter, 'roles', { get() { throw new Error('x'); }, enumerable: true });
  assert.deepEqual(r(planAccess(compiled, getter, 'Ticket', 'read', 'e1')), { status: 'error', reasonCode: 'INVALID_INPUT' });
});

test('an unconditional candidate deny refuses every row (MANDATORY_DENY before NO_GRANT); the provider version is checked', () => {
  const p = structuredClone(policy);
  p.mandatoryDenies.push({ id: 'freeze', principalKinds: ['human'], roles: ['auditor'], action: 'read', subjectType: 'Ticket', conditions: [] });
  const c = compileWith(createCaslProvider(), p);
  assert.deepEqual({ ...plan(principal({ roles: ['auditor'] }), 'read', c) }, { status: 'deny', reasonCode: 'MANDATORY_DENY' });
  assert.deepEqual({ ...plan(principal({ roles: ['auditor', 'agent'] }), 'read', c) }, { status: 'deny', reasonCode: 'MANDATORY_DENY' });
  assert.equal(plan(principal({ roles: ['agent'] }), 'read', c).status, 'ok');

  const ref = referenceProvider('v1');
  const rc = compileWith(ref.provider);
  assert.equal(plan(principal(), 'read', rc).status, 'ok');
  ref.provider.version = 'v2';
  assert.deepEqual({ ...plan(principal(), 'read', rc) }, { status: 'error', reasonCode: 'INVALID_POLICY' });
});

test('the plan does not call the provider and shares nothing with the caller', () => {
  const ref = referenceProvider();
  const c = compileWith(ref.provider);
  const before = ref.calls.length;
  const roles = ['employee'];
  const p = plan(principal({ roles }), 'read', c);
  assert.equal(ref.calls.length, before);
  roles.push('agent');
  assert.deepEqual(p.anyGrant, [[{ field: 'ownerId', op: 'eq', value: 'user-a' }]]);
  assert.ok(isDeepFrozen(p));
});

test('I02: on the example rows, the plan\'s set is exactly the rows authorize allows (every principal, both actions)', () => {
  const rows = [];
  let n = 0;
  for (const ownerId of ['user-a', 'user-b', undefined]) {
    for (const restricted of [true, false, undefined]) {
      for (const status of ['open', 'resolved', 'closed', undefined]) {
        for (const priority of [1, 2, undefined, 2 ** 60]) {
          const attributes = Object.fromEntries(Object.entries({ ownerId, restricted, status, priority }).filter(([, v]) => v !== undefined));
          rows.push({ type: 'Ticket', id: `t${n++}`, tenantId: 'org-a', version: '1', attributes });
        }
      }
    }
  }
  rows.push({ type: 'Ticket', id: 'other', tenantId: 'org-b', version: '1', attributes: { ownerId: 'user-a', restricted: false } });
  rows.push({ type: 'Ticket', id: 'typed', tenantId: 'org-a', version: '1', attributes: { ownerId: 'user-a', restricted: 'no' } });
  rows.push({ type: 'Ticket', id: 'extra', tenantId: 'org-a', version: '1', attributes: { ownerId: 'user-a', restricted: false, colour: 'red' } });
  const principals = [];
  for (const kind of ['human', 'service']) {
    for (const roles of [[], ['employee'], ['agent'], ['auditor'], ['l1-responder'], ['employee', 'auditor'], ['admin', 'ghost']]) {
      principals.push(principal({ id: kind === 'human' ? 'user-a' : 'svc-l1', kind, roles }));
    }
  }
  let allowed = 0;
  for (const p of principals) {
    for (const action of ['read', 'update']) {
      const pl = plan(p, action);
      for (const resource of rows) {
        const d = authorize(compiled, { principal: p, resource, action, expectedAccessEpoch: 'e1' });
        assert.equal(inPlan(pl, resource), d.outcome === 'allow', `${p.kind}/${p.roles}/${action}/${resource.id}: ${d.reasonCode}`);
        if (d.outcome === 'allow') allowed++;
      }
    }
  }
  assert.ok(allowed > 50, `${allowed}`);
});
