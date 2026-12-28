// A1-05: field results and decision evidence (contracts/11 §1, §1.2 rank 10; 03 §2; INV-01,
// INV-08, INV-14). Acceptance A05, A01. Uses the test-only reference provider; the CASL provider
// is shown equal to it in packages/provider-casl/test/authorize-casl.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authorize, compilePolicy } from '@accesskit-js/core';
import { policy, catalog, catalogRef, prng, SEED, RUNS } from '../../../test/support/fixtures.mjs';
import { referenceProvider } from '../../../test/support/reference-provider.mjs';

const refOf = (p) => ({ id: p.id, revision: p.revision, digest: 'sha256:test-policy', semanticsVersion: 'strict/1' });
const crefOf = (c) => ({ id: c.id, revision: c.revision, digest: 'sha256:test-catalog' });
function compileOk(p, c = catalog) {
  const r = compilePolicy(p, refOf(p), c, crefOf(c), referenceProvider().provider);
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.compiled;
}

const grant = (id, roles, conditions, fields, action = 'read', principalKinds = ['human']) => ({ id, principalKinds, roles, action, subjectType: 'Ticket', conditions, fields });
const request = (roles, attributes, { id = 'user-a', kind = 'human', action = 'read' } = {}) => ({
  principal: { id, kind, tenantId: 'org-a', active: true, membershipActive: true, roles, accessEpoch: 'e1' },
  resource: { type: 'Ticket', id: 't1', tenantId: 'org-a', version: 'r1', attributes },
  action,
  expectedAccessEpoch: 'e1',
});

// --- A05: the fields of the matched grants only ---

const disjoint = {
  ...policy,
  mandatoryDenies: [],
  grants: [
    grant('own-id', ['employee'], [{ field: 'ownerId', op: 'eqPrincipalId' }], ['id']),
    grant('closed-title', ['auditor'], [{ field: 'status', op: 'in', values: ['closed'] }], ['title']),
    grant('p9-note', ['agent'], [{ field: 'priority', op: 'eq', value: 9 }], ['internalNote']),
    grant('admin-status', ['admin'], [], ['status']),
    grant('own-update', ['employee'], [{ field: 'ownerId', op: 'eqPrincipalId' }], ['title', 'status'], 'update'),
  ],
};

test('A05: an allow discloses the union of the matched grants only, in catalog order', () => {
  const c = compileOk(disjoint);
  const roles = ['employee', 'auditor', 'agent'];
  const at = (ownerId, status, priority) => ({ ownerId, status, priority });
  const cases = [
    [at('user-a', 'open', 1), ['id'], ['own-id']],
    [at('user-a', 'closed', 1), ['id', 'title'], ['own-id', 'closed-title']],
    [at('user-b', 'closed', 9), ['title', 'internalNote'], ['closed-title', 'p9-note']],
    [at('user-a', 'closed', 9), ['id', 'title', 'internalNote'], ['own-id', 'closed-title', 'p9-note']],
  ];
  for (const [attributes, fields, matched] of cases) {
    const d = authorize(c, request(roles, attributes));
    assert.equal(d.outcome, 'allow', JSON.stringify(attributes));
    assert.deepEqual(d.fields, fields, JSON.stringify(attributes));
    assert.deepEqual(d.evidence.matchedRuleIds, matched);
  }
  // A role the principal does not hold contributes nothing, even though its grant has no conditions.
  assert.deepEqual(authorize(c, request(roles, at('user-a', 'open', 1))).fields, ['id']);
  assert.deepEqual(authorize(c, request([...roles, 'admin'], at('user-a', 'open', 1))).fields, ['id', 'status']);
  // Candidates whose conditions fail give no fields; none matching is NO_GRANT, not an empty allow.
  assert.equal(authorize(c, request(roles, at('user-b', 'open', 1))).reasonCode, 'NO_GRANT');
});

test('A05/INV-08: read and write are separate actions; a write grant never discloses read fields', () => {
  const c = compileOk(disjoint);
  const attrs = { ownerId: 'user-a', status: 'open', priority: 1 };
  assert.deepEqual(authorize(c, request(['employee'], attrs)).fields, ['id']);
  assert.deepEqual(authorize(c, request(['employee'], attrs, { action: 'update' })).fields, ['title', 'status']);
  // auditor/agent/admin grants are read-only.
  assert.equal(authorize(c, request(['auditor', 'agent', 'admin'], { ...attrs, status: 'closed', priority: 9 }, { action: 'update' })).reasonCode, 'NO_GRANT');
});

test('a matching grant with no fields is an allow with no fields (contracts: nothing disclosed or changed)', () => {
  const c = compileOk({ ...policy, mandatoryDenies: [], grants: [grant('exists', ['employee'], [], [])] });
  const d = authorize(c, request(['employee'], {}));
  assert.equal(d.outcome, 'allow');
  assert.deepEqual(d.fields, []);
  assert.ok(Object.isFrozen(d.fields));
});

test('hard-prohibited fields cannot be granted and are never disclosed', () => {
  const t = catalog.resourceTypes[0];
  const withSecret = {
    ...catalog,
    resourceTypes: [{
      ...t,
      fields: [...t.fields, { name: 'secret', type: 'string' }],
      hardProhibitedFields: ['secret'],
      actions: t.actions.map((a) => (a.id === 'read' ? { ...a, fields: [...a.fields, 'secret'] } : a)),
    }],
  };
  const p = { ...policy, mandatoryDenies: [], grants: [grant('every', ['employee'], [], ['id', 'secret'])] };
  const r = compilePolicy(p, refOf(p), withSecret, crefOf(withSecret), referenceProvider().provider);
  assert.deepEqual({ ...r }, { status: 'error', reasonCode: 'INVALID_POLICY', stage: 'semantic' });
  const c = compileOk({ ...p, grants: [grant('every', ['employee'], [], ['id', 'title', 'status', 'internalNote'])] }, withSecret);
  assert.deepEqual(authorize(c, request(['employee'], {})).fields, ['id', 'title', 'status', 'internalNote']);
});

// --- randomized properties ---

const rand = prng(SEED);
const pick = (xs) => xs[Math.floor(rand() * xs.length)];
const chance = (p) => rand() < p;
const subset = (xs, min = 0) => {
  const out = xs.filter(() => chance(0.5));
  return out.length >= min ? out : xs.slice(0, min);
};
const ROLES = catalog.roles.map((r) => r.id);
const ticket = catalog.resourceTypes[0];
const actionOf = (id) => ticket.actions.find((a) => a.id === id);
const VALUES = { string: ['user-a', 'user-b', 'open', 'closed'], boolean: [true, false], integer: [1, 2] };

function randomRule(i, isDeny) {
  const action = pick(ticket.actions);
  const conditions = Array.from({ length: Math.floor(rand() * 3) }, () => {
    const a = pick(ticket.attributes);
    if (a.type === 'string' && chance(0.3)) return { field: a.name, op: 'eqPrincipalId' };
    return chance(0.5) ? { field: a.name, op: 'eq', value: pick(VALUES[a.type]) } : { field: a.name, op: 'in', values: subset(VALUES[a.type], 1) };
  });
  const r = { id: `${isDeny ? 'd' : 'g'}${i}`, principalKinds: subset(['human', 'service'], 1), roles: isDeny && chance(0.5) ? [] : subset(ROLES, 1), action: action.id, subjectType: 'Ticket', conditions };
  return isDeny ? r : { ...r, fields: subset(action.fields) };
}
const randomPolicy = () => ({
  ...policy,
  mandatoryDenies: Array.from({ length: Math.floor(rand() * 3) }, (_, i) => randomRule(i, true)),
  grants: Array.from({ length: 1 + Math.floor(rand() * 8) }, (_, i) => randomRule(i, false)),
});
const randomRequest = () => request(
  subset(ROLES),
  Object.fromEntries(ticket.attributes.map((a) => [a.name, pick(VALUES[a.type])])),
  { id: pick(['user-a', 'user-b']), kind: pick(['human', 'service']), action: pick(['read', 'update']) },
);

/** Runs `check(policy, compiled, request, decision)` on random policies and requests. */
function forRandom(check) {
  const outcomes = {};
  for (let n = 0, i = 0; i < RUNS; n++) {
    const p = randomPolicy();
    const c = compileOk(p);
    for (let k = 0; k < 20 && i < RUNS; k++, i++) {
      const req = randomRequest();
      const d = authorize(c, req);
      outcomes[d.reasonCode ?? 'allow'] = (outcomes[d.reasonCode ?? 'allow'] ?? 0) + 1;
      check(p, c, req, d, `${JSON.stringify(p)}\n${JSON.stringify(req)}`);
    }
  }
  return outcomes;
}

test(`A05: allowed fields are exactly the union of the matched grants within the action (seed ${SEED}, ${RUNS} requests)`, () => {
  const outcomes = forRandom((p, c, req, d, label) => {
    const ids = d.evidence.matchedRuleIds;
    assert.equal(new Set(ids).size, ids.length, label);
    if (d.outcome !== 'allow') {
      assert.equal('fields' in d, false, label);
      return;
    }
    const action = actionOf(req.action);
    const matched = ids.map((id) => p.grants.find((g) => g.id === id));
    for (const g of matched) {
      assert.ok(g, label);
      assert.equal(g.action, req.action, `${label}: a grant of another action`);
      assert.ok(g.principalKinds.includes(req.principal.kind), label);
      assert.ok(g.roles.some((r) => req.principal.roles.includes(r)), label);
    }
    const union = new Set(matched.flatMap((g) => g.fields));
    assert.deepEqual(d.fields, action.fields.filter((f) => union.has(f)), label);
    assert.deepEqual(ids, p.grants.filter((g) => ids.includes(g.id)).map((g) => g.id), `${label}: policy order`);
  });
  assert.ok(outcomes.allow >= RUNS / 20 && outcomes.NO_GRANT >= RUNS / 20, JSON.stringify(outcomes));
});

test(`A05: adding a registered role never narrows an allow (seed ${SEED}, ${RUNS} requests)`, () => {
  let widened = 0;
  forRandom((p, c, req, d, label) => {
    const missing = ROLES.filter((r) => !req.principal.roles.includes(r));
    if (d.outcome !== 'allow' || missing.length === 0) return;
    const more = { ...req, principal: { ...req.principal, roles: [...req.principal.roles, pick(missing)] } };
    const e = authorize(c, more);
    // More candidates can only add fields, or bring in a deny (or a deny's missing attribute).
    if (e.outcome === 'allow') {
      for (const f of d.fields) assert.ok(e.fields.includes(f), label);
      if (e.fields.length > d.fields.length) widened++;
    } else {
      assert.equal(e.reasonCode, 'MANDATORY_DENY', label);
    }
  });
  assert.ok(widened > 0);
});

test(`A01/INV-03: adding a mandatory deny never adds an allow or a field (seed ${SEED}, ${RUNS} requests)`, () => {
  let denied = 0;
  forRandom((p, c, req, d, label) => {
    const extra = { ...randomRule(99, true), principalKinds: ['human', 'service'] };
    const c2 = compileOk({ ...p, mandatoryDenies: [...p.mandatoryDenies, extra] });
    const e = authorize(c2, req);
    if (e.outcome === 'allow') {
      assert.equal(d.outcome, 'allow', label);
      assert.deepEqual(e.fields, d.fields, label);
    }
    if (d.outcome === 'allow' && e.outcome !== 'allow') denied++;
  });
  assert.ok(denied > 0);
});

test('A01: without a matching grant there is no allow; a policy with no applicable grant denies everything', () => {
  const c = compileOk({ ...policy, grants: [grant('other-action', ['employee'], [], ['title'], 'update')] });
  for (let i = 0; i < RUNS / 10; i++) {
    const req = randomRequest();
    req.action = 'read';
    const d = authorize(c, req);
    assert.notEqual(d.outcome, 'allow');
    assert.equal('fields' in d, false);
  }
  // No provider: compile fails, and nothing compiled cannot be used.
  for (const provider of [undefined, null, {}, { version: 'x' }]) {
    const r = compilePolicy(policy, refOf(policy), catalog, crefOf(catalog), provider);
    assert.deepEqual({ ...r }, { status: 'error', reasonCode: 'INVALID_POLICY', stage: 'provider' });
    assert.equal(authorize(r.compiled, request(['admin'], { restricted: false })).reasonCode, 'INVALID_POLICY');
  }
});

// --- evidence ---

test(`evidence: matchedRuleIds are only the deciding rules; ignoredRoleCount counts distinct unregistered roles (seed ${SEED})`, () => {
  forRandom((p, c, req, d, label) => {
    const ids = d.evidence.matchedRuleIds;
    const denyIds = p.mandatoryDenies.map((r) => r.id);
    const grantIds = p.grants.map((r) => r.id);
    if (d.reasonCode === 'MANDATORY_DENY') assert.ok(ids.length > 0 && ids.every((id) => denyIds.includes(id)), label);
    else if (d.outcome === 'allow') assert.ok(ids.length > 0 && ids.every((id) => grantIds.includes(id)), label);
    else assert.deepEqual(ids, [], label);
    assert.ok(ids.length <= 256);
  });
  const c = compileOk(policy);
  const roles = ['employee', 'employee', 'ghost', 'ghost', 'Employee', 'admin ', 'x:y'];
  assert.equal(authorize(c, request(roles, { ownerId: 'user-a', restricted: false })).evidence.ignoredRoleCount, 4);
  assert.equal(authorize(c, request([], { ownerId: 'user-a', restricted: false })).evidence.ignoredRoleCount, 0);
});

test(`INV-14: evidence never contains attribute values or unregistered role names (seed ${SEED}, ${RUNS} requests)`, () => {
  const c = compileOk(policy);
  for (let i = 0; i < RUNS; i++) {
    const marker = `leak${i}x`;
    const req = request(
      [...subset(ROLES), `${marker}-role`],
      { ownerId: pick(['user-a', `${marker}-owner`]), restricted: chance(0.2), status: `${marker}-status`, priority: 1 },
      { action: pick(['read', 'update']) },
    );
    if (chance(0.3)) req.resource.attributes.color = `${marker}-unregistered`;
    if (chance(0.1)) req.principal.kind = `${marker}-kind`;
    if (chance(0.1)) req.resource.attributes.priority = `${marker}-type`;
    // A forged CompiledPolicy takes the minimal-evidence path without refs (ADR-022).
    const d = authorize(chance(0.1) ? { ...c } : c, req);
    const json = JSON.stringify(d);
    assert.equal(json.includes(marker), false, `${json}\n${JSON.stringify(req)}`);
    assert.equal(json.includes('user-a') && !('principalId' in d.evidence), false, 'minimal evidence has no request values');
  }
});
