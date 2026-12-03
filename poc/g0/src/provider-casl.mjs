// G0 PoC: RuleMatchProvider backed by @casl/ability public API only (createMongoAbility, subject, can).
// AccessKit has already: validated rules against the catalog, selected candidates by kind/role/action/type,
// and checked presence/types of every candidate attribute. CASL only evaluates the restricted conditions.
import { createMongoAbility, subject as caslSubject } from '@casl/ability';
// `@casl/ability/package.json` is not in its exports map; pin the version here and assert it in tests.
export const CASL_VERSION = '7.1.3';

const SUBJECT_TYPE = 'AccessKitResource'; // fixed: subjectType filtering is done by AccessKit

function toMongo(conditions, principalId) {
  const q = Object.create(null);
  for (const c of conditions) {
    // Duplicate fields in one AND group would overwrite each other in a Mongo object.
    if (Object.hasOwn(q, c.field)) return null;
    if (c.op === 'eq') q[c.field] = { $eq: c.value };
    else if (c.op === 'in') q[c.field] = { $in: [...c.values] };
    else if (c.op === 'eqPrincipalId') q[c.field] = { $eq: principalId };
    else return null;
  }
  return { ...q };
}

function abilityFor(rule, principalId) {
  const conditions = toMongo(rule.conditions, principalId);
  if (conditions === null) return null;
  const raw = { action: 'match', subject: SUBJECT_TYPE, reason: rule.id };
  if (Object.keys(conditions).length) raw.conditions = conditions;
  return createMongoAbility([raw]);
}

export const caslProvider = {
  version: `@casl/ability@${CASL_VERSION}`,
  prepare(rules) {
    // One single-rule ability per rule: no ordering/inversion inside CASL, deny and grant never mixed.
    const staticAbilities = new Map();
    const dynamicRules = new Map();
    for (const rule of rules) {
      if (rule.conditions.some((c) => c.op === 'eqPrincipalId')) {
        if (toMongo(rule.conditions, 'probe') === null) return { status: 'error', code: 'unsupported' };
        dynamicRules.set(rule.id, rule);
      } else {
        const ab = abilityFor(rule, undefined);
        if (!ab) return { status: 'error', code: 'unsupported' };
        staticAbilities.set(rule.id, ab);
      }
    }
    return { status: 'ok', handle: { staticAbilities, dynamicRules } };
  },
  matchRules(handle, candidateRuleIds, request) {
    // Fresh plain copy: CASL's subject() tags the object; never tag the caller's snapshot.
    const subj = caslSubject(SUBJECT_TYPE, { ...request.resource.attributes });
    const matched = [];
    for (const id of candidateRuleIds) {
      let ab = handle.staticAbilities.get(id);
      if (!ab) {
        const rule = handle.dynamicRules.get(id);
        if (!rule) return { status: 'error', code: 'invalid' };
        ab = abilityFor(rule, request.principal.id); // CASL idiom: abilities built per principal
        if (!ab) return { status: 'error', code: 'unsupported' };
      }
      if (ab.can('match', subj)) matched.push(id);
    }
    return { status: 'ok', matchedRuleIds: matched };
  },
};
