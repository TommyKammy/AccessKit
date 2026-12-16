// The port of the Secretlint detector (ADR-052), apart from the library: `lint` is the call into
// @secretlint/core (index.ts), so that every answer of the library, a throw and a wrong result
// included, can be tested. Not exported by the package.
import type { AbortSignalLike, DetectionResult, DetectorContext, DetectorPort, Finding } from '@accesskit/dlp';
import { isRangeOf } from '@accesskit/dlp-detectors/offsets';

export const SECRETLINT_DETECTOR_ID = 'secretlint';
/** One classification for every rule: a profile decides on secrets, not on vendors. */
export const SECRETLINT_CLASSIFICATION = 'secret.credential';

const aborted = (signal: AbortSignalLike | undefined): boolean => signal !== undefined && signal.aborted === true;

/** Every letter that is not an ASCII letter (kana, kanji, hangul, full-width and accented letters, …). */
const NON_ASCII_LETTER = /(?![A-Za-z])\p{L}/gu;

/**
 * The copy of the text that Secretlint lints (D2-02d, ADR-052): every letter that is not an ASCII
 * letter replaced by spaces, one per UTF-16 code unit, so that the copy has the same length and every
 * range in it is the same range of the text. Most rules start with `(?<!\p{L})` (a token glued to
 * a word is not one), and in Japanese a word is not separated by spaces: without the copy, a token
 * directly after a kana or kanji is never reported (D2-03a §4). Replacing a letter by a space only
 * removes that guard before a token; nothing else of the text changes.
 */
export function lintCopyOf(text: string): string {
  return text.replace(NON_ASCII_LETTER, (m) => ' '.repeat(m.length));
}

/** The [start, end) UTF-16 ranges of a lint result's messages, or the code of the error the result is. */
function rangesOf(text: string, result: unknown, rules: ReadonlySet<string>): [number, number][] | string {
  const messages = (result as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages)) return 'LIBRARY_ERROR';
  const out: [number, number][] = [];
  for (const m of messages as unknown[]) {
    const ruleId = (m as { ruleId?: unknown } | null)?.ruleId;
    if (typeof ruleId !== 'string' || !rules.has(ruleId)) return 'UNEXPECTED_RULE';
    const range = (m as { range?: unknown }).range;
    if (!Array.isArray(range) || range.length !== 2 || !isRangeOf(text, range[0], range[1])) return 'OFFSET_MISMATCH';
    out.push([range[0] as number, range[1] as number]);
  }
  return out;
}

/**
 * The detector port over `lint`. `lint` gets the copy of the text (`lintCopyOf`), never the text;
 * the ranges it reports are checked against the text. Only each message's rule ID and range are
 * read; a rule outside `ruleIds`, a range that is not one of the text, a result without messages or
 * a throw is an error (04 §3). The signal is checked before and after the lint.
 */
export function portOf(lint: (text: string) => Promise<unknown>, ruleIds: readonly string[], version: string): DetectorPort {
  const rules: ReadonlySet<string> = new Set(ruleIds);
  return Object.freeze({
    async detect(text: string, _context: DetectorContext, signal: AbortSignalLike): Promise<DetectionResult> {
      if (typeof text !== 'string') return { status: 'unsupported', code: 'NOT_TEXT' };
      if (aborted(signal)) return { status: 'timeout', code: 'ABORTED' };
      let result: unknown;
      try {
        result = await lint(lintCopyOf(text));
      } catch {
        return { status: 'error', code: 'LIBRARY_ERROR' };
      }
      if (aborted(signal)) return { status: 'timeout', code: 'ABORTED' };
      const ranges = rangesOf(text, result, rules);
      if (typeof ranges === 'string') return { status: 'error', code: ranges };
      const findings: Finding[] = ranges.map(([start, end]) => ({
        detectorId: SECRETLINT_DETECTOR_ID, detectorVersion: version, classification: SECRETLINT_CLASSIFICATION, start, end,
      }));
      return { status: 'ok', findings };
    },
  });
}
