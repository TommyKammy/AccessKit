// enforceRead (E1-01; 04 §4; acceptance E01; ADR-028; INV-09, INV-10; S10).
// One read of one resource, in the order of 04 §4, and nothing but sealed bytes to deliver:
//
//   1 load          the host reads the row once: the snapshot to authorize and its field values
//   2 authorize     the protection's action on that snapshot; on STALE_CONTEXT at most one retry
//                   with the principal the host refreshed (03 §2)
//   3 protect       protectRead: projection of exactly the allowed fields of the same row, the
//                   protection profile, sealed UTF-8 bytes (D1-01, D1-02)
//   4 final check   the host's re-check just before delivery (epoch, version, session: 03 §2);
//                   it can withhold the sealed bytes, never change them
//   5 deliver       only the ProtectedResponse
//
// Each decision and its protectRead run in one synchronous step, with no await between them, so
// the bytes come from the same state of the loaded row as the decision. A step that refuses ends
// the read: no later host callback is called. Never throws; a host callback that throws is
// HOST_ERROR at its stage.
import type { CompiledPolicy, PrincipalSnapshot } from '@accesskit/core';
import type { CompiledProtection, ProtectedResponse, ProtectionErrorCode } from '@accesskit/protector-json';
import type { Awaitable, DecisionReasonCode, EnforcementReasonCode, Subject } from './common.js';
import { decideAndSeal, passesFinalCheck, takeLoaded, withStaleRetry } from './common.js';

export interface ReadPlan {
  compiled: CompiledPolicy;
  /** The read profile, compiled with `compiled`; its resourceType and action are the read's. */
  protection: CompiledProtection;
  /** The id the request names; the loaded row must be this resource. */
  resourceId: string;
  principal: PrincipalSnapshot;
  /** The epoch the host confirmed as current for the principal. */
  expectedAccessEpoch: string;
  /** Reads the row once: a LoadedResource, or undefined if there is no such row. */
  load(): Awaitable<unknown>;
  /** On STALE_CONTEXT: the principal refreshed from the source of truth (undefined: none). */
  refreshPrincipal?(): Awaitable<Subject | undefined>;
  /** The last check before delivery; anything but `true` withholds the response. */
  finalCheck?(): Awaitable<boolean>;
}

export type ReadStage = 'load' | 'authorize' | 'protect' | 'final_check';
export type ReadReasonCode = DecisionReasonCode | ProtectionErrorCode | EnforcementReasonCode;

export type ReadEnforcement =
  | { readonly status: 'deliver'; readonly response: ProtectedResponse; readonly staleRetry: boolean }
  | { readonly status: 'refused'; readonly stage: ReadStage; readonly reasonCode: ReadReasonCode; readonly staleRetry: boolean };

/** Runs one protected read. The only deliverable is the `response` of a `deliver` result. */
export async function enforceRead(plan: ReadPlan): Promise<ReadEnforcement> {
  let staleRetry = false;
  let stage: ReadStage = 'load';
  const refuse = (at: ReadStage, reasonCode: ReadReasonCode): ReadEnforcement => Object.freeze({ status: 'refused', stage: at, reasonCode, staleRetry });
  try {
    const { compiled, protection, resourceId } = plan;

    // 1. Load.
    const raw = await plan.load();
    if (raw === undefined) return refuse('load', 'NOT_FOUND');
    const loaded = takeLoaded(raw, protection.resourceType, resourceId);
    if (loaded === undefined) return refuse('load', 'RESOURCE_MISMATCH');

    // 2-3. Authorize and seal in one step; one retry on a stale principal.
    stage = 'authorize';
    const run = await withStaleRetry(
      { principal: plan.principal, expectedAccessEpoch: plan.expectedAccessEpoch },
      plan.refreshPrincipal === undefined ? undefined : () => (plan.refreshPrincipal as () => Awaitable<Subject | undefined>).call(plan),
      (s) => decideAndSeal(compiled, protection, s, loaded),
    );
    staleRetry = run.staleRetry;
    const r = run.result;
    if (r.protected === undefined) return refuse('authorize', r.decision.reasonCode);
    const p = r.protected;
    if (p.status !== 'protected') return refuse('protect', p.reasonCode);

    // 4. Final check: the sealed bytes are fixed; this can only withhold them.
    stage = 'final_check';
    const check = await passesFinalCheck(plan.finalCheck === undefined ? undefined : () => (plan.finalCheck as () => Awaitable<boolean>).call(plan));
    if (check !== 'ok') return refuse('final_check', check);

    // 5. Deliver.
    return Object.freeze({ status: 'deliver', response: p.response, staleRetry });
  } catch {
    // A host callback or the host's plan object threw (a getter, a Proxy).
    return refuse(stage, 'HOST_ERROR');
  }
}
