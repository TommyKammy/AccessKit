// ADR-071: code point conversion for the test-only Presidio adapter.
const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

/**
 * The UTF-16 range of the code point range [start, end) of `text` (for a library that counts code
 * points), or undefined if it is not a range of `text`. Exact: each code point is one or two units.
 */
export function codePointRangeToUtf16(text: string, start: number, end: number): readonly [number, number] | undefined {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) return undefined;
  let cp = 0;
  let s: number | undefined;
  for (let i = 0; i <= text.length; ) {
    if (cp === start) s = i;
    if (cp === end) return s === undefined ? undefined : [s, i];
    if (i === text.length) break;
    i += isHigh(text.charCodeAt(i)) && i + 1 < text.length && isLow(text.charCodeAt(i + 1)) ? 2 : 1;
    cp++;
  }
  return undefined;
}
