// A1-06: property tests with fast-check (ADR-020, 08 §1 "Property"). Random valid policies and
// well-formed requests over the example catalog, through compilePolicy + authorize, with the CASL
// provider (product) and the test-only reference provider (oracle, ADR-017).
//
// Reproduce a failure with the seed and path that fast-check prints, or with AK_SEED / AK_RUNS.
// Acceptance A02, A03, A04, A05, A06, A07, A10, A11, A12 (each property names its own).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { authorize, compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { catalog, catalogRef, SEED, RUNS } from '../support/fixtures.mjs';
import { referenceProvider } from '../support/reference-provider.mjs';
import { referenceDecision } from '../support/reference-evaluator.mjs';
import { validPolicy, request, rule, TICKET, ROLES } from '../support/arbitraries.mjs';

const params = { seed: SEED, numRuns: RUNS };
const refOf = (p) => ({ id: p.id, revision: p.revision, digest: 'sha256:test-policy', semanticsVersion: 'strict/1' });
const PROVIDERS = [
  ['casl', () => ({ provider: createCaslProvider(), calls: undefined })],
  ['reference', () => referenceProvider()],
];

/** Compiles with a fresh provider; every generated policy must compile. */
function compile(p, make) {
  const { provider, calls } = make();
  const r = compilePolicy(p, refOf(p), catalog, catalogRef, provider);
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return { compiled: r.compiled, calls };
}
const decide = (p, req, make) => authorize(compile(p, make).compiled, req);
const comparable = (d) => ({ ...d, evidence: { ...d.evidence, providerVersion: undefined } });
const sameVerdict = (a, b) => {
  assert.equal(a.outcome, b.outcome);
  assert.equal(a.reasonCode, b.reasonCode);
  assert.deepEqual(a.fields, b.fields);
};

test(`differential (ADR-017): CASL = reference provider = reference evaluator (seed ${SEED}, ${RUNS} runs)`, (t) => {
  const counts = {};
  fc.assert(
    fc.property(validPolicy, request, (p, req) => {
      const a = decide(p, req, PROVIDERS[0][1]);
      const b = decide(p, req, PROVIDERS[1][1]);
      assert.deepEqual(comparable(a), comparable(b));
      const e = referenceDecision(p, catalog, req);
      sameVerdict(a, e);
      assert.deepEqual(a.evidence.matchedRuleIds, e.matchedRuleIds);
      const k = a.reasonCode ?? 'allow';
      counts[k] = (counts[k] ?? 0) + 1;
    }),
    params,
  );
  // The generators must reach every rank that a well-formed request can end at.
  for (const k of ['allow', 'NO_GRANT', 'MANDATORY_DENY', 'INVALID_INPUT', 'TENANT_MISMATCH', 'INACTIVE', 'STALE_CONTEXT']) {
    assert.ok((counts[k] ?? 0) >= RUNS / 500, `${k}: ${counts[k] ?? 0} (${JSON.stringify(counts)})`);
  }
  t.diagnostic(`outcomes ${JSON.stringify(counts)}`);
});

for (const [name, make] of PROVIDERS) {
  test(`[${name}] A02: another tenant is never allowed, even with every role`, () => {
    fc.assert(
      fc.property(validPolicy, request, fc.constantFrom('principal', 'resource'), (p, req, side) => {
        const r = structuredClone(req);
        r.principal.roles = [...ROLES];
        if (side === 'principal') r.principal.tenantId = 'org-b';
        else r.resource.tenantId = 'org-b';
        const d = decide(p, r, make);
        assert.notEqual(d.outcome, 'allow');
        assert.ok(['TENANT_MISMATCH', 'STALE_CONTEXT'].includes(d.reasonCode), d.reasonCode);
      }),
      params,
    );
  });

  test(`[${name}] A03: inactive principal, inactive membership or old epoch is denied without calling the provider`, () => {
    fc.assert(
      fc.property(validPolicy, request, fc.constantFrom('active', 'membershipActive', 'epoch'), (p, req, what) => {
        const r = structuredClone(req);
        r.principal.tenantId = 'org-a';
        r.expectedAccessEpoch = 'e1';
        if (what === 'epoch') r.expectedAccessEpoch = 'e0';
        else r.principal[what] = false;
        const { compiled, calls } = compile(p, make);
        const d = authorize(compiled, r);
        assert.notEqual(d.outcome, 'allow');
        assert.equal(d.reasonCode, what === 'epoch' ? 'STALE_CONTEXT' : 'INACTIVE');
        if (calls) assert.equal(calls.length, 0, 'no provider call (no external I/O) before rank 8');
      }),
      params,
    );
  });

  test(`[${name}] A04/INV-03: adding a mandatory deny never adds an allow or a field`, () => {
    fc.assert(
      fc.property(validPolicy, request, rule(true), fc.nat(), (p, req, deny, at) => {
        const before = decide(p, req, make);
        const denies = [...p.mandatoryDenies];
        denies.splice(at % (denies.length + 1), 0, { id: 'extra', ...deny });
        const after = decide({ ...p, mandatoryDenies: denies }, req, make);
        if (after.outcome === 'allow') {
          assert.equal(before.outcome, 'allow');
          assert.deepEqual(after.fields, before.fields);
        }
      }),
      params,
    );
  });

  test(`[${name}] A04: the decision does not depend on rule order`, () => {
    const permutation = (xs) => fc.shuffledSubarray(xs, { minLength: xs.length, maxLength: xs.length });
    const pair = validPolicy.chain((p) =>
      fc.tuple(fc.constant(p), fc.record({ mandatoryDenies: permutation(p.mandatoryDenies), grants: permutation(p.grants) })),
    );
    fc.assert(
      fc.property(pair, request, ([p, order], req) => {
        const a = decide(p, req, make);
        const b = decide({ ...p, ...order }, req, make);
        sameVerdict(a, b);
        assert.deepEqual([...a.evidence.matchedRuleIds].sort(), [...b.evidence.matchedRuleIds].sort());
      }),
      params,
    );
  });

  test(`[${name}] A05: allow fields are within the action's fields, in catalog order, without duplicates`, () => {
    fc.assert(
      fc.property(validPolicy, request, (p, req) => {
        const d = decide(p, req, make);
        if (d.outcome !== 'allow') {
          assert.equal(Object.hasOwn(d, 'fields'), false);
          return;
        }
        const action = TICKET.actions.find((a) => a.id === req.action);
        const allowed = action.fields.filter((f) => !TICKET.hardProhibitedFields.includes(f));
        assert.deepEqual(d.fields, allowed.filter((f) => d.fields.includes(f)));
        assert.ok(Object.isFrozen(d.fields));
      }),
      params,
    );
  });

  test(`[${name}] A06/A10: every grant behind an allow fits the principal kind, roles, action and type`, () => {
    fc.assert(
      fc.property(validPolicy, request, (p, req) => {
        const d = decide(p, req, make);
        if (d.outcome !== 'allow') return;
        for (const id of d.evidence.matchedRuleIds) {
          const g = p.grants.find((x) => x.id === id);
          assert.ok(g.principalKinds.includes(req.principal.kind), id);
          assert.ok(g.roles.some((r) => req.principal.roles.includes(r)), id);
          assert.equal(g.action, req.action);
          assert.equal(g.subjectType, req.resource.type);
        }
      }),
      params,
    );
  });

  test(`[${name}] A10: a service principal gains nothing from grants for humans only`, () => {
    fc.assert(
      fc.property(validPolicy, request, (p, req) => {
        const humansOnly = { ...p, grants: p.grants.map((g) => ({ ...g, principalKinds: ['human'] })) };
        const r = structuredClone(req);
        r.principal.kind = 'service';
        assert.notEqual(decide(humansOnly, r, make).outcome, 'allow');
      }),
      params,
    );
  });

  test(`[${name}] A07: a missing attribute that a candidate rule needs is an error, never allow`, () => {
    fc.assert(
      fc.property(validPolicy, request, (p, req) => {
        const d = decide(p, req, make);
        const e = referenceDecision(p, catalog, req);
        if (e.reasonCode === 'INVALID_INPUT') assert.equal(d.outcome, 'error');
        if (Object.keys(req.resource.attributes).length < TICKET.attributes.length && d.outcome === 'allow') {
          // Allowed with a missing attribute: no candidate rule may refer to it.
          const missing = TICKET.attributes.map((a) => a.name).filter((n) => !Object.hasOwn(req.resource.attributes, n));
          for (const id of d.evidence.matchedRuleIds) {
            const g = p.grants.find((x) => x.id === id);
            assert.ok(g.conditions.every((c) => !missing.includes(c.field)), id);
          }
        }
      }),
      params,
    );
  });

  test(`[${name}] A11: unregistered roles change nothing but ignoredRoleCount`, () => {
    fc.assert(
      fc.property(validPolicy, request, fc.uniqueArray(fc.constantFrom('ghost', 'Admin', 'admin ', 'x:y', 'EMPLOYEE'), { minLength: 1 }), (p, req, extra) => {
        const r = structuredClone(req);
        r.principal.roles = r.principal.roles.filter((x) => ROLES.includes(x));
        const a = decide(p, r, make);
        const b = decide(p, { ...r, principal: { ...r.principal, roles: [...extra, ...r.principal.roles, ...extra] } }, make);
        sameVerdict(a, b);
        assert.equal(a.evidence.ignoredRoleCount, 0);
        assert.equal(b.evidence.ignoredRoleCount, extra.length);
      }),
      params,
    );
  });

  test(`[${name}] A12: same input, same decision; later changes to the policy object do not reach the compiled one`, () => {
    fc.assert(
      fc.property(validPolicy, request, (p, req) => {
        const { compiled } = compile(p, make);
        assert.ok(Object.isFrozen(compiled));
        const first = authorize(compiled, req);
        assert.deepEqual(authorize(compiled, structuredClone(req)), first);
        assert.deepEqual(comparable(decide(structuredClone(p), req, make)), comparable(first));
        p.grants.length = 0;
        p.mandatoryDenies.length = 0;
        assert.deepEqual(authorize(compiled, req), first);
      }),
      params,
    );
  });
}
