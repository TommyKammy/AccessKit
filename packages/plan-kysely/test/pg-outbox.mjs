// I3-01c: a reference of the outbox delivery on PostgreSQL (test side, not product code; 05 §3;
// ADR-010, ADR-041, ADR-043; INV-15). The SQLite host (examples/reference-host/src/audit.mjs) claims
// an event inside BEGIN IMMEDIATE, which serializes every worker on the database. Here several
// workers claim at once, each its own event:
//
//   update audit_outbox o set attempts = attempts + 1, lease_until = <now + lease>
//   where o.event_id = (select event_id from audit_outbox where <due> order by created_at, event_id
//                       limit 1 for update skip locked)
//   returning ...
//
// - The subquery locks the oldest due event and skips events another worker is claiming right now;
//   the claim commits at once (one statement), and from then on the lease keeps the event off
//   `<due>` until it runs out. Two workers never hold one claim: a claim is the row lock, then the
//   attempt count and the lease written under it.
// - Times are the database's clock (clock_timestamp()), never a worker's: a worker with a wrong
//   clock cannot steal a leased event or keep one forever.
// - Every mark is guarded as in the SQLite host: a delivery only by the event being open (a delivered
//   or dead-lettered event is final, by trigger too); a retry, a dead letter or a release also by
//   the claim's attempt count, so a worker whose lease ran out and whose event was claimed again
//   cannot move it (`claim_lost`).
// - Before each send the stored event is validated again and must carry the row's own event ID and
//   tenant (else dead letter, `stored_invalid`). At least once with a fixed event ID: a lost result
//   is a resend after the lease, which the receiver deduplicates.
// - The sink is called as the port says (AuditSink.deliver(event, { signal })), with a deadline; the
//   send is raced against it, so a sink that ignores the signal holds no claim (PR #41 review). Its
//   answer is read as the SQLite host reads it (resultOf there): anything outside the port's shapes
//   is a retryable `sink_error`, never a dead letter at once (ADR-043 §4); `rejected` dead-letters.
// The backoff, its jitter and the loop are the SQLite host's (unchanged by the store); this
// reference takes the retry delay from the caller (and keeps a longer Retry-After).
import { sql } from 'kysely';
import { validateAuditEvent } from '@accesskit/audit';

const OPEN = sql`delivered_at is null and dead_at is null`;
const DUE = sql`${OPEN} and (next_attempt_at is null or next_attempt_at <= clock_timestamp())
  and (lease_until is null or lease_until <= clock_timestamp())`;
const ms = (n) => sql`cast(${n} as integer) * interval '1 millisecond'`;
const positive = (n, name) => {
  if (!Number.isSafeInteger(n) || n < 1 || n > 2 ** 31 - 1) throw new TypeError(`${name}: a positive integer`);
};

/** Claims the oldest due event (attempts + 1, a lease of `leaseMs`); undefined if none is due. */
export async function claimNext(db, { leaseMs }) {
  positive(leaseMs, 'leaseMs');
  const r = await sql`update audit_outbox o set attempts = o.attempts + 1, lease_until = clock_timestamp() + ${ms(leaseMs)}
    where o.event_id = (select event_id from audit_outbox where ${DUE} order by created_at, event_id limit 1 for update skip locked)
    returning o.event_id, o.tenant_id, o.event, o.attempts`.execute(db);
  return r.rows[0];
}

const changed = (r) => Number(r.numAffectedRows ?? r.rows.length) === 1;

/** Marks a claimed event delivered (any claim of it: the event is sent); false if it is final already. */
export const markDelivered = async (db, { eventId, ref = null }) => changed(await sql`update audit_outbox
  set delivered_at = clock_timestamp(), delivered_ref = ${ref}, lease_until = null, last_error = null
  where event_id = ${eventId} and ${OPEN}`.execute(db));

/** Schedules a retry of this claim after `delayMs`; false if the claim was lost or the event is final. */
export async function markRetry(db, { eventId, attempts, delayMs, error }) {
  positive(delayMs, 'delayMs');
  return changed(await sql`update audit_outbox
    set next_attempt_at = clock_timestamp() + ${ms(delayMs)}, lease_until = null, last_error = ${error}
    where event_id = ${eventId} and attempts = ${attempts} and ${OPEN}`.execute(db));
}

/** Dead-letters this claim's event; false if the claim was lost or the event is final. */
export const markDead = async (db, { eventId, attempts, error }) => changed(await sql`update audit_outbox
  set dead_at = clock_timestamp(), lease_until = null, next_attempt_at = null, last_error = ${error}
  where event_id = ${eventId} and attempts = ${attempts} and ${OPEN}`.execute(db));

/** Gives this claim back without a retry delay (the worker's own cancel); false if the claim was lost. */
export const release = async (db, { eventId, attempts }) => changed(await sql`update audit_outbox set lease_until = null
  where event_id = ${eventId} and attempts = ${attempts} and ${OPEN}`.execute(db));

/** The stored event, validated again against its row; undefined if it is not one. */
export function storedEvent(row) {
  try {
    const v = validateAuditEvent(typeof row.event === 'string' ? JSON.parse(row.event) : row.event);
    if (v.status === 'ok' && v.event.eventId === row.event_id && v.event.scope.tenantId === row.tenant_id) return v.event;
  } catch {
    // not an event
  }
  return undefined;
}

const RETRY_REASONS = new Set(['network', 'timeout', 'aborted', 'unavailable', 'rate_limited', 'unauthorized', 'not_found', 'unknown_response', 'sink_error']);
const REJECT_REASONS = new Set(['invalid_event', 'too_large', 'client_error']);
const SINK_ERROR = Object.freeze({ status: 'retry', reason: 'sink_error', retryAfterMs: 0 });
const STOPPED = Symbol('stopped');

/** The sink's answer in the port's shapes (as resultOf in the SQLite host); anything else a sink error. */
export function resultOf(r) {
  if (typeof r !== 'object' || r === null) return SINK_ERROR;
  if (r.status === 'delivered') {
    const ref = typeof r.receipt?.id === 'string' && /^[\x21-\x7e]{1,256}$/.test(r.receipt.id) ? r.receipt.id : null;
    return { status: 'delivered', ref };
  }
  if (r.status === 'retry' && RETRY_REASONS.has(r.reason)) {
    const after = Number.isSafeInteger(r.retryAfterMs) && r.retryAfterMs >= 0 ? r.retryAfterMs : 0;
    return { status: 'retry', reason: r.reason, retryAfterMs: after };
  }
  if (r.status === 'rejected' && REJECT_REASONS.has(r.reason)) return { status: 'rejected', reason: r.reason };
  return SINK_ERROR;
}

/** Calls `sink.deliver(event, { signal })` under `signal` and a deadline; the raw answer, or a retry if stopped or thrown. */
async function send(sink, event, signal, deliveryTimeoutMs) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(deliveryTimeoutMs)]);
  const sent = Promise.resolve().then(() => sink.deliver(event, { signal: deadline }));
  sent.catch(() => {}); // a late rejection is dropped
  let onAbort;
  const stopped = new Promise((resolve) => {
    onAbort = () => resolve(STOPPED);
    if (deadline.aborted) onAbort();
    else deadline.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const raw = await Promise.race([sent, stopped]);
    return raw === STOPPED ? { status: 'retry', reason: signal.aborted ? 'aborted' : 'timeout' } : raw;
  } catch {
    return { status: 'retry', reason: 'sink_error' };
  } finally {
    deadline.removeEventListener('abort', onAbort);
  }
}

/**
 * Claims and delivers one due event through `sink.deliver(event, { signal })` (the AuditSink port),
 * then marks the claim. Returns undefined if none was due, else { eventId, attempt, result, reason? }
 * with result one of delivered, delivered_already_final, retry, released (cancelled by `signal`),
 * dead_letter, claim_lost.
 *
 * @param {import('kysely').Kysely<any>} db the worker's connection
 * @param {{ sink: import('@accesskit/audit').AuditSink, leaseMs: number, maxAttempts: number, delayMs?: number, deliveryTimeoutMs?: number, signal?: AbortSignal }} o
 */
export async function deliverOnce(db, { sink, leaseMs, maxAttempts, delayMs = 1000, deliveryTimeoutMs = 10_000, signal = new AbortController().signal }) {
  positive(deliveryTimeoutMs, 'deliveryTimeoutMs');
  const row = await claimNext(db, { leaseMs });
  if (row === undefined) return undefined;
  const eventId = row.event_id;
  const attempts = Number(row.attempts);
  const out = (result, reason) => ({ eventId, attempt: attempts, result, ...(reason === undefined ? {} : { reason }) });
  const event = storedEvent(row);
  if (event === undefined) return out(await markDead(db, { eventId, attempts, error: 'stored_invalid' }) ? 'dead_letter' : 'claim_lost', 'stored_invalid');
  const r = resultOf(await send(sink, event, signal, deliveryTimeoutMs));
  if (r.status === 'delivered') return out(await markDelivered(db, { eventId, ref: r.ref }) ? 'delivered' : 'delivered_already_final');
  if (r.status === 'retry' && signal.aborted) return out(await release(db, { eventId, attempts }) ? 'released' : 'claim_lost', r.reason);
  if (r.status === 'retry' && attempts < maxAttempts) {
    const wait = Math.min(Math.max(delayMs, r.retryAfterMs), 2 ** 31 - 1);
    return out(await markRetry(db, { eventId, attempts, delayMs: wait, error: r.reason }) ? 'retry' : 'claim_lost', r.reason);
  }
  return out(await markDead(db, { eventId, attempts, error: r.reason }) ? 'dead_letter' : 'claim_lost', r.reason);
}
