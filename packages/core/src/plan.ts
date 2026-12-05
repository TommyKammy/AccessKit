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
  PrincipalKind,
  PrincipalSnapshot,
  QueryPlan,
  ReasonCode,
  Rule,
} from './contract.js';
import type { CompiledInternal } from './compiled-registry.js';
import { internalOf } from './compiled-registry.js';
import { PRINCIPAL_KINDS } from './constants.js';
import { isIdentifier, isOpaqueToken, MAX_OPAQUE_LENGTH, MAX_PRINCIPAL_ROLES } from './limits.js';

const PRINCIPAL_KEYS = Object.freeze(['id', 'kind', 'tenantId', 'active', 'membershipActive', 'roles', 'accessEpoch']);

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
    const p = readPrincipal(principal);
    if (typeof p === 'string') return no('error', p);
    if (!isIdentifier(subjectType) || !isIdentifier(action) || !isOpaqueToken(expectedAccessEpoch)) return no('error', 'INVALID_INPUT');

    // 2. A compiled policy from compilePolicy, whose provider still reports its compile-time version
    //    (authorize refuses every row otherwise, so the plan's set is empty).
    const internal = internalOf(compiled);
    if (internal === undefined || !providerUnchanged(internal, compiled.providerVersion)) return no('error', 'INVALID_POLICY');

    // 3. Registered type and action.
    const type = internal.catalog.resourceTypes.get(subjectType);
    if (type === undefined || !type.actions.has(action)) return no('error', 'INVALID_INPUT');

    // 4-6. Mandatory constraints on the principal.
    if (expectedAccessEpoch !== p.accessEpoch) return no('deny', 'STALE_CONTEXT');
    if (p.tenantId !== compiled.tenantId) return no('deny', 'TENANT_MISMATCH');
    if (!p.active || !p.membershipActive) return no('deny', 'INACTIVE');

    // Candidates, as in authorize.
    const roles = new Set(p.roles.filter((r) => internal.catalog.roles.has(r)));
    const applies = (rule: Rule, isDeny: boolean): boolean =>
      rule.action === action &&
      rule.subjectType === subjectType &&
      rule.principalKinds.includes(p.kind) &&
      ((isDeny && rule.roles.length === 0) || rule.roles.some((r) => roles.has(r)));
    const denies = internal.mandatoryDenies.filter((r) => applies(r, true));
    const grants = internal.grants.filter((r) => applies(r, false));

    // 8 before 9, as in authorize: an unconditional candidate deny refuses every row (a row missing
    // a required attribute is an error there, which is not an allow either).
    if (denies.some((r) => r.conditions.length === 0)) return no('deny', 'MANDATORY_DENY');
    if (grants.length === 0) return no('deny', 'NO_GRANT');

    // 7. Every attribute a candidate refers to, in catalog order.
    const referred = new Set<string>();
    for (const rule of [...denies, ...grants]) for (const c of rule.conditions) referred.add(c.field);
    const attributes: { readonly name: string; readonly type: AttributeType }[] = [];
    const requiredAttributes: string[] = [];
    for (const [name, attrType] of type.attributes) {
      attributes.push(Object.freeze({ name, type: attrType }));
      if (referred.has(name)) requiredAttributes.push(name);
    }

    // ADR-039: the fields every row of the set discloses. authorize gives a row the union of its
    // matched grants' fields (within the action, without hard-prohibited ones); every allowed row
    // matches at least one candidate grant, so the intersection over the candidates is in each row's.
    const act = type.actions.get(action) as { readonly fields: ReadonlySet<string> };
    const disclosedFields = [...act.fields].filter((f) => !type.hardProhibitedFields.has(f) && grants.every((g) => g.fields.includes(f)));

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

function providerUnchanged(internal: CompiledInternal, version: string): boolean {
  try {
    return internal.provider.version === version;
  } catch {
    return false;
  }
}

/**
 * The principal as authorize reads it at rank 1 (same passes: members, then the role count, then
 * the role elements), copied and frozen; or the rank-1 reason code.
 */
function readPrincipal(value: unknown): PrincipalSnapshot | 'INVALID_INPUT' | 'LIMIT_EXCEEDED' {
  if (!isPlainObject(value)) return 'INVALID_INPUT';
  const own = Reflect.ownKeys(value);
  if (own.length !== PRINCIPAL_KEYS.length || !PRINCIPAL_KEYS.every((k) => Object.hasOwn(value, k))) return 'INVALID_INPUT';
  const { id, kind, tenantId, active, membershipActive, roles, accessEpoch } = value;
  if (
    !isOpaqueToken(id) || !isKind(kind) || !isOpaqueToken(tenantId) || typeof active !== 'boolean' ||
    typeof membershipActive !== 'boolean' || !Array.isArray(roles) || !isOpaqueToken(accessEpoch)
  ) {
    return 'INVALID_INPUT';
  }
  const n: number = roles.length;
  if (n > MAX_PRINCIPAL_ROLES) return 'LIMIT_EXCEEDED';
  const copy: string[] = [];
  for (let i = 0; i < n; i++) {
    const role: unknown = roles[i];
    if (typeof role !== 'string' || role.length === 0 || role.length > MAX_OPAQUE_LENGTH) return 'INVALID_INPUT';
    copy.push(role);
  }
  return Object.freeze({ id, kind, tenantId, active, membershipActive, roles: Object.freeze(copy), accessEpoch });
}

function isPlainObject(v: unknown): v is Readonly<Record<string, unknown>> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function isKind(v: unknown): v is PrincipalKind {
  return (PRINCIPAL_KINDS as readonly unknown[]).includes(v);
}
