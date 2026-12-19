// fixedRoute (G1-03c, ADR-060 §2): a GET whose answer is fixed when the route is made, such as a
// liveness check. It carries no resource: the body is a JSON value turned into bytes once, at
// registration, and every request gets those bytes (the Gateway copies them per answer). Nothing of
// the request (principal, params, query) reaches it, so no per-request data can enter the answer. The
// Gateway still authenticates the request first, as for every route.
import type { GatewayRoute, RouteAnswer } from '@accesskit/gateway';
import { markRoute } from '@accesskit/gateway/route';

export interface FixedRouteOptions {
  /** Fixed segments only ("/v1/health"); a parameter is a TypeError. */
  readonly path: string;
  /** A JSON value: plain objects and arrays, strings, finite numbers, booleans, null. */
  readonly body: unknown;
}

/** The largest fixed body, in UTF-8 bytes. */
export const MAX_FIXED_BYTES: number = 64 * 1024;

/** True for a JSON value of plain objects and arrays without toJSON, at most 64 deep and 10,000 values. */
export function isJsonValue(value: unknown): boolean {
  const stack: [unknown, number][] = [[value, 1]];
  let nodes = 0;
  while (stack.length > 0) {
    const [v, depth] = stack.pop()!;
    if (depth > 64 || ++nodes > 10000) return false;
    if (v === null || typeof v === 'string' || typeof v === 'boolean') continue;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) return false;
      continue;
    }
    if (typeof v !== 'object') return false;
    const proto = Object.getPrototypeOf(v);
    if (Array.isArray(v) ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return false;
    if ('toJSON' in v) return false;
    for (const c of Object.values(v)) stack.push([c, depth + 1]);
  }
  return true;
}

/** A GET route answering 200 with `body`, fixed now; a TypeError for a path with a parameter or a body that is not JSON. */
export function fixedRoute<P>(options: FixedRouteOptions): GatewayRoute<P> {
  if (typeof options !== 'object' || options === null) throw new TypeError('fixedRoute: options must be an object');
  for (const key of Object.keys(options)) if (key !== 'path' && key !== 'body') throw new TypeError(`fixedRoute: ${key} is not an option`);
  const { path, body } = options;
  if (typeof path !== 'string' || path.split('/').some((s) => s.startsWith(':'))) throw new TypeError('fixedRoute: path must have fixed segments only');
  if (!isJsonValue(body)) throw new TypeError('fixedRoute: body must be a JSON value');
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  if (bytes.byteLength > MAX_FIXED_BYTES) throw new TypeError(`fixedRoute: body must be at most ${MAX_FIXED_BYTES} bytes`);
  const answer: RouteAnswer = Object.freeze({ status: 200, bytes });
  return markRoute<P>({ method: 'GET', path, handle: async () => answer });
}
