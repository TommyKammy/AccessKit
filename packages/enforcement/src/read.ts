// enforceRead (E1-01, E1-02; 04 §4; acceptance E01, E02, E04; ADR-028, ADR-029; INV-09, INV-10,
// INV-11; S05, S10, S23). One read of one resource, in the order of 04 §4, and nothing but sealed
// bytes to deliver:
//
//   1 load          the host reads the row once: the snapshot to authorize and its field values
//   2 authorize     the protection's action on that snapshot; on STALE_CONTEXT at most one retry
//                   with the principal the host refreshed (03 §2)
//   3 protect       draftRead: projection of exactly the allowed fields of the same row and the
//                   protection profile, copied into a draft (D1-01, D1-02)
//   3a output DLP   optional (D2-01b, ADR-050): each string field of the draft scanned by the plan's
//                   output scanner; a block refuses (stage dlp_output), redactions are applied by
//                   sealDraft to the draft's own copy
//   3b seal         sealDraft: schema check, sealed UTF-8 bytes
//   4 final check   the host's re-check just before delivery (03 §2), given the policy ref, epoch
//                   and resource version the bytes were decided on. It can withhold the sealed
//                   bytes, never change them. 'stale' (they changed): the bytes are discarded and,
//                   if no retry was used yet, the read starts again from 1 with a refreshed
//                   principal (a refresh that gives none refuses); else STALE_CONTEXT
//   5 deliver       only the ProtectedResponse
//
// Each decision and its draftRead run in one synchronous step, with no await between them, so
// the bytes come from the same state of the loaded row as the decision (with output DLP, the scans
// run on the draft's copy and the seal uses only that copy). A step that refuses ends
// the read: no later host callback is called. The plan's signal (cancel, deadline) is checked
// before each callback and raced against each await: once it aborts, the read stops waiting and
// discards what the callbacks settle with later (ABORTED, DEADLINE_EXCEEDED at that stage); the
// bytes are delivered only if it is not aborted at the moment the result is made, after every
// await. Never throws; a host callback that throws is HOST_ERROR at its stage.
//
// Every result carries its evidence (E1-03, E03): the stage and reason, the last attempt's
// decision and protection without IDs or values, the stale retry, and what confirmed a delivery.
// Once the result is fixed, its counters go to the plan's MetricsPort (E05); the port cannot
// change the result.
import type { CompiledPolicy, PrincipalSnapshot } from '@accesskit/core';
import type { CompiledProtection, ProtectedResponse, ProtectionErrorCode, ProtectionResult } from '@accesskit/protector-json';
import { sealDraft } from '@accesskit/protector-json';
import type { DlpScanner } from '@accesskit/dlp';
import type { Awaitable, CallContext, DecisionReasonCode, EnforcementReasonCode, FinalCheckContext, FinalCheckVerdict, Subject } from './common.js';
import { decideAndDraft, finalCheckContextOf, runFinalCheck, takeLoaded, withStaleRetry } from './common.js';
import type { DlpBlockReasonCode, DlpRecord } from './dlp.js';
import { newBudget, scannerOf, sealWithDlp } from './dlp.js';
import type { ConfirmedBy, DecisionRecord, MetricEvent, MetricsPort, ProtectionRecord, RetryStage } from './evidence.js';
import { decisionEvents, decisionRecord, meterOf, protectionEvent, protectionRecord } from './evidence.js';
import type { AbortSignalLike } from './lifecycle.js';
import { checkHalt, guard, Halt, signalOf } from './lifecycle.js';

export interface ReadPlan {
  compiled: CompiledPolicy;
  /** The read profile, compiled with `compiled`; its resourceType and action are the read's. */
  protection: CompiledProtection;
  /** The id the request names; the loaded row must be this resource. */
  resourceId: string;
  principal: PrincipalSnapshot;
  /** The epoch the host confirmed as current for the principal. */
  expectedAccessEpoch: string;
  /** Cancellation and deadline of the request (E1-02); the read stops on abort. */
  signal?: AbortSignalLike | undefined;
  /** Reads the row once: a LoadedResource, or undefined if there is no such row. */
  load(context: CallContext): Awaitable<unknown>;
  /** On STALE_CONTEXT: the principal refreshed from the source of truth (undefined: none). */
  refreshPrincipal?(context: CallContext): Awaitable<Subject | undefined>;
  /** The last check before delivery: `true` delivers, `'stale'` reads once more, anything else withholds. */
  finalCheck?(context: FinalCheckContext): Awaitable<FinalCheckVerdict>;
  /** Operational counters (ADR-018); sent once the result is fixed, and never able to change it. */
  metrics?: MetricsPort | undefined;
  /**
   * Output DLP (ADR-050): a scanner of an `output` DLP profile, run on each string field before the
   * seal. Requires `signal` (the deadline of the scans). Its metrics go to the scanner's own port.
   */
  dlp?: DlpScanner | undefined;
}

export type ReadStage = 'load' | 'authorize' | 'protect' | 'dlp_output' | 'final_check';
export type ReadReasonCode = DecisionReasonCode | ProtectionErrorCode | DlpBlockReasonCode | EnforcementReasonCode;

/**
 * How a read ended, without a body, a field value, an attribute value, a host error or an ID of a
 * tenant, principal or resource (E03, INV-14). `decision` and `protection` are those of the last
 * attempt (after a retry, of the second one); `retry` says where the one stale retry began.
 */
export interface ReadEvidence {
  readonly operation: 'read';
  readonly outcome: 'deliver' | 'refused';
  readonly stage?: ReadStage;
  readonly reasonCode?: ReadReasonCode;
  readonly retry?: RetryStage;
  readonly decision?: DecisionRecord;
  readonly protection?: ProtectionRecord;
  /** The output DLP of the last attempt, if the plan has a scanner and the scans ended (allow, redact or a block). */
  readonly dlp?: DlpRecord;
  /** On a delivery: the step that confirmed the authorization of the bytes (03 §2). */
  readonly confirmedBy?: ConfirmedBy;
  /** Counters the MetricsPort failed to take. */
  readonly metricsFailures: number;
}

export type ReadEnforcement =
  | { readonly status: 'deliver'; readonly response: ProtectedResponse; readonly staleRetry: boolean; readonly evidence: ReadEvidence }
  | { readonly status: 'refused'; readonly stage: ReadStage; readonly reasonCode: ReadReasonCode; readonly staleRetry: boolean; readonly evidence: ReadEvidence };

/** Runs one protected read. The only deliverable is the `response` of a `deliver` result. */
export async function enforceRead(plan: ReadPlan): Promise<ReadEnforcement> {
  const meter = meterOf(plan);
  const events: MetricEvent[] = [];
  let staleRetry = false;
  let retry: RetryStage | undefined;
  let stage: ReadStage = 'load';
  let decision: DecisionRecord | undefined;
  let sealed: ProtectionRecord | undefined;
  let dlpRecord: DlpRecord | undefined;
  const retried = (at: RetryStage): void => {
    staleRetry = true;
    retry = at;
    events.push(['stale_retry', { stage: at }]);
  };
  // The result is fixed before its counters are sent; the evidence then counts the port's failures.
  const evidenceOf = (outcome: ReadEvidence['outcome'], refusal: object, confirmed: object): ReadEvidence => Object.freeze({
    operation: 'read', outcome, ...refusal,
    ...(retry === undefined ? {} : { retry }), ...(decision === undefined ? {} : { decision }), ...(sealed === undefined ? {} : { protection: sealed }),
    ...(dlpRecord === undefined ? {} : { dlp: dlpRecord }), ...confirmed, metricsFailures: meter.failures,
  }) as ReadEvidence;
  const refuse = (at: ReadStage, reasonCode: ReadReasonCode): ReadEnforcement => {
    meter.send([...events, ['enforcement_result', { operation: 'read', outcome: 'refused', stage: at, reasonCode }]]);
    return Object.freeze({ status: 'refused', stage: at, reasonCode, staleRetry, evidence: evidenceOf('refused', { stage: at, reasonCode }, {}) });
  };
  const deliver = (response: ProtectedResponse, confirmedBy: ConfirmedBy): ReadEnforcement => {
    meter.send([...events, ['enforcement_result', { operation: 'read', outcome: 'deliver' }]]);
    return Object.freeze({ status: 'deliver', response, staleRetry, evidence: evidenceOf('deliver', {}, { confirmedBy }) });
  };
  try {
    const { compiled, protection, resourceId } = plan;
    const signal = signalOf(plan.signal);
    const dlp = scannerOf(plan.dlp, 'output', signal);
    const budget = newBudget(); // per request: the stale retry's scans count too (04 §5)
    const call: CallContext = Object.freeze({ signal });
    const refresh = plan.refreshPrincipal === undefined
      ? undefined
      : () => guard(signal, () => (plan.refreshPrincipal as (c: CallContext) => Awaitable<Subject | undefined>).call(plan, call));
    let subject: Subject = { principal: plan.principal, expectedAccessEpoch: plan.expectedAccessEpoch };

    for (;;) {
      // 1. Load. The evidence is of this attempt.
      stage = 'load';
      decision = undefined;
      sealed = undefined;
      dlpRecord = undefined;
      const raw = await guard(signal, () => plan.load(call));
      if (raw === undefined) return refuse('load', 'NOT_FOUND');
      const loaded = takeLoaded(raw, protection.resourceType, resourceId);
      if (loaded === undefined) return refuse('load', 'RESOURCE_MISMATCH');

      // 2-3. Authorize and draft in one step; one retry on a stale principal (if none was used yet).
      stage = 'authorize';
      const run = await withStaleRetry(subject, staleRetry ? undefined : refresh, (s) => {
        const r = decideAndDraft(compiled, protection, s, loaded);
        events.push(...decisionEvents(r.decision));
        decision = decisionRecord(r.decision);
        return r;
      });
      if (run.staleRetry) retried('authorize');
      subject = run.subject;
      const r = run.result;
      if (r.drafted === undefined) return refuse('authorize', r.decision.reasonCode);
      const drafted = r.drafted;
      let p: ProtectionResult;
      if (drafted.status !== 'draft') {
        p = drafted;
      } else if (dlp === undefined) {
        p = sealDraft(drafted.draft); // no await since the decision
      } else {
        // 3a. Output DLP on the draft's string fields; a block refuses, redactions go to the seal.
        stage = 'dlp_output';
        const out = await sealWithDlp(dlp, signal, drafted.draft, drafted.fields, budget);
        dlpRecord = out.record;
        if (out.status === 'blocked') return refuse('dlp_output', out.reasonCode);
        p = out.protected;
      }
      sealed = protectionRecord(protection, p);
      const blocked = protectionEvent(sealed);
      if (blocked !== undefined) events.push(blocked);
      if (p.status !== 'protected') return refuse('protect', p.reasonCode);

      // 4. Final check: the sealed bytes are fixed; this can only withhold them.
      stage = 'final_check';
      const check = await runFinalCheck(
        signal,
        plan.finalCheck === undefined ? undefined : (c) => (plan.finalCheck as (c: FinalCheckContext) => Awaitable<FinalCheckVerdict>).call(plan, c),
        finalCheckContextOf(r.decision, signal),
      );
      if (check === 'stale') {
        // 03 §2: the bytes are discarded; once more on a new snapshot, then refuse.
        if (staleRetry) return refuse('final_check', 'STALE_CONTEXT');
        retried('final_check');
        if (refresh !== undefined) {
          stage = 'authorize';
          const fresh = await refresh();
          // No principal now (the session ended): never fall back to the stale one.
          if (fresh === undefined) return refuse('final_check', 'STALE_CONTEXT');
          subject = { principal: fresh.principal, expectedAccessEpoch: fresh.expectedAccessEpoch };
        }
        continue;
      }
      if (check !== 'ok' && check !== 'none') return refuse('final_check', check);

      // 5. Deliver: the signal once more, with no await between this check and the result.
      checkHalt(signal);
      return deliver(p.response, check === 'ok' ? 'final_check' : 'decision');
    }
  } catch (e) {
    // The signal aborted, or a host callback or the host's plan object threw (a getter, a Proxy).
    return refuse(stage, e instanceof Halt ? e.reasonCode : 'HOST_ERROR');
  }
}
