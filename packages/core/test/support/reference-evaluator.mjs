// Test-only reference evaluator: contracts/11 §1.1-1.2 ranks 3-10 written directly from the text,
// over plain policy/catalog JSON. It shares no code with packages/core and is the oracle for the
// randomized tests. Requests must already be well-formed (rank 1) and the policy compiled (rank 2).
import { matchesCondition } from './reference-provider.mjs';

const scalarType = (v) => (typeof v === 'string' ? 'string' : typeof v === 'boolean' ? 'boolean' : Number.isSafeInteger(v) ? 'integer' : 'invalid');

export function referenceDecision(policy, catalog, req) {
  const { principal, resource, action } = req;
  const no = (outcome, reasonCode, matchedRuleIds = []) => ({ outcome, reasonCode, matchedRuleIds });
  // 3
  const type = catalog.resourceTypes.find((t) => t.type === resource.type);
  const act = type?.actions.find((a) => a.id === action);
  if (!type || !act) return no('error', 'INVALID_INPUT');
  for (const [k, v] of Object.entries(resource.attributes)) {
    const attr = type.attributes.find((a) => a.name === k);
    if (!attr || scalarType(v) !== attr.type) return no('error', 'INVALID_INPUT');
  }
  // 4-6
  if (req.expectedAccessEpoch !== principal.accessEpoch) return no('deny', 'STALE_CONTEXT');
  if (principal.tenantId !== policy.tenantId || resource.tenantId !== policy.tenantId) return no('deny', 'TENANT_MISMATCH');
  if (!principal.active || !principal.membershipActive) return no('deny', 'INACTIVE');
  // candidates
  const roles = principal.roles.filter((r) => catalog.roles.some((x) => x.id === r));
  const candidate = (rule, isDeny) =>
    rule.principalKinds.includes(principal.kind) && rule.action === action && rule.subjectType === resource.type &&
    ((isDeny && rule.roles.length === 0) || rule.roles.some((r) => roles.includes(r)));
  const denies = policy.mandatoryDenies.filter((r) => candidate(r, true));
  const grants = policy.grants.filter((r) => candidate(r, false));
  // 7
  for (const rule of [...denies, ...grants]) {
    if (rule.conditions.some((c) => !Object.hasOwn(resource.attributes, c.field))) return no('error', 'INVALID_INPUT');
  }
  const matches = (rule) => rule.conditions.every((c) => matchesCondition(c, resource.attributes, principal));
  // 8-9
  const deny = denies.filter(matches);
  if (deny.length > 0) return no('deny', 'MANDATORY_DENY', deny.map((r) => r.id));
  const grant = grants.filter(matches);
  if (grant.length === 0) return no('deny', 'NO_GRANT');
  // 10
  const fields = act.fields.filter((f) => grant.some((g) => g.fields.includes(f)) && !type.hardProhibitedFields.includes(f));
  return { outcome: 'allow', fields, matchedRuleIds: grant.map((r) => r.id) };
}
