/**
 * @accesskit/gateway/route (G1-03c, ADR-060 §2): the mark of a route built by the stage-composing layer.
 *
 * createGateway takes marked routes only (a TypeError otherwise, at construction). markRoute makes a
 * frozen copy of the route's own fields and remembers that copy in this module: the copy is what the
 * gateway registers, so its handler cannot be swapped after marking. Only @accesskit/facade and the
 * gateway's own tests import this entry (scripts/check-boundaries.mjs). The mark keeps a route that
 * skipped the stages out of the gateway; it is not a defence against host code in the same process,
 * which is trusted (ADR-060 §2).
 *
 * This module loads nothing at run time (not even the root entry's router): both entries share it.
 */
// A type-only import: the root entry is not loaded by this module.
import type { GatewayRoute } from './index.js';

const ROUTE_KEYS: readonly string[] = Object.freeze(['method', 'path', 'body', 'query', 'handle']);
const marked = new WeakSet<object>();

/**
 * A frozen copy of `route` that createGateway accepts. Its fields are checked again when the gateway is
 * created; here only the shape: a plain object of known keys and a handle function (else a TypeError).
 */
export function markRoute<P>(route: GatewayRoute<P>): GatewayRoute<P> {
  if (typeof route !== 'object' || route === null || Object.getPrototypeOf(route) !== Object.prototype) {
    throw new TypeError('markRoute: a route must be a plain object');
  }
  for (const key of Object.keys(route)) if (!ROUTE_KEYS.includes(key)) throw new TypeError(`markRoute: ${key} is not a route field`);
  if (typeof route.handle !== 'function') throw new TypeError('markRoute: handle must be a function');
  const copy: Record<string, unknown> = {};
  for (const key of ROUTE_KEYS) if (Object.hasOwn(route, key)) copy[key] = (route as unknown as Record<string, unknown>)[key];
  const frozen = Object.freeze(copy) as unknown as GatewayRoute<P>;
  marked.add(frozen);
  return frozen;
}

/** True for a route markRoute returned (the very object, not a copy of it). */
export function isMarked(route: unknown): boolean {
  return typeof route === 'object' && route !== null && marked.has(route);
}
