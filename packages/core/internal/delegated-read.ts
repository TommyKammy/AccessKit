// ADR-036 / DEL-04. Private, non-shipping evaluator for the Case -> draftWorker profile.
// The host supplies verified snapshots, never JWTs, queue messages or precomputed allow decisions.
import { authorize, describeAction } from '@accesskit-js/core';
import type { CatalogRef, CompiledPolicy, PolicyRef, PrincipalSnapshot, ResourceSnapshot } from '@accesskit-js/core';

interface Versions {
  tenantPolicy: string;
  requester: string;
  delegate: string;
  policy: string;
  catalog: string;
  protection: string;
}

interface Route {
  mode: 'delegated';
  semanticsVersion: 'delegated/1';
  tenant: string;
  delegationId: string;
  revision: string;
  generation: string;
  job: string;
  purpose: 'prepareDraft';
}

interface Step {
  step: string;
  action: 'read';
  operationId: string;
  audience: 'draftWorker';
}

interface Issued extends Route {
  requester: { kind: 'human'; id: string };
  delegate: { kind: 'service'; id: string };
  notBefore: number;
  expiresAt: number;
  resource: Pick<ResourceSnapshot, 'type' | 'id' | 'version'>;
  versions: Versions;
  steps: readonly [Step & { readFields: readonly string[]; writeFields: readonly []; maxUses: 1 }];
}

export interface DelegatedReadInput {
  issued: Issued;
  // Fixed when accepting the operation, including the identities of the versioned sources.
  binding: {
    policyRef: PolicyRef;
    catalogRef: CatalogRef;
    requested: readonly string[];
    requesterEpoch: string;
    delegateEpoch: string;
  };
  // Actual authenticated route and the current owner of the single-use reservation.
  execution: Route & Step & { attempt: string };
  current: {
    delegationId: string;
    revision: string;
    operationId: string;
    active: boolean;
    generation: string;
    versions: Versions;
    now: number;
    reservation: 'reserved' | 'consumed' | 'unknown';
    owner: string;
    requester: PrincipalSnapshot;
    delegate: PrincipalSnapshot;
    resource: ResourceSnapshot;
    businessAllowed: boolean;
    delegable: readonly string[];
    hostFields: readonly string[];
    audienceFields: readonly string[];
    protection: { title: 'dlp'; contact: 'mask_email' };
  };
}

const version = 'delegated/1';
const empty = Object.freeze([] as const);
function reject(outcome: 'deny' | 'error', reasonCode: 'INVALID_INPUT' | 'INVALID_POLICY' | 'MISMATCH' |
  'UNAVAILABLE' | 'EVALUATION_FAILED' | 'NOT_ALLOWED' | 'REQUIRED_FIELD' | 'UNSUPPORTED_PROTECTION') {
  return Object.freeze({ semanticsVersion: version, outcome, reasonCode, fields: empty });
}

function token(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && /^[!-~]+$/.test(value);
}

// Copy bounded plain data before either provider call. Never invoke accessors, drop unknown
// keys, or let one subject's evaluation observe a later revision of the other subject's row.
function snapshot<T>(input: T): T {
  let remaining = 1024;
  function copy(value: unknown, depth: number): unknown {
    if (--remaining < 0 || depth > 6) throw new TypeError();
    if (typeof value === 'boolean' || Number.isSafeInteger(value) ||
        (typeof value === 'string' && value.length <= 2048)) return value;
    if (typeof value !== 'object' || value === null) throw new TypeError();
    const proto = Object.getPrototypeOf(value);
    const keys = Reflect.ownKeys(value);
    const member = (key: string) => {
      const d = Object.getOwnPropertyDescriptor(value, key);
      if (!d?.enumerable || !Object.hasOwn(d, 'value')) throw new TypeError();
      return copy(d.value, depth + 1);
    };
    if (Array.isArray(value)) {
      const n = Object.getOwnPropertyDescriptor(value, 'length')?.value;
      if (proto !== Array.prototype || !Number.isSafeInteger(n) || n < 0 || n > 256 ||
          keys.length !== n + 1) throw new TypeError();
      return Object.freeze(Array.from({ length: n }, (_, i) => member(String(i))));
    }
    if ((proto !== null && proto !== Object.prototype) || keys.length > 64) throw new TypeError();
    const out: Record<string, unknown> = Object.create(null);
    for (const k of keys) {
      if (typeof k !== 'string') throw new TypeError();
      out[k] = member(k);
    }
    return Object.freeze(out);
  }
  return copy(input, 0) as T;
}

function exact<T extends object>(value: T, keys: readonly (keyof T)[]): boolean {
  return typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === keys.length &&
    keys.every(k => Object.hasOwn(value, k));
}

const versions = ['tenantPolicy', 'requester', 'delegate', 'policy', 'catalog', 'protection'] as const;
const route = ['mode', 'semanticsVersion', 'tenant', 'delegationId', 'revision', 'generation', 'job', 'purpose'] as const;
const step = ['step', 'action', 'operationId', 'audience'] as const;

function validShape(input: DelegatedReadInput): boolean {
  const { issued: d, binding: b, execution: e, current: c } = input;
  return exact(input, ['issued', 'binding', 'execution', 'current']) &&
    exact(d, [...route, 'requester', 'delegate', 'notBefore', 'expiresAt', 'resource', 'versions', 'steps']) &&
    exact(d.requester, ['kind', 'id']) && exact(d.delegate, ['kind', 'id']) &&
    exact(d.resource, ['type', 'id', 'version']) && exact(d.versions, versions) &&
    Array.isArray(d.steps) && d.steps.length === 1 &&
    exact(d.steps[0], [...step, 'readFields', 'writeFields', 'maxUses']) &&
    Array.isArray(d.steps[0].writeFields) && d.steps[0].writeFields.length === 0 && d.steps[0].maxUses === 1 &&
    exact(b, ['policyRef', 'catalogRef', 'requested', 'requesterEpoch', 'delegateEpoch']) &&
    exact(b.policyRef, ['id', 'revision', 'digest', 'semanticsVersion']) &&
    exact(b.catalogRef, ['id', 'revision', 'digest']) &&
    exact(e, [...route, ...step, 'attempt']) &&
    exact(c, ['delegationId', 'revision', 'operationId', 'active', 'generation', 'versions', 'now',
      'reservation', 'owner', 'requester', 'delegate',
      'resource', 'businessAllowed', 'delegable', 'hostFields', 'audienceFields', 'protection']) &&
    // Establish the shape of current authority before interpreting a mismatch
    // as a verified loss of permission for a different attempt.
    exact(c.resource, ['type', 'id', 'tenantId', 'version', 'attributes']) &&
    token(c.resource.type) && token(c.resource.id) && token(c.resource.tenantId) && token(c.resource.version) &&
    typeof c.resource.attributes === 'object' && !Array.isArray(c.resource.attributes) &&
    typeof c.active === 'boolean' && typeof c.businessAllowed === 'boolean' &&
    token(c.generation) && token(c.delegationId) && token(c.operationId) && token(c.revision) &&
    exact(c.versions, versions) && versions.every(k => token(c.versions[k])) &&
    exact(c.protection, ['title', 'contact']) &&
    Number.isSafeInteger(d.notBefore) && Number.isSafeInteger(d.expiresAt) && d.notBefore < d.expiresAt &&
    Number.isSafeInteger(c.now) && token(e.attempt) && token(c.owner) && token(b.requesterEpoch) &&
    token(b.delegateEpoch) && route.every(k => token(d[k])) && step.every(k => token(d.steps[0][k])) &&
    versions.every(k => token(d.versions[k]));
}

function sameRef(expected: CatalogRef, actual: CatalogRef): boolean {
  return expected.id === actual.id && expected.revision === actual.revision && expected.digest === actual.digest;
}

function evaluate(policy: CompiledPolicy, input: DelegatedReadInput, phase: 'reserved' | 'consumed') {
  if (!validShape(input)) return reject('error', 'INVALID_INPUT');
  const { issued: d, binding: b, execution: e, current: c } = input;
  const [s] = d.steps;
  const { requester: h, delegate: worker, resource } = c;
  if (d.mode !== 'delegated' || d.semanticsVersion !== version || d.purpose !== 'prepareDraft' ||
      s.action !== 'read' || s.audience !== 'draftWorker' || d.resource.type !== 'Case' ||
      !route.every(k => d[k] === e[k]) || !step.every(k => s[k] === e[k]) ||
      c.delegationId !== d.delegationId || c.revision !== d.revision || c.operationId !== s.operationId ||
      d.requester.kind !== 'human' || h.kind !== 'human' || d.requester.id !== h.id ||
      d.delegate.kind !== 'service' || worker.kind !== 'service' || d.delegate.id !== worker.id || h.id === worker.id ||
      d.tenant !== h.tenantId || d.tenant !== worker.tenantId || d.tenant !== resource.tenantId ||
      d.resource.type !== resource.type || d.resource.id !== resource.id || d.resource.version !== resource.version) {
    return reject('deny', 'MISMATCH');
  }
  if (c.active !== true || c.businessAllowed !== true || c.reservation !== phase || c.owner !== e.attempt ||
      c.now < d.notBefore || c.now >= d.expiresAt || d.generation !== c.generation ||
      !versions.every(k => d.versions[k] === c.versions[k])) return reject('deny', 'UNAVAILABLE');

  const action = describeAction(policy, resource.type, s.action);
  if (action?.direction !== 'read' || policy.tenantId !== d.tenant || b.policyRef.semanticsVersion !== 'strict/1' ||
      !sameRef(b.policyRef, policy.policyRef) || !sameRef(b.catalogRef, policy.catalogRef)) {
    return reject('error', 'INVALID_POLICY');
  }
  const ceilings = [s.readFields, c.delegable, c.hostFields, c.audienceFields, b.requested];
  if (!ceilings.every(list => Array.isArray(list) && new Set(list).size === list.length &&
      list.every(field => action.actionFields.includes(field)))) return reject('error', 'INVALID_INPUT');

  // strict/1 resolves grants and mandatory denies separately within each principal.
  const human = authorize(policy, { principal: h, resource, action: s.action, expectedAccessEpoch: b.requesterEpoch });
  const service = authorize(policy, { principal: worker, resource, action: s.action, expectedAccessEpoch: b.delegateEpoch });
  if (human.outcome === 'error' || service.outcome === 'error') return reject('error', 'EVALUATION_FAILED');
  if (human.outcome !== 'allow' || service.outcome !== 'allow') return reject('deny', 'NOT_ALLOWED');

  const limits = [...ceilings, human.fields, service.fields];
  const fields = (['title', 'contact'] as const).filter(field => limits.every(list => list.includes(field)));
  if (!fields.includes('title')) return reject('deny', 'REQUIRED_FIELD');
  const contact = fields.includes('contact');
  if (c.protection.title !== 'dlp' || c.protection.contact !== 'mask_email' ||
      fields.some(name => !action.typeFields.some(f => f.name === name && f.type === 'string')) ||
      (contact && action.writableFields.includes('contact'))) return reject('error', 'UNSUPPORTED_PROTECTION');

  // Obligations, never a strict/1 AuthorizationDecision or a reusable disclosure credential.
  const protection = Object.freeze(contact ? { ...c.protection } : { title: c.protection.title });
  const decision = Object.freeze({ semanticsVersion: version, outcome: 'allow' as const, fields: Object.freeze(fields), protection });
  return { decision, service };
}

export function decideDelegatedRead(policy: CompiledPolicy, input: DelegatedReadInput) {
  try {
    const result = evaluate(policy, snapshot(input), 'reserved');
    return 'decision' in result ? result.decision : result;
  } catch {
    return reject('error', 'INVALID_INPUT');
  }
}

// DEL-05: private handoff to the synthetic host only. The service decision is used
// unchanged by protectRead, with a profile removing everything outside the intersection.
// Neither it nor the admission snapshot belongs in the generic SDK evidence.
export function assessDelegatedRead(policy: CompiledPolicy, input: DelegatedReadInput) {
  try {
    const fixed = snapshot(input);
    const result = evaluate(policy, fixed, 'reserved');
    if (!('decision' in result)) return result;
    const { issued, binding, execution } = fixed;
    const request = Object.freeze({ issued, binding, execution });
    const { decision } = result;
    // Never issue another allow credential or reopen a consumed reservation.
    // The operator needs to distinguish a failed evaluation from an actual denial.
    function assessConsumed(current: DelegatedReadInput['current']): 'allow' | 'deny' | 'error' {
      try {
        const checked = evaluate(policy, { ...request, current: snapshot(current) }, 'consumed');
        if (!('decision' in checked)) return checked.outcome;
        const fields = checked.decision.fields;
        return fields.length === decision.fields.length &&
          fields.every((field, i) => field === decision.fields[i]) ? 'allow' : 'deny';
      } catch {
        return 'error';
      }
    }
    return Object.freeze({
      outcome: 'allow' as const, ...result, request, assessConsumed,
      confirmConsumed: (current: DelegatedReadInput['current']) => assessConsumed(current) === 'allow',
    });
  } catch {
    return reject('error', 'INVALID_INPUT');
  }
}

// Keep the allow-only handoff for callers that do not manage prior reservations.
// A failed assessment must never be mistaken for a usable read.
export function prepareDelegatedRead(policy: CompiledPolicy, input: DelegatedReadInput) {
  const result = assessDelegatedRead(policy, input);
  return result.outcome === 'allow' ? result : undefined;
}
