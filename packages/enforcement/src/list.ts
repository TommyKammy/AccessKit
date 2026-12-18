// listPresenterOf (I3-04d; DOC-11 (b), ADR-055 amendment; 04 §4-§5; ADR-025, ADR-026, ADR-050;
// INV-09, INV-10, INV-14, INV-16). The presenter a list page hands each allowed row to: the same
// steps 3-3b of enforceRead, on the decision the page made and the row it made it on:
//
//   3  protect      draftRead: projection of exactly the allowed fields of that row and the read
//                   profile's remove / mask / block, copied into a draft
//   3a output DLP   optional: each string field of the draft scanned by the output scanner; a block
//                   refuses the row (stage dlp_output), redactions go to the seal
//   3b seal         sealDraft: schema check, sealed UTF-8 bytes
//
// The item is the ProtectedResponse, nothing else (INV-10). The page owns the rest: the decision of
// each row, the confirmation after its rows (rows, then epoch: INV-11) and the cursor.
//
// One presenter is one request (04 §5): the DLP budget (text and findings) is shared by every row
// of the page and by its one retry, as a single read's is by its stale retry. A presenter used for a
// second request starts with what the first used, and blocks sooner: never more.
//
// shownFields is what the filter check of the page compares with (DOC-11 (c), ADR-039): the fields
// of the profile's protected output schema without a fixed value. A field the profile removes is not
// in that schema; one it blocks or masks has a fixed value there.
//
// present never throws: a refusal carries the stage and the reason code only (INV-14). A scanner
// that answers outside its contract, or anything else that throws, is HOST_ERROR at its stage; the
// signal aborted is ABORTED or DEADLINE_EXCEEDED.
import type { AuthorizationDecision } from '@accesskit/core';
import type { CompiledProtection, FieldSource, ProtectedResponse, ProtectionErrorCode, ProtectionResult } from '@accesskit/protector-json';
import { draftRead, protectedSchemaOf, sealDraft } from '@accesskit/protector-json';
import type { DlpScanner } from '@accesskit/dlp';
import type { DlpBlockReasonCode, DlpRecord } from './dlp.js';
import { newBudget, scannerOf, sealWithDlp } from './dlp.js';
import type { AbortSignalLike, HaltReasonCode } from './lifecycle.js';
import { checkHalt, Halt, signalOf } from './lifecycle.js';

export interface ListPresenterPlan {
  /** The read profile of the list's type, compiled with the policy the page decides with. */
  protection: CompiledProtection;
  /**
   * Output DLP (ADR-050): a scanner of an `output` DLP profile, run on each string field before the
   * seal. Requires `signal` (the deadline of the scans).
   */
  dlp?: DlpScanner | undefined;
  /** Cancellation and deadline of the request; the page reads it too (`aborted`). */
  signal?: AbortSignalLike | undefined;
}

export type PresentStage = 'protect' | 'dlp_output';
export type PresentReasonCode = ProtectionErrorCode | DlpBlockReasonCode | HaltReasonCode | 'HOST_ERROR';

/** One row presented: its sealed bytes, or the stage and reason it was refused at (no value, no ID). */
export type Presented =
  | { readonly status: 'deliver'; readonly item: ProtectedResponse; readonly dlp?: DlpRecord }
  | { readonly status: 'refuse'; readonly stage: PresentStage; readonly reasonCode: PresentReasonCode; readonly dlp?: DlpRecord };

/** What a list page (@accesskit/plan-kysely/list) needs of a presenter. */
export interface ReadPresenter {
  /** The fields a filter may compare: in the protected output schema, without a fixed value. */
  readonly shownFields: readonly string[];
  readonly signal?: AbortSignalLike;
  /** The row the page decided, as the page read it (FieldSource), and its decision. */
  readonly present: (input: { readonly decision: AuthorizationDecision; readonly source: FieldSource }) => Promise<Presented>;
}

/** The presenter of one list request. A malformed plan is a TypeError. */
export function listPresenterOf(plan: ListPresenterPlan): ReadPresenter {
  if (typeof plan !== 'object' || plan === null) throw new TypeError('listPresenterOf: a plan');
  const { protection, dlp: givenDlp, signal: givenSignal } = plan;
  const schema = protectedSchemaOf(protection);
  if (schema === undefined) throw new TypeError('listPresenterOf: protection (a compiled protection profile)');
  const signal = signalOf(givenSignal);
  const dlp = scannerOf(givenDlp, 'output', signal);
  const shownFields = Object.freeze(Object.keys(schema.properties).filter((f) => !Object.hasOwn(schema.properties[f]!, 'const')));
  const budget = newBudget(); // per request: every row of the page and its retry (04 §5)

  const present = async (input: { readonly decision: AuthorizationDecision; readonly source: FieldSource }): Promise<Presented> => {
    let stage: PresentStage = 'protect';
    let record: DlpRecord | undefined;
    const refuse = (reasonCode: PresentReasonCode): Presented =>
      Object.freeze({ status: 'refuse', stage, reasonCode, ...(record === undefined ? {} : { dlp: record }) });
    try {
      const { decision, source } = input;
      const drafted = draftRead(protection, decision, source);
      if (drafted.status !== 'draft') return refuse(drafted.reasonCode);
      let p: ProtectionResult;
      if (dlp === undefined) {
        p = sealDraft(drafted.draft);
      } else {
        stage = 'dlp_output';
        const out = await sealWithDlp(dlp, signal, drafted.draft, drafted.fields, budget);
        record = out.record;
        if (out.status === 'blocked') return refuse(out.reasonCode);
        p = out.protected;
        stage = 'protect';
      }
      if (p.status !== 'protected') return refuse(p.reasonCode);
      checkHalt(signal, true);
      return Object.freeze({ status: 'deliver', item: p.response, ...(record === undefined ? {} : { dlp: record }) });
    } catch (e) {
      return refuse(e instanceof Halt ? e.reasonCode : 'HOST_ERROR');
    }
  };
  return Object.freeze({ shownFields, present, ...(signal === undefined ? {} : { signal }) });
}
