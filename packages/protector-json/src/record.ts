// Reading host-supplied objects without trusting them (04 §2): own enumerable data properties of
// plain records only, accessors rejected without being called. Internal to the package.

/** Lone (unpaired) UTF-16 surrogates; with the u flag a valid pair is one code point and never matches. */
export const LONE_SURROGATE: RegExp = /[\uD800-\uDFFF]/u;

/**
 * Own properties of a plain object (prototype Object.prototype or null) as a Map, if every key is
 * a string and every property an enumerable data property; at most `max` keys. Else undefined.
 */
export function dataRecord(value: unknown, max: number): Map<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return undefined;
  const keys = Reflect.ownKeys(value);
  if (keys.length > max) return undefined;
  const out = new Map<string, unknown>();
  for (const key of keys) {
    if (typeof key !== 'string') return undefined;
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (d === undefined || !('value' in d) || d.enumerable !== true) return undefined;
    out.set(key, d.value);
  }
  return out;
}

/** A plain array (prototype Array.prototype) of at most `max` own data elements, copied; else undefined. */
export function dataArray(value: unknown, max: number): unknown[] | undefined {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
  const len: unknown = Object.getOwnPropertyDescriptor(value, 'length')?.value;
  if (typeof len !== 'number' || len > max) return undefined;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== len + 1) return undefined; // the indices and `length`, nothing else, no holes
  const out: unknown[] = [];
  for (let i = 0; i < len; i++) {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    if (d === undefined || !('value' in d) || d.enumerable !== true) return undefined;
    out.push(d.value);
  }
  return out;
}
