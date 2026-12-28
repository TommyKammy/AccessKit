/**
 * @accesskit-js/gateway/facade (G1-03c, ADR-060 §1-§3, §5; 05 §1 "限定APIのFacade"): the layer that composes the
 * enforcement stages into the Gateway's routes. @accesskit-js/gateway takes only the routes this layer
 * builds (private registration, ADR-070); the Gateway's root entry stays free of the authorization
 * packages (DOC-10 (a)).
 *
 *   readRoute     a single GET: the host's per-request setup, enforceRead, a closed answer table (read.ts)
 *   listRoute     a planned GET with per-row decisions, protected items and a host continuation (list.ts)
 *   upstreamLoad  a readRoute load that calls a registered upstream endpoint after planAccess (read.ts)
 *   fixedRoute    a GET answering bytes fixed at registration (fixed.ts)
 *   writeRoute    a PATCH (G1-03d): contracts/11 §4's body, the host's per-request setup, enforceWrite,
 *                 the operation's receipt and its replay, a closed answer table (write.ts)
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
export type {
  CommitRejection,
  JsonObject,
  PriorOperation,
  ReceiptRouteOptions,
  WriteCommit,
  WriteOutcome,
  WriteReplay,
  WriteRequest,
  WriteRouteOptions,
  WriteRun,
  WriteSetup,
} from './write.js';
export { COMMIT_REJECTIONS, writeRoute, receiptRoute } from './write.js';
export type { ListQuery, ListSelection, ListSetup, ListRouteOptions } from './list.js';
export { listRoute } from './list.js';
