// The phone number detector (D2-02; 04 §3 "国内電話（libphonenumber-js、必要に応じ識別子形式の固定
// チェック）"; ADR-008, ADR-051).
//
// The detector finds the candidates itself and asks libphonenumber-js (pinned, min metadata) only
// whether a short candidate is a valid number. The library's own text search is not used: it builds
// one long candidate from several numbers and drops all of it when that fails, and it reads `,`,
// `;` and `x` as a pause or an extension, joining the next number's first digits to a finding and
// leaving the rest of that number unfound (measured in D2-02; a redact would leave digits showing).
//
// On a folded copy of the same length (offsets unchanged):
//   - width fold (full-width digits and punctuation as ASCII), dash variants (‐ ‑ ‒ – — ― − ー ｰ)
//     and tildes (~ ～ 〜) as `-`;
// the text is cut into runs of digit groups: a group is a maximal run of ASCII digits; two groups
// belong to one run when the gap between them is 1-3 characters of ` - . ( )` (a line break, a
// comma, a semicolon, a longer gap or any other character ends the run). A `+` just before a run's
// first group, or a `(` just before any group, belongs to the candidate that starts there.
// In each run, from its first group: the longest candidate (a sequence of whole groups) that passes
// the cheap check and that the library calls valid is a finding, and the search goes on after it;
// if none, it goes on from the next group (findings never overlap). The cheap check: with a `+`, 8-15 digits (E.164); without,
// a leading 0, a non-zero second digit and 10 or 11 digits (Japanese national numbers). So the
// library is called at most a few times per group: the work is linear in the text.
import type { DetectionResult, DetectorContext, DetectorPort, Finding, RegisteredDetector } from '@accesskit-js/dlp';
import { parsePhoneNumberFromString } from 'libphonenumber-js/min';
import { isRangeOf, sameLength, widthFold } from './fold.js';

export const PHONE_DETECTOR_ID = 'phone';
/** The detector's own revision and the library's version: findings carry it, profiles pin it. */
export const PHONE_DETECTOR_VERSION = '2+libphonenumber-js.1.13.17';
export const PHONE_CLASSIFICATION = 'contact.phone';

const DASHES: ReadonlySet<number> = new Set([0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212, 0x30fc, 0xff70, 0x7e, 0x301c]);
const GAP: ReadonlySet<number> = new Set([0x20, 0x2d, 0x2e, 0x28, 0x29]); // space - . ( )
const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;

/** The folded copy the detector scans: the same length as `text`. */
export function phoneFold(text: string): string {
  const w = widthFold(text);
  let out = '';
  let from = 0;
  for (let i = 0; i < w.length; i++) {
    const c = w.charCodeAt(i);
    if (DASHES.has(c)) {
      out += w.slice(from, i) + '-';
      from = i + 1;
    }
  }
  return sameLength(text, from === 0 ? w : out + w.slice(from));
}

interface Group {
  readonly start: number;
  readonly end: number;
}

/** True if the gap t[from, to) joins two digit groups into one run. */
function joins(t: string, from: number, to: number): boolean {
  if (to - from < 1 || to - from > 3) return false;
  for (let i = from; i < to; i++) if (!GAP.has(t.charCodeAt(i))) return false;
  return true;
}

/** The runs of digit groups of `t`. */
function runsOf(t: string): Group[][] {
  const runs: Group[][] = [];
  let run: Group[] = [];
  let i = 0;
  while (i < t.length) {
    if (!isDigit(t.charCodeAt(i))) {
      i++;
      continue;
    }
    const start = i;
    while (i < t.length && isDigit(t.charCodeAt(i))) i++;
    const g = { start, end: i };
    const last = run[run.length - 1];
    if (last !== undefined && !joins(t, last.end, g.start)) {
      runs.push(run);
      run = [];
    }
    run.push(g);
  }
  if (run.length > 0) runs.push(run);
  return runs;
}

const digitsOf = (t: string, from: number, to: number): string => {
  let d = '';
  for (let i = from; i < to; i++) if (isDigit(t.charCodeAt(i))) d += t[i];
  return d;
};

/** The cheap check on a candidate's digits, before the library is asked. */
function plausible(digits: string, plus: boolean): boolean {
  if (plus) return digits.length >= 8 && digits.length <= 15;
  // A national number: 0 then a non-zero digit (00 is the international call prefix).
  return digits.charCodeAt(0) === 0x30 && digits.charCodeAt(1) !== 0x30 && (digits.length === 10 || digits.length === 11);
}

/** True if the library calls `candidate` a valid number (Japan as the default country). */
function valid(candidate: string): boolean {
  const n = parsePhoneNumberFromString(candidate, 'JP');
  return n !== undefined && n.isValid();
}

/** The phone numbers of `text` as [start, end) UTF-16 ranges, in order and not overlapping. */
export function findPhones(text: string): [number, number][] {
  const t = phoneFold(text);
  const out: [number, number][] = [];
  for (const run of runsOf(t)) {
    let i = 0;
    while (i < run.length) {
      const first = run[i] as Group;
      // A `+` or `(` right before the group belongs to the candidate (a `+` only at a run's start).
      const before = first.start > 0 ? t.charCodeAt(first.start - 1) : -1;
      const plus = i === 0 && before === 0x2b;
      const start = plus || before === 0x28 ? first.start - 1 : first.start;
      let found = -1;
      let digits = 0;
      for (let j = i; j < run.length; j++) {
        const g = run[j] as Group;
        digits += g.end - g.start;
        if (digits > 15) break;
        const d = digitsOf(t, first.start, g.end);
        if (plausible(d, plus) && valid(t.slice(start, g.end))) found = j;
      }
      if (found < 0) {
        i++;
        continue;
      }
      out.push([start, (run[found] as Group).end]);
      i = found + 1;
    }
  }
  return out;
}

const port: DetectorPort = Object.freeze({
  async detect(text: string, _context: DetectorContext): Promise<DetectionResult> {
    if (typeof text !== 'string') return { status: 'unsupported', code: 'NOT_TEXT' };
    let ranges: [number, number][];
    try {
      ranges = findPhones(text);
    } catch {
      return { status: 'error', code: 'LIBRARY_ERROR' };
    }
    // Every range is checked against the text before it is reported (04 §3: a mismatch is an error).
    if (ranges.some(([s, e]) => !isRangeOf(text, s, e))) return { status: 'error', code: 'OFFSET_MISMATCH' };
    const findings: Finding[] = ranges.map(([start, end]) => ({
      detectorId: PHONE_DETECTOR_ID, detectorVersion: PHONE_DETECTOR_VERSION, classification: PHONE_CLASSIFICATION, start, end,
    }));
    return { status: 'ok', findings };
  },
});

/** The phone number detector, to register with a scanner (createScanner) under its fixed ID and version. */
export function phoneDetector(): RegisteredDetector {
  return Object.freeze({ id: PHONE_DETECTOR_ID, version: PHONE_DETECTOR_VERSION, port });
}
