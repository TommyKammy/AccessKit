// enforceWrite (E1-01, E1-02; 04 §4; 03 §4 更新; acceptance E01, E02, E04; ADR-027, ADR-028,
// ADR-029; INV-08, INV-10, INV-11; S05, S08, S10, S23).
// One guarded write of one resource, in the order of 04 §4:
//
//   1 load          the host reads the resource's snapshot before the change (once)
//   2 authorize     the write action on that snapshot; on STALE_CONTEXT at most one retry
//   3 validate      validateWrite: the input against that decision, in the same synchronous step
//                   (unknown / not allowed / ill-typed: the whole input is refused)
//   4 commit        the host's guarded command gets only the validated changes, the target
//                   (resource version and action) and the access epoch of the write decision
//                   (E02). It re-checks epoch, version and permission in
//                   its transaction and commits the change, its operation result and audit outbox
//                   together (03 §4), or rejects it
//   5 response      optional: the committed resource, authorized again for the read profile's
//                   action and sealed by protectRead (04 §4 "結果本文は再認可する"), then the
//                   final check. A refused response does not undo the commit (04 §4).
//
// The commit is never called unless steps 1-3 passed, and nothing of the input but the validated
// changes reaches it. Never throws: a callback that throws before the commit refuses the write; a
// commit that throws is `commit_unknown` (the host must look up its operation result).
//
// The plan's signal (cancel, deadline; E1-02) is checked before each callback and raced against
// each await. Aborted before the commit is called: refused (stage `commit` if it was the next
// step). Aborted while the commit runs: `commit_unknown` (the run stops waiting; the outcome that
// arrives later is discarded). Aborted after a committed outcome: committed, with the response
// withheld.
import type { CompiledPolicy, PrincipalSnapshot } from '@accesskit/core';
import type { CompiledProtection, FlatDto, ProtectedResponse, ProtectionErrorCode, WriteErrorCode, WriteTarget, WriteValidationResult } from '@accesskit/protector-json';
import { validateWrite } from '@accesskit/protector-json';
import type { Allow, Awaitable, CallContext, DecisionReasonCode, EnforcementReasonCode, FinalCheckContext, FinalCheckVerdict, Refusal, Subject } from './common.js';
import { authorizeAs, decideAndSeal, finalCheckContextOf, isResourceFor, runFinalCheck, takeLoaded, withStaleRetry } from './common.js';
import type { AbortSignalLike, HaltReasonCode } from './lifecycle.js';
import { checkHalt, guard, Halt, signalOf } from './lifecycle.js';

/** What the guarded command receives: the authorized resource version and action, and the changes. */
export interface WriteCommand {
  readonly target: Readonly<WriteTarget>;
  readonly changes: FlatDto;
  /** The access epoch the write decision was made on: the transaction refuses if it is no longer current (03 §4). */
  readonly accessEpoch: string;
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
  /** Cancellation and deadline of the request (E1-02). */
  signal?: AbortSignalLike | undefined;
  /** Reads the resource's snapshot before the change: a ResourceSnapshot, or undefined if none. */
  load(context: CallContext): Awaitable<unknown>;
  refreshPrincipal?(context: CallContext): Awaitable<Subject | undefined>;
  /** The guarded command (called at most once, only with validated changes). */
  commit(command: WriteCommand, context: CallContext): Awaitable<CommitOutcome>;
  /** Optional response: the committed resource (`after`: a LoadedResource) sealed with this read profile. */
  respond?: {
    protection: CompiledProtection;
    /** `true` delivers; anything else (`'stale'` too: the commit is not repeated) withholds. */
    finalCheck?(context: FinalCheckContext): Awaitable<FinalCheckVerdict>;
  };
}

/** `commit`: the signal aborted when the commit was the next step; it was not called. */
export type WriteStage = 'load' | 'authorize' | 'validate' | 'commit';
export type ResponseStage = 'load' | 'authorize' | 'protect' | 'final_check';
export type WriteReasonCode = DecisionReasonCode | WriteErrorCode | EnforcementReasonCode;
export type ResponseReasonCode = DecisionReasonCode | ProtectionErrorCode | EnforcementReasonCode;

export type WriteEnforcement =
  /** Nothing was committed; the commit was not called. */
  | { readonly status: 'refused'; readonly stage: WriteStage; readonly reasonCode: WriteReasonCode; readonly staleRetry: boolean }
  /** The host's command rejected the change (conflict, business rule): nothing was committed. */
  | { readonly status: 'rejected'; readonly staleRetry: boolean }
  /** The command threw, gave no known outcome, or the signal aborted while it ran: whether it committed is unknown. */
  | { readonly status: 'commit_unknown'; readonly reasonCode: 'HOST_ERROR' | HaltReasonCode; readonly staleRetry: boolean }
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
  const unknown = (reasonCode: 'HOST_ERROR' | HaltReasonCode): WriteEnforcement => Object.freeze({ status: 'commit_unknown', reasonCode, staleRetry });

  // 1-3. Before the commit: any failure refuses the write.
  let command: WriteCommand;
  let subject: Subject;
  let compiled: CompiledPolicy;
  let signal: AbortSignalLike | undefined;
  let call: CallContext;
  try {
    compiled = plan.compiled;
    const { resourceType, action, resourceId } = plan;
    signal = signalOf(plan.signal);
    call = Object.freeze({ signal });
    const s0 = signal;
    const c0 = call;
    const resource = await guard(s0, () => plan.load(c0));
    if (resource === undefined) return refuse('load', 'NOT_FOUND');
    if (!isResourceFor(resource, resourceType, resourceId)) return refuse('load', 'RESOURCE_MISMATCH');

    stage = 'authorize';
    const run = await withStaleRetry(
      { principal: plan.principal, expectedAccessEpoch: plan.expectedAccessEpoch },
      plan.refreshPrincipal === undefined ? undefined : () => guard(s0, () => (plan.refreshPrincipal as (c: CallContext) => Awaitable<Subject | undefined>).call(plan, c0)),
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
    command = Object.freeze({ target: r.target, changes: r.validated.changes, accessEpoch: r.decision.evidence.accessEpoch });
  } catch (e) {
    return refuse(stage, e instanceof Halt ? e.reasonCode : 'HOST_ERROR');
  }

  // 4. Commit: only the validated changes. Not called on an aborted signal; not waited for after it.
  let outcome: CommitOutcome;
  try {
    outcome = await guard(signal, () => plan.commit(command, call), true);
  } catch (e) {
    if (e instanceof Halt) return e.started ? unknown(e.reasonCode) : refuse('commit', e.reasonCode);
    return unknown('HOST_ERROR');
  }
  // Only the status decides whether the commit happened; once it says committed, nothing after it
  // (reading `after`, the response plan, the signal) can turn the result into anything but `committed`.
  let status: unknown;
  try {
    status = outcome.status;
  } catch {
    return unknown('HOST_ERROR');
  }
  if (status === 'rejected') return Object.freeze({ status: 'rejected', staleRetry });
  if (status !== 'committed') return unknown('HOST_ERROR');

  // 5. Response: re-authorized on the committed resource and sealed. Never undoes the commit.
  const withheld = (s: ResponseStage, reasonCode: ResponseReasonCode): WriteEnforcement =>
    Object.freeze({ status: 'committed', staleRetry, responseRefused: Object.freeze({ stage: s, reasonCode }) });
  let rstage: ResponseStage = 'load';
  try {
    const respond = plan.respond;
    if (respond === undefined) return Object.freeze({ status: 'committed', staleRetry });
    checkHalt(signal);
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
    const check = await runFinalCheck(
      signal,
      respond.finalCheck === undefined ? undefined : (c) => (respond.finalCheck as (c: FinalCheckContext) => Awaitable<FinalCheckVerdict>).call(respond, c),
      finalCheckContextOf(r.decision, signal),
    );
    if (check === 'stale') return withheld('final_check', 'STALE_CONTEXT');
    if (check !== 'ok') return withheld('final_check', check);
    // The signal once more, with no await between this check and the result.
    checkHalt(signal);
    return Object.freeze({ status: 'committed', staleRetry, response: r.protected.response });
  } catch (e) {
    return withheld(rstage, e instanceof Halt ? e.reasonCode : 'HOST_ERROR');
  }
}
