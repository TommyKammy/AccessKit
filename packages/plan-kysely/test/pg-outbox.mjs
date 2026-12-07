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
// The backoff, its jitter and the loop are the SQLite host's (unchanged by the store); this
// reference takes the retry delay from the caller.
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

/**
 * Claims and delivers one due event through `sink.deliver(event)`, then marks the claim. Returns
 * undefined if none was due, else { eventId, attempt, result } with result one of delivered,
 * delivered_already_final, retry, dead_letter, claim_lost.
 *
 * @param {import('kysely').Kysely<any>} db the worker's connection
 * @param {{ sink: { deliver(event: object): Promise<object> | object }, leaseMs: number, maxAttempts: number, delayMs?: number }} o
 */
export async function deliverOnce(db, { sink, leaseMs, maxAttempts, delayMs = 1000 }) {
  const row = await claimNext(db, { leaseMs });
  if (row === undefined) return undefined;
  const eventId = row.event_id;
  const attempts = Number(row.attempts);
  const out = (result) => ({ eventId, attempt: attempts, result });
  const event = storedEvent(row);
  if (event === undefined) return out(await markDead(db, { eventId, attempts, error: 'stored_invalid' }) ? 'dead_letter' : 'claim_lost');
  let r;
  try {
    r = await sink.deliver(event);
  } catch {
    r = { status: 'retry', reason: 'sink_error' };
  }
  if (r?.status === 'delivered') return out(await markDelivered(db, { eventId, ref: r.ref ?? null }) ? 'delivered' : 'delivered_already_final');
  if (r?.status === 'retry' && attempts < maxAttempts) {
    return out(await markRetry(db, { eventId, attempts, delayMs, error: r.reason ?? 'sink_error' }) ? 'retry' : 'claim_lost');
  }
  return out(await markDead(db, { eventId, attempts, error: r?.reason ?? 'sink_error' }) ? 'dead_letter' : 'claim_lost');
}
