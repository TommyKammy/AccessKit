// I1-08d: the reference host's own operational counters (04 §4 運用指標; 05 §3; ADR-018, ADR-046).
//
// The enforcement runs already count their decisions through the MetricsPort of contracts/11 §3
// (whose names that contract fixes). What the host decides outside a run was only logged: a tenant
// with no policy, a list the plan cannot serve, a refused cursor or page, an update's transaction
// outcome, a replay, a refused stored policy, a shadow difference, an outbox delivery. This module
// turns each of those log entries into one counter of a separate, host-level port:
//
//   hostMetrics.increment(name, labels)       a counter (required)
//   hostMetrics.gauge?(name, value, labels)   a level, such as the outbox backlog (optional)
//
// Counting from the log entry, in one place, keeps the two in step: every outcome the host logs is
// counted, under the same codes.
//
// Labels are fixed codes only (ADR-018; INV-14): the route template, the result, the reason, the
// resource type and action, a direction (a reason may be a compiler refusal's `<code>/<stage>`). Never a correlation ID, a tenant, principal, resource or
// event ID, a value or an error message. A label value that is not a short code is sent as `other`.
// A port that throws or returns a rejecting promise changes nothing: the failure is logged
// (`metrics_error`, not counted) and the request goes on.

/** The counters and gauges of the host port. */
export const HOST_METRIC_NAMES = Object.freeze([
  'host_request', // one per logged request outcome: { route, result, reason? }
  'shadow_diff', // { resourceType, action, direction: accesskit_only | host_only, host }
  'policy_refused', // a stored active policy not used: { reason }
  'audit_delivery', // one per settled outbox claim: { result, reason? }
  'audit_delivery_loop', // a delivery run that failed: { result }
  'gateway_answer', // G1-03c (ADR-060 §6): one per answer of the Gateway, { route, status }; sent by the Gateway itself
]);
export const HOST_GAUGE_NAMES = Object.freeze([
  'audit_outbox_pending', // events neither delivered nor dead-lettered
  'audit_outbox_dead', // dead-lettered events (kept, never sent again here)
  'audit_outbox_oldest_pending_ms', // how long the oldest open event has waited (0 when none)
]);

const CODE = /^[A-Za-z0-9_]{1,64}$/;
// A reason may also be a compiler refusal, `<reasonCode>/<stage>` (pap.mjs compileBytes): PR #29 review.
const REASON = /^[A-Za-z0-9_]{1,64}(?:\/[a-z_]{1,32})?$/;
const ROUTE = /^(?:GET|PATCH|POST|PUT) \/v1\/[a-z0-9/:-]{1,80}$|^audit_outbox(?:_loop)?$/;
const code = (v) => (typeof v === 'string' && CODE.test(v) ? v : 'other');
const routeOf = (v) => (typeof v === 'string' && ROUTE.test(v) ? v : 'other');
const reasonOf = (v) => (typeof v === 'string' && REASON.test(v) ? v : 'other');

/**
 * The counter of one host log entry, or undefined for an entry that is not an outcome.
 *
 * @param {object} entry a host log entry (host.mjs, pap.mjs, audit.mjs)
 * @returns {[string, Record<string, string>] | undefined}
 */
export function metricOf(entry) {
  if (typeof entry !== 'object' || entry === null || typeof entry.result !== 'string') return undefined;
  if (entry.result === 'shadow_diff') {
    return ['shadow_diff', {
      resourceType: code(entry.resourceType),
      action: code(entry.action),
      direction: entry.accesskit === 'allow' ? 'accesskit_only' : 'host_only',
      host: code(entry.host),
    }];
  }
  if (entry.result === 'policy_refused') return ['policy_refused', { reason: reasonOf(entry.reason) }];
  if (entry.route === 'audit_outbox') return ['audit_delivery', withReason({ result: code(entry.result) }, entry.reason)];
  if (entry.route === 'audit_outbox_loop') return ['audit_delivery_loop', { result: code(entry.result) }];
  if (typeof entry.route === 'string') return ['host_request', withReason({ route: routeOf(entry.route), result: code(entry.result) }, entry.reason)];
  return undefined;
}
const withReason = (labels, reason) => (reason === undefined ? labels : { ...labels, reason: reasonOf(reason) });

/** Calls one port method; a throw or a rejecting promise is reported, never raised. */
function safely(fn, onError) {
  try {
    const r = fn();
    if (r !== null && typeof r === 'object' && typeof r.then === 'function') r.then(undefined, () => onError());
  } catch {
    onError();
  }
}

/** Checks a host metrics port (undefined: no port). */
export function checkHostMetrics(port) {
  if (port === undefined) return undefined;
  if (typeof port?.increment !== 'function' || (port.gauge !== undefined && typeof port.gauge !== 'function')) {
    throw new TypeError('hostMetrics: { increment(name, labels), gauge?(name, value, labels) }');
  }
  return port;
}

/**
 * A log that also counts each outcome on the host port. Without a port, the log itself.
 *
 * @param {(entry: object) => void} log
 * @param {{ increment: Function, gauge?: Function } | undefined} port
 */
export function countingLog(log, port) {
  if (checkHostMetrics(port) === undefined) return log;
  return (entry) => {
    log(entry);
    const m = metricOf(entry);
    if (m === undefined) return;
    const [name, labels] = m;
    safely(() => port.increment(name, Object.freeze(labels)), () => log({ result: 'metrics_error', metric: name }));
  };
}

/** Sets a gauge on the host port, if it has gauges; failures are logged as for counters. */
export function setGauge(port, name, value, log) {
  if (port?.gauge === undefined) return;
  safely(() => port.gauge(name, value, Object.freeze({})), () => log({ result: 'metrics_error', metric: name }));
}
