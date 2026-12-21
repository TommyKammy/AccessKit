// UTF-8 encoding of the sealed response (04 §2.5). Pure code: the package uses no DOM or Node API
// (no TextEncoder in its type environment), and the output must be exactly what is measured.

/**
 * The UTF-8 bytes of `s`, or undefined if `s` holds a lone surrogate or needs more than `max`
 * bytes. Measures first and stops early, so nothing over the limit is ever allocated.
 */
export function encodeUtf8(s: string, max: number): Uint8Array | undefined {
  if (s.length > max) return undefined; // every UTF-16 unit takes at least one byte
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      const d = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (d < 0xdc00 || d > 0xdfff) return undefined;
      n += 4;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) return undefined;
    else n += 3;
    if (n > max) return undefined;
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (let i = 0; i < s.length; i++) {
    let cp = s.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      cp = 0x10000 + ((cp - 0xd800) << 10) + (s.charCodeAt(i + 1) - 0xdc00);
      i++;
    }
    if (cp < 0x80) out[o++] = cp;
    else if (cp < 0x800) {
      out[o++] = 0xc0 | (cp >> 6);
      out[o++] = 0x80 | (cp & 0x3f);
    } else if (cp < 0x10000) {
      out[o++] = 0xe0 | (cp >> 12);
      out[o++] = 0x80 | ((cp >> 6) & 0x3f);
      out[o++] = 0x80 | (cp & 0x3f);
    } else {
      out[o++] = 0xf0 | (cp >> 18);
      out[o++] = 0x80 | ((cp >> 12) & 0x3f);
      out[o++] = 0x80 | ((cp >> 6) & 0x3f);
      out[o++] = 0x80 | (cp & 0x3f);
    }
  }
  return out;
}

/** UTF-8 length of JSON.stringify of the string `s` (QuoteJSONString), or undefined once above `max`. */
function quotedLength(s: string, max: number): number | undefined {
  if (s.length + 2 > max) return undefined; // every UTF-16 unit takes at least one byte
  let n = 2;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x22 || c === 0x5c || c === 0x08 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d) n += 2; // \" \\ \b \t \n \f \r
    else if (c < 0x20) n += 6; // \u00XX
    else if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      const d = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i++;
      } else n += 6; // a lone surrogate is escaped as \uXXXX
    } else if (c >= 0xdc00 && c <= 0xdfff) n += 6;
    else n += 3;
    if (n > max) return undefined;
  }
  return n;
}

export type Json = null | string | number | boolean | Json[] | { [key: string]: Json };

/** Count escaped keys, scalars and punctuation before serializing the validated snapshot. */
export function jsonUtf8Length(value: Json, max: number): number | undefined {
  if (max < 1) return undefined;
  if (typeof value === 'string') return quotedLength(value, max);
  if (value === null || typeof value !== 'object') {
    const size = String(value).length;
    return size > max ? undefined : size;
  }
  const array = Array.isArray(value);
  let size = 2;
  for (const key of Object.keys(value)) {
    if (size > 2) size++;
    if (!array) {
      const k = quotedLength(key, max - size);
      if (k === undefined) return undefined;
      size += k + 1;
    }
    const n = jsonUtf8Length((value as Record<string, Json>)[key]!, max - size);
    if (n === undefined) return undefined;
    size += n;
  }
  return size <= max ? size : undefined;
}
