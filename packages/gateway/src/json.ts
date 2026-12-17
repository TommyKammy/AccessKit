/**
 * Strict JSON for request bodies (ADR-059 §4, §5; 05 §1 "重複キーは境界で拒否する").
 *
 * The bytes are decoded as fatal UTF-8 (a BOM is kept, so JSON.parse refuses it), then scanned once
 * for duplicate keys, depth and the number of values, then parsed with JSON.parse. The scan runs
 * first, so a deeply nested body never reaches JSON.parse; it refuses anything it cannot follow, and
 * JSON.parse refuses anything else that is not JSON.
 *
 * Depth and values are counted as in the reference host (04 §5): the top value has depth 1, a
 * member or element one more than its container, and every value (containers and scalars, not keys)
 * counts once. Keys are compared after JSON.parse of the key's own text, so "a" and "a" are the
 * same key (the reference host's hasDuplicateKeys, promoted: ADR-059 decision 4).
 */

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export interface JsonLimits {
  readonly maxDepth: number;
  readonly maxNodes: number;
}

export type JsonResult =
  | { readonly status: 'ok'; readonly value: JsonValue }
  | { readonly status: 'invalid' };

const INVALID: JsonResult = Object.freeze({ status: 'invalid' });
const QUOTE = 0x22;
const BACKSLASH = 0x5c;

/** The end index (exclusive) of the string starting at `start` (a quote), or -1 if it never ends. */
function stringEnd(text: string, start: number): number {
  let j = start + 1;
  while (j < text.length) {
    const c = text.charCodeAt(j);
    if (c === QUOTE) return j + 1;
    j += c === BACKSLASH ? 2 : 1;
  }
  return -1;
}

const SCALAR_START = /[-0-9tfn]/;
const SCALAR_PART = /[-+.0-9A-Za-z]/;

/**
 * True if the text has no duplicate key, no value deeper than maxDepth and at most maxNodes values.
 * False also for structure the scan cannot follow (an unterminated string, an unbalanced bracket).
 */
export function withinJsonLimits(text: string, limits: JsonLimits): boolean {
  // One entry per open container: the keys seen so far for an object, null for an array.
  const stack: (Set<string> | null)[] = [];
  let expectKey = false;
  let nodes = 0;
  const value = (): boolean => ++nodes <= limits.maxNodes && stack.length + 1 <= limits.maxDepth;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"') {
      const end = stringEnd(text, i);
      if (end < 0) return false;
      const top = stack[stack.length - 1];
      if (expectKey && top instanceof Set) {
        let key: unknown;
        try {
          key = JSON.parse(text.slice(i, end));
        } catch {
          return false;
        }
        if (typeof key !== 'string' || top.has(key)) return false;
        top.add(key);
        expectKey = false;
      } else if (!value()) return false;
      i = end;
      continue;
    }
    if (ch === '{' || ch === '[') {
      if (!value()) return false;
      stack.push(ch === '{' ? new Set() : null);
      expectKey = ch === '{';
    } else if (ch === '}' || ch === ']') {
      const top = stack.pop();
      if (top === undefined || (ch === '}') !== (top instanceof Set)) return false;
      expectKey = false;
    } else if (ch === ',') {
      expectKey = stack[stack.length - 1] instanceof Set;
    } else if (SCALAR_START.test(ch)) {
      if (!value()) return false;
      i++;
      while (i < text.length && SCALAR_PART.test(text[i]!)) i++;
      continue;
    }
    i++;
  }
  return stack.length === 0;
}

/** Fatal UTF-8, the scan, then JSON.parse. Never throws. */
export function parseStrictJson(bytes: Uint8Array, limits: JsonLimits): JsonResult {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return INVALID;
  }
  if (!withinJsonLimits(text, limits)) return INVALID;
  try {
    return { status: 'ok', value: JSON.parse(text) as JsonValue };
  } catch {
    return INVALID;
  }
}
