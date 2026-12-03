// Q02 / A01-A12: fixed fixtures with independent expected values, run against both providers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compilePolicy, authorize } from '../src/evaluator.mjs';
import { caslProvider } from '../src/provider-casl.mjs';
import { referenceProvider } from './support/reference-provider.mjs';
import { catalog, policy, policyRef, catalogRef, authzCases, invalidCases, validators, applyPatch } from './support/fixtures.mjs';

const sameSet = (a, b) => assert.deepEqual([...a].sort(), [...b].sort());

for (const provider of [caslProvider, referenceProvider]) {
  const compiled = compilePolicy(policy, policyRef, catalog, catalogRef, provider, validators);

  test(`[${provider.version}] base policy compiles and is frozen`, () => {
    assert.equal(compiled.status, 'ok');
    assert.ok(Object.isFrozen(compiled.compiled));
    assert.ok(Object.isFrozen(compiled.compiled._rules[0].conditions));
  });

  for (const c of authzCases) {
    test(`[${provider.version}] ${c.id} ${c.description}`, () => {
      const req = { principal: c.principal, resource: c.resource, action: c.action, expectedAccessEpoch: c.expectedAccessEpoch };
      const before = structuredClone(req);
      const d = authorize(compiled.compiled, req);
      assert.equal(d.outcome, c.expected.outcome);
      if (c.expected.outcome === 'allow') sameSet(d.fields, c.expected.fields);
      else assert.equal(d.reasonCode, c.expected.reasonCode);
      for (const [k, v] of Object.entries(c.expected.evidence ?? {})) assert.equal(d.evidence[k], v);
      assert.deepEqual(req, before, 'request must not be mutated');
      assert.equal(d.evidence.outcome, d.outcome);
    });
  }

  for (const c of invalidCases) {
    test(`[${provider.version}] ${c.id} ${c.description}`, () => {
      const r = compilePolicy(applyPatch(policy, c.patch), policyRef, catalog, catalogRef, provider, validators);
      assert.equal(r.status, 'error');
      assert.equal(r.stage, c.expected.stage);
      assert.equal(r.reasonCode, c.expected.reasonCode);
      assert.equal(r.compiled, undefined, 'no partial compile');
    });
  }
}

test('provider failures never turn into allow (A01)', () => {
  const broken = [
    { version: 'throws', prepare: (r) => ({ status: 'ok', handle: r }), matchRules: () => { throw new Error('boom'); } },
    { version: 'unknown-id', prepare: (r) => ({ status: 'ok', handle: r }), matchRules: () => ({ status: 'ok', matchedRuleIds: ['not-a-candidate'] }) },
    { version: 'dup-id', prepare: (r) => ({ status: 'ok', handle: r }), matchRules: (_h, ids) => ({ status: 'ok', matchedRuleIds: [ids[0], ids[0]] }) },
    { version: 'garbage', prepare: (r) => ({ status: 'ok', handle: r }), matchRules: () => 'allow' },
    { version: 'unsupported', prepare: (r) => ({ status: 'ok', handle: r }), matchRules: () => ({ status: 'error', code: 'unsupported' }) },
  ];
  const c = authzCases.find((x) => x.id === 'F01');
  for (const p of broken) {
    const { compiled } = compilePolicy(policy, policyRef, catalog, catalogRef, p, validators);
    const d = authorize(compiled, { principal: c.principal, resource: c.resource, action: c.action, expectedAccessEpoch: c.expectedAccessEpoch });
    assert.equal(d.outcome, 'error', p.version);
    assert.ok(['PROVIDER_ERROR', 'UNSUPPORTED'].includes(d.reasonCode), p.version);
  }
});

test('malformed requests are errors, never allow (A08)', () => {
  const { compiled } = compilePolicy(policy, policyRef, catalog, catalogRef, caslProvider, validators);
  const c = authzCases.find((x) => x.id === 'F03');
  const base = { principal: c.principal, resource: c.resource, action: c.action, expectedAccessEpoch: c.expectedAccessEpoch };
  const variants = [
    null, {}, { ...base, principal: { ...base.principal, kind: 'robot' } },
    { ...base, resource: { ...base.resource, attributes: JSON.parse('{"__proto__":{"restricted":false}}') } },
    { ...base, resource: { ...base.resource, attributes: { restricted: false, ownerId: 1.5 } } },
    { ...base, resource: { ...base.resource, attributes: { restricted: false, ownerId: 'あ'.repeat(683) } } },
    { ...base, principal: { ...base.principal, roles: 'agent' } },
  ];
  for (const v of variants) {
    const d = authorize(compiled, v);
    assert.equal(d.outcome, 'error');
    assert.equal(d.reasonCode, 'INVALID_INPUT');
  }
});
