// planAccess (contracts/11 §2, §5 of 03; ADR-007, ADR-038; INV-12). The list plan for one principal,
// resource type and action: the set of rows `authorize` would allow, as data a DB adapter applies
// before LIMIT, ORDER BY or COUNT. No SQL here (ADR-002, ADR-037).
//
// The checks that do not depend on a row run in the order of contracts/11 §1.2, as in authorize:
//    1 principal, type, action and epoch shape and limits   error INVALID_INPUT / LIMIT_EXCEEDED
//    2 compiled policy and provider                         error INVALID_POLICY
//    3 registered type and action                           error INVALID_INPUT
//    4 expectedAccessEpoch                                  deny  STALE_CONTEXT
//    5 policy / principal tenant                            deny  TENANT_MISMATCH
//    6 active and membershipActive                          deny  INACTIVE
// The row-dependent ranks become the plan (contracts/11 §2):
//    3 (row)  every attribute present has its catalog type  -> the adapter's validity per attribute
//    5 (row)  resource tenant                               -> tenantId
//    7        attributes of candidate rules present         -> requiredAttributes
//    8        candidate mandatory denies                    -> noDeny   (an unconditional one: deny MANDATORY_DENY)
//    9        candidate grants                              -> anyGrant (none: deny NO_GRANT)
//   10        fields of the matched grants                  -> disclosedFields: those in every candidate (ADR-039)
// Candidates are selected exactly as in authorize (kind, registered roles, action, type; `roles: []`
// for mandatory denies only). The plan is built from the compiled rules themselves; the provider is
// not called (it matches one row at a time). Pure, never throws, the result is deep-frozen.
import type {
  AttributeType,
  CompiledPolicy,
  Condition,
  PlanCondition,
  PrincipalSnapshot,
  QueryPlan,
  ReasonCode,
  Rule,
} from './contract.js';
import { internalOf } from './compiled-registry.js';
import { selectCandidates } from './candidates.js';
import { principalMembers, snapshotOf } from './principal.js';
import { isIdentifier, isOpaqueToken } from './limits.js';

/** The list plan of `principal` for `action` on `subjectType`; see QueryPlan (ADR-038). */
export function planAccess(
  compiled: CompiledPolicy,
  principal: PrincipalSnapshot,
  subjectType: string,
  action: string,
  expectedAccessEpoch: string,
): QueryPlan {
  try {
    // 1. Shape and limits of everything that does not come from a row.
    const members = principalMembers(principal);
    if (!members) return no('error', 'INVALID_INPUT');
    const p = snapshotOf(members);
    if (typeof p === 'string') return no('error', p);
    if (!isIdentifier(subjectType) || !isIdentifier(action) || !isOpaqueToken(expectedAccessEpoch)) return no('error', 'INVALID_INPUT');

    const internal = internalOf(compiled);
    if (internal === undefined) return no('error', 'INVALID_POLICY');
    const selected = selectCandidates(compiled, internal, p, subjectType, action, expectedAccessEpoch);
    if (selected.status !== 'ok') return no(selected.status, selected.reasonCode);
    const { type, denies, grants, required } = selected;

    // 8 before 9, as in authorize: an unconditional candidate deny refuses every row (a row missing
    // a required attribute is an error there, which is not an allow either).
    if (denies.some((r) => r.conditions.length === 0)) return no('deny', 'MANDATORY_DENY');
    if (grants.length === 0) return no('deny', 'NO_GRANT');

    // 7. Every attribute a candidate refers to, in catalog order.
    const attributes: { readonly name: string; readonly type: AttributeType }[] = [];
    const requiredAttributes: string[] = [];
    for (const [name, attrType] of type.attributes) {
      attributes.push(Object.freeze({ name, type: attrType }));
      if (required.has(name)) requiredAttributes.push(name);
    }

    // ADR-039: the fields every row of the set discloses. authorize gives a row the union of its
    // matched grants' fields (within the action, without hard-prohibited ones); every allowed row
    // matches at least one candidate grant, so the intersection over the candidates is in each row's.
    const disclosedFields = selected.fields.filter(f => grants.every(g => g.fields.includes(f)));

    const groups = (rules: readonly Rule[]): readonly (readonly PlanCondition[])[] =>
      Object.freeze(rules.map((r) => Object.freeze(r.conditions.map((c) => bind(c, p.id)))));
    return Object.freeze({
      status: 'ok',
      tenantId: compiled.tenantId,
      subjectType,
      action,
      attributes: Object.freeze(attributes),
      requiredAttributes: Object.freeze(requiredAttributes),
      anyGrant: groups(grants),
      noDeny: groups(denies),
      disclosedFields: Object.freeze(disclosedFields),
      accessEpoch: p.accessEpoch,
      policyRef: compiled.policyRef,
      catalogRef: compiled.catalogRef,
      principalId: p.id,
    });
  } catch {
    return no('error', 'INVALID_INPUT');
  }
}

function no(status: 'deny' | 'error', reasonCode: ReasonCode): QueryPlan {
  return Object.freeze({ status, reasonCode });
}

/** eqPrincipalId bound to the principal's ID (contracts/11 §2); eq and in copied. */
function bind(c: Condition, principalId: string): PlanCondition {
  if (c.op === 'eqPrincipalId') return Object.freeze({ field: c.field, op: 'eq', value: principalId });
  if (c.op === 'eq') return Object.freeze({ field: c.field, op: 'eq', value: c.value });
  return Object.freeze({ field: c.field, op: 'in', values: Object.freeze([...c.values]) });
}
