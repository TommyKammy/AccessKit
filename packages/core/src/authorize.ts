// authorize (contracts/11 §1, §1.1, §1.2; ADR-013, ADR-014, ADR-015, ADR-022).
// Decides one request against a CompiledPolicy. The checks run in the order of contracts/11 §1.2
// and the first one that applies decides:
//    1 request shape and limits            error INVALID_INPUT / LIMIT_EXCEEDED
//    2 compiled policy and provider        error INVALID_POLICY
//    3 registered type, action, attributes error INVALID_INPUT
//    4 expectedAccessEpoch                 deny  STALE_CONTEXT
//    5 policy / principal / resource tenant deny TENANT_MISMATCH
//    6 active and membershipActive         deny  INACTIVE
//    7 attributes of candidate rules       error INVALID_INPUT
//    8 candidate mandatory denies          deny  MANDATORY_DENY  (provider)
//    9 candidate grants                    deny  NO_GRANT        (provider)
//   10 fields of the matched grants        allow
// Provider failures at 8-9 are errors (PROVIDER_ERROR / UNSUPPORTED). No rank can yield allow.
// Never throws, and the provider is not called before rank 8. Pure: no clock, randomness or I/O.
import type {
  AuthorizationDecision,
  AuthorizationRequest,
  CompiledPolicy,
  DecisionEvidence,
  ErrorEvidence,
  Grant,
  PrincipalKind,
  ReasonCode,
  Rule,
  Scalar,
} from './contract.js';
import type { CompiledInternal } from './compiled-registry.js';
import { internalOf } from './compiled-registry.js';
import { PRINCIPAL_KINDS } from './constants.js';
import {
  isIdentifier,
  isOpaqueToken,
  MAX_OPAQUE_LENGTH,
  MAX_PRINCIPAL_ROLES,
  MAX_RESOURCE_ATTRIBUTES,
  MAX_SCALAR_BYTES,
} from './limits.js';
import { utf8ByteLength } from './schema-runtime.js';

type InputError = 'INVALID_INPUT' | 'LIMIT_EXCEEDED';

/**
 * Authorizes one action on one resource snapshot. The request is copied once into a frozen,
 * data-only snapshot (each member read once); the checks and the provider see only that copy.
 */
export function authorize(compiled: CompiledPolicy, request: AuthorizationRequest): AuthorizationDecision {
  const internal = internalOf(compiled);

  // 1. Request shape and limits. Nothing from an unvalidated request reaches the evidence.
  const req = readRequest(request);
  if (typeof req === 'string') return minimalError(req, internal === undefined ? undefined : compiled);

  // 2. The compiled policy must come from compilePolicy (a forged or copied object has no internal
  //    state), and its provider must still report the version it was compiled with.
  if (internal === undefined) return minimalError('INVALID_POLICY', undefined);
  const out = decisions(compiled, req, internal);
  if (!providerUnchanged(internal, compiled.providerVersion)) return out.reject('error', 'INVALID_POLICY');

  // 3. Registered type and action; every attribute present is registered and has its catalog type
  //    (whether or not a candidate rule uses it).
  const { principal, resource, action } = req;
  const type = internal.catalog.resourceTypes.get(resource.type);
  const act = type?.actions.get(action);
  if (type === undefined || act === undefined) return out.reject('error', 'INVALID_INPUT');
  for (const key of Object.keys(resource.attributes)) {
    const expected = type.attributes.get(key);
    if (expected === undefined || scalarType(resource.attributes[key] as Scalar) !== expected) return out.reject('error', 'INVALID_INPUT');
  }

  // 4-6. Mandatory constraints. Staleness first, so that no reason is derived from an old snapshot.
  if (req.expectedAccessEpoch !== principal.accessEpoch) return out.reject('deny', 'STALE_CONTEXT');
  if (principal.tenantId !== compiled.tenantId || resource.tenantId !== compiled.tenantId) return out.reject('deny', 'TENANT_MISMATCH');
  if (!principal.active || !principal.membershipActive) return out.reject('deny', 'INACTIVE');

  // Candidates (ADR-014): kind, then registered roles, then action and type. Unregistered roles are
  // ignored (and counted in the evidence); `roles: []` means every role for mandatory denies only.
  const roles = new Set(principal.roles.filter((r) => internal.catalog.roles.has(r)));
  const applies = (rule: Rule, isDeny: boolean): boolean =>
    rule.action === action &&
    rule.subjectType === resource.type &&
    rule.principalKinds.includes(principal.kind) &&
    ((isDeny && rule.roles.length === 0) || rule.roles.some((r) => roles.has(r)));
  const denies = internal.mandatoryDenies.filter((r) => applies(r, true));
  const grants = internal.grants.filter((r) => applies(r, false));

  // 7. Every attribute that a candidate deny or grant refers to must be present (03 §2: no short
  //    circuit hides a missing attribute, even when a deny would match anyway).
  for (const rule of [...denies, ...grants]) {
    for (const cond of rule.conditions) if (!Object.hasOwn(resource.attributes, cond.field)) return out.reject('error', 'INVALID_INPUT');
  }

  // 8. Mandatory denies, queried separately from grants and never overridden by them.
  const denied = match(internal, denies, req);
  if (!denied.ok) return out.reject('error', denied.reasonCode);
  if (denied.ids.length > 0) return out.reject('deny', 'MANDATORY_DENY', denied.ids);

  // 9. Grants.
  const granted = match(internal, grants, req);
  if (!granted.ok) return out.reject('error', granted.reasonCode);
  if (granted.ids.length === 0) return out.reject('deny', 'NO_GRANT');

  // 10. Union of the matched grants' fields, within the action's fields and without hard-prohibited
  //     ones, in catalog order (independent of rule and provider order).
  const union = new Set<string>();
  for (const id of granted.ids) for (const f of (internal.ruleById.get(id) as Grant).fields) union.add(f);
  const fields: string[] = [];
  for (const f of act.fields) if (union.has(f) && !type.hardProhibitedFields.has(f)) fields.push(f);
  return out.allow(granted.ids, Object.freeze(fields));
}

// --- decisions and evidence ---

type Outcome = DecisionEvidence['outcome'];

/** ADR-022: an error before both the request and the compiled policy are validated. */
function minimalError(reasonCode: ErrorEvidence['reasonCode'], compiled: CompiledPolicy | undefined): AuthorizationDecision {
  const evidence: ErrorEvidence =
    compiled === undefined
      ? { outcome: 'error', reasonCode }
      : { outcome: 'error', reasonCode, policyRef: compiled.policyRef, catalogRef: compiled.catalogRef, providerVersion: compiled.providerVersion };
  return Object.freeze({ outcome: 'error', reasonCode, evidence: Object.freeze(evidence) });
}

interface Decisions {
  reject(outcome: 'deny' | 'error', reasonCode: ReasonCode, matched?: readonly string[]): AuthorizationDecision;
  allow(matched: readonly string[], fields: readonly string[]): AuthorizationDecision;
}

/** Builds frozen decisions with the complete evidence of a validated request (contracts/11 §1). */
function decisions(compiled: CompiledPolicy, req: AuthorizationRequest, internal: CompiledInternal): Decisions {
  const { principal, resource } = req;
  const registered = internal.catalog.roles;
  // Distinct unregistered roles of the principal; their names are never recorded.
  const ignoredRoleCount = new Set(principal.roles.filter((r) => !registered.has(r))).size;
  const evidence = (outcome: Outcome, reasonCode: ReasonCode | undefined, matched: readonly string[]): DecisionEvidence => {
    const e: DecisionEvidence = {
      policyRef: compiled.policyRef,
      catalogRef: compiled.catalogRef,
      providerVersion: compiled.providerVersion,
      tenantId: principal.tenantId,
      principalId: principal.id,
      principalKind: principal.kind,
      resourceType: resource.type,
      resourceId: resource.id,
      action: req.action,
      accessEpoch: principal.accessEpoch,
      resourceVersion: resource.version,
      outcome,
      matchedRuleIds: Object.freeze([...matched]),
      ignoredRoleCount,
    };
    if (reasonCode !== undefined) e.reasonCode = reasonCode;
    return Object.freeze(e);
  };
  return {
    reject: (outcome, reasonCode, matched = []) => Object.freeze({ outcome, reasonCode, evidence: evidence(outcome, reasonCode, matched) }),
    allow: (matched, fields) => Object.freeze({ outcome: 'allow', fields, evidence: evidence('allow', undefined, matched) }),
  };
}

// --- rank 2 ---

function providerUnchanged(internal: CompiledInternal, version: string): boolean {
  try {
    return internal.provider.version === version;
  } catch {
    return false;
  }
}

// --- ranks 8-9: the provider ---

type Match = { ok: true; ids: readonly string[] } | { ok: false; reasonCode: 'PROVIDER_ERROR' | 'UNSUPPORTED' };

const PROVIDER_ERROR: Match = Object.freeze({ ok: false, reasonCode: 'PROVIDER_ERROR' });
const UNSUPPORTED: Match = Object.freeze({ ok: false, reasonCode: 'UNSUPPORTED' });
const NONE: Match = Object.freeze({ ok: true, ids: Object.freeze([]) });

/**
 * Asks the provider which candidates match. The provider sees a frozen list of candidate IDs and
 * the frozen request snapshot. Its answer is read once and validated: only candidate IDs, no
 * duplicates. The matched IDs are returned in policy order, whatever order the provider used.
 */
function match(internal: CompiledInternal, candidates: readonly Rule[], req: AuthorizationRequest): Match {
  if (candidates.length === 0) return NONE;
  const ids: readonly string[] = Object.freeze(candidates.map((r) => r.id));
  try {
    const raw: unknown = Reflect.apply(internal.matchRules, internal.provider, [internal.handle, ids, req]);
    if (typeof raw !== 'object' || raw === null) return PROVIDER_ERROR;
    const result = raw as Readonly<Record<string, unknown>>;
    const status = result['status'];
    if (status === 'error') return result['code'] === 'unsupported' ? UNSUPPORTED : PROVIDER_ERROR;
    if (status !== 'ok') return PROVIDER_ERROR;
    const list = result['matchedRuleIds'];
    if (!Array.isArray(list)) return PROVIDER_ERROR;
    const n: number = list.length;
    if (n > ids.length) return PROVIDER_ERROR;
    const candidateIds = new Set(ids);
    const matched = new Set<string>();
    for (let i = 0; i < n; i++) {
      const id: unknown = list[i];
      if (typeof id !== 'string' || !candidateIds.has(id) || matched.has(id)) return PROVIDER_ERROR;
      matched.add(id);
    }
    return { ok: true, ids: Object.freeze(ids.filter((id) => matched.has(id))) };
  } catch {
    return PROVIDER_ERROR;
  }
}

// --- rank 1: reading the request ---

const REQUEST_KEYS = Object.freeze(['principal', 'resource', 'action', 'expectedAccessEpoch']);
const PRINCIPAL_KEYS = Object.freeze(['id', 'kind', 'tenantId', 'active', 'membershipActive', 'roles', 'accessEpoch']);
const RESOURCE_KEYS = Object.freeze(['type', 'id', 'tenantId', 'version', 'attributes']);

/**
 * Copies the request into a frozen, data-only snapshot, or returns the rank-1 error. The checks run
 * in four passes, so the reason code does not depend on the order of keys or elements:
 *   a. members: exact keys, plain objects, IDs, kind, booleans, an array and an object  INVALID_INPUT
 *   b. counts: roles and attribute keys                                                LIMIT_EXCEEDED
 *   c. elements: roles are bounded strings, attribute values are scalars               INVALID_INPUT
 *   d. sizes: string attribute values                                                  LIMIT_EXCEEDED
 * Any exception while reading (getters, proxies) is INVALID_INPUT.
 */
function readRequest(request: unknown): AuthorizationRequest | InputError {
  try {
    // a. members
    const q = readExact(request, REQUEST_KEYS);
    const p = q && readExact(q['principal'], PRINCIPAL_KEYS);
    const r = q && readExact(q['resource'], RESOURCE_KEYS);
    if (q === undefined || p === undefined || r === undefined) return 'INVALID_INPUT';
    const { id, kind, tenantId, active, membershipActive, roles, accessEpoch } = p;
    const { type, id: resourceId, tenantId: resourceTenantId, version, attributes } = r;
    const { action, expectedAccessEpoch } = q;
    if (
      !isOpaqueToken(id) || !isKind(kind) || !isOpaqueToken(tenantId) || typeof active !== 'boolean' ||
      typeof membershipActive !== 'boolean' || !Array.isArray(roles) || !isOpaqueToken(accessEpoch) ||
      !isIdentifier(type) || !isOpaqueToken(resourceId) || !isOpaqueToken(resourceTenantId) || !isOpaqueToken(version) ||
      !isPlainObject(attributes) || !isIdentifier(action) || !isOpaqueToken(expectedAccessEpoch)
    ) {
      return 'INVALID_INPUT';
    }

    // b. counts
    const roleCount: number = roles.length;
    const keys = Reflect.ownKeys(attributes);
    if (roleCount > MAX_PRINCIPAL_ROLES || keys.length > MAX_RESOURCE_ATTRIBUTES) return 'LIMIT_EXCEEDED';

    // c. elements
    const roleCopy: string[] = [];
    for (let i = 0; i < roleCount; i++) {
      const role: unknown = roles[i];
      if (typeof role !== 'string' || role.length === 0 || role.length > MAX_OPAQUE_LENGTH) return 'INVALID_INPUT';
      roleCopy.push(role);
    }
    const attrCopy = Object.create(null) as Record<string, Scalar>;
    for (const key of keys) {
      if (typeof key !== 'string') return 'INVALID_INPUT';
      const value: unknown = attributes[key];
      if (!isScalar(value)) return 'INVALID_INPUT';
      Object.defineProperty(attrCopy, key, { value, enumerable: true });
    }

    // d. sizes
    for (const key of Object.keys(attrCopy)) {
      const value = attrCopy[key];
      if (typeof value === 'string' && utf8ByteLength(value) > MAX_SCALAR_BYTES) return 'LIMIT_EXCEEDED';
    }

    return Object.freeze({
      principal: Object.freeze({ id, kind, tenantId, active, membershipActive, roles: Object.freeze(roleCopy), accessEpoch }),
      resource: Object.freeze({ type, id: resourceId, tenantId: resourceTenantId, version, attributes: Object.freeze(attrCopy) }),
      action,
      expectedAccessEpoch,
    });
  } catch {
    return 'INVALID_INPUT';
  }
}

/** A plain object with exactly these own keys, copied (each member read once); else undefined. */
function readExact(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) return undefined;
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length || !keys.every((k) => Object.hasOwn(value, k))) return undefined;
  const copy: Record<string, unknown> = {};
  for (const k of keys) copy[k] = value[k];
  return copy;
}

function isPlainObject(v: unknown): v is Readonly<Record<string, unknown>> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function isKind(v: unknown): v is PrincipalKind {
  return (PRINCIPAL_KINDS as readonly unknown[]).includes(v);
}

/** contracts/11 §1: string, boolean or a finite safe integer. */
function isScalar(v: unknown): v is Scalar {
  return typeof v === 'string' || typeof v === 'boolean' || Number.isSafeInteger(v);
}

function scalarType(v: Scalar): 'string' | 'boolean' | 'integer' {
  return typeof v === 'string' ? 'string' : typeof v === 'boolean' ? 'boolean' : 'integer';
}
