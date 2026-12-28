// I1-02: property test of planAccess against authorize (ADR-038, 03 §5, INV-12). For random valid
// policies and requests over the example catalog, with the CASL provider (product) and the reference
// provider (oracle): a resource is in the plan's set (test/support/plan-evaluator.mjs, written from
// the ADR) exactly when authorize allows it. Resources are sometimes of another tenant or carry an
// attribute of the wrong type, which authorize refuses and the plan's set must not contain.
// Reproduce with the seed and path fast-check prints, or with AK_SEED / AK_RUNS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { authorize, compilePolicy, planAccess } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { catalog, catalogRef, SEED, RUNS } from '../support/fixtures.mjs';
import { referenceProvider } from '../support/reference-provider.mjs';
import { validPolicy, request } from '../support/arbitraries.mjs';
import { inPlan } from '../support/plan-evaluator.mjs';

const params = { seed: SEED, numRuns: RUNS };
const refOf = (p) => ({ id: p.id, revision: p.revision, digest: 'sha256:test-policy', semanticsVersion: 'strict/1' });
const compile = (p, provider) => {
  const r = compilePolicy(p, refOf(p), catalog, catalogRef, provider);
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.compiled;
};

/** The request, sometimes with a resource of another tenant or an attribute of the wrong type. */
const varied = fc.tuple(request, fc.nat(39)).map(([req, k]) => {
  if (k === 0) return { ...req, resource: { ...req.resource, tenantId: 'org-b' } };
  if (k === 1) return { ...req, resource: { ...req.resource, attributes: { ...req.resource.attributes, priority: '1' } } };
  if (k === 2) return { ...req, resource: { ...req.resource, attributes: { ...req.resource.attributes, restricted: 0 } } };
  return req;
});

// Ranks that do not depend on the row: authorize must give the same reason for any valid row.
const PRINCIPAL_LEVEL = new Set(['STALE_CONTEXT', 'TENANT_MISMATCH', 'INACTIVE', 'INVALID_POLICY']);

test(`I02/ADR-038: a resource is in the plan's set exactly when authorize allows it (CASL and reference provider; seed ${SEED}, ${RUNS} runs)`, (t) => {
  const counts = {};
  fc.assert(
    fc.property(validPolicy, varied, (p, req) => {
      for (const provider of [createCaslProvider(), referenceProvider().provider]) {
        const compiled = compile(p, provider);
        const plan = planAccess(compiled, req.principal, req.resource.type, req.action, req.expectedAccessEpoch);
        const d = authorize(compiled, req);
        assert.equal(inPlan(plan, req.resource), d.outcome === 'allow', JSON.stringify({ plan, decision: d.reasonCode ?? 'allow' }));
        // ADR-039: every allowed row discloses at least the plan's disclosedFields.
        if (d.outcome === 'allow') for (const f of plan.disclosedFields) assert.ok(d.fields.includes(f), f);
        // And no field is listed that some candidate grant does not disclose (the intersection, not more).
        if (plan.status === 'ok') {
          const roles = new Set(req.principal.roles);
          const cands = p.grants.filter((g) => g.action === req.action && g.subjectType === 'Ticket' && g.principalKinds.includes(req.principal.kind) && g.roles.some((r) => roles.has(r)));
          for (const f of plan.disclosedFields) assert.ok(cands.every((g) => g.fields.includes(f)), f);
          const act = catalog.resourceTypes[0].actions.find((a) => a.id === req.action);
          assert.deepEqual(plan.disclosedFields, act.fields.filter((f) => cands.every((g) => g.fields.includes(f))));
        }
        if (plan.status !== 'ok') {
          assert.notEqual(d.outcome, 'allow');
          const rowValid = req.resource.tenantId === 'org-a' && d.reasonCode !== 'INVALID_INPUT';
          if (PRINCIPAL_LEVEL.has(plan.reasonCode) && rowValid) assert.equal(d.reasonCode, plan.reasonCode);
        }
        const k = `${plan.status === 'ok' ? 'ok' : plan.reasonCode}:${d.outcome === 'allow' ? 'allow' : d.reasonCode}`;
        counts[k] = (counts[k] ?? 0) + 1;
      }
    }),
    params,
  );
  // The generators reach a plan with rows in and out of its set, and every row-independent refusal.
  for (const k of ['ok:allow', 'ok:NO_GRANT', 'ok:MANDATORY_DENY', 'ok:INVALID_INPUT', 'ok:TENANT_MISMATCH', 'NO_GRANT:NO_GRANT', 'STALE_CONTEXT:STALE_CONTEXT', 'TENANT_MISMATCH:TENANT_MISMATCH', 'INACTIVE:INACTIVE']) {
    assert.ok((counts[k] ?? 0) >= RUNS / 500, `${k}: ${counts[k] ?? 0} (${JSON.stringify(counts)})`);
  }
  t.diagnostic(`plan:decision ${JSON.stringify(counts)}`);
});
