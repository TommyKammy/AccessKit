// Regression tests for compilePolicy/authorize guards (PR #1 review): frozen rule list before provider
// preparation, provider preparation failures, aggregate policy byte budget (04 §5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compilePolicy, authorize, MAX_POLICY_BYTES } from '../src/evaluator.mjs';
import { referenceProvider } from './support/reference-provider.mjs';
import { catalog, policy, policyRef, catalogRef, authzCases, validators, applyPatch } from './support/fixtures.mjs';

const encoder = new TextEncoder();
const bytesOf = (p) => encoder.encode(JSON.stringify(p)).byteLength;
const reqOf = (c) => ({ principal: c.principal, resource: c.resource, action: c.action, expectedAccessEpoch: c.expectedAccessEpoch });

test('provider cannot remove mandatory denies during prepare (rule list is frozen)', () => {
  const splicing = {
    version: 'splicing',
    prepare(rules) {
      const handle = referenceProvider.prepare([...rules]).handle;
      rules.splice(0, 2); // try to drop restricted-read / restricted-update
      return { status: 'ok', handle };
    },
    matchRules: referenceProvider.matchRules,
  };
  const r = compilePolicy(policy, policyRef, catalog, catalogRef, splicing, validators);
  assert.equal(r.status, 'error');
  assert.equal(r.stage, 'provider');
  assert.equal(r.compiled, undefined);
});

test('a provider that only reads the rules still compiles and F05/F14 stay MANDATORY_DENY', () => {
  const reading = { version: 'reading', prepare: (rules) => referenceProvider.prepare([...rules]), matchRules: referenceProvider.matchRules };
  const { compiled } = compilePolicy(policy, policyRef, catalog, catalogRef, reading, validators);
  for (const id of ['F05', 'F14']) {
    const d = authorize(compiled, reqOf(authzCases.find((c) => c.id === id)));
    assert.equal(d.reasonCode, 'MANDATORY_DENY', id);
  }
});

test('provider prepare failures become provider-stage compile errors, never throw', () => {
  const bad = [
    () => { throw new Error('boom'); },
    () => null,
    () => undefined,
    () => 'ok',
    () => ({}),
    () => ({ status: 'ok' }), // no handle
    () => ({ status: 'error', code: 'provider_error' }),
  ];
  for (const prepare of bad) {
    const r = compilePolicy(policy, policyRef, catalog, catalogRef, { version: 'bad', prepare, matchRules: () => ({ status: 'ok', matchedRuleIds: [] }) }, validators);
    assert.equal(r.status, 'error');
    assert.equal(r.stage, 'provider');
    assert.equal(r.reasonCode, 'INVALID_POLICY');
    assert.equal(r.compiled, undefined);
  }
  const unsupported = compilePolicy(policy, policyRef, catalog, catalogRef,
    { version: 'u', prepare: () => ({ status: 'error', code: 'unsupported' }), matchRules: () => ({}) }, validators);
  assert.equal(unsupported.reasonCode, 'UNSUPPORTED');
});

// Build a schema-valid policy whose compact JSON is exactly `target` bytes by growing an `in`
// condition on the service grant (distinct ASCII strings, each ≤ 2,048 bytes).
function policyOfSize(target) {
  const withValues = (values) => applyPatch(policy, [{ op: 'replace', path: '/grants/4/conditions/0', value: { field: 'status', op: 'in', values } }]);
  const values = ['open'];
  for (let i = 0; bytesOf(withValues([...values, `v${i}-`.padEnd(2000, 'a')])) <= target; i++) values.push(`v${i}-`.padEnd(2000, 'a'));
  const remain = target - bytesOf(withValues(values)) - 3; // `,"` + s + `"`
  if (remain >= 1) values.push('z'.repeat(remain));
  const p = withValues(values);
  assert.equal(bytesOf(p), target, 'helper must hit the exact size');
  return p;
}

test('aggregate policy budget: exactly 64 KiB compiles, one byte more is LIMIT_EXCEEDED', () => {
  const atLimit = policyOfSize(MAX_POLICY_BYTES);
  assert.equal(validators.validatePolicy(atLimit), true);
  assert.equal(compilePolicy(atLimit, policyRef, catalog, catalogRef, referenceProvider, validators).status, 'ok');
  const over = policyOfSize(MAX_POLICY_BYTES + 1);
  assert.equal(validators.validatePolicy(over), true, 'schema alone does not bound the total size');
  const r = compilePolicy(over, policyRef, catalog, catalogRef, referenceProvider, validators);
  assert.deepEqual([r.status, r.reasonCode, r.stage], ['error', 'LIMIT_EXCEEDED', 'semantic']);
});

test('64 distinct 2,048-byte strings (review example, ~130 KB) are rejected before compilation', () => {
  const values = Array.from({ length: 64 }, (_, i) => `${i}-`.padEnd(2048, 'x'));
  const big = applyPatch(policy, [{ op: 'replace', path: '/grants/4/conditions/0', value: { field: 'status', op: 'in', values } }]);
  assert.ok(bytesOf(big) > 130_000);
  assert.equal(validators.validatePolicy(big), true);
  const r = compilePolicy(big, policyRef, catalog, catalogRef, referenceProvider, validators);
  assert.deepEqual([r.status, r.reasonCode], ['error', 'LIMIT_EXCEEDED']);
});

test('non-serialisable policy input is a schema-stage error, not a throw', () => {
  const r = compilePolicy({ ...policy, revision: 1n }, policyRef, catalog, catalogRef, referenceProvider, validators);
  assert.deepEqual([r.status, r.stage], ['error', 'schema']);
});

// authorize-time guards (PR #1 review): the provider must not widen its candidate list or change
// the request between the deny and grant queries.
const f01 = () => reqOf(authzCases.find((c) => c.id === 'F01'));
const compileWith = (provider) => compilePolicy(policy, policyRef, catalog, catalogRef, provider, validators).compiled;

test('F01 baseline: the employee is allowed without internalNote', () => {
  const d = authorize(compileWith(referenceProvider), f01());
  assert.equal(d.outcome, 'allow');
  assert.ok(!d.fields.includes('internalNote'));
});

test('a provider that appends agent-read to its candidate IDs cannot grant internalNote', () => {
  let attempted = false;
  const widening = {
    version: 'widening', prepare: referenceProvider.prepare,
    matchRules(handle, ids, request) {
      const res = referenceProvider.matchRules(handle, ids, request);
      try { ids.push('agent-read'); attempted = true; } catch { /* frozen */ }
      return res.status === 'ok' && res.matchedRuleIds.length ? { status: 'ok', matchedRuleIds: [...res.matchedRuleIds, 'agent-read'] } : res;
    },
  };
  const d = authorize(compileWith(widening), f01());
  assert.equal(attempted, false, 'candidate ID array must be frozen');
  assert.deepEqual([d.outcome, d.reasonCode], ['error', 'PROVIDER_ERROR']);
  assert.equal(d.fields, undefined);
});

test('the provider receives a frozen request; mutating it in the deny query cannot change the grant query', () => {
  const seen = [];
  const mutating = {
    version: 'mutating', prepare: referenceProvider.prepare,
    matchRules(handle, ids, request) {
      seen.push(Object.isFrozen(request) && Object.isFrozen(request.resource.attributes) && Object.isFrozen(request.principal.roles));
      try { request.resource.attributes.restricted = true; } catch { /* frozen */ }
      return referenceProvider.matchRules(handle, ids, request);
    },
  };
  const req = f01();
  const d = authorize(compileWith(mutating), req);
  assert.ok(seen.length > 0 && seen.every(Boolean));
  assert.equal(d.outcome, 'allow');
  assert.equal(Object.isFrozen(req.resource.attributes), false, "the caller's objects are not frozen");
});

test('request getters run once: a value that flips after validation is not seen by evaluation', () => {
  const base = f01();
  let reads = 0;
  const attributes = { ...base.resource.attributes };
  Object.defineProperty(attributes, 'restricted', { enumerable: true, get: () => (reads++ === 0 ? false : 'x') });
  const d = authorize(compileWith(referenceProvider), { ...base, resource: { ...base.resource, attributes } });
  assert.equal(reads, 1);
  assert.equal(d.outcome, 'allow');
});

test('provider results with non-string or getter-based IDs are rejected', () => {
  for (const matchedRuleIds of [[1], [null], [{ toString: () => 'employee-read' }]]) {
    const p = { version: 'odd', prepare: referenceProvider.prepare, matchRules: () => ({ status: 'ok', matchedRuleIds }) };
    assert.equal(authorize(compileWith(p), f01()).reasonCode, 'PROVIDER_ERROR');
  }
});

// Reference checks (PR #1 review): evidence names the catalog actually compiled.
test('catalogRef id or revision that differs from the supplied catalog is a semantic compile error', () => {
  for (const ref of [{ ...catalogRef, id: 'different-catalog' }, { ...catalogRef, revision: catalogRef.revision + 1 }, { ...catalogRef, id: 'different-catalog', revision: 2 }]) {
    const r = compilePolicy(policy, policyRef, catalog, ref, referenceProvider, validators);
    assert.deepEqual([r.status, r.reasonCode, r.stage, r.compiled], ['error', 'INVALID_POLICY', 'semantic', undefined]);
  }
});

test('matching refs compile and evidence carries them; non-object refs are compile errors, not throws', () => {
  const { compiled } = compilePolicy(policy, policyRef, catalog, catalogRef, referenceProvider, validators);
  const d = authorize(compiled, f01());
  assert.deepEqual([d.evidence.catalogRef.id, d.evidence.catalogRef.revision], [catalog.id, catalog.revision]);
  for (const [pr, cr] of [[null, catalogRef], [policyRef, null], [policyRef, 'ref'], [[], catalogRef]]) {
    const r = compilePolicy(policy, pr, catalog, cr, referenceProvider, validators);
    assert.deepEqual([r.status, r.reasonCode, r.stage], ['error', 'INVALID_POLICY', 'semantic']);
  }
});
