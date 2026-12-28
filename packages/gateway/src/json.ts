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
 * counts once. Keys are compared after JSON.parse of the key's own text, so "a" and "\u0061" are the
 * same key (the reference host's hasDuplicateKeys, promoted: ADR-059 decision 4).
 *
 * DOC-10 (c): this module is also the entry @accesskit-js/gateway/json, so the reference host can use the
 * same check for HTTP bodies and stored policy documents. It imports no other module. Arguments of the
 * wrong type are a TypeError: limits are plain objects with integer maxDepth (1 to 64) and maxNodes (1
 * to 1,000,000), read once.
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
const RANGES = Object.freeze({ maxDepth: [1, 64], maxNodes: [1, 1000000] } as const);

/** The limits, read once and checked; a TypeError if they are not limits. */
function limitsOf(given: unknown): JsonLimits {
  if (typeof given !== 'object' || given === null) throw new TypeError('limits must be an object with maxDepth and maxNodes');
  const { maxDepth, maxNodes } = given as Record<string, unknown>;
  for (const [key, value] of [['maxDepth', maxDepth], ['maxNodes', maxNodes]] as const) {
    const [min, max] = RANGES[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw new TypeError(`limits.${key} must be an integer from ${min} to ${max}`);
    }
  }
  return Object.freeze({ maxDepth: maxDepth as number, maxNodes: maxNodes as number });
}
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
 * It does not prove the text is JSON: parseStrictJson does.
 */
export function withinJsonLimits(text: string, limits: JsonLimits): boolean {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  return scan(text, limitsOf(limits));
}

function scan(text: string, limits: JsonLimits): boolean {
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

/** Fatal UTF-8, the scan, then JSON.parse. Throws only for arguments of the wrong type. */
export function parseStrictJson(bytes: Uint8Array, limits: JsonLimits): JsonResult {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('bytes must be a Uint8Array');
  const checked = limitsOf(limits);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return INVALID;
  }
  if (!scan(text, checked)) return INVALID;
  try {
    return { status: 'ok', value: JSON.parse(text) as JsonValue };
  } catch {
    return INVALID;
  }
}
