// The scanner (04 §3; ADR-008, ADR-049; INV-16; S09, S11): runs a profile's detectors on one text and
// combines their results into one effect.
//
// 1. The text: a well-formed UTF-16 string of at most DLP_LIMITS.textBytes UTF-8 bytes, or the scan is
//    blocked before any detector runs (04 §5: over the limit, block, never truncate).
// 2. The detectors run, at most DLP_LIMITS.concurrency at a time, with the host's signal (the host
//    owns the deadline; the scanner keeps no timer). Each result is checked against the text and the
//    detector's registered ID and version and copied; a result of another shape, a throw or a
//    rejection is a failure of that detector (`invalid` / `error`). A result that arrives after the
//    signal aborted is discarded.
// 3. Combination, in this order:
//    - a required detector that did not answer `ok` (error, timeout, unsupported, invalid, or not
//      run because of the deadline): blocked, DETECTOR_FAILED;
//    - an optional detector that did not answer `ok`: skipped, recorded in the evidence and counted;
//    - more findings than DLP_LIMITS.findings: blocked;
//    - a finding whose classification the profile does not name: blocked;
//    - a finding whose effect is block: blocked (the whole text, never a part);
//    - findings whose effect is redact: their ranges are merged (overlapping or touching ranges
//      become one) and each merged range is replaced by the profile's mask, giving a new text;
//    - otherwise allow, with the text as it was.
//    A signal aborted for any reason other than a deadline (its reason is not a TimeoutError) gives
//    `aborted`: nothing is delivered.
// 4. The evidence holds the profile, the outcome, each detector's status and counts, never the text,
//    a range, a classification the profile does not name or a detector's code. Metrics (dlp_result per
//    detector, protection_blocked) are sent before the result is returned; a port that throws or
//    rejects changes nothing but a counter in the evidence.

import type { AbortSignalLike, DetectorContext, Finding, RegisteredDetector } from './detector.js';
import { CLASSIFICATION, DLP_LIMITS, isCompiledDlpProfile, LABEL, type CompiledDlpProfile, type DlpEffect } from './profile.js';
import { splitsPair, utf8LengthUpTo } from './text.js';

/** How a detector's part of a scan ended. */
export type DetectorStatus = 'ok' | 'error' | 'timeout' | 'unsupported' | 'invalid' | 'not_run';

export type DlpReasonCode =
  | 'INVALID_TEXT'
  | 'TEXT_TOO_LARGE'
  | 'DETECTOR_FAILED'
  | 'TOO_MANY_FINDINGS'
  | 'UNKNOWN_CLASSIFICATION'
  | 'BLOCK_FINDING'
  | 'ABORTED';

export interface DlpDetectorRecord {
  readonly id: string;
  readonly version: string;
  readonly required: boolean;
  readonly status: DetectorStatus;
  /** Findings it returned (0 unless `ok`). */
  readonly findingCount: number;
}

/** What a scan did, without the text, a range or anything a detector said beyond its status. */
export interface DlpEvidence {
  readonly profileId: string;
  readonly revision: number;
  readonly direction: 'input' | 'output';
  readonly outcome: 'allow' | 'redact' | 'blocked' | 'aborted';
  readonly reasonCode?: DlpReasonCode;
  /** `<id>@<version>` of each detector whose result was used. */
  readonly detectorVersions: readonly string[];
  readonly detectors: readonly DlpDetectorRecord[];
  /** Optional detectors that did not answer `ok` (the scan went on without them). */
  readonly skipped: readonly string[];
  /** Findings of the detectors whose result was used. */
  readonly findingCount: number;
  /** Findings by the effect the profile gives their classification (none for an unknown one). */
  readonly effects: Readonly<Record<DlpEffect, number>>;
  /** Merged ranges replaced by the mask. */
  readonly redactedRanges: number;
  /** Metrics port calls that threw or rejected. */
  readonly metricsErrors: number;
}

/** A merged half-open UTF-16 range of the scanned text that a redact result replaced by the mask. */
export type DlpRange = readonly [start: number, end: number];

export type DlpScanResult =
  | { readonly status: 'allow'; readonly text: string; readonly evidence: DlpEvidence }
  /**
   * `text` is the scanned text with each of `ranges` (merged, sorted, of the scanned text) replaced
   * by the profile's mask. The ranges are for the caller that applies the same redaction to its own
   * copy (enforcement); they are never in the evidence.
   */
  | { readonly status: 'redact'; readonly text: string; readonly ranges: readonly DlpRange[]; readonly evidence: DlpEvidence }
  | { readonly status: 'blocked'; readonly reasonCode: Exclude<DlpReasonCode, 'ABORTED'>; readonly evidence: DlpEvidence }
  | { readonly status: 'aborted'; readonly reasonCode: 'ABORTED'; readonly evidence: DlpEvidence };

/** The counters a scan sends (contracts/11 §3 names). Labels are fixed codes and the profile's ID. */
export interface DlpMetricsPort {
  increment(
    name: 'dlp_result' | 'protection_blocked',
    labels: Readonly<{ outcome?: string; reasonCode?: string; detectorId?: string; profileId?: string }>,
  ): void;
}

export interface DlpScanner {
  /** The compiled profile the scanner was made with (its direction, detectors, mask). */
  readonly profile: CompiledDlpProfile;
  /** Scans one text. `signal` is required: it carries the host's deadline. Never rejects for a detector's behaviour. */
  scan(text: unknown, options: { readonly signal: AbortSignalLike }): Promise<DlpScanResult>;
}

interface Outcome {
  status: DetectorStatus;
  findings: readonly Finding[];
  /** Findings returned (more than `findings` holds when over the limit). */
  count: number;
}

const FINDING_KEYS = ['detectorId', 'detectorVersion', 'classification', 'start', 'end', 'score'];
const FAILED: ReadonlySet<string> = new Set(['error', 'timeout', 'unsupported']);

function isSignal(s: unknown): s is AbortSignalLike {
  return typeof s === 'object' && s !== null
    && typeof (s as AbortSignalLike).addEventListener === 'function' && typeof (s as AbortSignalLike).removeEventListener === 'function';
}

/** Why the signal stopped the scan: a deadline (TimeoutError) or a cancel. */
function haltOf(signal: AbortSignalLike): 'timeout' | 'cancel' | undefined {
  if (!signal.aborted) return undefined;
  const r = signal.reason;
  return typeof r === 'object' && r !== null && (r as { name?: unknown }).name === 'TimeoutError' ? 'timeout' : 'cancel';
}

const ABORTED = Symbol('aborted');

/** `p`, or ABORTED as soon as the signal aborts; the listener is removed either way. */
function untilAbort<T>(p: Promise<T>, signal: AbortSignalLike): Promise<T | typeof ABORTED> {
  if (signal.aborted) return Promise.resolve(ABORTED);
  return new Promise((resolve) => {
    let done = false;
    const onAbort = (): void => {
      if (done) return;
      done = true;
      resolve(ABORTED);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const settle = (v: T | typeof ABORTED): void => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', onAbort);
      resolve(signal.aborted ? ABORTED : v);
    };
    // The callers pass a promise that never rejects.
    p.then(settle, () => undefined);
  });
}

/** A plain object (Object.prototype or null prototype) whose own properties are all data properties with string keys. */
function plain(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const k of Reflect.ownKeys(v)) {
    if (typeof k !== 'string') return false;
    const d = Object.getOwnPropertyDescriptor(v, k);
    if (d === undefined || !('value' in d) || !d.enumerable) return false;
  }
  return true;
}

/** A detector's result checked and copied, or its failure status. Never throws. */
function checkResult(r: unknown, d: RegisteredDetector, text: string): Outcome {
  const fail = (status: DetectorStatus): Outcome => ({ status, findings: [], count: 0 });
  try {
    if (!plain(r)) return fail('invalid');
    const status = r['status'];
    if (typeof status === 'string' && FAILED.has(status)) {
      const keys = Object.keys(r);
      if (keys.length !== 2 || typeof r['code'] !== 'string') return fail('invalid');
      return fail(status as DetectorStatus);
    }
    if (status !== 'ok' || Object.keys(r).length !== 2) return fail('invalid');
    const list = r['findings'];
    if (!Array.isArray(list) || Object.getPrototypeOf(list) !== Array.prototype) return fail('invalid');
    // Over the limit: kept as `ok` with its count, so the combination blocks (TOO_MANY_FINDINGS)
    // without reading the rest.
    if (list.length > DLP_LIMITS.findings) return { status: 'ok', findings: [], count: list.length };
    const out: Finding[] = [];
    for (let i = 0; i < list.length; i++) {
      const slot = Object.getOwnPropertyDescriptor(list, i);
      if (slot === undefined || !('value' in slot)) return fail('invalid');
      const f: unknown = slot.value;
      if (!plain(f)) return fail('invalid');
      const keys = Object.keys(f);
      if (keys.some((k) => !FINDING_KEYS.includes(k))) return fail('invalid');
      const { detectorId, detectorVersion, classification, start, end, score } = f;
      if (detectorId !== d.id || detectorVersion !== d.version) return fail('invalid');
      if (typeof classification !== 'string' || classification.length > 64) return fail('invalid');
      if (typeof start !== 'number' || typeof end !== 'number' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return fail('invalid');
      if (start < 0 || end <= start || end > text.length || splitsPair(text, start) || splitsPair(text, end)) return fail('invalid');
      if (score !== undefined && (typeof score !== 'number' || !Number.isFinite(score))) return fail('invalid');
      out.push(Object.freeze(score === undefined
        ? { detectorId: d.id, detectorVersion: d.version, classification, start, end }
        : { detectorId: d.id, detectorVersion: d.version, classification, start, end, score }));
    }
    return { status: 'ok', findings: out, count: out.length };
  } catch {
    return fail('invalid');
  }
}

/** Merged half-open ranges (overlapping or touching ranges become one), sorted. */
export function mergeRanges(ranges: readonly (readonly [number, number])[]): [number, number][] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const [s, e] of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  return merged;
}

/**
 * A scanner for a compiled profile and the detectors it names, registered with the same ID and
 * version (exactly those). Throws a TypeError for a configuration that does not match (never at scan time).
 */
export function createScanner(profile: CompiledDlpProfile, detectors: readonly RegisteredDetector[], options: { readonly metrics?: DlpMetricsPort } = {}): DlpScanner {
  if (!isCompiledDlpProfile(profile)) throw new TypeError('profile: a profile made by compileDlpProfile');
  if (!Array.isArray(detectors) || detectors.length !== profile.detectors.length) throw new TypeError('detectors: exactly the detectors the profile names');
  const bound = profile.detectors.map((p) => {
    const d = detectors.find((x) => x?.id === p.id);
    if (d === undefined || d.version !== p.version || typeof d.port?.detect !== 'function' || !LABEL.test(d.id)) {
      throw new TypeError(`detectors: ${p.id}@${p.version} is not registered with that ID and version`);
    }
    return Object.freeze({ spec: p, detector: Object.freeze({ id: d.id, version: d.version, port: d.port }) });
  });
  const metrics = options.metrics;
  if (metrics !== undefined && typeof metrics?.increment !== 'function') throw new TypeError('metrics: a DlpMetricsPort');
  const context: DetectorContext = Object.freeze({ direction: profile.direction, profileId: profile.profileId });

  return Object.freeze({
    profile,
    async scan(text: unknown, scanOptions: { readonly signal: AbortSignalLike }): Promise<DlpScanResult> {
      const signal = scanOptions?.signal;
      if (!isSignal(signal)) throw new TypeError('signal: an AbortSignal (the host\'s deadline)');
      const outcomes: Outcome[] = bound.map(() => ({ status: 'not_run', findings: [], count: 0 }));
      let metricsErrors = 0;
      const send = (name: 'dlp_result' | 'protection_blocked', labels: Readonly<Record<string, string>>): void => {
        if (metrics === undefined) return;
        try {
          const r: unknown = metrics.increment(name, Object.freeze({ ...labels, profileId: profile.profileId }));
          if (typeof (r as PromiseLike<unknown> | undefined)?.then === 'function') {
            (r as Promise<unknown>).then(undefined, () => undefined);
          }
        } catch {
          metricsErrors++;
        }
      };
      const emit = (outcome: DlpEvidence['outcome'], reasonCode: DlpReasonCode | undefined): void => {
        for (let i = 0; i < bound.length; i++) {
          if (outcomes[i]!.status !== 'not_run') send('dlp_result', { detectorId: bound[i]!.spec.id, outcome: outcomes[i]!.status });
        }
        if (outcome === 'blocked' && reasonCode !== undefined) send('protection_blocked', { reasonCode });
      };
      const evidence = (outcome: DlpEvidence['outcome'], reasonCode: DlpReasonCode | undefined, extra: { effects?: Record<DlpEffect, number>; redactedRanges?: number } = {}): DlpEvidence => {
        const used = outcomes.map((o, i) => [o, bound[i]!] as const).filter(([o]) => o.status === 'ok');
        return Object.freeze({
          profileId: profile.profileId,
          revision: profile.revision,
          direction: profile.direction,
          outcome,
          ...(reasonCode === undefined ? {} : { reasonCode }),
          detectorVersions: Object.freeze(used.map(([, b]) => `${b.spec.id}@${b.spec.version}`)),
          detectors: Object.freeze(bound.map((b, i) => Object.freeze({
            id: b.spec.id, version: b.spec.version, required: b.spec.required, status: outcomes[i]!.status, findingCount: outcomes[i]!.count,
          }))),
          skipped: Object.freeze(bound.filter((b, i) => !b.spec.required && outcomes[i]!.status !== 'ok').map((b) => b.spec.id)),
          findingCount: used.reduce((n, [o]) => n + o.count, 0),
          effects: Object.freeze(extra.effects ?? { block: 0, redact: 0, allow: 0 }),
          redactedRanges: extra.redactedRanges ?? 0,
          metricsErrors,
        });
      };
      const finish = (outcome: DlpEvidence['outcome'], reasonCode: DlpReasonCode | undefined, extra?: { effects?: Record<DlpEffect, number> }): DlpEvidence => {
        emit(outcome, reasonCode);
        return evidence(outcome, reasonCode, extra);
      };
      const blocked = (reasonCode: Exclude<DlpReasonCode, 'ABORTED'>, extra?: { effects?: Record<DlpEffect, number> }): DlpScanResult =>
        Object.freeze({ status: 'blocked', reasonCode, evidence: finish('blocked', reasonCode, extra) });
      const aborted = (): DlpScanResult => Object.freeze({ status: 'aborted', reasonCode: 'ABORTED', evidence: evidence('aborted', 'ABORTED') });

      // 1. The text.
      if (typeof text !== 'string') return blocked('INVALID_TEXT');
      const bytes = utf8LengthUpTo(text, DLP_LIMITS.textBytes);
      if (bytes === undefined) return blocked('INVALID_TEXT');
      if (bytes > DLP_LIMITS.textBytes) return blocked('TEXT_TOO_LARGE');

      // 2. The detectors, at most DLP_LIMITS.concurrency at a time.
      let next = 0;
      const worker = async (): Promise<void> => {
        while (next < bound.length) {
          const i = next++;
          const b = bound[i]!;
          const halt = haltOf(signal);
          if (halt !== undefined) {
            outcomes[i] = { status: halt === 'timeout' ? 'timeout' : 'not_run', findings: [], count: 0 };
            continue;
          }
          let p: Promise<unknown>;
          try {
            p = Promise.resolve(b.detector.port.detect(text, context, signal));
          } catch {
            outcomes[i] = { status: 'error', findings: [], count: 0 };
            continue;
          }
          const settled = await untilAbort(p.then((r) => ({ r }), () => ({ thrown: true as const })), signal);
          if (settled === ABORTED) {
            outcomes[i] = { status: haltOf(signal) === 'timeout' ? 'timeout' : 'not_run', findings: [], count: 0 };
          } else if ('thrown' in settled) {
            outcomes[i] = { status: 'error', findings: [], count: 0 };
          } else {
            outcomes[i] = checkResult(settled.r, b.detector, text);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(DLP_LIMITS.concurrency, bound.length) }, () => worker()));

      if (haltOf(signal) === 'cancel') {
        emit('aborted', 'ABORTED');
        return aborted();
      }

      // 3. Combination.
      if (bound.some((b, i) => b.spec.required && outcomes[i]!.status !== 'ok')) return blocked('DETECTOR_FAILED');
      const ok = outcomes.filter((o) => o.status === 'ok');
      if (ok.reduce((n, o) => n + o.count, 0) > DLP_LIMITS.findings) return blocked('TOO_MANY_FINDINGS');
      const findings = ok.flatMap((o) => o.findings);
      const effects: Record<DlpEffect, number> = { block: 0, redact: 0, allow: 0 };
      let unknown = false;
      for (const f of findings) {
        const e = CLASSIFICATION.test(f.classification) ? profile.effectOf(f.classification) : undefined;
        if (e === undefined) unknown = true;
        else effects[e]++;
      }
      if (unknown) return blocked('UNKNOWN_CLASSIFICATION', { effects });
      if (effects.block > 0) return blocked('BLOCK_FINDING', { effects });
      // The metrics are host code and may cancel the scan: check again before returning any text.
      emit(effects.redact === 0 ? 'allow' : 'redact', undefined);
      if (haltOf(signal) === 'cancel') return aborted();
      if (effects.redact === 0) {
        return Object.freeze({ status: 'allow', text, evidence: evidence('allow', undefined, { effects }) });
      }
      const ranges = mergeRanges(findings.filter((f) => profile.effectOf(f.classification) === 'redact').map((f) => [f.start, f.end] as const));
      let out = '';
      let at = 0;
      for (const [s, e] of ranges) {
        out += text.slice(at, s) + profile.mask;
        at = e;
      }
      out += text.slice(at);
      return Object.freeze({
        status: 'redact', text: out, ranges: Object.freeze(ranges.map((r) => Object.freeze([r[0], r[1]] as const))),
        evidence: evidence('redact', undefined, { effects, redactedRanges: ranges.length }),
      });
    },
  });
}
