// A1-02: compilePolicy (contracts/11 §1, §1.3; ADR-012, ADR-015). Acceptance A08, A09, A12.
// Runs against the built package through its own `exports`, as a consumer would.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compilePolicy } from '@accesskit-js/core';
import { policy, catalog, policyRef, catalogRef, invalidCases, stubProvider, applyPatch } from '../../../test/support/fixtures.mjs';

const bytesOf = (v) => Buffer.byteLength(JSON.stringify(v), 'utf8');
const compile = (p = policy, pr = policyRef, c = catalog, cr = catalogRef, provider = stubProvider().provider) =>
  compilePolicy(p, pr, c, cr, provider);

/** An error result: frozen, exactly {status, reasonCode, stage}, no compiled policy (A12). */
function assertError(r, stage, reasonCode, msg) {
  assert.deepEqual({ ...r }, { status: 'error', reasonCode, stage }, msg);
  assert.deepEqual(Object.keys(r).sort(), ['reasonCode', 'stage', 'status'], msg);
  assert.ok(Object.isFrozen(r), msg);
}

test('the example policy compiles to a frozen CompiledPolicy with exactly the contract fields', () => {
  const { provider, calls } = stubProvider();
  const r = compile(policy, policyRef, catalog, catalogRef, provider);
  assert.equal(r.status, 'ok');
  assert.ok(Object.isFrozen(r));
  const c = r.compiled;
  assert.deepEqual(Object.keys(c), ['policyRef', 'catalogRef', 'tenantId', 'providerVersion']);
  assert.deepEqual(c.policyRef, policyRef);
  assert.deepEqual(c.catalogRef, catalogRef);
  assert.equal(c.tenantId, policy.tenantId);
  assert.equal(c.providerVersion, 'stub-1');
  for (const o of [c, c.policyRef, c.catalogRef]) assert.ok(Object.isFrozen(o));
  assert.notEqual(c.policyRef, policyRef, 'refs are copied, not shared with the caller');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].self, provider, 'prepare is called as a method of the provider');
});

test('provider.prepare receives every rule, denies first, as deep-frozen copies', () => {
  const { provider, calls } = stubProvider();
  compile(policy, policyRef, catalog, catalogRef, provider);
  const { rules } = calls[0];
  assert.deepEqual(rules, [...policy.mandatoryDenies, ...policy.grants]);
  const isDeepFrozen = (v) => typeof v !== 'object' || v === null || (Object.isFrozen(v) && Object.values(v).every(isDeepFrozen));
  assert.ok(isDeepFrozen(rules));
  assert.notEqual(rules[0], policy.mandatoryDenies[0]);
  assert.throws(() => rules.splice(0, 2), TypeError, 'mandatory denies cannot be dropped');
});

test('changing the inputs after compile does not reach the compiled rules or refs', () => {
  const p = structuredClone(policy);
  const pr = { ...policyRef };
  const { provider, calls } = stubProvider();
  const r = compile(p, pr, structuredClone(catalog), { ...catalogRef }, provider);
  p.mandatoryDenies.length = 0;
  p.grants[0].roles.push('admin');
  pr.revision = 99;
  assert.equal(calls[0].rules.length, policy.mandatoryDenies.length + policy.grants.length);
  assert.deepEqual(calls[0].rules[policy.mandatoryDenies.length].roles, policy.grants[0].roles);
  assert.equal(r.compiled.policyRef.revision, policy.revision);
});

test('the inputs are not modified', () => {
  const p = structuredClone(policy);
  const c = structuredClone(catalog);
  compile(p, { ...policyRef }, c, { ...catalogRef });
  assert.deepEqual(p, policy);
  assert.deepEqual(c, catalog);
  assert.ok(!Object.isFrozen(p.grants[0]), 'caller objects are not frozen');
});

test('same input, same result; key order of the inputs does not matter (A12)', () => {
  const reorder = (v) => (Array.isArray(v) ? v.map(reorder)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).reverse().map((k) => [k, reorder(v[k])])) : v);
  const a = compile();
  const b = compile(reorder(policy), policyRef, reorder(catalog), catalogRef);
  assert.deepEqual(a, b);
  assert.deepEqual(compile(), a);
});

// --- A08 / A09: fixtures/policy-invalid-cases.json (independent expected values) ---

for (const c of invalidCases) {
  test(`${c.id} ${c.description}`, () => {
    const { provider, calls } = stubProvider();
    const r = compilePolicy(applyPatch(policy, c.patch), policyRef, catalog, catalogRef, provider);
    assertError(r, c.expected.stage, c.expected.reasonCode, c.id);
    assert.equal(calls.length, 0, 'provider is not consulted for an invalid policy');
  });
}

// --- schema stage (A08) ---

test('schema stage: unknown keys, reserved identifiers and dangerous keys', () => {
  const cases = {
    'top-level unknown key': { ...structuredClone(policy), extra: 1 },
    '__proto__ as an own key': JSON.parse(JSON.stringify(policy).replace('{', '{"__proto__":{"x":1},')),
    'constructor as a role': applyPatch(policy, [{ op: 'replace', path: '/grants/0/roles', value: ['constructor'] }]),
    'all as an action': applyPatch(policy, [{ op: 'replace', path: '/grants/0/action', value: 'all' }]),
    'dotted attribute path': applyPatch(policy, [{ op: 'replace', path: '/grants/0/conditions/0/field', value: 'owner.id' }]),
    'unknown operator': applyPatch(policy, [{ op: 'replace', path: '/grants/0/conditions/0', value: { field: 'ownerId', op: 'regex', value: '.*' } }]),
    'eq without value': applyPatch(policy, [{ op: 'replace', path: '/grants/0/conditions/0', value: { field: 'ownerId', op: 'eq' } }]),
    'non-integer number': applyPatch(policy, [{ op: 'replace', path: '/grants/3/conditions/1/value', value: 1.5 }]),
    'unsafe integer': applyPatch(policy, [{ op: 'replace', path: '/grants/3/conditions/1/value', value: 2 ** 53 }]),
    'null scalar': applyPatch(policy, [{ op: 'replace', path: '/grants/3/conditions/1/value', value: null }]),
    'empty in': applyPatch(policy, [{ op: 'replace', path: '/grants/3/conditions/0/values', value: [] }]),
    '65 in values': applyPatch(policy, [{ op: 'replace', path: '/grants/3/conditions/0/values', value: Array.from({ length: 65 }, (_, i) => `s${i}`) }]),
    '17 conditions': applyPatch(policy, [{ op: 'replace', path: '/grants/1/conditions', value: Array.from({ length: 17 }, () => ({ field: 'restricted', op: 'eq', value: false })) }]),
    'principalKinds empty': applyPatch(policy, [{ op: 'replace', path: '/grants/0/principalKinds', value: [] }]),
    'principalKinds unknown': applyPatch(policy, [{ op: 'replace', path: '/grants/0/principalKinds', value: ['robot'] }]),
    'duplicate role': applyPatch(policy, [{ op: 'replace', path: '/grants/1/roles', value: ['agent', 'agent'] }]),
    'schemaVersion 2': { ...structuredClone(policy), schemaVersion: 2 },
    'semanticsVersion strict/2': { ...structuredClone(policy), semanticsVersion: 'strict/2' },
    'revision 0': { ...structuredClone(policy), revision: 0 },
    '257 grants': { ...structuredClone(policy), grants: Array.from({ length: 257 }, (_, i) => ({ ...policy.grants[1], id: `g${i}` })) },
    '2,049 code points': applyPatch(policy, [{ op: 'replace', path: '/grants/4/conditions/0/value', value: 'a'.repeat(2049) }]),
  };
  for (const [name, p] of Object.entries(cases)) assertError(compile(p), 'schema', 'INVALID_POLICY', name);
});

test('schema stage: inputs with no JSON form are errors, never exceptions', () => {
  const cyclic = structuredClone(policy);
  cyclic.grants[0].self = cyclic;
  const throwingGetter = { ...structuredClone(policy), get grants() { throw new Error('boom'); } };
  const throwingToJSON = { ...structuredClone(policy), toJSON() { throw new Error('boom'); } };
  for (const [name, p] of Object.entries({
    undefined, null: null, string: 'policy', bigint: { ...structuredClone(policy), revision: 1n }, cyclic, throwingGetter, throwingToJSON,
    function: () => policy, symbol: Symbol('p'),
  })) assertError(compilePolicy(p, policyRef, catalog, catalogRef, stubProvider().provider), 'schema', 'INVALID_POLICY', name);
  assertError(compilePolicy(policy, policyRef, undefined, catalogRef, stubProvider().provider), 'schema', 'INVALID_POLICY', 'catalog undefined');
  assertError(compile(policy, policyRef, { ...catalog, roles: [] }), 'schema', 'INVALID_POLICY', 'catalog without roles');
});

test('getters on the policy run once; the value read is the one compiled', () => {
  let reads = 0;
  const p = structuredClone(policy);
  Object.defineProperty(p, 'tenantId', { enumerable: true, get() { reads++; return reads === 1 ? 'org-a' : 'org-b'; } });
  const r = compile(p);
  assert.equal(reads, 1);
  assert.equal(r.compiled.tenantId, 'org-a');
});

test('maxLength counts code points: 2,048 astral characters pass the schema and fail the byte limit', () => {
  const astral = '\u{1F600}'.repeat(2048); // 4,096 UTF-16 units, 8,192 bytes
  assertError(compile(applyPatch(policy, [{ op: 'replace', path: '/grants/4/conditions/0/value', value: astral }])), 'semantic', 'LIMIT_EXCEEDED');
});

// --- semantic stage (A09) ---

test('scalar strings: exactly 2,048 UTF-8 bytes compile, 2,049 are LIMIT_EXCEEDED (also inside in)', () => {
  const at = (value) => compile(applyPatch(policy, [{ op: 'replace', path: '/grants/4/conditions/0/value', value }]));
  assert.equal(at('a'.repeat(2048)).status, 'ok');
  assert.equal(at('\u{1F600}'.repeat(512)).status, 'ok');
  assertError(at(`${'\u{1F600}'.repeat(511)}aaaaa`), 'semantic', 'LIMIT_EXCEEDED');
  const inValues = applyPatch(policy, [{ op: 'replace', path: '/grants/3/conditions/0/values', value: ['resolved', 'あ'.repeat(683)] }]);
  assertError(compile(inValues), 'semantic', 'LIMIT_EXCEEDED');
});

// Schema-valid policy whose compact JSON is exactly `target` bytes (grows an `in` condition).
function policyOfSize(target) {
  const withValues = (values) => applyPatch(policy, [{ op: 'replace', path: '/grants/4/conditions/0', value: { field: 'status', op: 'in', values } }]);
  const values = ['open'];
  for (let i = 0; bytesOf(withValues([...values, `v${i}-`.padEnd(2000, 'a')])) <= target; i++) values.push(`v${i}-`.padEnd(2000, 'a'));
  const remain = target - bytesOf(withValues(values)) - 3;
  if (remain >= 1) values.push('z'.repeat(remain));
  const p = withValues(values);
  assert.equal(bytesOf(p), target);
  return p;
}

test('policy budget: exactly 64 KiB compiles, one byte more is LIMIT_EXCEEDED before parsing', () => {
  assert.equal(compile(policyOfSize(64 * 1024)).status, 'ok');
  assertError(compile(policyOfSize(64 * 1024 + 1)), 'semantic', 'LIMIT_EXCEEDED');
  // The budget is checked first, even for a policy that is also schema-invalid.
  assertError(compile({ ...policyOfSize(64 * 1024 + 1), extra: true }), 'semantic', 'LIMIT_EXCEEDED');
});

test('256 rules in total compile, 257 are LIMIT_EXCEEDED (each list alone is within the schema)', () => {
  const deny = (i) => ({ ...policy.mandatoryDenies[0], id: `d${i}` });
  const grant = (i) => ({ ...policy.grants[1], id: `g${i}` });
  const of = (nd, ng) => ({ ...structuredClone(policy), mandatoryDenies: Array.from({ length: nd }, (_, i) => deny(i)), grants: Array.from({ length: ng }, (_, i) => grant(i)) });
  assert.equal(compile(of(128, 128)).status, 'ok');
  assertError(compile(of(128, 129)), 'semantic', 'LIMIT_EXCEEDED');
});

test('semantic stage: values against catalog types', () => {
  const cases = {
    'integer for string attribute': [{ op: 'replace', path: '/grants/4/conditions/0/value', value: 1 }],
    'boolean for integer attribute': [{ op: 'replace', path: '/grants/3/conditions/1/value', value: true }],
    'in with 1 and "1"': [{ op: 'replace', path: '/grants/3/conditions/0/values', value: ['resolved', '1', 1] }],
    'eqPrincipalId on an unknown attribute': [{ op: 'replace', path: '/grants/0/conditions/0/field', value: 'assignee' }],
    'deny with an unknown role': [{ op: 'replace', path: '/mandatoryDenies/0/roles', value: ['ghost-role'] }],
    'deny on an unknown action': [{ op: 'replace', path: '/mandatoryDenies/0/action', value: 'export' }],
  };
  for (const [name, patch] of Object.entries(cases)) assertError(compile(applyPatch(policy, patch)), 'semantic', 'INVALID_POLICY', name);
});

test('semantic stage: a hard-prohibited field cannot be granted even if the action lists it', () => {
  const c = structuredClone(catalog);
  const t = c.resourceTypes[0];
  const read = t.actions.find((a) => a.id === 'read');
  t.hardProhibitedFields = [read.fields[0]];
  const p = applyPatch(policy, [{ op: 'replace', path: '/grants/1/fields', value: [read.fields[0]] }]);
  const cr = { ...catalogRef };
  assertError(compile(p, policyRef, c, cr), 'semantic', 'INVALID_POLICY');
});

test('semantic stage: catalog consistency (unique names, fields defined)', () => {
  const t0 = catalog.resourceTypes[0];
  const edits = {
    'duplicate role': (c) => c.roles.push({ ...c.roles[0] }),
    'duplicate resource type': (c) => c.resourceTypes.push(structuredClone(t0)),
    'duplicate attribute': (c) => c.resourceTypes[0].attributes.push({ ...t0.attributes[0] }),
    'duplicate field': (c) => c.resourceTypes[0].fields.push({ ...t0.fields[0] }),
    'duplicate action': (c) => c.resourceTypes[0].actions.push(structuredClone(t0.actions[0])),
    'action field not defined': (c) => c.resourceTypes[0].actions[0].fields.push('ghost'),
    'hard-prohibited field not defined': (c) => c.resourceTypes[0].hardProhibitedFields.push('ghost'),
  };
  for (const [name, edit] of Object.entries(edits)) {
    const c = structuredClone(catalog);
    edit(c);
    assertError(compile(policy, policyRef, c, catalogRef), 'semantic', 'INVALID_POLICY', name);
  }
});

test('semantic stage: refs must be well-formed and name the given definitions', () => {
  const bad = {
    'policyRef id': [{ ...policyRef, id: 'other' }, catalogRef],
    'policyRef revision': [{ ...policyRef, revision: 2 }, catalogRef],
    'catalogRef id': [policyRef, { ...catalogRef, id: 'other' }],
    'catalogRef revision': [policyRef, { ...catalogRef, revision: 2 }],
    'policyRef null': [null, catalogRef],
    'catalogRef array': [policyRef, []],
    'policyRef extra key': [{ ...policyRef, note: 'x' }, catalogRef],
    'catalogRef missing digest': [policyRef, { id: catalogRef.id, revision: catalogRef.revision }],
    'empty digest': [{ ...policyRef, digest: '' }, catalogRef],
    'digest with a space': [policyRef, { ...catalogRef, digest: 'sha256: x' }],
    'digest with a control character': [{ ...policyRef, digest: 'sha256:\nx' }, catalogRef],
    'digest too long': [{ ...policyRef, digest: 'x'.repeat(257) }, catalogRef],
    'revision as string': [{ ...policyRef, revision: '1' }, catalogRef],
    'class instance': [Object.assign(new (class Ref {})(), policyRef), catalogRef],
    'throwing getter': [{ ...policyRef, get digest() { throw new Error('boom'); } }, catalogRef],
  };
  for (const [name, [pr, cr]] of Object.entries(bad)) assertError(compile(policy, pr, catalog, cr), 'semantic', 'INVALID_POLICY', name);
  assert.equal(compile(policy, { ...policyRef, digest: 'x'.repeat(256) }).status, 'ok');
});

test('an unsupported semanticsVersion in policyRef is UNSUPPORTED', () => {
  assertError(compile(policy, { ...policyRef, semanticsVersion: 'strict/2' }), 'semantic', 'UNSUPPORTED');
});

// --- provider stage ---

test('provider stage: malformed providers and prepare results are INVALID_POLICY, never thrown', () => {
  const { provider: base } = stubProvider();
  const providers = {
    'version missing': { ...base, version: undefined },
    'version empty': { ...base, version: '' },
    'version with a space': { ...base, version: 'stub 1' },
    'version not a string': { ...base, version: 1 },
    'prepare missing': { ...base, prepare: undefined },
    'matchRules missing': { ...base, matchRules: 'no' },
    'throwing version getter': { ...base, get version() { throw new Error('boom'); } },
    'prepare throws': { ...base, prepare() { throw new Error('boom'); } },
    'prepare returns null': { ...base, prepare: () => null },
    'prepare returns a string': { ...base, prepare: () => 'ok' },
    'prepare returns {}': { ...base, prepare: () => ({}) },
    'ok without handle': { ...base, prepare: () => ({ status: 'ok' }) },
    'provider_error': { ...base, prepare: () => ({ status: 'error', code: 'provider_error' }) },
    'unknown error code': { ...base, prepare: () => ({ status: 'error', code: 'weird' }) },
    'throwing status getter': { ...base, prepare: () => ({ get status() { throw new Error('boom'); } }) },
    'drops mandatory denies': { ...base, prepare(rules) { rules.splice(0, 2); return { status: 'ok', handle: null }; } },
    'edits a rule': { ...base, prepare(rules) { rules[0].roles.push('x'); return { status: 'ok', handle: null }; } },
    'provider null': null,
  };
  for (const [name, provider] of Object.entries(providers)) {
    assertError(compilePolicy(policy, policyRef, catalog, catalogRef, provider), 'provider', 'INVALID_POLICY', name);
  }
});

test('provider stage: unsupported is UNSUPPORTED; a handle of undefined is still a handle', () => {
  const { provider } = stubProvider({ prepare: () => ({ status: 'error', code: 'unsupported' }) });
  assertError(compile(policy, policyRef, catalog, catalogRef, provider), 'provider', 'UNSUPPORTED');
  const { provider: p2 } = stubProvider({ prepare: () => ({ status: 'ok', handle: undefined }) });
  assert.equal(compile(policy, policyRef, catalog, catalogRef, p2).status, 'ok');
});

test('provider members are read once', () => {
  let reads = 0;
  const { provider } = stubProvider();
  const counting = { get version() { reads++; return 'stub-1'; }, prepare: provider.prepare, matchRules: provider.matchRules };
  assert.equal(compilePolicy(policy, policyRef, catalog, catalogRef, counting).status, 'ok');
  assert.equal(reads, 1);
});
