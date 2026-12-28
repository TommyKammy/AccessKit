// ADR-063 contract. These tests exercise today's strict/1 public API with synthetic
// documents only. They neither activate a route nor model the future host transaction.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { authorize, planAccess } from '@accesskit-js/core';
import { projectRead, validateWrite } from '@accesskit-js/protector-json';
import { activatePolicy } from '../../examples/reference-host/src/policy.mjs';
import { ticketRulesHold } from '../../examples/reference-host/src/write.mjs';

const fixture = name => fileURLToPath(new URL('../../examples/reference-host/config/ticket-' + name + '.json', import.meta.url));
const { compiled } = activatePolicy(fixture('policy'), fixture('catalog'));
const agent = {
  kind: 'human', id: 'agent-a', tenantId: 'org-a', roles: ['agent'],
  active: true, membershipActive: true, accessEpoch: 't1.p1',
};
const row = { type: 'Ticket', tenantId: 'org-a', id: 'ticket-a', version: '1' };
// Owner is deliberately different from the assignee.
const attributes = { ownerId: 'other', assigneeId: 'agent-a', restricted: false, status: 'open' };
const decide = (action, attrs = attributes, principal = agent, tenantId = row.tenantId) =>
  authorize(compiled, { principal, action, expectedAccessEpoch: agent.accessEpoch,
    resource: { ...row, tenantId, attributes: attrs } });

for (const action of ['read', 'update']) {
  test('V2-05 ' + action + ' requires assignment and respects mandatory deny', () => {
    assert.equal(decide(action).outcome, 'allow');
    assert.equal(decide(action, { ...attributes, restricted: true }).reasonCode, 'MANDATORY_DENY');
    const owned = { ...attributes, ownerId: agent.id, assigneeId: 'other' };
    assert.equal(decide(action, owned).reasonCode, 'NO_GRANT');
    assert.equal(decide(action, { ...owned, restricted: true }).reasonCode, 'MANDATORY_DENY');
    assert.equal(decide(action, attributes, agent, 'org-b').reasonCode, 'TENANT_MISMATCH');
    for (const key of ['assigneeId', 'restricted']) {
      const incomplete = { ...attributes };
      delete incomplete[key];
      assert.equal(decide(action, incomplete).outcome, 'error');
      assert.equal(decide(action, { ...attributes, [key]: 1 }).outcome, 'error');
    }
  });

  test('V2-05 ' + action + ' rejects stale or ineligible subjects', () => {
    for (const change of [{ active: false }, { membershipActive: false }, { roles: [] },
      { roles: ['admin'] }, { roles: ['manager'] }, { kind: 'service' }, { accessEpoch: 't1.p2' }]) {
      assert.notEqual(decide(action, attributes, { ...agent, ...change }).outcome, 'allow');
    }
  });
}

test('V2-05 list plan binds tenant, mandatory deny, assignee and disclosable fields', () => {
  const plan = planAccess(compiled, agent, 'Ticket', 'read', agent.accessEpoch);
  assert.equal(plan.status, 'ok');
  assert.equal(plan.tenantId, agent.tenantId);
  assert.deepEqual(plan.anyGrant, [[{ field: 'assigneeId', op: 'eq', value: agent.id }]]);
  assert.deepEqual(plan.noDeny, [[{ field: 'restricted', op: 'eq', value: true }]]);
  assert.deepEqual(plan.requiredAttributes, ['assigneeId', 'restricted']);
  assert.deepEqual(plan.disclosedFields, ['id', 'title', 'status']);
  assert.equal(planAccess(compiled, agent, 'Ticket', 'read', 't2.p1').reasonCode, 'STALE_CONTEXT');
});

test('V2-05 disclosure is limited to three fields and rejects undeclared DTO keys', () => {
  const decision = decide('read');
  const values = { id: row.id, title: 'Synthetic', status: 'open' };
  const result = projectRead(compiled, decision, { ...row, values });
  assert.equal(result.status, 'ok');
  assert.deepEqual({ ...result.dto }, values);
  for (const key of ['internalNote', 'customer_email', 'comments', 'version', 'restricted']) {
    const extra = { ...values, [key]: 'extra' };
    assert.equal(projectRead(compiled, decision, { ...row, values: extra }).status, 'error');
  }
});

test('V2-05 PATCH checks independent write authority, closed fields and business rules', () => {
  const decision = decide('update');
  const target = { ...row, action: 'update' };
  assert.deepEqual(decision.fields, ['title', 'status']);
  assert.equal(validateWrite(compiled, decide('read'), target, { title: 'Example' }).status, 'error');
  for (const patch of [{}, { title: null }, { status: 'resolved', internalNote: 'extra' },
    { ownerId: 'other' }, { assigneeId: 'other' }, { version: '2' }, { restricted: true }]) {
    assert.equal(validateWrite(compiled, decision, target, patch).status, 'error');
  }
  for (const status of ['open', 'resolved', 'closed']) {
    const changes = { title: 'Example', status };
    assert.equal(validateWrite(compiled, decision, target, changes).status, 'ok');
    assert.equal(ticketRulesHold(changes), true);
  }
  assert.equal(ticketRulesHold({ title: 'Example', status: 'in_progress' }), false);
  assert.equal(ticketRulesHold({ title: 'a'.repeat(201), status: 'open' }), false);
});
