// A1-03: authorize - mandatory constraints and decision precedence (contracts/11 §1.1-1.2;
// ADR-013, ADR-014, ADR-015, ADR-022). Acceptance A01, A02, A03, A04, A10, A11.
// Runs against the built package through its own `exports`, as a consumer would.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authorize, compilePolicy, REASON_CODES } from '@accesskit-js/core';
import { policy, catalog, policyRef, catalogRef, authzCases, prng, SEED, RUNS } from '../../../test/support/fixtures.mjs';
import { referenceProvider } from '../../../test/support/reference-provider.mjs';
import { referenceDecision } from '../../../test/support/reference-evaluator.mjs';

const compileWith = (provider, p = policy) => {
  const r = compilePolicy(p, { ...policyRef }, catalog, catalogRef, provider);
  assert.equal(r.status, 'ok');
  return r.compiled;
};
const ref = referenceProvider();
const compiled = compileWith(ref.provider);

const requestOf = (c) => ({ principal: c.principal, resource: c.resource, action: c.action, expectedAccessEpoch: c.expectedAccessEpoch });
const F = (id) => structuredClone(requestOf(authzCases.find((c) => c.id === id)));
/** F01: employee user-a reads their own, unrestricted ticket (allow). */
const base = () => F('F01');

const EVIDENCE_KEYS = [
  'policyRef', 'catalogRef', 'providerVersion', 'tenantId', 'principalId', 'principalKind', 'resourceType', 'resourceId',
  'action', 'accessEpoch', 'resourceVersion', 'outcome', 'matchedRuleIds', 'ignoredRoleCount',
];
const isDeepFrozen = (v) => typeof v !== 'object' || v === null || (Object.isFrozen(v) && Object.values(v).every(isDeepFrozen));

/** A decision with complete evidence (contracts/11 §1), frozen, consistent with the request. */
function assertFull(d, req, c = compiled) {
  assert.ok(isDeepFrozen(d));
  const keys = d.outcome === 'allow' ? ['evidence', 'fields', 'outcome'] : ['evidence', 'outcome', 'reasonCode'];
  assert.deepEqual(Object.keys(d).sort(), keys);
  const e = d.evidence;
  assert.deepEqual(Object.keys(e).sort(), [...EVIDENCE_KEYS, ...(d.outcome === 'allow' ? [] : ['reasonCode'])].sort());
  assert.deepEqual(e.policyRef, c.policyRef);
  assert.deepEqual(e.catalogRef, c.catalogRef);
  assert.equal(e.providerVersion, c.providerVersion);
  assert.equal(e.tenantId, req.principal.tenantId);
  assert.equal(e.principalId, req.principal.id);
  assert.equal(e.principalKind, req.principal.kind);
  assert.equal(e.resourceType, req.resource.type);
  assert.equal(e.resourceId, req.resource.id);
  assert.equal(e.action, req.action);
  assert.equal(e.accessEpoch, req.principal.accessEpoch);
  assert.equal(e.resourceVersion, req.resource.version);
  assert.equal(e.outcome, d.outcome);
  assert.equal(e.reasonCode, d.reasonCode);
  const registered = new Set(catalog.roles.map((r) => r.id));
  assert.equal(e.ignoredRoleCount, new Set(req.principal.roles.filter((r) => !registered.has(r))).size);
}

/**
 * ADR-022: minimal evidence, nothing from the request; refs only for a genuine CompiledPolicy.
 * `genuine` is false, true (the shared `compiled`) or the genuine CompiledPolicy that was used.
 */
function assertMinimal(d, reasonCode, genuine, msg) {
  const c = genuine === true ? compiled : genuine;
  assert.ok(isDeepFrozen(d), msg);
  assert.deepEqual(Object.keys(d).sort(), ['evidence', 'outcome', 'reasonCode'], msg);
  assert.equal(d.outcome, 'error', msg);
  assert.equal(d.reasonCode, reasonCode, msg);
  const expected = genuine
    ? { outcome: 'error', reasonCode, policyRef: c.policyRef, catalogRef: c.catalogRef, providerVersion: c.providerVersion }
    : { outcome: 'error', reasonCode };
  assert.deepEqual({ ...d.evidence }, expected, msg);
}

// --- fixtures ---

test('authorization-cases F01-F32: outcome, reasonCode, fields (as a set) and listed evidence', () => {
  assert.equal(authzCases.length, 32);
  for (const c of authzCases) {
    const before = ref.calls.length;
    const req = requestOf(c);
    const d = authorize(compiled, req);
    assert.equal(d.outcome, c.expected.outcome, c.id);
    if (c.expected.reasonCode) assert.equal(d.reasonCode, c.expected.reasonCode, c.id);
    if (c.expected.fields) assert.deepEqual([...d.fields].sort(), [...c.expected.fields].sort(), c.id);
    for (const [k, v] of Object.entries(c.expected.evidence ?? {})) assert.deepEqual(d.evidence[k], v, `${c.id} evidence.${k}`);
    assertFull(d, req);
    // A03: decisions before rank 8 make no provider call (no external I/O).
    const providerRanks = ['MANDATORY_DENY', 'NO_GRANT', undefined];
    if (!providerRanks.includes(d.reasonCode)) assert.equal(ref.calls.length, before, `${c.id}: provider must not be called`);
  }
});

test('allow: fields are the union of matched grants within the action, in catalog order; matched IDs in policy order', () => {
  // F11: employee + agent on their own ticket: two grants match.
  const d = authorize(compiled, F('F11'));
  assert.deepEqual(d.fields, ['id', 'title', 'status', 'internalNote']);
  assert.deepEqual(d.evidence.matchedRuleIds, ['employee-own-read', 'agent-read']);
  // F13: update allows only the write fields.
  assert.deepEqual(authorize(compiled, F('F13')).fields, ['title', 'status']);
  // MANDATORY_DENY reports the matched denies; other denials report none.
  assert.deepEqual(authorize(compiled, F('F05')).evidence.matchedRuleIds, ['restricted-read']);
  assert.deepEqual(authorize(compiled, F('F02')).evidence.matchedRuleIds, []);
});

// --- rank 1: request shape and limits (ADR-022 minimal evidence) ---

const ghostRoles = (n) => Array.from({ length: n }, (_, i) => `ghost-${i}`);
const set = (path, value) => (req) => {
  const keys = path.split('.');
  const last = keys.pop();
  const o = keys.reduce((x, k) => x[k], req);
  if (value === DELETE) delete o[last];
  else o[last] = value;
  return req;
};
const DELETE = Symbol('delete');
class Box { constructor() { this.principal = 1; } }

const INVALID_REQUESTS = [
  ['request null', () => null],
  ['request undefined', () => undefined],
  ['request string', () => 'x'],
  ['request array', () => []],
  ['request class instance', () => new Box()],
  ['missing action', set('action', DELETE)],
  ['extra request key', set('tenantId', 'org-a')],
  ['principal missing roles', set('principal.roles', DELETE)],
  ['principal extra key', set('principal.email', 'a@example.com')],
  ['principal is an array', set('principal', [])],
  ['kind robot', set('principal.kind', 'robot')],
  ['kind undefined', set('principal.kind', undefined)],
  ['principal id empty', set('principal.id', '')],
  ['principal id with a space', set('principal.id', 'user a')],
  ['principal id non-ASCII', set('principal.id', 'ユーザー')],
  ['principal id 257 chars', set('principal.id', 'u'.repeat(257))],
  ['principal id number', set('principal.id', 1)],
  ['tenantId number', set('principal.tenantId', 1)],
  ['active string', set('principal.active', 'true')],
  ['membershipActive 1', set('principal.membershipActive', 1)],
  ['roles not an array', set('principal.roles', 'employee')],
  ['role not a string', set('principal.roles', ['employee', 1])],
  ['role empty', set('principal.roles', [''])],
  ['role 257 chars', set('principal.roles', ['r'.repeat(257)])],
  ['role hole', set('principal.roles', [, 'employee'])], // eslint-disable-line no-sparse-arrays
  ['accessEpoch empty', set('principal.accessEpoch', '')],
  ['expectedAccessEpoch with a newline', set('expectedAccessEpoch', 'epoch-1\n')],
  ['resource extra key', set('resource.owner', 'user-a')],
  ['resource type with a space', set('resource.type', 'Ticket ')],
  ['resource type __proto__', set('resource.type', '__proto__')],
  ['resource id number', set('resource.id', 1)],
  ['resource version empty', set('resource.version', '')],
  ['action manage', set('action', 'manage')],
  ['action all', set('action', 'all')],
  ['action number', set('action', 1)],
  ['attributes null', set('resource.attributes', null)],
  ['attributes array', set('resource.attributes', [])],
  ['attributes Map', set('resource.attributes', new Map([['restricted', false]]))],
  ['attribute null', set('resource.attributes.restricted', null)],
  ['attribute float', set('resource.attributes.priority', 1.5)],
  ['attribute unsafe integer', set('resource.attributes.priority', 2 ** 53)],
  ['attribute NaN', set('resource.attributes.priority', Number.NaN)],
  ['attribute object', set('resource.attributes.status', { value: 'open' })],
  ['attribute array', set('resource.attributes.status', ['open'])],
  ['attribute undefined', set('resource.attributes.status', undefined)],
  ['attribute bigint', set('resource.attributes.priority', 1n)],
  ['attribute symbol key', (r) => { r.resource.attributes[Symbol('k')] = 'v'; return r; }],
  ['getter throws', (r) => { Object.defineProperty(r.principal, 'kind', { get() { throw new Error('boom'); }, enumerable: true }); return r; }],
  ['proxy throws', (r) => { r.resource = new Proxy(r.resource, { ownKeys() { throw new Error('boom'); } }); return r; }],
  ['revoked proxy', (r) => { const p = Proxy.revocable({}, {}); p.revoke(); r.principal = p.proxy; return r; }],
];

test('rank 1: malformed requests are INVALID_INPUT with minimal evidence; the provider is not called', () => {
  const before = ref.calls.length;
  for (const [name, make] of INVALID_REQUESTS) {
    assertMinimal(authorize(compiled, make(base())), 'INVALID_INPUT', true, name);
  }
  assert.equal(ref.calls.length, before);
});

test('rank 1: limits (roles 256, attribute keys 64, string values 2,048 UTF-8 bytes) are LIMIT_EXCEEDED beyond the boundary', () => {
  const withRoles = (n) => set('principal.roles', ['employee', ...ghostRoles(n - 1)])(base());
  const ok = authorize(compiled, withRoles(256));
  assert.equal(ok.outcome, 'allow');
  assert.equal(ok.evidence.ignoredRoleCount, 255);
  assertMinimal(authorize(compiled, withRoles(257)), 'LIMIT_EXCEEDED', true);

  const withKeys = (n) => {
    const r = base();
    for (let i = Object.keys(r.resource.attributes).length; i < n; i++) r.resource.attributes[`k${i}`] = 'v';
    return r;
  };
  // 64 keys pass rank 1, then the unregistered keys are rank 3.
  assertFull(authorize(compiled, withKeys(64)), withKeys(64));
  assert.equal(authorize(compiled, withKeys(64)).reasonCode, 'INVALID_INPUT');
  assertMinimal(authorize(compiled, withKeys(65)), 'LIMIT_EXCEEDED', true);

  // `status` is registered and not used by the employee's candidates.
  const withStatus = (s) => set('resource.attributes.status', s)(base());
  for (const s of ['a'.repeat(2048), 'あ'.repeat(682) + 'ab', '\u{1F600}'.repeat(512)]) {
    assert.equal(Buffer.byteLength(s), 2048);
    assert.equal(authorize(compiled, withStatus(s)).outcome, 'allow');
    assertMinimal(authorize(compiled, withStatus(s + 'a')), 'LIMIT_EXCEEDED', true);
  }
});

test('rank 1: the reason code does not depend on the order of keys or elements', () => {
  // members (INVALID_INPUT) before counts (LIMIT_EXCEEDED)
  const r1 = set('principal.roles', ghostRoles(300))(set('principal.kind', 'robot')(base()));
  assertMinimal(authorize(compiled, r1), 'INVALID_INPUT', true);
  // counts before elements
  const r2 = set('principal.roles', [1, ...ghostRoles(300)])(base());
  assertMinimal(authorize(compiled, r2), 'LIMIT_EXCEEDED', true);
  // element types (INVALID_INPUT) before string sizes, in either key order
  for (const attributes of [{ status: 'x'.repeat(3000), priority: null }, { priority: null, status: 'x'.repeat(3000) }]) {
    assertMinimal(authorize(compiled, set('resource.attributes', attributes)(base())), 'INVALID_INPUT', true);
  }
});

// --- rank 2: the compiled policy ---

test('rank 2: a CompiledPolicy not returned by compilePolicy is INVALID_POLICY with no refs; rank 1 still comes first', () => {
  const forged = [{ ...compiled }, Object.create(compiled), structuredClone(compiled), JSON.parse(JSON.stringify(compiled)), null, undefined, 'x', new Proxy(compiled, {})];
  const before = ref.calls.length;
  for (const c of forged) {
    assertMinimal(authorize(c, base()), 'INVALID_POLICY', false);
    assertMinimal(authorize(c, set('principal.kind', 'robot')(base())), 'INVALID_INPUT', false);
  }
  assert.equal(ref.calls.length, before);
});

test('rank 2: a provider whose version changed after compile is INVALID_POLICY (full evidence, not called)', () => {
  const { provider, calls } = referenceProvider('v1');
  const c = compileWith(provider);
  assert.equal(authorize(c, base()).outcome, 'allow');
  provider.version = 'v2';
  const req = base();
  const d = authorize(c, req);
  assert.equal(d.reasonCode, 'INVALID_POLICY');
  assert.equal(d.outcome, 'error');
  assertFull(d, req, c);
  Object.defineProperty(provider, 'version', { get() { throw new Error('boom'); } });
  assert.equal(authorize(c, base()).reasonCode, 'INVALID_POLICY');
  assert.equal(calls.length, 2, 'only the first (allow) decision queried the provider: deny + grant');
  // A rank-1 error still wins.
  assertMinimal(authorize(c, set('action', 1)(base())), 'INVALID_INPUT', c);
});

// --- precedence (A11): every combination of violations ---

// Each violation is independent of the others; expected is the first in §1.2 order.
const VIOLATIONS = [
  ['malformed', 'error', 'INVALID_INPUT', set('principal.kind', 'robot')],
  ['forged', 'error', 'INVALID_POLICY', null],
  ['unregistered action', 'error', 'INVALID_INPUT', set('action', 'export')],
  ['unregistered attribute', 'error', 'INVALID_INPUT', set('resource.attributes.color', 'red')],
  ['attribute type (not a candidate attribute)', 'error', 'INVALID_INPUT', set('resource.attributes.priority', 'high')],
  ['stale', 'deny', 'STALE_CONTEXT', set('expectedAccessEpoch', 'epoch-0')],
  ['tenant', 'deny', 'TENANT_MISMATCH', set('resource.tenantId', 'org-b')],
  ['inactive', 'deny', 'INACTIVE', set('principal.membershipActive', false)],
  ['missing candidate attribute', 'error', 'INVALID_INPUT', set('resource.attributes.ownerId', DELETE)],
  ['mandatory deny', 'deny', 'MANDATORY_DENY', set('resource.attributes.restricted', true)],
  ['no grant', 'deny', 'NO_GRANT', set('resource.attributes.ownerId', 'user-b')],
];

test(`precedence: all ${2 ** VIOLATIONS.length} combinations of ${VIOLATIONS.length} violations follow contracts/11 §1.2`, () => {
  const seen = new Set();
  for (let mask = 0; mask < 2 ** VIOLATIONS.length; mask++) {
    const on = VIOLATIONS.filter((_, i) => mask & (1 << i));
    // 'missing candidate attribute' and 'no grant' both set ownerId: the deletion wins.
    let req = base();
    for (const [name, , , apply] of on) if (apply && !(name === 'no grant' && on.some(([n]) => n === 'missing candidate attribute'))) req = apply(req);
    const c = on.some(([n]) => n === 'forged') ? { ...compiled } : compiled;
    const before = ref.calls.length;
    const d = authorize(c, req);
    const first = on.find(([name]) => !(name === 'no grant' && on.some(([n]) => n === 'missing candidate attribute')));
    const label = on.map(([n]) => n).join(' + ') || 'none';
    if (first === undefined) {
      assert.equal(d.outcome, 'allow', label);
    } else {
      assert.equal(d.outcome, first[1], label);
      assert.equal(d.reasonCode, first[2], label);
    }
    // The provider is consulted only for ranks 8-10.
    const consulted = d.outcome === 'allow' || ['MANDATORY_DENY', 'NO_GRANT'].includes(d.reasonCode);
    assert.equal(ref.calls.length > before, consulted, label);
    seen.add(first?.[0] ?? 'allow');
  }
  assert.equal(seen.size, VIOLATIONS.length + 1, 'every rank decided at least once, and allow');
});

// --- the provider (A01, A04) ---

test('mandatory denies and grants are queried separately, denies first, with candidates only, frozen', () => {
  const { provider, calls } = referenceProvider();
  const c = compileWith(provider);
  const req = F('F11'); // employee + agent, read
  authorize(c, req);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].candidateRuleIds, ['restricted-read']);
  assert.deepEqual(calls[1].candidateRuleIds, ['employee-own-read', 'agent-read']);
  for (const call of calls) {
    assert.equal(call.self, provider);
    assert.ok(isDeepFrozen(call.candidateRuleIds));
    assert.ok(isDeepFrozen(call.request));
    assert.notEqual(call.request, req, 'the provider gets a snapshot, not the caller object');
    assert.deepEqual(JSON.parse(JSON.stringify(call.request)), req);
    assert.equal(Object.getPrototypeOf(call.request.resource.attributes), null);
  }
  assert.equal(calls[0].handle, calls[1].handle, 'the prepared handle');
  // A matched deny ends the evaluation: grants are not queried.
  calls.length = 0;
  authorize(c, F('F05'));
  assert.deepEqual(calls.map((x) => x.candidateRuleIds), [['restricted-read']]);
  // No candidates: no call. (service with only human roles; read has a deny candidate for all kinds)
  calls.length = 0;
  const d = authorize(c, set('principal.roles', ['ghost'])(F('F19')));
  assert.equal(d.reasonCode, 'NO_GRANT');
  assert.deepEqual(calls.map((x) => x.candidateRuleIds), [['restricted-read']]);
});

test('roles: [] on a mandatory deny applies to principals without any registered role', () => {
  const d = authorize(compiled, set('principal.roles', [])(set('resource.attributes.restricted', true)(base())));
  assert.equal(d.reasonCode, 'MANDATORY_DENY');
  const g = authorize(compiled, set('principal.roles', ['ghost'])(base()));
  assert.equal(g.reasonCode, 'NO_GRANT');
  assert.equal(g.evidence.ignoredRoleCount, 1);
});

const DENY_IDS = new Set(policy.mandatoryDenies.map((r) => r.id));
const MISBEHAVIOURS = [
  ['throws', () => { throw new Error('boom'); }, 'PROVIDER_ERROR'],
  ['returns null', () => null, 'PROVIDER_ERROR'],
  ['returns undefined', () => undefined, 'PROVIDER_ERROR'],
  ['returns a string', () => 'ok', 'PROVIDER_ERROR'],
  ['no matchedRuleIds', () => ({ status: 'ok' }), 'PROVIDER_ERROR'],
  ['status missing', (ids) => ({ matchedRuleIds: ids }), 'PROVIDER_ERROR'],
  ['status OK (case)', (ids) => ({ status: 'OK', matchedRuleIds: ids }), 'PROVIDER_ERROR'],
  ['matchedRuleIds a string', (ids) => ({ status: 'ok', matchedRuleIds: ids[0] }), 'PROVIDER_ERROR'],
  ['unknown ID', () => ({ status: 'ok', matchedRuleIds: ['nope'] }), 'PROVIDER_ERROR'],
  ['ID of the other phase', (ids) => ({ status: 'ok', matchedRuleIds: [DENY_IDS.has(ids[0]) ? 'agent-read' : 'restricted-read'] }), 'PROVIDER_ERROR'],
  ['duplicate ID', (ids) => ({ status: 'ok', matchedRuleIds: [ids[0], ids[0]] }), 'PROVIDER_ERROR'],
  ['number ID', () => ({ status: 'ok', matchedRuleIds: [1] }), 'PROVIDER_ERROR'],
  ['too many IDs', (ids) => ({ status: 'ok', matchedRuleIds: [...ids, ...ids, 'x'] }), 'PROVIDER_ERROR'],
  ['status getter throws', () => ({ get status() { throw new Error('boom'); } }), 'PROVIDER_ERROR'],
  ['list proxy throws', () => ({ status: 'ok', matchedRuleIds: new Proxy([], { get() { throw new Error('boom'); } }) }), 'PROVIDER_ERROR'],
  ['error unsupported', () => ({ status: 'error', code: 'unsupported' }), 'UNSUPPORTED'],
  ['error invalid', () => ({ status: 'error', code: 'invalid' }), 'PROVIDER_ERROR'],
  ['error provider_error', () => ({ status: 'error', code: 'provider_error' }), 'PROVIDER_ERROR'],
  ['error with an unknown code', () => ({ status: 'error', code: 'nope' }), 'PROVIDER_ERROR'],
];

test('provider failures at the deny or the grant query are errors, never allow (A01)', () => {
  for (const phase of ['deny', 'grant']) {
    for (const [name, impl, reasonCode] of MISBEHAVIOURS) {
      const { provider } = referenceProvider();
      const honest = provider.matchRules;
      provider.matchRules = function (handle, ids, request) {
        return (phase === 'deny') === DENY_IDS.has(ids[0]) ? impl(ids) : honest.call(this, handle, ids, request);
      };
      const c = compileWith(provider);
      for (const id of ['F01', 'F03', 'F11']) {
        const req = F(id);
        const d = authorize(c, req);
        assert.equal(d.outcome, 'error', `${phase} ${name} ${id}`);
        assert.equal(d.reasonCode, reasonCode, `${phase} ${name} ${id}`);
        assert.deepEqual(d.evidence.matchedRuleIds, [], `${phase} ${name} ${id}`);
        assertFull(d, req, c);
      }
    }
  }
});

test('matched IDs are reported in policy order whatever order the provider uses', () => {
  const { provider } = referenceProvider();
  const honest = provider.matchRules;
  provider.matchRules = function (...args) {
    const r = honest.apply(this, args);
    return { status: r.status, matchedRuleIds: [...r.matchedRuleIds].reverse() };
  };
  const d = authorize(compileWith(provider), F('F11'));
  assert.deepEqual(d.evidence.matchedRuleIds, ['employee-own-read', 'agent-read']);
  assert.deepEqual(d.fields, ['id', 'title', 'status', 'internalNote']);
});

// --- the request snapshot ---

test('the request is read once and not modified; later changes do not reach the provider', () => {
  const req = base();
  let reads = 0;
  Object.defineProperty(req.principal, 'roles', { get() { reads++; return ['employee']; }, enumerable: true });
  const { provider, calls } = referenceProvider();
  provider.matchRules = new Proxy(provider.matchRules, {
    apply(target, self, args) {
      req.principal.kind = 'service'; // the caller's object changes mid-evaluation
      return Reflect.apply(target, self, args);
    },
  });
  const c = compileWith(provider);
  const before = JSON.stringify(req);
  reads = 0;
  const d = authorize(c, req);
  assert.equal(reads, 1);
  assert.equal(d.outcome, 'allow');
  assert.equal(calls[1].request.principal.kind, 'human');
  assert.equal(d.evidence.principalKind, 'human');
  assert.ok(!Object.isFrozen(req) && !Object.isFrozen(req.resource.attributes));
  assert.notEqual(JSON.stringify(req), before, 'only the caller changed its own object');
});

test('determinism: the same request gives the same decision, whatever the key order', () => {
  const reverseKeys = (o) => (o && typeof o === 'object' && !Array.isArray(o)
    ? Object.fromEntries(Object.entries(o).reverse().map(([k, v]) => [k, reverseKeys(v)]))
    : o);
  for (const c of authzCases) {
    const a = authorize(compiled, requestOf(c));
    assert.deepEqual(authorize(compiled, requestOf(c)), a, c.id);
    assert.deepEqual(authorize(compiled, reverseKeys(requestOf(c))), a, c.id);
  }
});

// --- randomized: against the reference evaluator, on shuffled policies (A02, A04, A10, A11) ---

const rand = prng(SEED);
const pick = (xs) => xs[Math.floor(rand() * xs.length)];
const chance = (p) => rand() < p;
const shuffle = (xs) => {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};
const ROLES = ['employee', 'agent', 'admin', 'auditor', 'l1-responder', 'ghost', 'ghost-2'];

function randomRequest() {
  const kind = chance(0.5) ? 'human' : 'service';
  const id = chance(0.5) ? 'user-a' : 'svc-l1';
  const attributes = {};
  const maybe = (k, values, wrong) => {
    if (chance(0.9)) attributes[k] = chance(0.03) ? wrong : pick(values);
  };
  maybe('ownerId', ['user-a', 'user-b', 'svc-l1'], 7);
  maybe('restricted', [false, false, false, true], 'false');
  maybe('status', ['open', 'resolved', 'closed', 'new'], true);
  maybe('priority', [1, 2], '1');
  if (chance(0.02)) attributes.color = 'red';
  return {
    principal: {
      id, kind, tenantId: chance(0.95) ? 'org-a' : 'org-b', active: chance(0.97), membershipActive: chance(0.97),
      roles: shuffle(ROLES).slice(0, Math.floor(rand() * 4)), accessEpoch: 'epoch-1',
    },
    resource: { type: chance(0.97) ? 'Ticket' : 'Project', id: 'ticket-1', tenantId: chance(0.95) ? 'org-a' : 'org-b', version: 'r1', attributes },
    action: pick(['read', 'read', 'update', 'export']),
    expectedAccessEpoch: chance(0.97) ? 'epoch-1' : 'epoch-0',
  };
}

test(`randomized: authorize equals the reference evaluator on shuffled policies (seed ${SEED}, ${RUNS} requests)`, () => {
  // Rule order, condition order and the order of each grant's fields must not matter.
  const reorder = (rule) => ({ ...rule, conditions: shuffle(rule.conditions), ...(rule.fields ? { fields: shuffle(rule.fields) } : {}) });
  const policies = Array.from({ length: 8 }, () => ({ ...policy, mandatoryDenies: shuffle(policy.mandatoryDenies).map(reorder), grants: shuffle(policy.grants).map(reorder) }));
  const compiledPolicies = policies.map((p) => compileWith(referenceProvider().provider, p));
  const counts = {};
  for (let i = 0; i < RUNS; i++) {
    const req = randomRequest();
    const expected = referenceDecision(policy, catalog, req);
    const key = expected.reasonCode ?? 'allow';
    counts[key] = (counts[key] ?? 0) + 1;
    for (const c of [compiled, ...compiledPolicies]) {
      const d = authorize(c, req);
      const label = `#${i} ${JSON.stringify(req)}`;
      assert.equal(d.outcome, expected.outcome, label);
      assert.equal(d.reasonCode, expected.reasonCode, label);
      assert.deepEqual(d.fields, expected.fields, label);
      assert.deepEqual([...d.evidence.matchedRuleIds].sort(), [...expected.matchedRuleIds].sort(), label);
      // A10 / INV-06: a service is allowed only through service grants, a human only through human grants.
      if (d.outcome === 'allow') {
        for (const id of d.evidence.matchedRuleIds) assert.ok(policy.grants.find((g) => g.id === id).principalKinds.includes(req.principal.kind), label);
      }
    }
  }
  // Every rank 3-10 outcome must be exercised, or the comparison says little.
  for (const k of ['INVALID_INPUT', 'STALE_CONTEXT', 'TENANT_MISMATCH', 'INACTIVE', 'MANDATORY_DENY', 'NO_GRANT', 'allow']) {
    assert.ok((counts[k] ?? 0) >= RUNS / 200, `${k}: ${counts[k] ?? 0}`);
  }
});

test('A02: a tenant mismatch denies every role combination, admin included', () => {
  const roleSets = Array.from({ length: 2 ** 5 }, (_, m) => ROLES.slice(0, 5).filter((_, i) => m & (1 << i)));
  for (const roles of roleSets) {
    for (const mismatch of [set('principal.tenantId', 'org-b'), set('resource.tenantId', 'org-b'), (r) => set('resource.tenantId', 'org-b')(set('principal.tenantId', 'org-b')(r))]) {
      const d = authorize(compiled, mismatch(set('principal.roles', roles)(F('F03'))));
      assert.equal(d.reasonCode, 'TENANT_MISMATCH', roles.join(','));
    }
  }
});

test(`never throws: random values in every request member (seed ${SEED}, ${RUNS} requests)`, () => {
  const JUNK = [null, undefined, 0, -1, 1.5, NaN, Infinity, 2 ** 53, '', ' ', 'x', 'あ', 'x'.repeat(300), true, false, [], {}, ['employee'], { a: 1 }, () => 1, Symbol('s'), 1n, new Date(0), new Map(), Object.create(null)];
  const paths = ['principal', 'principal.id', 'principal.kind', 'principal.tenantId', 'principal.active', 'principal.membershipActive', 'principal.roles',
    'principal.accessEpoch', 'resource', 'resource.type', 'resource.id', 'resource.tenantId', 'resource.version', 'resource.attributes',
    'resource.attributes.restricted', 'resource.attributes.ownerId', 'action', 'expectedAccessEpoch'];
  for (let i = 0; i < RUNS; i++) {
    let req = base();
    for (let n = 1 + Math.floor(rand() * 3); n > 0; n--) {
      const path = pick(paths);
      try { req = set(path, pick(JUNK))(req); } catch { /* the parent was replaced */ }
    }
    const d = authorize(chance(0.1) ? { ...compiled } : compiled, req);
    assert.ok(isDeepFrozen(d));
    assert.ok(['allow', 'deny', 'error'].includes(d.outcome));
    if (d.outcome !== 'allow') assert.ok(REASON_CODES.includes(d.reasonCode));
  }
});
