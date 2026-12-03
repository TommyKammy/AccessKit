// Regression tests for compilePolicy guards (PR #1 review): frozen rule list before provider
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
