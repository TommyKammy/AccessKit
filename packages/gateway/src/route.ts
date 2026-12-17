/**
 * Routes, paths and queries (ADR-059 §3). Nothing here decodes a path: a path that is not canonical
 * is refused before any route is looked up, so no later layer can read it differently.
 */

export type GatewayMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export const METHODS: readonly GatewayMethod[] = Object.freeze(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const);

/** A path segment of a request: unreserved characters only (RFC 3986), never "." or "..". */
const SEGMENT = /^[A-Za-z0-9._~-]+$/;
/** A parameter segment of a route: ":" and a name. */
const PARAM = /^:([a-z][A-Za-z0-9]{0,31})$/;
/** A query key a route may declare. */
export const QUERY_KEY: RegExp = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

const isDot = (s: string): boolean => s === '.' || s === '..';

/** The segments of a canonical path ("/" and non-empty segments, unreserved characters only), or null. */
export function canonicalSegments(path: string): string[] | null {
  if (path.length < 2 || path[0] !== '/') return null;
  const segments = path.slice(1).split('/');
  for (const s of segments) if (!SEGMENT.test(s) || isDot(s)) return null;
  return segments;
}

/** A compiled segment of a route path: fixed text, or a named parameter. */
export type Part = { readonly fixed: string } | { readonly param: string };

/** Compiles a route's path pattern, or throws a TypeError. */
export function compilePath(pattern: unknown): readonly Part[] {
  if (typeof pattern !== 'string' || pattern.length < 2 || pattern.length > 512 || pattern[0] !== '/') {
    throw new TypeError('a route path must be a string that starts with "/"');
  }
  const names = new Set<string>();
  return pattern.slice(1).split('/').map((s): Part => {
    const m = PARAM.exec(s);
    if (m !== null) {
      if (names.has(m[1]!)) throw new TypeError(`route path ${pattern}: a parameter name is repeated`);
      names.add(m[1]!);
      return { param: m[1]! };
    }
    if (!SEGMENT.test(s) || isDot(s)) throw new TypeError(`route path ${pattern}: a segment is not canonical`);
    return { fixed: s };
  });
}

/** The parameters if the segments match the parts, or null. */
export function matchParts(parts: readonly Part[], segments: readonly string[]): Record<string, string> | null {
  if (parts.length !== segments.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if ('fixed' in p) {
      if (p.fixed !== segments[i]) return null;
    } else params[p.param] = segments[i]!;
  }
  return params;
}

/**
 * True if some request path could match both patterns and they are not the same pattern. Two
 * parameters in the same place are the same only with the same name: "/a/:id" and "/a/:name" match
 * the same paths, and the gateway's own matcher and the dispatching router could pick different ones.
 */
export function overlap(a: readonly Part[], b: readonly Part[]): boolean {
  if (a.length !== b.length) return false;
  let same = true;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if ('fixed' in x && 'fixed' in y) {
      if (x.fixed !== y.fixed) return false;
    } else if ('fixed' in x || 'fixed' in y || x.param !== y.param) same = false;
  }
  return !same;
}

export interface QueryRule {
  readonly maxLength: number;
}

/**
 * The query (without "?") against the declared keys: each key at most once, declared, with a value of
 * 1 to maxLength characters after strict percent-decoding ("+" stays "+"). Null if anything else.
 */
export function parseQuery(search: string, rules: Readonly<Record<string, QueryRule>>): Record<string, string> | null {
  const out: Record<string, string> = {};
  if (search === '') return out;
  for (const part of search.split('&')) {
    const eq = part.indexOf('=');
    if (eq <= 0) return null;
    const key = part.slice(0, eq);
    if (!Object.hasOwn(rules, key) || Object.hasOwn(out, key)) return null;
    let value: string;
    try {
      value = decodeURIComponent(part.slice(eq + 1));
    } catch {
      return null;
    }
    if (value.length === 0 || value.length > rules[key]!.maxLength) return null;
    out[key] = value;
  }
  return out;
}
