/**
 * @accesskit/facade (G1-03c, ADR-060 §1-§3, §5; 05 §1 "限定APIのFacade"): the layer that composes the
 * enforcement stages into the Gateway's routes. @accesskit/gateway takes only the routes this package
 * builds (its mark, @accesskit/gateway/route); the Gateway's root entry stays free of the authorization
 * packages (DOC-10 (a)).
 *
 *   readRoute     a single GET: the host's per-request setup, enforceRead, a closed answer table (read.ts)
 *   upstreamLoad  a readRoute load that calls a registered upstream endpoint after planAccess (read.ts)
 *   fixedRoute    a GET answering bytes fixed at registration (fixed.ts)
 *
 * writeRoute (PATCH, enforceWrite) is G1-03d's.
 */
export type {
  ReadLoad,
  ReadOutcome,
  ReadRequest,
  ReadRouteOptions,
  ReadSetup,
  UpstreamLoad,
  UpstreamLoadOptions,
  UpstreamReadRequest,
  UpstreamUse,
} from './read.js';
export { UPSTREAM_USES, readRoute, upstreamLoad } from './read.js';
export type { FixedRouteOptions } from './fixed.js';
export { MAX_FIXED_BYTES, fixedRoute } from './fixed.js';
