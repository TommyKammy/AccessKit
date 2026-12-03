// Test oracle only (ADR-017): RuleMatchProvider written directly from strict/1 semantics.
// Never imported by product code.
export const referenceProvider = {
  version: 'reference-matcher@strict/1',
  prepare(rules) {
    return { status: 'ok', handle: new Map(rules.map((r) => [r.id, r])) };
  },
  matchRules(handle, ids, request) {
    const attrs = request.resource.attributes;
    const matched = [];
    for (const id of ids) {
      const rule = handle.get(id);
      if (!rule) return { status: 'error', code: 'invalid' };
      const ok = rule.conditions.every((c) => {
        const v = attrs[c.field];
        if (c.op === 'eq') return v === c.value;
        if (c.op === 'in') return c.values.includes(v);
        return v === request.principal.id; // eqPrincipalId
      });
      if (ok) matched.push(id);
    }
    return { status: 'ok', matchedRuleIds: matched };
  },
};
