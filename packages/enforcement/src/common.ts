// Shared pieces of the enforcement composition (E1-01; 04 §4; ADR-028).
import type { AuthorizationDecision, CompiledPolicy, PrincipalSnapshot, ResourceSnapshot } from '@accesskit/core';
import { authorize } from '@accesskit/core';
import type { CompiledProtection, ProtectionResult } from '@accesskit/protector-json';
import { protectRead } from '@accesskit/protector-json';

/** A value, or a promise of it: host callbacks may be synchronous or asynchronous. */
export type Awaitable<T> = T | PromiseLike<T>;

/** One resource as the host read it: the snapshot to authorize and the field values of the same row. */
export interface LoadedResource {
  resource: ResourceSnapshot;
  /** Catalog field name -> value, from the same row as `resource` (never read again). */
  values: Readonly<Record<string, unknown>>;
}

/** The principal and the epoch the host confirms as current for it. */
export interface Subject {
  principal: PrincipalSnapshot;
  expectedAccessEpoch: string;
}

/** Reasons of the composition itself; the others come from core and protector-json. */
export const ENFORCEMENT_REASON_CODES: readonly ['NOT_FOUND', 'RESOURCE_MISMATCH', 'FINAL_CHECK_FAILED', 'HOST_ERROR'] = Object.freeze([
  'NOT_FOUND', 'RESOURCE_MISMATCH', 'FINAL_CHECK_FAILED', 'HOST_ERROR',
] as const);
export type EnforcementReasonCode = (typeof ENFORCEMENT_REASON_CODES)[number];

/** The reason code of a decision that is not an allow. */
export type DecisionReasonCode = Extract<AuthorizationDecision, { outcome: 'deny' | 'error' }>['reasonCode'];


export const authorizeAs = (compiled: CompiledPolicy, s: Subject, resource: ResourceSnapshot, action: string): AuthorizationDecision =>
  authorize(compiled, { principal: s.principal, resource, action, expectedAccessEpoch: s.expectedAccessEpoch });

export const isStale = (d: AuthorizationDecision): boolean => d.outcome === 'deny' && d.reasonCode === 'STALE_CONTEXT';

/**
 * Runs `attempt` (synchronous: the decision and the step that uses it, with no await between) for
 * `subject`, and at most once more for the principal the host refreshes if the decision was
 * STALE_CONTEXT (03 §2: one retry with a new snapshot, then refuse). Throws only if `refresh` does.
 */
export async function withStaleRetry<R extends { readonly decision: AuthorizationDecision }>(
  subject: Subject,
  refresh: (() => Awaitable<Subject | undefined>) | undefined,
  attempt: (s: Subject) => R,
): Promise<{ result: R; subject: Subject; staleRetry: boolean }> {
  const first = attempt(subject);
  if (!isStale(first.decision) || refresh === undefined) return { result: first, subject, staleRetry: false };
  const fresh = await refresh();
  if (fresh === undefined) return { result: first, subject, staleRetry: true };
  const s: Subject = { principal: fresh.principal, expectedAccessEpoch: fresh.expectedAccessEpoch };
  return { result: attempt(s), subject: s, staleRetry: true };
}

export type Refusal = Extract<AuthorizationDecision, { outcome: 'deny' | 'error' }>;
export type Allow = Extract<AuthorizationDecision, { outcome: 'allow' }>;

/** A decision, and protectRead's result if it was an allow. */
export type Sealed =
  | { readonly decision: Refusal; readonly protected: undefined }
  | { readonly decision: Allow; readonly protected: ProtectionResult };

/**
 * Decides the protection's action on `loaded` and, in the same synchronous step, seals it with
 * protectRead (projection of the same row, the profile, the bytes).
 */
export function decideAndSeal(compiled: CompiledPolicy, protection: CompiledProtection, subject: Subject, loaded: LoadedResource): Sealed {
  const decision = authorizeAs(compiled, subject, loaded.resource, protection.action);
  if (decision.outcome !== 'allow') return { decision, protected: undefined };
  const { resource, values } = loaded;
  return { decision, protected: protectRead(protection, decision, { type: resource.type, id: resource.id, tenantId: resource.tenantId, version: resource.version, values }) };
}

/** The host's final check (04 §4 H): `true` delivers; anything else, or a throw, withholds. */
export async function passesFinalCheck(finalCheck: (() => Awaitable<boolean>) | undefined): Promise<'ok' | 'FINAL_CHECK_FAILED' | 'HOST_ERROR'> {
  if (finalCheck === undefined) return 'ok';
  try {
    return (await finalCheck()) === true ? 'ok' : 'FINAL_CHECK_FAILED';
  } catch {
    return 'HOST_ERROR';
  }
}

/**
 * `loaded` as a new LoadedResource, its two properties read once, if its resource is an object of
 * `type` and `id` and its values an object; else undefined (host data: a wrong row, a wrong shape).
 */
export function takeLoaded(loaded: unknown, type: string, id: string): LoadedResource | undefined {
  if (typeof loaded !== 'object' || loaded === null) return undefined;
  const { resource, values } = loaded as { resource?: unknown; values?: unknown };
  if (!isResourceFor(resource, type, id) || typeof values !== 'object' || values === null) return undefined;
  return { resource, values: values as Readonly<Record<string, unknown>> };
}

/** True if `resource` is an object whose type and id are `type` and `id`. */
export function isResourceFor(resource: unknown, type: string, id: string): resource is ResourceSnapshot {
  return typeof resource === 'object' && resource !== null && (resource as ResourceSnapshot).type === type && (resource as ResourceSnapshot).id === id;
}
