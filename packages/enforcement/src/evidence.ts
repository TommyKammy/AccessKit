// Evidence and operational metrics of one enforcement run (E1-03; acceptance E03, E05; 03 §2;
// 04 §4 運用指標; 05 §3; ADR-018, ADR-030; INV-14; S16, S27).
//
// Evidence: every result carries a frozen record of how the run ended: the stage and reason, the
// last decision (core's evidence without the tenant, principal and resource IDs and the action),
// the protection's outcome, the stale retry, and for a delivery the step that confirmed the
// authorization (03 §2: the final check). It holds no body, no field value, no input, no attribute
// value, no host error (a callback that throws is only HOST_ERROR) and no ID of a data subject, so
// the host can log it as it is. The host joins it with the IDs and the audit scope it owns, and
// with the commit's own result (05 §3: the decision is not the commit).
//
// Metrics (ADR-018): the plan may carry a MetricsPort. When the run's result is fixed, the run
// sends its counts to it: each decision, provider errors, the stale retry, protection blocks, the
// run's result and a withheld write response. Every label value is a fixed code, except
// `profileId` (the host's profile configuration). A port that throws, returns a rejecting promise
// or is not a port changes nothing in the result; such failures are only counted in the evidence.
import type { AuthorizationDecision, CatalogRef, PolicyRef, PrincipalKind } from '@accesskit-js/core';
import type { CompiledProtection, ProtectionErrorCode, ProtectionResult } from '@accesskit-js/protector-json';
import type { DecisionReasonCode } from './common.js';

/** The counters a run sends. contracts/11 §3's five names, and two of the composition (ADR-030). */
export const METRIC_NAMES: readonly ['authz_decision', 'provider_error', 'stale_retry', 'dlp_result', 'protection_blocked', 'enforcement_result', 'response_withheld'] = Object.freeze([
  'authz_decision', 'provider_error', 'stale_retry', 'dlp_result', 'protection_blocked', 'enforcement_result', 'response_withheld',
] as const);
export type MetricName = (typeof METRIC_NAMES)[number];

/**
 * Labels of a counter: fixed codes only (an outcome, a stage, a reason code), and the protection
 * profile's id. Never a body, an ID of a tenant, principal or resource, or an attribute value.
 */
export interface MetricLabels {
  readonly operation?: 'read' | 'write';
  readonly outcome?: string;
  readonly stage?: string;
  readonly reasonCode?: string;
  readonly detectorId?: string;
  readonly profileId?: string;
}

/** contracts/11 §3 MetricsPort (ADR-018), with the composition's two names and labels (ADR-030). */
export interface MetricsPort {
  increment(name: MetricName, labels: Readonly<MetricLabels>): void;
}

/** One decision, as core's evidence states it, without the tenant, principal and resource IDs and the action. */
export interface DecisionRecord {
  readonly outcome: 'allow' | 'deny' | 'error';
  readonly reasonCode?: DecisionReasonCode;
  readonly policyRef?: Readonly<PolicyRef>;
  readonly catalogRef?: Readonly<CatalogRef>;
  readonly providerVersion?: string;
  readonly principalKind?: PrincipalKind;
  /** The principal's access epoch the decision was made on. */
  readonly accessEpoch?: string;
  readonly resourceVersion?: string;
  readonly matchedRuleIds?: readonly string[];
  readonly ignoredRoleCount?: number;
}

/** The protection of the sealed bytes, or why there are none (the profile's id unless the profile itself was invalid). */
export type ProtectionRecord =
  | {
    readonly outcome: 'allow' | 'redact';
    readonly profileId: string;
    readonly revision: number;
    readonly detectorVersions: readonly string[];
    readonly findingCount: number;
  }
  | { readonly outcome: 'blocked' | 'error'; readonly reasonCode: ProtectionErrorCode; readonly profileId?: string; readonly revision?: number };

/** Where the one stale retry (03 §2) began: a STALE_CONTEXT decision, or a final check that said 'stale'. */
export type RetryStage = 'authorize' | 'final_check';

/**
 * What confirmed the authorization of delivered bytes (03 §2 認可確定点): the host's final check
 * (`final_check`), or, if the plan has none, the decision itself (`decision`). The decision's
 * policy ref, epoch and resource version are the ones confirmed. The composition reads no clock:
 * no host callback runs between the confirmation and the result, so the host stamps the time.
 */
export type ConfirmedBy = 'final_check' | 'decision';

const KEYS = ['policyRef', 'catalogRef', 'providerVersion', 'principalKind', 'accessEpoch', 'resourceVersion', 'matchedRuleIds', 'ignoredRoleCount'] as const;

/** The record of a decision of core's authorize (trusted: plain data that core made and froze). */
export function decisionRecord(decision: AuthorizationDecision): DecisionRecord {
  const evidence = decision.evidence as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = { outcome: decision.outcome };
  if (decision.outcome !== 'allow') out.reasonCode = decision.reasonCode;
  for (const key of KEYS) {
    const v = evidence[key];
    if (v === undefined) continue;
    out[key] = Array.isArray(v) ? Object.freeze([...v]) : typeof v === 'object' && v !== null ? Object.freeze({ ...v }) : v;
  }
  return Object.freeze(out) as unknown as DecisionRecord;
}

/** The record of protectRead's result for `protection`. */
export function protectionRecord(protection: CompiledProtection, result: ProtectionResult): ProtectionRecord {
  if (result.status === 'protected') {
    const e = result.response.evidence;
    return Object.freeze({ outcome: e.outcome, profileId: e.profileId, revision: e.revision, detectorVersions: Object.freeze([...e.detectorVersions]), findingCount: e.findingCount });
  }
  // Past INVALID_PROFILE, protectRead found the profile in its registry: a frozen object of its own.
  if (result.reasonCode === 'INVALID_PROFILE') return Object.freeze({ outcome: result.status, reasonCode: result.reasonCode });
  return Object.freeze({ outcome: result.status, reasonCode: result.reasonCode, profileId: protection.profileId, revision: protection.revision });
}

/** A counter to send once the run's result is fixed. */
export type MetricEvent = readonly [MetricName, MetricLabels];

/** The counters of one decision. */
export function decisionEvents(decision: AuthorizationDecision): MetricEvent[] {
  if (decision.outcome === 'allow') return [['authz_decision', { outcome: 'allow' }]];
  const events: MetricEvent[] = [['authz_decision', { outcome: decision.outcome, reasonCode: decision.reasonCode }]];
  if (decision.reasonCode === 'PROVIDER_ERROR') events.push(['provider_error', { reasonCode: decision.reasonCode }]);
  return events;
}

/** The counter of a protection that gave no bytes. */
export function protectionEvent(record: ProtectionRecord): MetricEvent | undefined {
  if (record.outcome !== 'blocked' && record.outcome !== 'error') return undefined;
  return ['protection_blocked', { outcome: record.outcome, reasonCode: record.reasonCode, ...(record.profileId === undefined ? {} : { profileId: record.profileId }) }];
}

/** The plan's metrics port, read once; sending never throws and never changes the run's result. */
export interface Meter {
  send(events: readonly MetricEvent[]): void;
  /** Counters the port failed to take (it threw, or the plan's `metrics` is not a port). */
  readonly failures: number;
}

const ignoreRejection = (value: unknown): void => {
  // A port may return a promise; its rejection is the port's, and is dropped here.
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return;
  const then = (value as { then?: unknown }).then;
  if (typeof then === 'function') then.call(value, undefined, () => {});
};

/** The meter of `plan.metrics` (undefined: none). A getter that throws or a value that is not a port counts as one failure. */
export function meterOf(plan: unknown): Meter {
  let failures = 0;
  let port: unknown;
  let increment: unknown;
  try {
    port = (plan as { metrics?: unknown }).metrics;
    if (port !== undefined) increment = (port as { increment?: unknown }).increment;
  } catch {
    failures += 1;
  }
  if (port !== undefined && typeof increment !== 'function' && failures === 0) failures += 1;
  return {
    send(events) {
      if (typeof increment !== 'function') return;
      for (const [name, labels] of events) {
        try {
          ignoreRejection((increment as MetricsPort['increment']).call(port, name, Object.freeze({ ...labels })));
        } catch {
          failures += 1;
        }
      }
    },
    get failures() {
      return failures;
    },
  };
}
