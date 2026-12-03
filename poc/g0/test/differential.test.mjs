// ADR-017 / A01-A07: property-based differential test (CASL provider vs reference matcher)
// plus safety properties of the composition. Seeds are printed by fast-check on failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { compilePolicy, authorize } from '../src/evaluator.mjs';
import { caslProvider } from '../src/provider-casl.mjs';
import { referenceProvider } from './support/reference-provider.mjs';
import { catalog, policy, policyRef, catalogRef, validators } from './support/fixtures.mjs';

const RUNS = Number(process.env.FC_RUNS ?? 2000);
const SEED = process.env.FC_SEED ? Number(process.env.FC_SEED) : 20261203;

const principalArb = fc.record({
  id: fc.constantFrom('user-a', 'user-b', 'svc-l1'),
  kind: fc.constantFrom('human', 'service'),
  tenantId: fc.constantFrom('org-a', 'org-b'),
  active: fc.boolean(),
  membershipActive: fc.boolean(),
  roles: fc.uniqueArray(fc.constantFrom('employee', 'agent', 'admin', 'auditor', 'l1-responder', 'ghost-role'), { maxLength: 4 }),
  accessEpoch: fc.constantFrom('epoch-1', 'epoch-2'),
});
const attrsArb = fc.record({
  ownerId: fc.constantFrom('user-a', 'user-b', 'svc-l1'),
  restricted: fc.oneof(fc.boolean(), fc.constant('false')),
  status: fc.constantFrom('open', 'resolved', 'closed'),
  priority: fc.oneof(fc.integer({ min: 0, max: 3 }), fc.constant('1')),
}, { requiredKeys: [] });
const requestArb = fc.record({
  principal: principalArb,
  resource: fc.record({
    type: fc.constantFrom('Ticket', 'Ticket', 'Ticket', 'Project'),
    id: fc.constant('ticket-1'),
    tenantId: fc.constantFrom('org-a', 'org-b'),
    version: fc.constant('r1'),
    attributes: attrsArb,
  }),
  action: fc.constantFrom('read', 'update', 'export'),
  expectedAccessEpoch: fc.constantFrom('epoch-1', 'epoch-1', 'epoch-2'),
});

const casl = compilePolicy(policy, policyRef, catalog, catalogRef, caslProvider, validators).compiled;
const ref = compilePolicy(policy, policyRef, catalog, catalogRef, referenceProvider, validators).compiled;
const strip = (d) => ({ outcome: d.outcome, reasonCode: d.reasonCode, fields: d.fields ? [...d.fields].sort() : undefined, matched: [...d.evidence.matchedRuleIds].sort() });

test('CASL provider and reference matcher agree on every generated request', () => {
  fc.assert(fc.property(requestArb, (q) => {
    assert.deepEqual(strip(authorize(casl, q)), strip(authorize(ref, q)));
  }), { numRuns: RUNS, seed: SEED });
});

// Focused generator: valid tenant/epoch/active context so that condition matching itself dominates
// (sample of 3000 with seed 1: allow 280, NO_GRANT 900, MANDATORY_DENY 1193, INVALID_INPUT 627).
const focusedArb = fc.record({
  principal: fc.record({
    id: fc.constantFrom('user-a', 'svc-l1'), kind: fc.constantFrom('human', 'service'), tenantId: fc.constant('org-a'),
    active: fc.constant(true), membershipActive: fc.constant(true), accessEpoch: fc.constant('e'),
    roles: fc.uniqueArray(fc.constantFrom('employee', 'agent', 'auditor', 'l1-responder'), { maxLength: 3 }),
  }),
  resource: fc.record({
    type: fc.constant('Ticket'), id: fc.constant('t'), tenantId: fc.constant('org-a'), version: fc.constant('1'),
    attributes: fc.record({ ownerId: fc.constantFrom('user-a', 'svc-l1'), restricted: fc.boolean(), status: fc.constantFrom('open', 'resolved', 'closed'), priority: fc.integer({ min: 0, max: 2 }) }, { requiredKeys: [] }),
  }),
  action: fc.constantFrom('read', 'update'),
  expectedAccessEpoch: fc.constant('e'),
});

test('CASL provider and reference matcher agree in valid contexts (condition matching dominates)', () => {
  fc.assert(fc.property(focusedArb, (q) => {
    assert.deepEqual(strip(authorize(casl, q)), strip(authorize(ref, q)));
  }), { numRuns: RUNS, seed: SEED });
});

test('tenant mismatch, inactive and stale context are never allow', () => {
  fc.assert(fc.property(requestArb, (q) => {
    const d = authorize(casl, q);
    const p = q.principal;
    if (p.tenantId !== q.resource.tenantId || p.tenantId !== 'org-a' || !p.active || !p.membershipActive || q.expectedAccessEpoch !== p.accessEpoch) {
      assert.notEqual(d.outcome, 'allow');
    }
  }), { numRuns: RUNS, seed: SEED });
});

test('adding a mandatory deny can never turn a non-allow into allow, and output fields ⊆ action catalog', () => {
  const extraDeny = { id: 'extra-deny', principalKinds: ['human', 'service'], roles: [], action: 'read', subjectType: 'Ticket', conditions: [{ field: 'status', op: 'eq', value: 'closed' }] };
  const stricter = compilePolicy({ ...policy, mandatoryDenies: [...policy.mandatoryDenies, extraDeny] }, policyRef, catalog, catalogRef, caslProvider, validators).compiled;
  const readFields = new Set(catalog.resourceTypes[0].actions.find((a) => a.id === 'read').fields);
  const writeFields = new Set(catalog.resourceTypes[0].actions.find((a) => a.id === 'update').fields);
  fc.assert(fc.property(requestArb, (q) => {
    const a = authorize(casl, q);
    const b = authorize(stricter, q);
    if (a.outcome !== 'allow') assert.notEqual(b.outcome, 'allow');
    if (a.outcome === 'allow') for (const f of a.fields) assert.ok((q.action === 'read' ? readFields : writeFields).has(f));
  }), { numRuns: RUNS, seed: SEED });
});

test('service principals never receive human-only grants', () => {
  fc.assert(fc.property(requestArb, (q) => {
    const d = authorize(casl, q);
    if (q.principal.kind === 'service' && d.outcome === 'allow') {
      assert.deepEqual([...d.evidence.matchedRuleIds], ['l1-open-read']);
    }
  }), { numRuns: RUNS, seed: SEED });
});

test('decisions are deterministic for identical input', () => {
  fc.assert(fc.property(requestArb, (q) => {
    assert.deepEqual(strip(authorize(casl, q)), strip(authorize(casl, structuredClone(q))));
  }), { numRuns: 500, seed: SEED });
});
