// enforceWrite (E1-01; 04 §4; 03 §4 更新; acceptance E01; ADR-027, ADR-028; INV-08, INV-10; S08, S10).
// One guarded write of one resource, in the order of 04 §4:
//
//   1 load          the host reads the resource's snapshot before the change (once)
//   2 authorize     the write action on that snapshot; on STALE_CONTEXT at most one retry
//   3 validate      validateWrite: the input against that decision, in the same synchronous step
//                   (unknown / not allowed / ill-typed: the whole input is refused)
//   4 commit        the host's guarded command gets only the validated changes and the target
//                   (resource version and action). It re-checks epoch, version and permission in
//                   its transaction and commits the change, its operation result and audit outbox
//                   together (03 §4), or rejects it
//   5 response      optional: the committed resource, authorized again for the read profile's
//                   action and sealed by protectRead (04 §4 "結果本文は再認可する"), then the
//                   final check. A refused response does not undo the commit (04 §4).
//
// The commit is never called unless steps 1-3 passed, and nothing of the input but the validated
// changes reaches it. Never throws: a callback that throws before the commit refuses the write; a
// commit that throws is `commit_unknown` (the host must look up its operation result).
import type { CompiledPolicy, PrincipalSnapshot } from '@accesskit/core';
import type { CompiledProtection, FlatDto, ProtectedResponse, ProtectionErrorCode, WriteErrorCode, WriteTarget, WriteValidationResult } from '@accesskit/protector-json';
import { validateWrite } from '@accesskit/protector-json';
import type { Allow, Awaitable, DecisionReasonCode, EnforcementReasonCode, Refusal, Subject } from './common.js';
import { authorizeAs, decideAndSeal, isResourceFor, passesFinalCheck, takeLoaded, withStaleRetry } from './common.js';

/** What the guarded command receives: the authorized resource version and action, and the changes. */
export interface WriteCommand {
  readonly target: Readonly<WriteTarget>;
  readonly changes: FlatDto;
}

/** The host's commit: committed (with the resource after it, for a response), or rejected (nothing changed). */
export type CommitOutcome = { status: 'committed'; after?: unknown } | { status: 'rejected' };

export interface WritePlan {
  compiled: CompiledPolicy;
  /** The resource type and write action of the route. */
  resourceType: string;
  action: string;
  /** The id the request names; the loaded snapshot must be this resource. */
  resourceId: string;
  principal: PrincipalSnapshot;
  expectedAccessEpoch: string;
  /** The client's changes: parsed JSON (byte-limited at the boundary) or a plain object. */
  input: unknown;
  /** Reads the resource's snapshot before the change: a ResourceSnapshot, or undefined if none. */
  load(): Awaitable<unknown>;
  refreshPrincipal?(): Awaitable<Subject | undefined>;
  /** The guarded command (called at most once, only with validated changes). */
  commit(command: WriteCommand): Awaitable<CommitOutcome>;
  /** Optional response: the committed resource (`after`: a LoadedResource) sealed with this read profile. */
  respond?: {
    protection: CompiledProtection;
    finalCheck?(): Awaitable<boolean>;
  };
}

export type WriteStage = 'load' | 'authorize' | 'validate';
export type ResponseStage = 'load' | 'authorize' | 'protect' | 'final_check';
export type WriteReasonCode = DecisionReasonCode | WriteErrorCode | EnforcementReasonCode;
export type ResponseReasonCode = DecisionReasonCode | ProtectionErrorCode | EnforcementReasonCode;

export type WriteEnforcement =
  /** Nothing was committed; the commit was not called. */
  | { readonly status: 'refused'; readonly stage: WriteStage; readonly reasonCode: WriteReasonCode; readonly staleRetry: boolean }
  /** The host's command rejected the change (conflict, business rule): nothing was committed. */
  | { readonly status: 'rejected'; readonly staleRetry: boolean }
  /** The command threw: whether it committed is unknown. */
  | { readonly status: 'commit_unknown'; readonly staleRetry: boolean }
  /** Committed. `response` is the only deliverable; when it is withheld, `responseRefused` says why. */
  | {
    readonly status: 'committed';
    readonly staleRetry: boolean;
    readonly response?: ProtectedResponse;
    readonly responseRefused?: { readonly stage: ResponseStage; readonly reasonCode: ResponseReasonCode };
  };

/** A write decision, and validateWrite's result for the target if it was an allow. */
type Validated =
  | { readonly decision: Refusal; readonly target: undefined; readonly validated: undefined }
  | { readonly decision: Allow; readonly target: WriteTarget; readonly validated: WriteValidationResult };

/** Runs one guarded write. The commit gets only validated changes; the response, if any, is sealed. */
export async function enforceWrite(plan: WritePlan): Promise<WriteEnforcement> {
  let staleRetry = false;
  let stage: WriteStage = 'load';
  const refuse = (at: WriteStage, reasonCode: WriteReasonCode): WriteEnforcement => Object.freeze({ status: 'refused', stage: at, reasonCode, staleRetry });

  // 1-3. Before the commit: any failure refuses the write.
  let command: WriteCommand;
  let subject: Subject;
  let compiled: CompiledPolicy;
  try {
    compiled = plan.compiled;
    const { resourceType, action, resourceId } = plan;
    const resource = await plan.load();
    if (resource === undefined) return refuse('load', 'NOT_FOUND');
    if (!isResourceFor(resource, resourceType, resourceId)) return refuse('load', 'RESOURCE_MISMATCH');

    stage = 'authorize';
    const run = await withStaleRetry(
      { principal: plan.principal, expectedAccessEpoch: plan.expectedAccessEpoch },
      plan.refreshPrincipal === undefined ? undefined : () => (plan.refreshPrincipal as () => Awaitable<Subject | undefined>).call(plan),
      (s): Validated => {
        const decision = authorizeAs(compiled, s, resource, action);
        if (decision.outcome !== 'allow') return { decision, target: undefined, validated: undefined };
        const target: WriteTarget = Object.freeze({ type: resource.type, id: resource.id, tenantId: resource.tenantId, version: resource.version, action });
        return { decision, target, validated: validateWrite(compiled, decision, target, plan.input) };
      },
    );
    staleRetry = run.staleRetry;
    subject = run.subject;
    const r = run.result;
    if (r.validated === undefined) return refuse('authorize', r.decision.reasonCode);
    stage = 'validate';
    if (r.validated.status !== 'ok') return refuse('validate', r.validated.reasonCode);
    command = Object.freeze({ target: r.target, changes: r.validated.changes });
  } catch {
    return refuse(stage, 'HOST_ERROR');
  }

  // 4. Commit: only the validated changes.
  let outcome: CommitOutcome;
  try {
    outcome = await plan.commit(command);
  } catch {
    return Object.freeze({ status: 'commit_unknown', staleRetry });
  }
  // Only the status decides whether the commit happened; once it says committed, nothing after it
  // (reading `after`, the response plan) can turn the result into anything but `committed`.
  let status: unknown;
  try {
    status = outcome.status;
  } catch {
    return Object.freeze({ status: 'commit_unknown', staleRetry });
  }
  if (status === 'rejected') return Object.freeze({ status: 'rejected', staleRetry });
  if (status !== 'committed') return Object.freeze({ status: 'commit_unknown', staleRetry });

  // 5. Response: re-authorized on the committed resource and sealed. Never undoes the commit.
  const withheld = (s: ResponseStage, reasonCode: ResponseReasonCode): WriteEnforcement =>
    Object.freeze({ status: 'committed', staleRetry, responseRefused: Object.freeze({ stage: s, reasonCode }) });
  let rstage: ResponseStage = 'load';
  try {
    const respond = plan.respond;
    if (respond === undefined) return Object.freeze({ status: 'committed', staleRetry });
    const { protection } = respond;
    const after = (outcome as { after?: unknown }).after;
    if (after === undefined) return withheld('load', 'NOT_FOUND');
    const loaded = takeLoaded(after, protection.resourceType, command.target.id);
    if (loaded === undefined) return withheld('load', 'RESOURCE_MISMATCH');
    rstage = 'authorize';
    const r = decideAndSeal(compiled, protection, subject, loaded);
    if (r.protected === undefined) return withheld('authorize', r.decision.reasonCode);
    if (r.protected.status !== 'protected') return withheld('protect', r.protected.reasonCode);
    rstage = 'final_check';
    const check = await passesFinalCheck(respond.finalCheck === undefined ? undefined : () => (respond.finalCheck as () => Awaitable<boolean>).call(respond));
    if (check !== 'ok') return withheld('final_check', check);
    return Object.freeze({ status: 'committed', staleRetry, response: r.protected.response });
  } catch {
    return withheld(rstage, 'HOST_ERROR');
  }
}
