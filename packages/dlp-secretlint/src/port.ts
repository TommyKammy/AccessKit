// The port of the Secretlint detector (ADR-052), apart from the library: `lint` is the call into
// @secretlint/core (index.ts), so that every answer of the library, a throw and a wrong result
// included, can be tested. Not exported by the package.
import type { AbortSignalLike, DetectionResult, DetectorContext, DetectorPort, Finding } from '@accesskit/dlp';
import { isRangeOf } from '@accesskit/dlp-detectors/offsets';

export const SECRETLINT_DETECTOR_ID = 'secretlint';
/** One classification for every rule: a profile decides on secrets, not on vendors. */
export const SECRETLINT_CLASSIFICATION = 'secret.credential';

const aborted = (signal: AbortSignalLike | undefined): boolean => signal !== undefined && signal.aborted === true;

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
 * The detector port over `lint`. Only each message's rule ID and range are read; a rule outside
 * `ruleIds`, a range that is not one of the text, a result without messages or a throw is an error
 * (04 §3). The signal is checked before and after the lint.
 */
export function portOf(lint: (text: string) => Promise<unknown>, ruleIds: readonly string[], version: string): DetectorPort {
  const rules: ReadonlySet<string> = new Set(ruleIds);
  return Object.freeze({
    async detect(text: string, _context: DetectorContext, signal: AbortSignalLike): Promise<DetectionResult> {
      if (typeof text !== 'string') return { status: 'unsupported', code: 'NOT_TEXT' };
      if (aborted(signal)) return { status: 'timeout', code: 'ABORTED' };
      let result: unknown;
      try {
        result = await lint(text);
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
