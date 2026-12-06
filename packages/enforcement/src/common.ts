// Shared pieces of the enforcement composition (E1-01, E1-02; 04 §4; ADR-028, ADR-029).
import type { AuthorizationDecision, CompiledPolicy, PolicyRef, PrincipalSnapshot, ResourceSnapshot } from '@accesskit/core';
import { authorize } from '@accesskit/core';
import type { CompiledProtection, DraftResult } from '@accesskit/protector-json';
import { draftRead } from '@accesskit/protector-json';
import type { AbortSignalLike } from './lifecycle.js';
import { checkHalt, guard, Halt } from './lifecycle.js';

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
export const ENFORCEMENT_REASON_CODES: readonly ['NOT_FOUND', 'RESOURCE_MISMATCH', 'FINAL_CHECK_FAILED', 'HOST_ERROR', 'ABORTED', 'DEADLINE_EXCEEDED'] = Object.freeze([
  'NOT_FOUND', 'RESOURCE_MISMATCH', 'FINAL_CHECK_FAILED', 'HOST_ERROR', 'ABORTED', 'DEADLINE_EXCEEDED',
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

/** A decision, and draftRead's result if it was an allow. */
export type Drafted =
  | { readonly decision: Refusal; readonly drafted: undefined }
  | { readonly decision: Allow; readonly drafted: DraftResult };

/**
 * Decides the protection's action on `loaded` and, in the same synchronous step, drafts it with
 * draftRead (projection of the same row and the profile, copied into the draft). With output DLP,
 * the draft is sealed after the scans (ADR-050); the bytes still come only from this copy.
 */
export function decideAndDraft(compiled: CompiledPolicy, protection: CompiledProtection, subject: Subject, loaded: LoadedResource): Drafted {
  const decision = authorizeAs(compiled, subject, loaded.resource, protection.action);
  if (decision.outcome !== 'allow') return { decision, drafted: undefined };
  const { resource, values } = loaded;
  return { decision, drafted: draftRead(protection, decision, { type: resource.type, id: resource.id, tenantId: resource.tenantId, version: resource.version, values }) };
}

/** What every host callback receives: the run's signal, to cancel its own work (it may ignore it). */
export interface CallContext {
  readonly signal: AbortSignalLike | undefined;
}

/**
 * What the final check receives (03 §2, E02): the values the decision behind the sealed bytes was
 * made on. The host compares them with the current ones (and the session) just before delivery.
 */
export interface FinalCheckContext extends CallContext {
  readonly policyRef: Readonly<PolicyRef>;
  readonly accessEpoch: string;
  readonly resourceVersion: string;
}

/**
 * The final check's answer: `true` delivers; `'stale'` (the epoch or the version changed) discards
 * the bytes, and the read is done once more on a new snapshot if no retry was used yet; anything
 * else withholds.
 */
export type FinalCheckVerdict = boolean | 'stale';

/** The final check's context for an allow decision. */
export function finalCheckContextOf(decision: Allow, signal: AbortSignalLike | undefined): FinalCheckContext {
  const { policyRef, accessEpoch, resourceVersion } = decision.evidence;
  return Object.freeze({ policyRef: Object.freeze({ ...policyRef }), accessEpoch, resourceVersion, signal });
}

/**
 * The host's final check (04 §4 H), raced against the signal. Throws only a Halt (aborted before,
 * during or right after it); a throwing check is HOST_ERROR. Without a check: 'none' unless aborted.
 */
export async function runFinalCheck(
  signal: AbortSignalLike | undefined,
  finalCheck: ((context: FinalCheckContext) => Awaitable<FinalCheckVerdict>) | undefined,
  context: FinalCheckContext,
): Promise<'ok' | 'none' | 'stale' | 'FINAL_CHECK_FAILED' | 'HOST_ERROR'> {
  if (finalCheck === undefined) {
    checkHalt(signal);
    return 'none';
  }
  let verdict: unknown;
  try {
    verdict = await guard(signal, () => finalCheck(context));
  } catch (e) {
    if (e instanceof Halt) throw e;
    return 'HOST_ERROR';
  }
  return verdict === true ? 'ok' : verdict === 'stale' ? 'stale' : 'FINAL_CHECK_FAILED';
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
