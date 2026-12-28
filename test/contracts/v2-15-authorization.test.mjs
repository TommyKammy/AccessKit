// ADR-063 / ADR-065. The host narrows access separately. Exercise strict/1 through
// its public entries with the same Ticket catalog that V2-14 checks at build time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { authorize, compilePolicy, planAccess } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { ticketReadContract } from '../../examples/reference-host/src/ticket-detail/store.mjs';

const { compiled, def } = ticketReadContract();
const policy = JSON.parse(readFileSync(new URL('../../examples/reference-host/config/ticket-policy.json', import.meta.url)));
const compile = (rules, provider = createCaslProvider()) =>
  compilePolicy(rules, compiled.policyRef, def.catalog, compiled.catalogRef, provider);
const agent = {
  id: 'staff', tenantId: 'org-a', kind: 'human', roles: ['agent'], active: true, membershipActive: true, accessEpoch: 't1.p1',
};
const attributes = { ownerId: 'other', assigneeId: 'staff', restricted: false, status: 'open' };
const row = { id: 'ticket', version: '1', type: 'Ticket', tenantId: 'org-a', attributes };
const decide = (principal, resource = row, action = 'read', candidate = compiled) =>
  authorize(candidate, { principal, resource, action, expectedAccessEpoch: 't1.p1' });
const plan = (principal, action = 'read', candidate = compiled) =>
  planAccess(candidate, principal, 'Ticket', action, 't1.p1');

test('V2-15 principal checks use the same precedence for the row and the plan', () => {
  for (const [change, status, reason] of [
    [{ roles: Array(257).fill('agent') }, 'error', 'LIMIT_EXCEEDED'],
    [{ roles: ['agent', ''] }, 'error', 'INVALID_INPUT'],
    [{ kind: 'actor' }, 'error', 'INVALID_INPUT'],
    [{ accessEpoch: 'old', tenantId: 'org-b', active: false }, 'deny', 'STALE_CONTEXT'],
    [{ tenantId: 'org-b', active: false }, 'deny', 'TENANT_MISMATCH'],
    [{ membershipActive: false }, 'deny', 'INACTIVE'],
    [{ roles: ['unknown'] }, 'deny', 'NO_GRANT'],
    [{ kind: 'service' }, 'deny', 'NO_GRANT'],
  ]) {
    const p = { ...agent, ...change };
    const decision = decide(p);
    assert.deepEqual([decision.outcome, decision.reasonCode], [status, reason]);
    assert.deepEqual(plan(p), { status, reasonCode: reason });
  }
  for (const evaluate of [decide, plan]) {
    let reads = 0;
    const result = evaluate({ ...agent, get roles() { return ++reads === 1 ? ['agent'] : []; } });
    assert.equal(reads, 1);
    assert.equal(result.outcome ?? result.status, evaluate === decide ? 'allow' : 'ok');
  }
});

test('V2-15 mandatory deny is evaluated alone, on the actual row, before any matching grant', () => {
  const casl = createCaslProvider();
  const calls = [];
  const result = compile(policy, {
    ...casl,
    matchRules(handle, ids, request) {
      assert.ok(Object.isFrozen(request.resource.attributes));
      calls.push([request.action, request.resource.id, request.resource.version, ...ids]);
      return casl.matchRules(handle, ids, request);
    },
  });
  assert.equal(result.status, 'ok');
  for (const action of ['read', 'update']) {
    const c = result.compiled;
    const before = calls.length;
    assert.equal(plan(agent, action, c).status, 'ok');
    const missing = { ...row, attributes: { restricted: true } };
    assert.equal(decide(agent, missing, action, c).reasonCode, 'INVALID_INPUT');
    assert.equal(decide(agent, { ...row, tenantId: 'org-b' }, action, c).reasonCode, 'TENANT_MISMATCH');
    assert.equal(calls.length, before);
    const restricted = { ...row, version: '2', attributes: { ...attributes, restricted: true } };
    const denied = decide(agent, restricted, action, c);
    assert.equal(denied.reasonCode, 'MANDATORY_DENY');
    assert.deepEqual(denied.evidence.matchedRuleIds, ['restricted-' + action]);
    const allowed = decide(agent, row, action, c);
    assert.deepEqual(allowed.fields, action === 'read' ? ['id', 'title', 'status'] : ['title', 'status']);
    assert.deepEqual(calls.slice(before), [
      [action, 'ticket', '2', 'restricted-' + action],
      [action, 'ticket', '1', 'restricted-' + action],
      [action, 'ticket', '1', 'assigned-' + action],
    ]);
  }
});

test('V2-15 unsupported dialects, field denials and unknown attributes never become a weaker policy', () => {
  for (const conditions of [
    [{ field: 'restricted', op: 'eq', value: null }],
    [{ field: 'other', op: 'eq', value: true }],
    [{ field: 'status', op: '$ne', value: 'closed' }],
    [{ field: 'status', op: '$regex', value: 'open' }],
    [{ $or: [{ restricted: true }] }],
    [{ field: 'status', op: 'eq', value: 'open' }, { field: 'status', op: 'eq', value: 'closed' }],
  ]) {
    const altered = structuredClone(policy);
    altered.mandatoryDenies[0].conditions = conditions;
    const result = compile(altered);
    assert.equal(result.status, 'error');
    assert.ok(['INVALID_POLICY', 'UNSUPPORTED'].includes(result.reasonCode));
  }
  const unsupported = structuredClone(policy);
  unsupported.mandatoryDenies[0].fields = ['title'];
  assert.equal(compile(unsupported).status, 'error');
  const expanded = structuredClone(policy);
  expanded.grants[1].fields.push('id');
  assert.equal(compile(expanded).status, 'error');
});

test('V2-15 a changed provider invalidates both paths, a failed row match never authorizes', () => {
  const provider = { ...createCaslProvider(), matchRules: () => ({ status: 'error', code: 'unsupported' }) };
  const candidate = compile(policy, provider);
  assert.equal(candidate.status, 'ok');
  const c = candidate.compiled;
  assert.equal(plan(agent, 'read', c).status, 'ok');
  const failed = decide(agent, row, 'read', c);
  assert.deepEqual([failed.outcome, failed.reasonCode], ['error', 'UNSUPPORTED']);
  provider.version = 'different';
  assert.equal(decide(agent, row, 'read', c).reasonCode, 'INVALID_POLICY');
  assert.deepEqual(plan(agent, 'read', c), { status: 'error', reasonCode: 'INVALID_POLICY' });
});
