// A1-04: the CASL provider through @accesskit-js/core (compilePolicy + authorize), against the frozen
// fixtures and against the test-only reference provider and evaluator (ADR-017).
// Acceptance A04, A06, A07.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authorize, compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { policy, catalog, policyRef, catalogRef, invalidCases, authzCases, applyPatch, prng, SEED, RUNS } from '../../../test/support/fixtures.mjs';
import { referenceProvider } from '../../../test/support/reference-provider.mjs';
import { referenceDecision } from '../../../test/support/reference-evaluator.mjs';

const refOf = (p) => ({ id: p.id, revision: p.revision, digest: 'sha256:test-policy', semanticsVersion: 'strict/1' });
const compileCasl = (p = policy) => compilePolicy(p, refOf(p), catalog, catalogRef, createCaslProvider());
const requestOf = (c) => ({ principal: c.principal, resource: c.resource, action: c.action, expectedAccessEpoch: c.expectedAccessEpoch });
/** A decision without the provider version, so that decisions of two providers can be compared. */
const comparable = (d) => ({ ...d, evidence: { ...d.evidence, providerVersion: undefined } });

test('authorization-cases F01-F32 with the CASL provider', () => {
  const r = compileCasl();
  assert.equal(r.status, 'ok');
  for (const c of authzCases) {
    const d = authorize(r.compiled, requestOf(c));
    assert.equal(d.outcome, c.expected.outcome, c.id);
    if (c.expected.reasonCode) assert.equal(d.reasonCode, c.expected.reasonCode, c.id);
    if (c.expected.fields) assert.deepEqual([...d.fields].sort(), [...c.expected.fields].sort(), c.id);
    for (const [k, v] of Object.entries(c.expected.evidence ?? {})) assert.deepEqual(d.evidence[k], v, `${c.id} evidence.${k}`);
  }
});

test('policy-invalid-cases P01-P16 with the CASL provider: same stage and reason code', () => {
  assert.equal(compileCasl().status, 'ok');
  for (const c of invalidCases) {
    const p = applyPatch(policy, c.patch);
    const r = compilePolicy(p, policyRef, catalog, catalogRef, createCaslProvider());
    assert.deepEqual({ ...r }, { status: 'error', reasonCode: c.expected.reasonCode, stage: c.expected.stage }, c.id);
  }
});

test('a policy the provider cannot express fails to compile as UNSUPPORTED at the provider stage', () => {
  const p = structuredClone(policy);
  p.grants[0].conditions.push({ field: 'ownerId', op: 'eq', value: 'user-a' }); // with eqPrincipalId on the same field
  assert.deepEqual({ ...compileCasl(p) }, { status: 'error', reasonCode: 'UNSUPPORTED', stage: 'provider' });
});

test('A04: a matching mandatory deny wins over every matching grant, whatever the rule order', () => {
  const reversed = { ...policy, mandatoryDenies: [...policy.mandatoryDenies].reverse(), grants: [...policy.grants].reverse() };
  for (const p of [policy, reversed]) {
    const { compiled } = compileCasl(p);
    for (const id of ['F05', 'F14']) {
      const c = authzCases.find((x) => x.id === id);
      const d = authorize(compiled, requestOf(c));
      assert.equal(d.reasonCode, 'MANDATORY_DENY', id);
    }
  }
});

// --- differential (ADR-017): random valid policies and requests ---

const rand = prng(SEED);
const pick = (xs) => xs[Math.floor(rand() * xs.length)];
const chance = (p) => rand() < p;
const subset = (xs, min = 0) => {
  const out = xs.filter(() => chance(0.5));
  return out.length >= min ? out : xs.slice(0, min);
};
const ROLES = catalog.roles.map((r) => r.id);
const ticket = catalog.resourceTypes[0];
const VALUES = {
  string: ['user-a', 'user-b', 'svc-l1', 'open', 'resolved', 'closed', '', 'あ', '\u{1F600}'],
  boolean: [true, false],
  integer: [0, 1, 2, -1, 2 ** 53 - 1],
};
const distinct = (type, n) => [...new Set(Array.from({ length: n }, () => pick(VALUES[type])))];

function randomCondition() {
  const attr = pick(ticket.attributes);
  const op = pick(attr.type === 'string' ? ['eq', 'in', 'eqPrincipalId'] : ['eq', 'in']);
  if (op === 'eq') return { field: attr.name, op, value: pick(VALUES[attr.type]) };
  if (op === 'in') return { field: attr.name, op, values: distinct(attr.type, 1 + Math.floor(rand() * 3)) };
  return { field: attr.name, op };
}

function randomPolicy(n) {
  const rule = (i, isDeny) => {
    const action = pick(ticket.actions);
    const r = {
      id: `${isDeny ? 'd' : 'g'}${n}-${i}`,
      principalKinds: subset(['human', 'service'], 1),
      roles: isDeny && chance(0.4) ? [] : subset(ROLES, 1),
      action: action.id,
      subjectType: ticket.type,
      conditions: Array.from({ length: Math.floor(rand() * 4) }, randomCondition),
    };
    return isDeny ? r : { ...r, fields: subset(action.fields) };
  };
  return {
    ...policy,
    mandatoryDenies: Array.from({ length: Math.floor(rand() * 3) }, (_, i) => rule(i, true)),
    grants: Array.from({ length: 1 + Math.floor(rand() * 8) }, (_, i) => rule(i, false)),
  };
}

function randomRequest() {
  const attributes = {};
  for (const a of ticket.attributes) if (chance(0.95)) attributes[a.name] = pick(VALUES[a.type]);
  return {
    principal: {
      id: pick(['user-a', 'user-b', 'svc-l1']), kind: pick(['human', 'service']), tenantId: chance(0.95) ? 'org-a' : 'org-b',
      active: chance(0.97), membershipActive: true, roles: [...subset(ROLES), ...(chance(0.1) ? ['ghost'] : [])], accessEpoch: 'e1',
    },
    resource: { type: 'Ticket', id: 't1', tenantId: 'org-a', version: 'r1', attributes },
    action: pick(['read', 'update']),
    expectedAccessEpoch: 'e1',
  };
}

test(`differential: CASL and the reference provider give the same decisions (seed ${SEED}, ${RUNS} requests)`, (t) => {
  const perPolicy = 20;
  const counts = {};
  let unsupported = 0;
  let compared = 0;
  for (let n = 0; compared < RUNS; n++) {
    const p = randomPolicy(n);
    const casl = compileCasl(p);
    const ref = compilePolicy(p, refOf(p), catalog, catalogRef, referenceProvider().provider);
    assert.equal(ref.status, 'ok', JSON.stringify(ref));
    if (casl.status !== 'ok') {
      // Only the same Mongo operator twice on one field is beyond the provider.
      assert.deepEqual({ ...casl }, { status: 'error', reasonCode: 'UNSUPPORTED', stage: 'provider' });
      const ops = (r) => r.conditions.map((c) => `${c.field}:${c.op === 'in' ? 'in' : 'eq'}`);
      assert.ok([...p.mandatoryDenies, ...p.grants].some((r) => new Set(ops(r)).size < ops(r).length), JSON.stringify(p));
      unsupported++;
      continue;
    }
    for (let i = 0; i < perPolicy; i++, compared++) {
      const req = randomRequest();
      const a = authorize(casl.compiled, req);
      const b = authorize(ref.compiled, req);
      const label = `${JSON.stringify(p)}\n${JSON.stringify(req)}`;
      assert.deepEqual(comparable(a), comparable(b), label);
      // ...and both agree with the reference evaluator written from contracts/11 §1.2.
      const e = referenceDecision(p, catalog, req);
      assert.equal(a.outcome, e.outcome, label);
      assert.equal(a.reasonCode, e.reasonCode, label);
      assert.deepEqual(a.fields, e.fields, label);
      assert.deepEqual(a.evidence.matchedRuleIds, e.matchedRuleIds, label);
      const k = a.reasonCode ?? 'allow';
      counts[k] = (counts[k] ?? 0) + 1;
    }
  }
  for (const k of ['allow', 'NO_GRANT', 'MANDATORY_DENY', 'INVALID_INPUT', 'TENANT_MISMATCH']) {
    assert.ok((counts[k] ?? 0) >= RUNS / 200, `${k}: ${counts[k] ?? 0} (${JSON.stringify(counts)})`);
  }
  assert.ok(unsupported > 0, 'policies beyond the provider were generated too');
  t.diagnostic(`outcomes ${JSON.stringify(counts)}; unsupported policies ${unsupported}`);
});
