// DLP in the enforcement composition (D2-01b; 04 §4 D and G; ADR-008, ADR-049, ADR-050; INV-16;
// acceptance L01, L02 on the read and write paths).
//
// A plan may carry DLP scanners of @accesskit-js/dlp (made by createScanner with a compiled profile):
//   - output DLP (a profile of direction `output`) for a read and for a write's response: each string
//     field of the protection draft (protector-json protectRead: after projection and the profile's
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
// protector-json, which checks them against its own copy of the field and seals. Input DLP never changes
// the input (04 §4: it may change only a copy sent elsewhere, and a change of the operation's
// content is refused): a redact result refuses the write (REDACT_IN_INPUT), and the commit gets the
// validated changes as they were.
//
// Limits per request (04 §5): the text of all scans of one run (a read with its stale retry; a
// write's input and its response) is at most DLP_REQUEST_LIMITS.textBytes UTF-8 bytes, and their
// findings at most DLP_REQUEST_LIMITS.findings. Each scan also keeps the scanner's own limits. The
// run's budget is checked before each scan (a text that would exceed it is never sent to the
// detectors: TEXT_TOO_LARGE) and after it (findings over the total: TOO_MANY_FINDINGS); either
// blocks, nothing is truncated or partly used.
//
// The evidence of the DLP step counts what was scanned and found, and names the detector versions
// used and the optional detectors skipped; it holds no text, field name, range or classification.
import type { DlpReasonCode, DlpScanner } from '@accesskit-js/dlp';
import type { AuthorizationDecision } from '@accesskit-js/core';
import type { CompiledProtection, FieldSource, ProtectionResult } from '@accesskit-js/protector-json';
import { protectRead } from '@accesskit-js/protector-json';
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

/**
 * 04 §5 "DLP text合計 64 KiB UTF-8/request" and "findings 512/request": the same values as the
 * scanner's per-scan limits (@accesskit-js/dlp DLP_LIMITS; a test keeps them equal).
 */
export const DLP_REQUEST_LIMITS: Readonly<{ textBytes: number; findings: number }> = Object.freeze({ textBytes: 64 * 1024, findings: 512 });

/** What one run has used of DLP_REQUEST_LIMITS, shared by all its scans. */
export interface DlpBudget {
  textBytes: number;
  findings: number;
}
export const newBudget = (): DlpBudget => ({ textBytes: 0, findings: 0 });

/** UTF-8 bytes of `text`, counting only until it exceeds `limit` (then `limit + 1`); a lone surrogate counts 3 (the scanner refuses it). */
function utf8Upto(text: string, limit: number): number {
  let bytes = 0;
  for (let i = 0; i < text.length && bytes <= limit; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return Math.min(bytes, limit + 1);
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

type ScanValue = { readonly field: string; readonly text: string };
type Redaction = { readonly field: string; readonly ranges: readonly (readonly [number, number])[] };

export type DlpRun =
  | { readonly status: 'clean'; readonly record: DlpRecord; readonly redactions: readonly Redaction[] }
  | { readonly status: 'blocked'; readonly record: DlpRecord; readonly reasonCode: InputDlpReasonCode };

/**
 * Scans `values` (field name and text) one after the other with `scanner`, the run's signal raced
 * against each scan. Throws a Halt if the signal aborts, a TypeError (or what the scanner throws) if
 * the scanner answers outside its contract; the caller makes either a refusal at its DLP stage.
 */
export async function runDlp(scanner: DlpScanner, signal: AbortSignalLike | undefined, values: readonly ScanValue[], budget: DlpBudget, requiresDetector?: boolean): Promise<DlpRun> {
  const { profile } = scanner;
  const order = profile.detectors.map((d) => `${d.id}@${d.version}`);
  // For structured output, always verify every required detector. Only visible
  // free text additionally requires that the profile include at least one.
  const required = requiresDetector === undefined ? undefined : profile.detectors.filter(d => d.required);
  const used = new Set<string>();
  const skipped = new Set<string>();
  const redactions: Redaction[] = [];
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
  const block = (reasonCode: InputDlpReasonCode): DlpRun => Object.freeze({ status: 'blocked', reasonCode, record: record('blocked', reasonCode) });
  // Reject an unsatisfiable profile before charging text or invoking optional detectors.
  if (requiresDetector && required?.length === 0 && values.length > 0) return block('DETECTOR_FAILED');
  for (const { field, text } of values) {
    // The run's text budget, before the detectors see the text.
    const left = DLP_REQUEST_LIMITS.textBytes - budget.textBytes;
    const bytes = utf8Upto(text, left);
    if (bytes > left) return block('TEXT_TOO_LARGE');
    budget.textBytes += bytes;
    // guard: not called on an aborted signal; a result that arrives once it aborted is discarded.
    const r: unknown = await guard(signal, () => scanner.scan(text, { signal: signal as AbortSignalLike }));
    scanned += 1;
    if (typeof r !== 'object' || r === null) throw new TypeError('result');
    const { status, evidence } = r as { status?: unknown; evidence?: unknown };
    if (typeof evidence !== 'object' || evidence === null) throw new TypeError('result');
    const e = evidence as { detectorVersions?: unknown; skipped?: unknown; findingCount?: unknown; redactedRanges?: unknown };
    const versions = strings(e.detectorVersions, order.length);
    for (const v of versions) {
      if (!order.includes(v)) throw new TypeError('evidence');
      used.add(v);
    }
    for (const id of strings(e.skipped, order.length)) skipped.add(id);
    const found = count(e.findingCount);
    findingCount += found;
    budget.findings += found;
    if (status === 'blocked') {
      const reasonCode = (r as { reasonCode?: unknown }).reasonCode;
      if (typeof reasonCode !== 'string' || !BLOCK_CODES.has(reasonCode)) throw new TypeError('result');
      return block(reasonCode as DlpBlockReasonCode);
    }
    if (required?.some(d => !versions.includes(d.id + '@' + d.version))) return block('DETECTOR_FAILED');
    // The run's findings budget: over the total, nothing of them is used.
    if (budget.findings > DLP_REQUEST_LIMITS.findings) return block('TOO_MANY_FINDINGS');
    if (status === 'redact') {
      redactedRanges += count(e.redactedRanges);
      if (profile.direction === 'input') {
        return block('REDACT_IN_INPUT');
      }
      // The ranges are checked again by protector-json, against its own copy of the field.
      const ranges = (r as { ranges?: unknown }).ranges;
      if (!Array.isArray(ranges)) throw new TypeError('result');
      redactions.push(Object.freeze({ field, ranges: Object.freeze(ranges.map((x: unknown) => (Array.isArray(x) ? Object.freeze([x[0], x[1]] as const) : x))) as Redaction['ranges'] }));
      continue;
    }
    // `aborted` is only for an aborted signal, which guard has already turned into a Halt.
    if (status !== 'allow') throw new TypeError('result');
  }
  return Object.freeze({ status: 'clean', record: record(redactions.length > 0 ? 'redact' : 'allow'), redactions: Object.freeze(redactions) });
}

export type OutputSealed =
  | { readonly status: 'sealed'; readonly protected: ProtectionResult; readonly record: DlpRecord | undefined }
  | { readonly status: 'blocked'; readonly reasonCode: DlpBlockReasonCode; readonly record: DlpRecord };

/** Keep the original block, abort and evidence for enforcement. Only ranges go back to protection. */
export async function protectOutput(
  protection: CompiledProtection, decision: AuthorizationDecision, source: FieldSource,
  scanner: DlpScanner | undefined, signal: AbortSignalLike | undefined, budget: DlpBudget,
): Promise<OutputSealed> {
  if (scanner === undefined) return { status: 'sealed', protected: protectRead(protection, decision, source), record: undefined };
  const inspection: { run?: DlpRun; failure?: unknown } = {};
  const result = await protectRead(protection, decision, source, async (fields, mandatory) => {
    try {
      // An older structured protector without the flag retains the stricter requirement.
      const run = await runDlp(scanner, signal, fields, budget, protection.structured ? mandatory ?? true : undefined);
      inspection.run = run;
      if (run.status === 'blocked') return undefined;
      return {
        mask: scanner.profile.mask, redactions: run.redactions,
        detectorVersions: run.record.detectorVersions, findingCount: run.record.findingCount,
      };
    } catch (error) {
      inspection.failure = error;
      return undefined;
    }
  });
  if ('failure' in inspection) throw inspection.failure;
  const { run } = inspection;
  if (run?.status === 'blocked') return { status: 'blocked', reasonCode: run.reasonCode as DlpBlockReasonCode, record: run.record };
  return { status: 'sealed', protected: result, record: run?.record };
}
