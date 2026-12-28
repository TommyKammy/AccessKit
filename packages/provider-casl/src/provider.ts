// RuleMatchProvider backed by @casl/ability, through its public API only (createMongoAbility,
// subject, can; ADR-001). Fork, internal imports and patches are not used.
//
// Responsibility (ADR-017, 03 §3). Before calling matchRules, AccessKit has already done these:
//   - selected the candidates (kind, role, action, type);
//   - checked that every candidate attribute is present and has its catalog type;
//   - separated the mandatory denies from the grants;
//   - computed the precedence, the fields and the evidence.
// CASL only evaluates the strict/1 conditions (eq, in, eqPrincipalId) of each candidate against
// the flat scalar attributes of the resource snapshot.
//
// Guards against CASL behaviours that AccessKit must not rely on (pinned in test/casl-semantics):
//   - One ability per rule. CASL abilities are ordered (a later rule overrides an earlier inverted
//     one), so rules are never combined, and denies and grants are never mixed.
//   - Always an instance subject: a type-only can() is true when any conditional rule exists.
//   - A missing attribute silently does not match in CASL; here it is an `invalid` error.
//   - subject() writes a type tag into the object, so CASL gets a fresh copy of the attributes.
//   - Only $eq and $in are generated. Two conditions on one field share one operator object; the
//     same operator twice on one field cannot be expressed and is `unsupported` ($and is not used:
//     CASL 7.1.3 evaluates it to false).
import { createMongoAbility, subject as caslSubject } from '@casl/ability';
import type { AuthorizationRequest, Condition, Rule, RuleMatchProvider, Scalar } from '@accesskit-js/core';

/** The @casl/ability version this provider is built and tested against (exact pin). */
export const CASL_VERSION: string = '7.1.3';
/** This package's version (package.json). */
export const PACKAGE_VERSION: string = '0.1.0';
/** RuleMatchProvider.version: changes whenever this provider or the CASL version changes. */
export const PROVIDER_VERSION: string = `@accesskit-js/provider-casl@${PACKAGE_VERSION}+@casl/ability@${CASL_VERSION}`;

const ACTION = 'match';
const SUBJECT_TYPE = 'AccessKitResource';

/** Same rule as `$defs/identifier` in the schemas: no dots (nested paths) or prototype keys. */
const FIELD = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const RESERVED = new Set(['__proto__', 'constructor', 'prototype', 'all', 'manage']);

type Ability = ReturnType<typeof createMongoAbility>;
type MongoConditions = Record<string, Record<string, Scalar | Scalar[]>>;

interface PreparedRule {
  /** Fields every condition refers to; each must be present and scalar at match time. */
  readonly fields: readonly string[];
  /** Built once at prepare time, unless the rule refers to the principal (eqPrincipalId). */
  readonly ability: Ability | undefined;
  readonly conditions: readonly Condition[];
}

/** Prepared rules by handle. The handle is an empty frozen object, so callers cannot alter rules. */
const prepared = new WeakMap<object, ReadonlyMap<string, PreparedRule>>();

/** A new provider. Each call returns a separate frozen object. */
export function createCaslProvider(): RuleMatchProvider {
  return Object.freeze({ version: PROVIDER_VERSION, prepare, matchRules });
}

function prepare(rules: readonly Rule[]): ReturnType<RuleMatchProvider['prepare']> {
  try {
    const byId = new Map<string, PreparedRule>();
    for (const rule of rules) {
      if (typeof rule.id !== 'string' || byId.has(rule.id)) return { status: 'error', code: 'provider_error' };
      // A placeholder principal ID checks that a principal-relative rule can be expressed.
      const dynamic = rule.conditions.some((c) => c.op === 'eqPrincipalId');
      const conditions = toMongo(rule.conditions, dynamic ? '' : undefined);
      if (conditions === undefined) return { status: 'error', code: 'unsupported' };
      byId.set(rule.id, Object.freeze({
        fields: Object.freeze(Object.keys(conditions)),
        ability: dynamic ? undefined : abilityOf(conditions),
        conditions: copyConditions(rule.conditions),
      }));
    }
    const handle: object = Object.freeze(Object.create(null) as object);
    prepared.set(handle, byId);
    return { status: 'ok', handle };
  } catch {
    return { status: 'error', code: 'provider_error' };
  }
}

function matchRules(handle: unknown, candidateRuleIds: readonly string[], request: AuthorizationRequest): ReturnType<RuleMatchProvider['matchRules']> {
  try {
    const rules = typeof handle === 'object' && handle !== null ? prepared.get(handle) : undefined;
    if (rules === undefined) return { status: 'error', code: 'invalid' };
    const attributes = request.resource.attributes;
    const principalId = request.principal.id;
    // A fresh, extensible copy: subject() tags it, and the request snapshot is frozen.
    const data: Record<string, Scalar> = {};
    for (const key of Object.keys(attributes)) {
      Object.defineProperty(data, key, { value: attributes[key], enumerable: true, writable: true, configurable: true });
    }
    const resource = caslSubject(SUBJECT_TYPE, data);
    const matched: string[] = [];
    for (const id of candidateRuleIds) {
      const rule = rules.get(id);
      if (rule === undefined) return { status: 'error', code: 'invalid' };
      for (const f of rule.fields) if (!Object.hasOwn(data, f) || !isScalar(data[f])) return { status: 'error', code: 'invalid' };
      let ability = rule.ability;
      if (ability === undefined) {
        // CASL has no principal variables in conditions: build the ability for this principal.
        const conditions = toMongo(rule.conditions, principalId);
        if (conditions === undefined) return { status: 'error', code: 'unsupported' };
        ability = abilityOf(conditions);
      }
      if (ability.can(ACTION, resource)) matched.push(id);
    }
    return { status: 'ok', matchedRuleIds: matched };
  } catch {
    return { status: 'error', code: 'provider_error' };
  }
}

/**
 * strict/1 conditions as CASL Mongo conditions, or undefined if they cannot be expressed exactly.
 * `principalId` is required when a condition is eqPrincipalId.
 */
function toMongo(conditions: readonly Condition[], principalId: string | undefined): MongoConditions | undefined {
  const query: MongoConditions = {};
  for (const c of conditions) {
    if (!FIELD.test(c.field) || RESERVED.has(c.field)) return undefined;
    let op: '$eq' | '$in';
    let value: Scalar | Scalar[];
    if (c.op === 'eq' && isScalar(c.value)) [op, value] = ['$eq', c.value];
    else if (c.op === 'in' && Array.isArray(c.values) && c.values.length > 0 && c.values.every(isScalar)) [op, value] = ['$in', [...c.values]];
    else if (c.op === 'eqPrincipalId' && principalId !== undefined) [op, value] = ['$eq', principalId];
    else return undefined;
    const operators = Object.hasOwn(query, c.field) ? query[c.field]! : (query[c.field] = {});
    if (Object.hasOwn(operators, op)) return undefined;
    operators[op] = value;
  }
  return query;
}

function abilityOf(conditions: MongoConditions): Ability {
  const rule = Object.keys(conditions).length > 0
    ? { action: ACTION, subject: SUBJECT_TYPE, conditions }
    : { action: ACTION, subject: SUBJECT_TYPE };
  return createMongoAbility([rule]);
}

/** A frozen copy, so that later changes to the caller's rules cannot reach a prepared rule. */
function copyConditions(conditions: readonly Condition[]): readonly Condition[] {
  return Object.freeze(conditions.map((c): Condition => {
    if (c.op === 'eq') return Object.freeze({ field: c.field, op: c.op, value: c.value });
    if (c.op === 'in') return Object.freeze({ field: c.field, op: c.op, values: Object.freeze([...c.values]) });
    return Object.freeze({ field: c.field, op: c.op });
  }));
}

/** contracts/11 §1: string, boolean or a finite safe integer. */
function isScalar(v: unknown): v is Scalar {
  return typeof v === 'string' || typeof v === 'boolean' || Number.isSafeInteger(v);
}
