// UTF-16 helpers for the scanner, without TextEncoder (the package stays free of DOM and Node types).

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

/**
 * The UTF-8 byte length of a well-formed string, counting only until it exceeds `limit` (then
 * `limit + 1`); undefined if the string has a lone surrogate (not well-formed UTF-16).
 */
export function utf8LengthUpTo(text: string, limit: number): number | undefined {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (isHigh(c)) {
      if (i + 1 >= text.length || !isLow(text.charCodeAt(i + 1))) return undefined;
      bytes += 4;
      i++;
    } else if (isLow(c)) return undefined;
    else bytes += 3;
    if (bytes > limit) {
      // Past the limit, the rest still has to be well-formed for the answer to mean "too large".
      for (let j = i + 1; j < text.length; j++) {
        const d = text.charCodeAt(j);
        if (isHigh(d)) {
          if (j + 1 >= text.length || !isLow(text.charCodeAt(j + 1))) return undefined;
          j++;
        } else if (isLow(d)) return undefined;
      }
      return limit + 1;
    }
  }
  return bytes;
}

/** True if offset `i` falls between the two halves of a surrogate pair of `text`. */
export function splitsPair(text: string, i: number): boolean {
  return i > 0 && i < text.length && isHigh(text.charCodeAt(i - 1)) && isLow(text.charCodeAt(i));
}
