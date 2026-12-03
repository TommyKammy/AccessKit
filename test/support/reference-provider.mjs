// Test-only reference RuleMatchProvider (ADR-017): a matcher written from strict/1 (03 §2), used
// as the provider for A1-03 tests and, from A1-04, as the oracle for the CASL provider. Not
// product code. Conditions are ANDed; a rule with no conditions matches.
//   eq            the attribute has the same type and value (===)
//   in            the attribute is one of the values (same type)
//   eqPrincipalId the attribute is a string equal to principal.id
// A missing attribute is reported as `invalid`: AccessKit must have rejected the request before.

export function matchesCondition(cond, attributes, principal) {
  if (!Object.hasOwn(attributes, cond.field)) return undefined;
  const v = attributes[cond.field];
  switch (cond.op) {
    case 'eq': return v === cond.value;
    case 'in': return cond.values.includes(v);
    case 'eqPrincipalId': return typeof v === 'string' && v === principal.id;
    default: return undefined;
  }
}

/** A recording reference provider. `calls` lists every matchRules call. */
export function referenceProvider(version = 'reference-1') {
  const calls = [];
  const provider = {
    version,
    prepare(rules) {
      return { status: 'ok', handle: new Map(rules.map((r) => [r.id, r])) };
    },
    matchRules(handle, candidateRuleIds, request) {
      calls.push({ self: this, handle, candidateRuleIds, request });
      const matched = [];
      for (const id of candidateRuleIds) {
        const rule = handle.get(id);
        if (rule === undefined) return { status: 'error', code: 'invalid' };
        const results = rule.conditions.map((c) => matchesCondition(c, request.resource.attributes, request.principal));
        if (results.includes(undefined)) return { status: 'error', code: 'invalid' };
        if (results.every(Boolean)) matched.push(id);
      }
      return { status: 'ok', matchedRuleIds: matched };
    },
  };
  return { provider, calls };
}
