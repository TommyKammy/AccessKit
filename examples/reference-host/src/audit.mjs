// The reference host's outbox delivery (I1-07; 05 §3; ADR-010, ADR-041, ADR-043). The update and PAP
// transactions write each audit event to `audit_outbox` with the change (INV-15); this worker delivers
// them to an AuditSink (@accesskit-js/audit) afterwards. A delivery failure never touches the committed
// change: it only moves the event's delivery state.
//
// - At least once, with a fixed event ID: an event is claimed (attempts + 1, a lease), sent, then
//   marked. If the worker dies or loses the result between the send and the mark, the lease runs out
//   and the event is sent again with the same ID; the receiver deduplicates on it.
// - Before each send the stored event is checked again (validateAuditEvent) and must carry the row's
//   own event ID and tenant: the scope is the one fixed at creation, or the event is not sent at all
//   (dead letter, `stored_invalid`).
// - A retry is scheduled with exponential backoff and jitter, never sooner than the backend's
//   Retry-After (capped at maxDelayMs). A rejected event, or one still failing after maxAttempts
//   claims, is dead-lettered: kept, never sent again here, and logged for an operator (05 §3).
// - The worker's own cancel (shutdown) gives the event back without a dead letter.
// - Logs carry the event ID, the result, the error class, the attempt and the next try: never the
//   event's content, a response, a message or a credential (INV-14).
import { Database } from 'node:sqlite';
import { validateAuditEvent } from '@accesskit-js/audit';
import { countingLog, setGauge } from './metrics.mjs';

const RETRY_REASONS = new Set(['network', 'timeout', 'aborted', 'unavailable', 'rate_limited', 'unauthorized', 'not_found', 'unknown_response', 'sink_error']);
const REJECT_REASONS = new Set(['invalid_event', 'too_large', 'client_error']);
const STOPPED = Symbol('stopped');

// An event is due when it is open (neither delivered nor dead-lettered), its next try has come and no
// lease holds it. The open-event part matches the partial index audit_outbox_pending (db.mjs), so a
// poll reads only unfinished events, never the delivered history (PR #25 review).
const DUE = `delivered_at IS NULL AND dead_at IS NULL
    AND (next_attempt_at IS NULL OR next_attempt_at <= :now) AND (lease_until IS NULL OR lease_until <= :now)`;
/** The oldest due event (exported for the query-plan test). */
export const PENDING_EVENT_SQL = `SELECT event_id FROM audit_outbox WHERE ${DUE} ORDER BY created_at, event_id LIMIT 1`;
/** I1-08d: the backlog (exported for the query-plan test): open events and dead letters, each by its partial index. */
export const BACKLOG_SQL = `SELECT
    (SELECT count(*) FROM audit_outbox WHERE delivered_at IS NULL AND dead_at IS NULL) AS pending,
    (SELECT min(created_at) FROM audit_outbox WHERE delivered_at IS NULL AND dead_at IS NULL) AS oldest,
    (SELECT count(*) FROM audit_outbox WHERE dead_at IS NOT NULL) AS dead`;

/** The sink's result, or a sink error if it is not one of the port's shapes. */
function resultOf(r) {
  if (typeof r !== 'object' || r === null) return { status: 'retry', reason: 'sink_error', retryAfterMs: 0 };
  if (r.status === 'delivered') {
    const ref = typeof r.receipt?.id === 'string' && /^[\x21-\x7e]{1,256}$/.test(r.receipt.id) ? r.receipt.id : null;
    return { status: 'delivered', ref };
  }
  if (r.status === 'retry' && RETRY_REASONS.has(r.reason)) {
    const after = Number.isSafeInteger(r.retryAfterMs) && r.retryAfterMs >= 0 ? r.retryAfterMs : 0;
    return { status: 'retry', reason: r.reason, retryAfterMs: after };
  }
  if (r.status === 'rejected' && REJECT_REASONS.has(r.reason)) return { status: 'rejected', reason: r.reason };
  return { status: 'retry', reason: 'sink_error', retryAfterMs: 0 };
}

/**
 * Opens the outbox delivery on the database at `path` (its own connection).
 *
 * @param {string} path
 * @param {object} o
 * @param {import('@accesskit-js/audit').AuditSink} o.sink
 * @param {() => number} [o.now] epoch milliseconds
 * @param {() => number} [o.random] in [0, 1), for the jitter
 * @param {number} [o.leaseMs] how long a claim keeps other workers off an event (longer than deliveryTimeoutMs)
 * @param {number} [o.maxAttempts] claims before a retried event is dead-lettered
 * @param {number} [o.baseDelayMs] the first retry's delay (before jitter)
 * @param {number} [o.maxDelayMs] the longest delay, Retry-After included
 * @param {number} [o.batchSize] events per runOnce, at most
 * @param {number} [o.deliveryTimeoutMs] the deadline of one send
 * @param {(entry: object) => void} [o.log]
 * @param {number} [o.busyTimeoutMs]
 * @param {{ increment: Function }} [o.hostMetrics] I1-08d: each settled claim is counted (`audit_delivery`)
 */
export function openOutboxDelivery(path, {
  sink, now = Date.now, random = Math.random, leaseMs = 60_000, maxAttempts = 12, baseDelayMs = 1_000, maxDelayMs = 3_600_000,
  batchSize = 20, deliveryTimeoutMs = 10_000, log: deliveryLog = () => {}, busyTimeoutMs = 2_000, hostMetrics,
} = {}) {
  const log = countingLog(deliveryLog, hostMetrics);
  if (typeof sink?.deliver !== 'function') throw new TypeError('sink: an AuditSink');
  for (const [k, v] of Object.entries({ leaseMs, maxAttempts, baseDelayMs, maxDelayMs, batchSize, deliveryTimeoutMs })) {
    if (!Number.isSafeInteger(v) || v < 1) throw new TypeError(`${k}: a positive integer`);
  }
  if (leaseMs <= deliveryTimeoutMs) throw new TypeError('leaseMs: longer than deliveryTimeoutMs');

  const db = new Database(path, { timeout: busyTimeoutMs });
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA recursive_triggers = ON');
  const at = (ms) => new Date(ms).toISOString();
  const nextStmt = db.prepare(PENDING_EVENT_SQL);
  const claimStmt = db.prepare(`UPDATE audit_outbox SET attempts = attempts + 1, lease_until = :lease
    WHERE event_id = :id AND ${DUE} RETURNING event_id, tenant_id, event, attempts`);
  // Every mark is guarded: still open, and (except a delivery) still this claim.
  const deliveredStmt = db.prepare(`UPDATE audit_outbox SET delivered_at = :now, delivered_ref = :ref, lease_until = NULL, last_error = NULL
    WHERE event_id = :id AND delivered_at IS NULL AND dead_at IS NULL`);
  const retryStmt = db.prepare(`UPDATE audit_outbox SET next_attempt_at = :next, lease_until = NULL, last_error = :error
    WHERE event_id = :id AND attempts = :attempts AND delivered_at IS NULL AND dead_at IS NULL`);
  const deadStmt = db.prepare(`UPDATE audit_outbox SET dead_at = :now, lease_until = NULL, next_attempt_at = NULL, last_error = :error
    WHERE event_id = :id AND attempts = :attempts AND delivered_at IS NULL AND dead_at IS NULL`);
  const releaseStmt = db.prepare(`UPDATE audit_outbox SET lease_until = NULL
    WHERE event_id = :id AND attempts = :attempts AND delivered_at IS NULL AND dead_at IS NULL`);
  const countsStmt = db.prepare(`SELECT
    count(*) FILTER (WHERE delivered_at IS NOT NULL) AS delivered,
    count(*) FILTER (WHERE dead_at IS NOT NULL) AS dead,
    count(*) FILTER (WHERE delivered_at IS NULL AND dead_at IS NULL) AS pending
    FROM audit_outbox`);
  // I1-08d: the backlog for the gauges, each part through its partial index (db.mjs), never the history.
  const backlogStmt = db.prepare(BACKLOG_SQL);

  /** One due event, claimed in its own write transaction; undefined if none or busy. */
  function claim() {
    const t = now();
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (e) {
      if (e?.errcode === 5 || e?.errcode === 6) return { busy: true };
      throw e;
    }
    try {
      const next = nextStmt.get({ now: at(t) });
      const row = next === undefined ? undefined : claimStmt.get({ id: next.event_id, now: at(t), lease: at(t + leaseMs) });
      db.exec('COMMIT');
      return row === undefined ? undefined : { ...row, attempts: Number(row.attempts) };
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  function delayOf(attempts, retryAfterMs) {
    const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.min(attempts - 1, 40));
    const jittered = Math.floor(exp / 2 + random() * (exp / 2)); // equal jitter: [exp/2, exp)
    return Math.max(jittered, Math.min(retryAfterMs ?? 0, maxDelayMs));
  }

  /** Writes the outcome of one claim; returns what was recorded. */
  function settle(row, result, cancelled) {
    const id = row.event_id;
    const attempts = row.attempts;
    const t = now();
    if (result.status === 'delivered') {
      const changed = Number(deliveredStmt.run({ id, now: at(t), ref: result.ref }).changes) === 1;
      return { result: changed ? 'delivered' : 'delivered_already_final', attempt: attempts };
    }
    if (result.status === 'retry' && cancelled) {
      releaseStmt.run({ id, attempts });
      return { result: 'released', reason: result.reason, attempt: attempts };
    }
    if (result.status === 'retry' && attempts < maxAttempts) {
      const next = at(t + delayOf(attempts, result.retryAfterMs));
      const changed = Number(retryStmt.run({ id, attempts, next, error: result.reason }).changes) === 1;
      return { result: changed ? 'retry' : 'claim_lost', reason: result.reason, attempt: attempts, ...(changed ? { nextAttemptAt: next } : {}) };
    }
    const changed = Number(deadStmt.run({ id, attempts, now: at(t), error: result.reason }).changes) === 1;
    return { result: changed ? 'dead_letter' : 'claim_lost', reason: result.reason, attempt: attempts };
  }

  async function deliverOne(row, signal) {
    let event;
    try {
      const v = validateAuditEvent(JSON.parse(row.event));
      if (v.status === 'ok' && v.event.eventId === row.event_id && v.event.scope.tenantId === row.tenant_id) event = v.event;
    } catch {
      // not an event: dead letter below
    }
    if (event === undefined) return settle(row, { status: 'rejected', reason: 'stored_invalid' }, false);
    // The deadline and the cancel hold even if the sink ignores the signal (PR #25 review): the send is
    // raced against the signal, and a late answer is dropped (the claim is settled by then; at least
    // once makes a dropped success a later resend with the same event ID).
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(deliveryTimeoutMs)]);
    const sent = Promise.resolve().then(() => sink.deliver(event, { signal: deadline }));
    sent.catch(() => {}); // a late rejection is dropped too
    let onAbort;
    const stopped = new Promise((resolve) => {
      onAbort = () => resolve(STOPPED);
      if (deadline.aborted) onAbort();
      else deadline.addEventListener('abort', onAbort, { once: true });
    });
    let raw;
    try {
      raw = await Promise.race([sent, stopped]);
    } catch {
      raw = { status: 'retry', reason: 'sink_error' };
    } finally {
      deadline.removeEventListener('abort', onAbort);
    }
    if (raw === STOPPED) raw = { status: 'retry', reason: signal.aborted ? 'aborted' : 'timeout' };
    const result = resultOf(raw);
    return settle(row, result, signal.aborted && result.status === 'retry');
  }

  return Object.freeze({
    /**
     * Delivers up to batchSize due events, one at a time; stops early when none is due, the database
     * is busy, or `signal` is aborted. Never throws for a delivery failure.
     *
     * @param {{ signal?: AbortSignal }} [options]
     */
    async runOnce({ signal = new AbortController().signal } = {}) {
      const summary = { claimed: 0, delivered: 0, retry: 0, dead_letter: 0, released: 0, claim_lost: 0, busy: false };
      while (summary.claimed < batchSize && !signal.aborted) {
        const row = claim();
        if (row?.busy) {
          summary.busy = true;
          break;
        }
        if (row === undefined) break;
        summary.claimed++;
        let out;
        try {
          out = await deliverOne(row, signal);
        } catch {
          // The mark failed (the database): the lease runs out and the event is sent again.
          out = { result: 'settle_failed', attempt: row.attempts };
        }
        const key = out.result === 'delivered_already_final' ? 'delivered' : out.result;
        if (Object.hasOwn(summary, key)) summary[key]++;
        log({ route: 'audit_outbox', eventId: row.event_id, ...out });
        if (out.result === 'dead_letter') log({ route: 'audit_outbox', alert: 'audit_dead_letter', eventId: row.event_id, reason: out.reason });
      }
      return summary;
    },
    /** Counts of the outbox by delivery state (for an operator's view and the tests). */
    counts() {
      const r = countsStmt.get();
      return { delivered: Number(r.delivered), dead: Number(r.dead), pending: Number(r.pending) };
    },
    /** I1-08d: open and dead-lettered events, and when the oldest open one was created (null if none). */
    backlog() {
      const r = backlogStmt.get();
      return { pending: Number(r.pending), dead: Number(r.dead), oldestPendingAt: r.oldest ?? null };
    },
    /** Events per runOnce, at most (a full batch means more may be due). */
    batchSize,
    close() {
      db.close();
    },
  });
}

/**
 * I1-08d (ADR-046): runs an outbox delivery until stopped. One run at a time: a run that claimed a
 * full batch is followed at once by the next; otherwise (none due, the database busy, a run that
 * failed) the next run waits `intervalMs`. After each run the backlog gauges are set, if the port has
 * gauges (while draining back to back, at most once per `intervalMs`).
 *
 * `stop()` aborts the run in progress (its claim is given back: `released`, no dead letter), waits
 * for it to end and starts no other. A run that throws (the database) is logged and counted
 * (`audit_delivery_loop` / `run_error`), and the loop goes on.
 *
 * @param {ReturnType<typeof openOutboxDelivery>} delivery
 * @param {object} [o]
 * @param {number} [o.intervalMs] the wait between runs that found nothing more to do
 * @param {() => number} [o.now] epoch milliseconds, for the oldest open event's age
 * @param {(entry: object) => void} [o.log]
 * @param {{ increment: Function, gauge?: Function }} [o.hostMetrics]
 * @returns {{ stop(): Promise<void> }}
 */
export function startDeliveryLoop(delivery, { intervalMs = 5_000, now = Date.now, log: loopLog = () => {}, hostMetrics } = {}) {
  if (typeof delivery?.runOnce !== 'function' || typeof delivery.backlog !== 'function' || !Number.isSafeInteger(delivery.batchSize)) {
    throw new TypeError('delivery: an outbox delivery');
  }
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) throw new TypeError('intervalMs: a positive integer');
  const log = countingLog(loopLog, hostMetrics);
  const stopper = new AbortController();
  let timer;
  let current = Promise.resolve();
  let stopped = false;
  let gaugedAt = -Infinity;

  // The backlog is read only for a port with gauges (PR #29 review), and while draining back to back
  // at most once per interval: counting the open events after every batch would grow with the backlog.
  const gauges = (draining) => {
    if (hostMetrics?.gauge === undefined) return;
    const t = now();
    if (draining && t - gaugedAt < intervalMs) return;
    gaugedAt = t;
    let b;
    try {
      b = delivery.backlog();
    } catch {
      return; // the database: the run's own error is logged
    }
    setGauge(hostMetrics, 'audit_outbox_pending', b.pending, loopLog);
    setGauge(hostMetrics, 'audit_outbox_dead', b.dead, loopLog);
    setGauge(hostMetrics, 'audit_outbox_oldest_pending_ms', b.oldestPendingAt === null ? 0 : Math.max(0, t - Date.parse(b.oldestPendingAt)), loopLog);
  };
  async function run() {
    let next = intervalMs;
    try {
      const s = await delivery.runOnce({ signal: stopper.signal });
      if (s.claimed === delivery.batchSize && !s.busy) next = 0;
    } catch (e) {
      log({ route: 'audit_outbox_loop', result: 'run_error', error: e instanceof Error ? e.name : 'unknown' });
    }
    gauges(next === 0);
    schedule(next);
  }
  function schedule(ms) {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      current = run();
    }, ms);
  }
  schedule(0);
  return Object.freeze({
    async stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      stopper.abort();
      await current;
    },
  });
}
