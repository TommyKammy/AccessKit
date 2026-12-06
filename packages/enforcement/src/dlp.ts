// DLP in the enforcement composition (D2-01b; 04 §4 D and G; ADR-008, ADR-049, ADR-050; INV-16;
// acceptance L01, L02 on the read and write paths).
//
// A plan may carry DLP scanners of @accesskit/dlp (made by createScanner with a compiled profile):
//   - output DLP (a profile of direction `output`) for a read and for a write's response: each string
//     field of the protection draft (protector-json draftRead: after projection and the profile's
//     remove / mask / block) is scanned, in the action's field order, one after the other;
//   - input DLP (a profile of direction `input`) for a write: each string value of the validated
//     changes is scanned before the commit.
// The scanner owns the detectors, their required / optional status (fixed in its compiled profile,
// never changed here: ADR-008), the combination and its own metrics port (dlp_result,
// protection_blocked). The composition owns no timer: a plan with DLP must carry the request's
// signal, its deadline; the scanner gets that signal, and every scan is raced against it.
//
// The first scan that blocks ends the run at the DLP stage, with the scanner's reason. A scan that
// redacts gives the merged ranges of that field; output DLP hands them, with the profile's mask, to
// sealDraft, which checks them against its own copy of the field and seals. Input DLP never changes
// the input (04 §4: it may change only a copy sent elsewhere, and a change of the operation's
// content is refused): a redact result refuses the write (REDACT_IN_INPUT), and the commit gets the
// validated changes as they were.
//
// The evidence of the DLP step counts what was scanned and found, and names the detector versions
// used and the optional detectors skipped; it holds no text, field name, range or classification.
import type { DlpReasonCode, DlpScanner } from '@accesskit/dlp';
import type { DraftField, DraftRedaction, ProtectionResult, ReadDraft } from '@accesskit/protector-json';
import { sealDraft } from '@accesskit/protector-json';
import type { AbortSignalLike } from './lifecycle.js';
import { guard } from './lifecycle.js';

/** The scanner's reasons for a block. */
export type DlpBlockReasonCode = Exclude<DlpReasonCode, 'ABORTED'>;
/** Input DLP adds one: the scan would change the input, which the commit never gets changed. */
export type InputDlpReasonCode = DlpBlockReasonCode | 'REDACT_IN_INPUT';

/** The DLP step of a run, without text, field name, range or classification (E03, S16). */
export interface DlpRecord {
  readonly direction: 'input' | 'output';
  readonly profileId: string;
  readonly revision: number;
  readonly outcome: 'allow' | 'redact' | 'blocked';
  readonly reasonCode?: InputDlpReasonCode;
  /** String values scanned (up to and including the one that blocked). */
  readonly scanned: number;
  /** Findings of the detectors whose results were used, over the scanned values. */
  readonly findingCount: number;
  /** Merged ranges the scans replaced by the mask. */
  readonly redactedRanges: number;
  /** `<id>@<version>` of the detectors whose result was used in some scan, in the profile's order. */
  readonly detectorVersions: readonly string[];
  /** Optional detectors that did not answer `ok` in some scan (ADR-008: recorded, never silent). */
  readonly skipped: readonly string[];
}

/** A plan's scanner, read once and checked for the direction it is used in. Throws a TypeError for anything else. */
export function scannerOf(value: unknown, direction: 'input' | 'output', signal: AbortSignalLike | undefined): DlpScanner | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null) throw new TypeError('dlp: a DlpScanner');
  const scan = (value as { scan?: unknown }).scan;
  const profile = (value as { profile?: unknown }).profile;
  if (typeof scan !== 'function' || typeof profile !== 'object' || profile === null) throw new TypeError('dlp: a DlpScanner');
  const { direction: d, profileId, revision, mask, detectors } = profile as { direction?: unknown; profileId?: unknown; revision?: unknown; mask?: unknown; detectors?: unknown };
  if (d !== direction || typeof profileId !== 'string' || typeof revision !== 'number' || typeof mask !== 'string' || !Array.isArray(detectors)) throw new TypeError(`dlp: a scanner of an ${direction} profile`);
  // The composition owns no timer: the scans need the request's deadline.
  if (signal === undefined) throw new TypeError('dlp: the plan needs a signal (the request\'s deadline)');
  return Object.freeze({ scan: scan as DlpScanner['scan'], profile: Object.freeze({ ...(profile as DlpScanner['profile']) }) }) as DlpScanner;
}

const strings = (value: unknown, max: number): string[] => {
  if (!Array.isArray(value) || value.length > max || value.some((v) => typeof v !== 'string')) throw new TypeError('evidence');
  return value as string[];
};
const count = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new TypeError('evidence');
  return value as number;
};
const BLOCK_CODES: ReadonlySet<string> = new Set(['INVALID_TEXT', 'TEXT_TOO_LARGE', 'DETECTOR_FAILED', 'TOO_MANY_FINDINGS', 'UNKNOWN_CLASSIFICATION', 'BLOCK_FINDING']);

export type DlpRun =
  | { readonly status: 'clean'; readonly record: DlpRecord; readonly redactions: readonly DraftRedaction[] }
  | { readonly status: 'blocked'; readonly record: DlpRecord; readonly reasonCode: InputDlpReasonCode };

/**
 * Scans `values` (field name and text) one after the other with `scanner`, the run's signal raced
 * against each scan. Throws a Halt if the signal aborts, a TypeError (or what the scanner throws) if
 * the scanner answers outside its contract; the caller makes either a refusal at its DLP stage.
 */
export async function runDlp(scanner: DlpScanner, signal: AbortSignalLike | undefined, values: readonly Pick<DraftField, 'field' | 'text'>[]): Promise<DlpRun> {
  const { profile } = scanner;
  const order = profile.detectors.map((d) => `${d.id}@${d.version}`);
  const used = new Set<string>();
  const skipped = new Set<string>();
  const redactions: DraftRedaction[] = [];
  let scanned = 0;
  let findingCount = 0;
  let redactedRanges = 0;
  const record = (outcome: DlpRecord['outcome'], reasonCode?: InputDlpReasonCode): DlpRecord => Object.freeze({
    direction: profile.direction, profileId: profile.profileId, revision: profile.revision, outcome,
    ...(reasonCode === undefined ? {} : { reasonCode }),
    scanned, findingCount, redactedRanges,
    detectorVersions: Object.freeze(order.filter((v) => used.has(v))),
    skipped: Object.freeze(profile.detectors.map((d) => d.id).filter((id) => skipped.has(id))),
  });
  for (const { field, text } of values) {
    // guard: not called on an aborted signal; a result that arrives once it aborted is discarded.
    const r: unknown = await guard(signal, () => scanner.scan(text, { signal: signal as AbortSignalLike }));
    scanned += 1;
    if (typeof r !== 'object' || r === null) throw new TypeError('result');
    const { status, evidence } = r as { status?: unknown; evidence?: unknown };
    if (typeof evidence !== 'object' || evidence === null) throw new TypeError('result');
    const e = evidence as { detectorVersions?: unknown; skipped?: unknown; findingCount?: unknown; redactedRanges?: unknown };
    for (const v of strings(e.detectorVersions, order.length)) {
      if (!order.includes(v)) throw new TypeError('evidence');
      used.add(v);
    }
    for (const id of strings(e.skipped, order.length)) skipped.add(id);
    findingCount += count(e.findingCount);
    if (status === 'blocked') {
      const reasonCode = (r as { reasonCode?: unknown }).reasonCode;
      if (typeof reasonCode !== 'string' || !BLOCK_CODES.has(reasonCode)) throw new TypeError('result');
      return Object.freeze({ status: 'blocked', reasonCode: reasonCode as DlpBlockReasonCode, record: record('blocked', reasonCode as DlpBlockReasonCode) });
    }
    if (status === 'redact') {
      redactedRanges += count(e.redactedRanges);
      if (profile.direction === 'input') {
        return Object.freeze({ status: 'blocked', reasonCode: 'REDACT_IN_INPUT', record: record('blocked', 'REDACT_IN_INPUT') });
      }
      // The ranges are checked again by sealDraft, against its own copy of the field.
      const ranges = (r as { ranges?: unknown }).ranges;
      if (!Array.isArray(ranges)) throw new TypeError('result');
      redactions.push(Object.freeze({ field, ranges: Object.freeze(ranges.map((x: unknown) => (Array.isArray(x) ? Object.freeze([x[0], x[1]] as const) : x))) as DraftRedaction['ranges'] }));
      continue;
    }
    // `aborted` is only for an aborted signal, which guard has already turned into a Halt.
    if (status !== 'allow') throw new TypeError('result');
  }
  return Object.freeze({ status: 'clean', record: record(redactions.length > 0 ? 'redact' : 'allow'), redactions: Object.freeze(redactions) });
}

export type OutputSealed =
  | { readonly status: 'sealed'; readonly protected: ProtectionResult; readonly record: DlpRecord }
  | { readonly status: 'blocked'; readonly reasonCode: DlpBlockReasonCode; readonly record: DlpRecord };

/**
 * Output DLP on a draft: scans its string fields, then seals it with the redactions and the
 * profile's mask (sealDraft checks them against its own copy). Throws as runDlp.
 */
export async function sealWithDlp(scanner: DlpScanner, signal: AbortSignalLike | undefined, draft: ReadDraft, fields: readonly DraftField[]): Promise<OutputSealed> {
  const run = await runDlp(scanner, signal, fields);
  if (run.status === 'blocked') return Object.freeze({ status: 'blocked', reasonCode: run.reasonCode as DlpBlockReasonCode, record: run.record });
  const sealed = sealDraft(draft, {
    mask: scanner.profile.mask, redactions: run.redactions, detectorVersions: run.record.detectorVersions, findingCount: run.record.findingCount,
  });
  return Object.freeze({ status: 'sealed', protected: sealed, record: run.record });
}
