// enforceWrite (E1-01, E1-02; 04 §4; 03 §4 更新; acceptance E01, E02, E04; ADR-027, ADR-028,
// ADR-029; INV-08, INV-10, INV-11; S05, S08, S10, S23).
// One guarded write of one resource, in the order of 04 §4:
//
//   1 load          the host reads the resource's snapshot before the change (once)
//   2 authorize     the write action on that snapshot; on STALE_CONTEXT at most one retry
//   3 validate      validateWrite: the input against that decision, in the same synchronous step
//                   (unknown / not allowed / ill-typed: the whole input is refused)
//   3a input DLP    optional (D2-01b, ADR-050): each string value of the validated changes scanned by
//                   the plan's input scanner. A block refuses (stage dlp_input); a redact refuses too
//                   (REDACT_IN_INPUT): the commit never gets changed input (04 §4)
//   4 commit        the host's guarded command gets only the validated changes, the target
//                   (resource version and action) and the access epoch of the write decision
//                   (E02). It re-checks epoch, version and permission in
//                   its transaction and commits the change, its operation result and audit outbox
//                   together (03 §4), or rejects it. Ticket calls prepareResponse on the
//                   updated snapshot here and rolls back on refusal (ADR-063).
//   5 response      optional: unless already prepared, the committed resource, authorized for the read profile's
//                   action, drafted by protectRead, scanned by the response's output scanner if it
//                   has one (stage dlp_output), sealed (04 §4 "結果本文は再認可する"), then the
//                   final check. A refused response does not undo the commit (04 §4: an output DLP
//                   failure after the commit is never taken as undoing it).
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
//
// Every result carries its evidence (E1-03, E03): how the write ended, its decision without IDs or
// values, and the response's own decision, protection and confirmation. The evidence is not the
// commit: `committed` and `rejected` are what the host's command reported, and `commit_unknown`
// says that nobody knows (05 §3). Once the result is fixed, its counters go to the plan's
// MetricsPort (E05); the port cannot change the result.
import type { CompiledPolicy, PrincipalSnapshot } from '@accesskit-js/core';
import type { CompiledProtection, FlatDto, ProtectedResponse, ProtectionErrorCode, WriteErrorCode, WriteTarget, WriteValidationResult } from '@accesskit-js/protector-json';
import { validateWrite } from '@accesskit-js/protector-json';
import type { DlpScanner } from '@accesskit-js/dlp';
import type { Allow, Awaitable, CallContext, DecisionReasonCode, EnforcementReasonCode, FinalCheckContext, FinalCheckVerdict, Refusal, Subject } from './common.js';
import { authorizeAs, decideAndProtect, finalCheckContextOf, isResourceFor, runFinalCheck, takeLoaded, withStaleRetry } from './common.js';
import type { DlpBlockReasonCode, DlpRecord, InputDlpReasonCode } from './dlp.js';
import { newBudget, runDlp, scannerOf } from './dlp.js';
import type { ConfirmedBy, DecisionRecord, MetricEvent, MetricLabels, MetricsPort, ProtectionRecord } from './evidence.js';
import { decisionEvents, decisionRecord, meterOf, protectionEvent, protectionRecord } from './evidence.js';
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
export type CommitOutcome = { status: 'committed'; after?: unknown; prepared?: PreparedResponse } | { status: 'rejected' };

/** Called once inside the host transaction, with the row read back after UPDATE.
 * Roll back on refusal. Only the verdict is exposed before commit. On success
 * return the same unchanged snapshot as `after` and the exact ready verdict
 * as `prepared`. A final check is mandatory. */
export type PrepareResponse = (after: unknown) => Promise<
  | PreparedResponse
  | { readonly status: 'refused'; readonly stage: ResponseStage; readonly reasonCode: ResponseReasonCode }
>;

/** A receipt for this invocation only. Shape alone is never accepted. */
export interface PreparedResponse { readonly status: 'ready' }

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
  /**
   * Input DLP (ADR-050): a scanner of an `input` DLP profile, run on each string value of the
   * validated changes before the commit. Requires `signal`.
   */
  inputDlp?: DlpScanner | undefined;
  /** The guarded command (called at most once, only with validated changes). */
  commit(command: WriteCommand, context: CallContext, prepareResponse: PrepareResponse): Awaitable<CommitOutcome>;
  /** Optional response: the committed resource (`after`: a LoadedResource) sealed with this read profile. */
  respond?: {
    protection: CompiledProtection;
    /** `true` delivers; anything else (`'stale'` too: the commit is not repeated) withholds. */
    finalCheck?(context: FinalCheckContext): Awaitable<FinalCheckVerdict>;
    /** Output DLP of the response (ADR-050): a scanner of an `output` DLP profile. Requires the plan's `signal`. */
    dlp?: DlpScanner | undefined;
  };
  /** Operational counters (ADR-018); sent once the result is fixed, and never able to change it. */
  metrics?: MetricsPort | undefined;
}

/** `commit`: the signal aborted when the commit was the next step; it was not called. */
export type WriteStage = 'load' | 'authorize' | 'validate' | 'dlp_input' | 'commit';
export type ResponseStage = 'load' | 'authorize' | 'protect' | 'dlp_output' | 'final_check';
export type WriteReasonCode = DecisionReasonCode | WriteErrorCode | InputDlpReasonCode | EnforcementReasonCode;
export type ResponseReasonCode = DecisionReasonCode | ProtectionErrorCode | DlpBlockReasonCode | EnforcementReasonCode;

/** The response of a committed write: delivered, or withheld and why; its own decision and protection. */
export interface ResponseEvidence {
  readonly outcome: 'deliver' | 'withheld';
  readonly stage?: ResponseStage;
  readonly reasonCode?: ResponseReasonCode;
  readonly decision?: DecisionRecord;
  readonly protection?: ProtectionRecord;
  /** The response's output DLP, if it has a scanner and the scans ended. */
  readonly dlp?: DlpRecord;
  /** On a delivery: the step that confirmed the authorization of the bytes (03 §2). */
  readonly confirmedBy?: ConfirmedBy;
}

/**
 * How a write ended, without a body, a field value, an input, an attribute value, a host error or
 * an ID of a tenant, principal or resource (E03, INV-14). `decision` is the write decision (after
 * a retry, the second one); `response` is there when the plan asked for one and the write committed.
 */
export interface WriteEvidence {
  readonly operation: 'write';
  readonly outcome: 'refused' | 'rejected' | 'commit_unknown' | 'committed';
  /** For `refused`. */
  readonly stage?: WriteStage;
  /** For `refused` and `commit_unknown`. */
  readonly reasonCode?: WriteReasonCode;
  readonly retry?: 'authorize';
  readonly decision?: DecisionRecord;
  /** The input DLP, if the plan has a scanner and the scans ended. */
  readonly dlp?: DlpRecord;
  readonly response?: ResponseEvidence;
  /** Counters the MetricsPort failed to take. */
  readonly metricsFailures: number;
}

export type WriteEnforcement =
  /** Nothing was committed; the commit was not called. */
  | { readonly status: 'refused'; readonly stage: WriteStage; readonly reasonCode: WriteReasonCode; readonly staleRetry: boolean; readonly evidence: WriteEvidence }
  /** The host's command rejected the change (conflict, business rule): nothing was committed. */
  | { readonly status: 'rejected'; readonly staleRetry: boolean; readonly evidence: WriteEvidence }
  /** The command threw, gave no known outcome, or the signal aborted while it ran: whether it committed is unknown. */
  | { readonly status: 'commit_unknown'; readonly reasonCode: 'HOST_ERROR' | HaltReasonCode; readonly staleRetry: boolean; readonly evidence: WriteEvidence }
  /** Committed. `response` is the only deliverable; when it is withheld, `responseRefused` says why. */
  | {
    readonly status: 'committed';
    readonly staleRetry: boolean;
    readonly response?: ProtectedResponse;
    readonly responseRefused?: { readonly stage: ResponseStage; readonly reasonCode: ResponseReasonCode };
    readonly evidence: WriteEvidence;
  };

/** A write decision, and validateWrite's result for the target if it was an allow. */
type Validated =
  | { readonly decision: Refusal; readonly target: undefined; readonly validated: undefined }
  | { readonly decision: Allow; readonly target: WriteTarget; readonly validated: WriteValidationResult };

/** Runs one guarded write. The commit gets only validated changes; the response, if any, is sealed. */
export async function enforceWrite(plan: WritePlan): Promise<WriteEnforcement> {
  const meter = meterOf(plan);
  const events: MetricEvent[] = [];
  let staleRetry = false;
  let stage: WriteStage = 'load';
  let decision: DecisionRecord | undefined;
  let inputDlp: DlpRecord | undefined;
  const budget = newBudget(); // per request: the input's and the response's scans share it (04 §5)
  // The result is fixed before its counters are sent; the evidence then counts the port's failures.
  const end = (outcome: WriteEvidence['outcome'], labels: MetricLabels, fields: object, response?: ResponseEvidence, withheld?: MetricEvent): WriteEvidence => {
    meter.send([...events, ['enforcement_result', { operation: 'write', outcome, ...labels }], ...(withheld === undefined ? [] : [withheld])]);
    return Object.freeze({
      operation: 'write', outcome, ...fields,
      ...(staleRetry ? { retry: 'authorize' } : {}), ...(decision === undefined ? {} : { decision }),
      ...(inputDlp === undefined ? {} : { dlp: inputDlp }), ...(response === undefined ? {} : { response }),
      metricsFailures: meter.failures,
    }) as WriteEvidence;
  };
  const refuse = (at: WriteStage, reasonCode: WriteReasonCode): WriteEnforcement =>
    Object.freeze({ status: 'refused', stage: at, reasonCode, staleRetry, evidence: end('refused', { stage: at, reasonCode }, { stage: at, reasonCode }) });
  const unknown = (reasonCode: 'HOST_ERROR' | HaltReasonCode): WriteEnforcement =>
    Object.freeze({ status: 'commit_unknown', reasonCode, staleRetry, evidence: end('commit_unknown', { reasonCode }, { reasonCode }) });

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
    const inScanner = scannerOf(plan.inputDlp, 'input', signal);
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
        const d = authorizeAs(compiled, s, resource, action);
        events.push(...decisionEvents(d));
        decision = decisionRecord(d);
        if (d.outcome !== 'allow') return { decision: d, target: undefined, validated: undefined };
        const target: WriteTarget = Object.freeze({ type: resource.type, id: resource.id, tenantId: resource.tenantId, version: resource.version, action });
        return { decision: d, target, validated: validateWrite(compiled, d, target, plan.input) };
      },
    );
    staleRetry = run.staleRetry;
    if (staleRetry) events.push(['stale_retry', { stage: 'authorize' }]);
    subject = run.subject;
    const r = run.result;
    if (r.validated === undefined) return refuse('authorize', r.decision.reasonCode);
    stage = 'validate';
    if (r.validated.status !== 'ok') return refuse('validate', r.validated.reasonCode);
    const changes = r.validated.changes;
    if (inScanner !== undefined) {
      // 3a. Input DLP on the validated string values; the commit gets them unchanged, or nothing.
      stage = 'dlp_input';
      const values = Object.keys(changes).filter((k) => typeof changes[k] === 'string').map((k) => ({ field: k, text: changes[k] as string }));
      const run = await runDlp(inScanner, s0, values, budget);
      inputDlp = run.record;
      if (run.status === 'blocked') return refuse('dlp_input', run.reasonCode);
    }
    command = Object.freeze({ target: r.target, changes: r.validated.changes, accessEpoch: r.decision.evidence.accessEpoch });
  } catch (e) {
    return refuse(stage, e instanceof Halt ? e.reasonCode : 'HOST_ERROR');
  }

  // One private response candidate per command. Transactional and standalone
  // writes share the same authorization, DLP budget, seal and evidence.
  let rdecision: DecisionRecord | undefined;
  let rsealed: ProtectionRecord | undefined;
  let rdlp: DlpRecord | undefined;
  const responseEvidence = (outcome: ResponseEvidence['outcome'], refusal: object, confirmed: object): ResponseEvidence => Object.freeze({
    outcome, ...refusal, ...(rdecision === undefined ? {} : { decision: rdecision }), ...(rsealed === undefined ? {} : { protection: rsealed }),
    ...(rdlp === undefined ? {} : { dlp: rdlp }), ...confirmed,
  }) as ResponseEvidence;
  const withheld = (s: ResponseStage, reasonCode: ResponseReasonCode): WriteEnforcement =>
    Object.freeze({
      status: 'committed', staleRetry, responseRefused: Object.freeze({ stage: s, reasonCode }),
      evidence: end('committed', {}, {}, responseEvidence('withheld', { stage: s, reasonCode }, {}), ['response_withheld', { stage: s, reasonCode }]),
    });
  const refused = (stage: ResponseStage, reasonCode: ResponseReasonCode) =>
    Object.freeze({ status: 'refused' as const, stage, reasonCode });
  const protect = async (after: unknown, respond: NonNullable<WritePlan['respond']>) => {
    let rstage: ResponseStage = 'load';
    try {
      checkHalt(signal);
      const { protection } = respond;
      // Configuration failures refuse preparation, even when the row is otherwise valid.
      const outScanner = scannerOf(respond.dlp, 'output', signal);
      if (after === undefined) return refused('load', 'NOT_FOUND');
      const loaded = takeLoaded(after, protection.resourceType, command.target.id);
      if (loaded === undefined) return refused('load', 'RESOURCE_MISMATCH');
      rstage = 'authorize';
      const r = decideAndProtect(compiled, protection, subject, loaded, outScanner, signal, budget);
      events.push(...decisionEvents(r.decision));
      rdecision = decisionRecord(r.decision);
      if (r.output === undefined) return refused('authorize', r.decision.reasonCode);
      if (outScanner !== undefined) rstage = 'dlp_output';
      const out = await r.output;
      rdlp = out.record;
      if (out.status === 'blocked') return refused('dlp_output', out.reasonCode);
      const p = out.protected;
      rsealed = protectionRecord(protection, p);
      const blocked = protectionEvent(rsealed);
      if (blocked !== undefined) events.push(blocked);
      if (p.status !== 'protected') return refused('protect', p.reasonCode);
      checkHalt(signal);
      return { status: 'ready' as const, response: p.response, context: finalCheckContextOf(r.decision, signal) };
    } catch (e) {
      return refused(rstage, e instanceof Halt ? e.reasonCode : 'HOST_ERROR');
    }
  };

  let open = true;
  let started = false;
  let invalid = false;
  const ready: PreparedResponse = Object.freeze({ status: 'ready' });
  type Candidate = Extract<Awaited<ReturnType<typeof protect>>, { status: 'ready' }>;
  let prepared: { after: unknown; result: Candidate; respond: NonNullable<WritePlan['respond']> } | undefined;
  const prepareResponse: PrepareResponse = async after => {
    if (!open || started) {
      invalid = true;
      return refused('load', 'HOST_ERROR');
    }
    started = true;
    try {
      const respond = plan.respond;
      if (typeof respond?.finalCheck !== 'function') return refused('final_check', 'HOST_ERROR');
      const result = await protect(after, respond);
      if (result.status === 'refused') return result;
      if (!open || invalid) return refused('load', 'HOST_ERROR');
      prepared = { after, result, respond };
      return ready;
    } catch {
      return refused('load', 'HOST_ERROR');
    }
  };

  // 4. Commit: only the validated changes. Not called on an aborted signal; not waited for after it.
  let outcome: CommitOutcome;
  try {
    outcome = await guard(signal, () => plan.commit(command, call, prepareResponse), true);
  } catch (e) {
    if (e instanceof Halt) return e.started ? unknown(e.reasonCode) : refuse('commit', e.reasonCode);
    return unknown('HOST_ERROR');
  } finally {
    open = false;
  }
  // Only the status decides whether the commit happened; once it says committed, nothing after it
  // (reading `after`, the response plan, the signal) can turn the result into anything but `committed`.
  let status: unknown;
  try {
    status = outcome.status;
  } catch {
    return unknown('HOST_ERROR');
  }
  if (status === 'rejected') return Object.freeze({ status: 'rejected', staleRetry, evidence: end('rejected', {}, {}) });
  if (status !== 'committed') return unknown('HOST_ERROR');

  // 5. No release before commit and the final visibility/freshness check.
  // Never retry a failed or unfinished transactional scan after commit.
  let rstage: ResponseStage = 'load';
  try {
    const respond = plan.respond;
    if (respond === undefined) return Object.freeze({ status: 'committed', staleRetry, evidence: end('committed', {}, {}) });
    checkHalt(signal);
    const after = (outcome as { after?: unknown }).after;
    const proof = (outcome as { prepared?: unknown }).prepared;
    if (started ? !prepared || invalid || prepared.after !== after || prepared.respond !== respond || proof !== ready : proof !== undefined) {
      return withheld('load', 'RESOURCE_MISMATCH');
    }
    const result = prepared ? prepared.result : await protect(after, respond);
    if (result.status === 'refused') return withheld(result.stage, result.reasonCode);
    if (prepared) {
      const row = takeLoaded(after, respond.protection.resourceType, command.target.id);
      if (row?.resource.version !== result.context.resourceVersion || row.resource.tenantId !== command.target.tenantId) {
        return withheld('load', 'RESOURCE_MISMATCH');
      }
    }
    rstage = 'final_check';
    const sealedResponse = result.response;
    const finalCheck = respond.finalCheck;
    if ((prepared || finalCheck !== undefined) && typeof finalCheck !== 'function') return withheld('final_check', 'HOST_ERROR');
    const check = await runFinalCheck(signal, finalCheck === undefined ? undefined : c => finalCheck.call(respond, c), result.context);
    if (check === 'stale') return withheld('final_check', 'STALE_CONTEXT');
    if (check !== 'ok' && check !== 'none') return withheld('final_check', check);
    // The signal once more, with no await between this check and the result.
    checkHalt(signal);
    const confirmedBy: ConfirmedBy = check === 'ok' ? 'final_check' : 'decision';
    return Object.freeze({ status: 'committed', staleRetry, response: sealedResponse, evidence: end('committed', {}, {}, responseEvidence('deliver', {}, { confirmedBy })) });
  } catch (e) {
    return withheld(rstage, e instanceof Halt ? e.reasonCode : 'HOST_ERROR');
  }
}
