// Normalization of the fixed detectors (04 §3 "Unicode正規化は検査方式ごとに仕様化し、offsetを原文へ
// 戻せない場合はredactでなくblock"; ADR-051). Each fold replaces one UTF-16 code unit by one code
// unit and never changes the length, so an offset found in the folded text is the same offset in
// the scanned text: no offset map is needed and nothing can fail to map back. A normalization that
// changes lengths (NFKC, case folding with expansions) is not used.

/**
 * Full-width ASCII forms (U+FF01-U+FF5E) to ASCII (U+0021-U+007E), and the ideographic space
 * (U+3000) to a space. Everything else, surrogates included, is kept as it is.
 */
export function widthFold(text: string): string {
  let out = '';
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    let d = c;
    if (c >= 0xff01 && c <= 0xff5e) d = c - 0xfee0;
    else if (c === 0x3000) d = 0x20;
    if (d !== c) {
      out += text.slice(from, i) + String.fromCharCode(d);
      from = i + 1;
    }
  }
  return from === 0 ? text : out + text.slice(from);
}

/** `fold` as a 1:1 map of code units: the same length, or a thrown Error (a bug, never a silent shift). */
export function sameLength(text: string, folded: string): string {
  if (folded.length !== text.length) throw new Error('fold changed the length');
  return folded;
}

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
