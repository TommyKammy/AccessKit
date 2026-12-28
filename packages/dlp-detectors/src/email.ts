// The email detector (D2-02; 04 §3 "メール等", "自作する場合は固定・短い・計算量を制限できる演算だけ";
// ADR-008 Deterministic Protection; ADR-051). A hand-written scanner with no regex and no dependency.
//
// On the width-folded text (fold.ts: full-width ＠ and letters count as ASCII, offsets unchanged),
// for each `@` not inside an earlier finding:
//   - the local part: the run of RFC 5322 atext characters and dots just before it, at most 64,
//     without leading dots (a longer run is not an address: nothing is found there);
//   - the domain: the run of letters, digits, hyphens and dots just after it, at most 253, without
//     trailing dots and hyphens; at least two labels of 1-63 characters that do not start or end
//     with a hyphen, the last one letters only and at least two long.
// The finding covers the local part, the `@` and the domain. Work is at most 64 + 253 steps per
// `@`, so linear in the text. Quoted local parts, IP literals and internationalized domains are not
// detected (D2-03 measures recall).
import type { DetectionResult, DetectorContext, DetectorPort, Finding, RegisteredDetector } from '@accesskit-js/dlp';
import { sameLength, widthFold } from './fold.js';

export const EMAIL_DETECTOR_ID = 'email';
/** Changes whenever what the detector finds changes (ADR-049: findings carry it; profiles pin it). */
export const EMAIL_DETECTOR_VERSION = '1';
export const EMAIL_CLASSIFICATION = 'contact.email';

const MAX_LOCAL = 64;
const MAX_DOMAIN = 253;
const MAX_LABEL = 63;

const isAlpha = (c: number): boolean => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;
// RFC 5322 atext: ALPHA / DIGIT / "!#$%&'*+-/=?^_`{|}~", and the dot of a dot-atom.
const ATEXT = new Set([...'!#$%&\'*+-/=?^_`{|}~.'].map((ch) => ch.charCodeAt(0)));
const isLocal = (c: number): boolean => isAlpha(c) || isDigit(c) || ATEXT.has(c);
const isDomain = (c: number): boolean => isAlpha(c) || isDigit(c) || c === 0x2d || c === 0x2e;

/** The end of the valid domain of `t` that starts at index from, or -1. */
function domainEnd(t: string, from: number): number {
  let end = from;
  while (end < t.length && end - from < MAX_DOMAIN && isDomain(t.charCodeAt(end))) end++;
  if (end < t.length && end - from === MAX_DOMAIN && isDomain(t.charCodeAt(end))) return -1; // longer than a domain
  while (end > from && (t.charCodeAt(end - 1) === 0x2e || t.charCodeAt(end - 1) === 0x2d)) end--;
  let labels = 0;
  let labelStart = from;
  for (let i = from; i <= end; i++) {
    if (i < end && t.charCodeAt(i) !== 0x2e) continue;
    const len = i - labelStart;
    if (len < 1 || len > MAX_LABEL || t.charCodeAt(labelStart) === 0x2d || t.charCodeAt(i - 1) === 0x2d) return -1;
    labels++;
    if (i === end) {
      // The last label: letters only, two or more.
      if (len < 2) return -1;
      for (let j = labelStart; j < i; j++) if (!isAlpha(t.charCodeAt(j))) return -1;
    }
    labelStart = i + 1;
  }
  return labels >= 2 ? end : -1;
}

/** The email addresses of `text` as [start, end) UTF-16 ranges, in order and not overlapping. */
export function findEmails(text: string): [number, number][] {
  const t = sameLength(text, widthFold(text));
  const out: [number, number][] = [];
  let floor = 0; // nothing before this belongs to a new finding
  for (let at = t.indexOf('@'); at >= 0; at = t.indexOf('@', at + 1)) {
    if (at < floor) continue;
    let start = at;
    while (start > floor && at - start < MAX_LOCAL && isLocal(t.charCodeAt(start - 1))) start--;
    if (start > floor && at - start === MAX_LOCAL && isLocal(t.charCodeAt(start - 1))) continue; // longer than a local part
    while (start < at && t.charCodeAt(start) === 0x2e) start++;
    if (start === at || t.charCodeAt(at - 1) === 0x2e) continue;
    const end = domainEnd(t, at + 1);
    if (end < 0) continue;
    out.push([start, end]);
    floor = end;
    at = end - 1;
  }
  return out;
}

const port: DetectorPort = Object.freeze({
  async detect(text: string, _context: DetectorContext): Promise<DetectionResult> {
    if (typeof text !== 'string') return { status: 'unsupported', code: 'NOT_TEXT' };
    const findings: Finding[] = findEmails(text).map(([start, end]) => ({
      detectorId: EMAIL_DETECTOR_ID, detectorVersion: EMAIL_DETECTOR_VERSION, classification: EMAIL_CLASSIFICATION, start, end,
    }));
    return { status: 'ok', findings };
  },
});

/** The email detector, to register with a scanner (createScanner) under its fixed ID and version. */
export function emailDetector(): RegisteredDetector {
  return Object.freeze({ id: EMAIL_DETECTOR_ID, version: EMAIL_DETECTOR_VERSION, port });
}
