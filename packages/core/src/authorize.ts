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
  ReasonCode,
  Rule,
  Scalar,
} from './contract.js';
import type { CompiledInternal } from './compiled-registry.js';
import { internalOf } from './compiled-registry.js';
import { selectCandidates } from './candidates.js';
import { isPlainObject, principalMembers, readExact, snapshotOf } from './principal.js';
import {
  isIdentifier,
  isOpaqueToken,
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

  const { principal, resource, action, expectedAccessEpoch } = req;
  const selected = selectCandidates(compiled, internal, principal, resource, action, expectedAccessEpoch);
  if (selected.status !== 'ok') return out.reject(selected.status, selected.reasonCode);
  const { denies, grants } = selected;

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
  const fields = selected.fields.filter(f => union.has(f));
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
    const p = q && principalMembers(q['principal']);
    const r = q && readExact(q['resource'], RESOURCE_KEYS);
    if (q === undefined || p === undefined || r === undefined) return 'INVALID_INPUT';
    const { type, id: resourceId, tenantId: resourceTenantId, version, attributes } = r;
    const { action, expectedAccessEpoch } = q;
    if (
      !isIdentifier(type) || !isOpaqueToken(resourceId) || !isOpaqueToken(resourceTenantId) || !isOpaqueToken(version) ||
      !isPlainObject(attributes) || !isIdentifier(action) || !isOpaqueToken(expectedAccessEpoch)
    ) {
      return 'INVALID_INPUT';
    }

    // b. counts
    const keys = Reflect.ownKeys(attributes);
    if (keys.length > MAX_RESOURCE_ATTRIBUTES) return 'LIMIT_EXCEEDED';

    // c. elements
    const principal = snapshotOf(p);
    if (typeof principal === 'string') return principal;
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
      principal,
      resource: Object.freeze({ type, id: resourceId, tenantId: resourceTenantId, version, attributes: Object.freeze(attrCopy) }),
      action,
      expectedAccessEpoch,
    });
  } catch {
    return 'INVALID_INPUT';
  }
}

/** contracts/11 §1: string, boolean or a finite safe integer. */
function isScalar(v: unknown): v is Scalar {
  return typeof v === 'string' || typeof v === 'boolean' || Number.isSafeInteger(v);
}
