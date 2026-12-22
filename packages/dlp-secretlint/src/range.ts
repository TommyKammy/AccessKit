// ADR-071: internal to Secretlint. The UTF-16 contract is shared with the phone detector.
const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

/**
 * True if [start, end) is a non-empty range of `text` with integer ends that splits no surrogate
 * pair: the check an adapter makes on a range it got from a library before reporting it (04 §3
 * "surrogate split・範囲外・不一致はerror").
 */
export function isRangeOf(text: string, start: unknown, end: unknown): boolean {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return false;
  const s = start as number;
  const e = end as number;
  if (s < 0 || e <= s || e > text.length) return false;
  const splits = (i: number): boolean => i > 0 && i < text.length && isHigh(text.charCodeAt(i - 1)) && isLow(text.charCodeAt(i));
  return !splits(s) && !splits(e);
}
