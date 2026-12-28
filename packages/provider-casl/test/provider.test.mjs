// A1-04: the CASL RuleMatchProvider on its own (prepare / matchRules). Acceptance A04, A06, A07.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCaslProvider, PROVIDER_VERSION } from '@accesskit-js/provider-casl';
import { policy } from '../../../test/support/fixtures.mjs';

const rules = Object.freeze([...policy.mandatoryDenies, ...policy.grants]);
const rule = (id, conditions) => ({ id, principalKinds: ['human'], roles: ['employee'], action: 'read', subjectType: 'Ticket', conditions });
const prepareOk = (p, rs) => {
  const r = p.prepare(rs);
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.handle;
};
const request = (attributes, principalId = 'user-a') => Object.freeze({
  principal: Object.freeze({ id: principalId, kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: Object.freeze(['employee']), accessEpoch: 'e1' }),
  resource: Object.freeze({ type: 'Ticket', id: 't1', tenantId: 'org-a', version: 'r1', attributes: Object.freeze(Object.assign(Object.create(null), attributes)) }),
  action: 'read',
  expectedAccessEpoch: 'e1',
});

test('a frozen provider with a bounded, visible-ASCII version; each call returns a new object', () => {
  const p = createCaslProvider();
  assert.ok(Object.isFrozen(p));
  assert.deepEqual(Object.keys(p), ['version', 'prepare', 'matchRules']);
  assert.equal(p.version, PROVIDER_VERSION);
  assert.match(p.version, /^[\x21-\x7e]{1,256}$/);
  assert.notEqual(createCaslProvider(), p);
});

test('prepare: the example policy; the handle is an empty frozen object', () => {
  const handle = prepareOk(createCaslProvider(), rules);
  assert.ok(Object.isFrozen(handle));
  assert.deepEqual(Reflect.ownKeys(handle), []);
  assert.equal(Object.getPrototypeOf(handle), null);
});

test('prepare: conditions that cannot be expressed exactly are unsupported', () => {
  const p = createCaslProvider();
  const unsupported = [
    ['eq twice on one field', [{ field: 'status', op: 'eq', value: 'a' }, { field: 'status', op: 'eq', value: 'b' }]],
    ['in twice on one field', [{ field: 'status', op: 'in', values: ['a'] }, { field: 'status', op: 'in', values: ['b'] }]],
    ['eq and eqPrincipalId on one field', [{ field: 'ownerId', op: 'eq', value: 'a' }, { field: 'ownerId', op: 'eqPrincipalId' }]],
    ['unknown op', [{ field: 'status', op: 'regex', value: '^a' }]],
    ['dotted field', [{ field: 'a.b', op: 'eq', value: 1 }]],
    ['__proto__ field', [{ field: '__proto__', op: 'eq', value: 1 }]],
    ['non-scalar value', [{ field: 'status', op: 'eq', value: null }]],
    ['float value', [{ field: 'priority', op: 'eq', value: 1.5 }]],
    ['empty in', [{ field: 'status', op: 'in', values: [] }]],
  ];
  for (const [name, conditions] of unsupported) {
    assert.deepEqual(p.prepare([rule('r', conditions)]), { status: 'error', code: 'unsupported' }, name);
  }
  // eq and in on one field are expressible (one operator object, ANDed).
  prepareOk(p, [rule('r', [{ field: 'status', op: 'eq', value: 'a' }, { field: 'status', op: 'in', values: ['a', 'b'] }])]);
});

test('prepare: duplicate IDs or unreadable rules are provider errors', () => {
  const p = createCaslProvider();
  assert.deepEqual(p.prepare([rule('r', []), rule('r', [])]), { status: 'error', code: 'provider_error' });
  assert.deepEqual(p.prepare(null), { status: 'error', code: 'provider_error' });
  assert.deepEqual(p.prepare([{ get id() { throw new Error('boom'); } }]), { status: 'error', code: 'provider_error' });
});

test('matchRules: instance conditions (A06), AND within a rule, rules independent, candidate order kept', () => {
  const p = createCaslProvider();
  const h = prepareOk(p, [
    rule('none', []),
    rule('own', [{ field: 'ownerId', op: 'eqPrincipalId' }]),
    rule('open-p1', [{ field: 'status', op: 'eq', value: 'open' }, { field: 'priority', op: 'eq', value: 1 }]),
    rule('closed', [{ field: 'status', op: 'in', values: ['resolved', 'closed'] }]),
    rule('same-field', [{ field: 'status', op: 'eq', value: 'open' }, { field: 'status', op: 'in', values: ['open', 'new'] }]),
    rule('restricted', [{ field: 'restricted', op: 'eq', value: true }]),
  ]);
  const all = ['restricted', 'same-field', 'closed', 'open-p1', 'own', 'none'];
  const m = (attrs, pid) => p.matchRules(h, all, request({ ownerId: 'user-a', restricted: false, status: 'open', priority: 1, ...attrs }, pid));
  assert.deepEqual(m({}), { status: 'ok', matchedRuleIds: ['same-field', 'open-p1', 'own', 'none'] });
  assert.deepEqual(m({ priority: 2, status: 'closed', restricted: true }).matchedRuleIds, ['restricted', 'closed', 'own', 'none']);
  assert.deepEqual(m({}, 'user-b').matchedRuleIds, ['same-field', 'open-p1', 'none'], 'eqPrincipalId follows the principal');
  assert.deepEqual(m({ ownerId: 'user-b' }, 'user-b').matchedRuleIds, ['same-field', 'open-p1', 'own', 'none']);
  assert.deepEqual(m({ priority: '1' }).status, 'ok');
  assert.deepEqual(m({ priority: '1' }).matchedRuleIds.includes('open-p1'), false, 'no type coercion');
  assert.deepEqual(p.matchRules(h, [], request({})), { status: 'ok', matchedRuleIds: [] });
});

test('matchRules: a missing or non-scalar attribute is invalid, never a silent non-match (A07)', () => {
  const p = createCaslProvider();
  const h = prepareOk(p, [rule('restricted', [{ field: 'restricted', op: 'eq', value: true }]), rule('own', [{ field: 'ownerId', op: 'eqPrincipalId' }])]);
  assert.deepEqual(p.matchRules(h, ['restricted'], request({})), { status: 'error', code: 'invalid' });
  assert.deepEqual(p.matchRules(h, ['own'], request({ restricted: true })), { status: 'error', code: 'invalid' });
  assert.deepEqual(p.matchRules(h, ['restricted'], request({ restricted: [true] })), { status: 'error', code: 'invalid' });
  assert.deepEqual(p.matchRules(h, ['restricted'], request({ restricted: null })), { status: 'error', code: 'invalid' });
});

test('matchRules: unknown handles or IDs are invalid; a broken request is a provider error', () => {
  const p = createCaslProvider();
  const h = prepareOk(p, rules);
  const req = request({ ownerId: 'user-a', restricted: false });
  for (const forged of [{}, Object.freeze(Object.create(null)), null, undefined, 'h', prepareOk(createCaslProvider(), [])]) {
    assert.deepEqual(p.matchRules(forged, ['restricted-read'], req), { status: 'error', code: 'invalid' });
  }
  assert.deepEqual(p.matchRules(h, ['nope'], req), { status: 'error', code: 'invalid' });
  assert.deepEqual(p.matchRules(h, ['restricted-read'], null), { status: 'error', code: 'provider_error' });
  // A handle from another provider object of this package is shared state: it is accepted.
  assert.equal(createCaslProvider().matchRules(h, ['restricted-read'], req).status, 'ok');
});

test('matchRules: the frozen request snapshot is accepted and left untouched', () => {
  const p = createCaslProvider();
  const h = prepareOk(p, rules);
  const req = request({ ownerId: 'user-a', restricted: true });
  assert.deepEqual(p.matchRules(h, ['restricted-read'], req), { status: 'ok', matchedRuleIds: ['restricted-read'] });
  assert.deepEqual(Object.keys(req.resource.attributes), ['ownerId', 'restricted']);
  assert.equal(Object.getPrototypeOf(req.resource.attributes), null);
});

test('rules changed after prepare do not change the prepared abilities', () => {
  const p = createCaslProvider();
  const mutable = [
    rule('r', [{ field: 'status', op: 'eq', value: 'open' }]),
    rule('own', [{ field: 'ownerId', op: 'eqPrincipalId' }, { field: 'status', op: 'in', values: ['open'] }]),
  ];
  const h = prepareOk(p, mutable);
  mutable[0].conditions[0].value = 'closed';
  mutable[1].conditions[1].values[0] = 'closed';
  mutable[1].conditions.pop();
  mutable.length = 0;
  assert.deepEqual(p.matchRules(h, ['r', 'own'], request({ status: 'open', ownerId: 'user-a' })).matchedRuleIds, ['r', 'own']);
  assert.deepEqual(p.matchRules(h, ['r', 'own'], request({ status: 'closed', ownerId: 'user-a' })).matchedRuleIds, []);
});

test('the package exports only the provider factory and its versions', async () => {
  const mod = await import('@accesskit-js/provider-casl');
  assert.deepEqual(Object.keys(mod).sort(), ['CASL_VERSION', 'PACKAGE_VERSION', 'PROVIDER_VERSION', 'createCaslProvider']);
  await assert.rejects(import('@accesskit-js/provider-casl/dist/provider.js'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
});
