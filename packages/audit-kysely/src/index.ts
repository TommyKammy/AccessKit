// I3-04c (ADR-057, ADR-055 P3): the audit outbox on PostgreSQL (05 §3; ADR-010, ADR-041, ADR-043;
// INV-14, INV-15). Promoted from the test-side reference of I3-01c (plan-kysely's test/pg-outbox.mjs)
// with the same semantics; what the host chooses is passed in as checked names (the table, the
// tenants table, the roles).
//
// - The write: enqueueAuditEvent validates the event (validateAuditEvent of @accesskit-js/audit) and
//   inserts it in the host's transaction, the one that changes the business row and writes the
//   receipt (INV-15). An event that is not one is refused before any query (TypeError), so the host's
//   transaction rolls back.
// - The claim is one statement:
//
//     update <table> o set attempts = attempts + 1, lease_until = <now + lease>
//     where o.event_id = (select event_id from <table> where <due> order by created_at, event_id
//                         limit 1 for update skip locked)
//     returning ...
//
//   The subquery locks the oldest due event and skips events another worker is claiming right now;
//   the claim commits at once, and from then on the lease keeps the event off `<due>` until it runs
//   out. Two workers never hold one claim.
// - Times are the database's clock (clock_timestamp()), never a worker's: a worker with a wrong clock
//   cannot steal a leased event or keep one forever.
// - Every mark is guarded: a delivery only by the event being open (a delivered or dead-lettered
//   event is final, by trigger too); a retry, a dead letter or a release also by the claim's attempt
//   count, so a worker whose lease ran out and whose event was claimed again cannot move it
//   (`claim_lost`).
// - Before each send the stored event is validated again and must carry the row's own event ID and
//   tenant (else dead letter, `stored_invalid`). At least once with a fixed event ID: a lost result is
//   a resend after the lease, which the receiver deduplicates (ADR-043).
// - The sink is called as the port says (AuditSink.deliver(event, { signal })), with a deadline the
//   package makes (AbortSignal.timeout, ADR-057 §4 option A: the only timer of the package, allowed by
//   check:boundaries in this file). The send is raced against it, so a sink that ignores the signal
//   holds no claim. The lease must be longer than the deadline (refused otherwise): a lease that ran
//   out during a send would let another worker send the same event again. Its answer is read in the
//   port's shapes: anything else is a retryable `sink_error`, never a dead letter at once (ADR-043
//   §4); `rejected` dead-letters.
// - The marks record only reason codes (INV-14), by check here and by a CHECK constraint of the table.
//
// The host keeps the retry delays (backoff and jitter: it passes `delayMs`), the loop, the receipts
// and the choice of sink. Privileges: the writing role needs INSERT only; the delivery role SELECT
// and UPDATE of the delivery columns (outboxGrantStatements). Neither may delete, truncate or change
// an event; the table's owner runs the statements of outboxTableStatements (the host's migration).
import { validateAuditEvent } from '@accesskit-js/audit';
import type { AuditEvent, AuditSink } from '@accesskit-js/audit';
import { sql } from 'kysely';
import type { Kysely, RawBuilder } from 'kysely';

export interface OutboxTable {
  /** The table's name (default audit_outbox), unqualified: resolved by the connection's search_path. */
  readonly table?: string;
}

/** One claimed event: the row's ID and tenant, the claim's attempt count, and the stored event as read. */
export interface ClaimedEvent {
  readonly eventId: string;
  readonly tenantId: string;
  readonly attempts: number;
  readonly event: unknown;
}

export type DeliveryResult = 'delivered' | 'delivered_already_final' | 'retry' | 'released' | 'dead_letter' | 'claim_lost';

/** What deliverOnce did with one claim. `reason`: a reason code (the port's, or stored_invalid). */
export interface Delivery {
  readonly eventId: string;
  readonly attempt: number;
  readonly result: DeliveryResult;
  readonly reason?: string;
}

export interface DeliveryOptions extends OutboxTable {
  readonly sink: AuditSink;
  /** How long a claim keeps other workers off the event; longer than deliveryTimeoutMs. */
  readonly leaseMs: number;
  /** Claims before a retried event is dead-lettered. */
  readonly maxAttempts: number;
  /** The host's retry delay for this attempt (its backoff and jitter); a longer Retry-After wins. Default 1000. */
  readonly delayMs?: number;
  /** The deadline of one send. Default 10000. */
  readonly deliveryTimeoutMs?: number;
  /** The host's cancel: a cancelled send gives the claim back (`released`). */
  readonly signal?: AbortSignal;
}

export type OutboxCheck = { readonly status: 'ok' } | { readonly status: 'mismatch'; readonly problems: readonly string[] };

/** A plain lower-case identifier (PostgreSQL's limit is 63 bytes); quoted wherever it is used. */
const NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const DEFAULT_TABLE = 'audit_outbox';
/** The table's name leaves room for the suffixes of its index and trigger names within 63 bytes. */
const MAX_TABLE = 51;
const MAX_INT = 2 ** 31 - 1;
/** An ID or a receipt reference: visible ASCII, 1-256 (contracts/11 §1.1). */
const OPAQUE = /^[\x21-\x7e]{1,256}$/;
/** A reason code: the only text a mark records (INV-14). The table checks the same pattern. */
const REASON = /^[a-z_]{1,32}$/;

/** The columns of the table and their PostgreSQL types (information_schema.columns.data_type). */
const COLUMNS: readonly (readonly [string, string])[] = Object.freeze([
  ['event_id', 'text'], ['tenant_id', 'text'], ['created_at', 'timestamp with time zone'], ['event', 'jsonb'],
  ['attempts', 'integer'], ['delivered_at', 'timestamp with time zone'], ['delivered_ref', 'text'],
  ['next_attempt_at', 'timestamp with time zone'], ['lease_until', 'timestamp with time zone'], ['last_error', 'text'],
  ['dead_at', 'timestamp with time zone'],
] as const);
/** The event and its scope: never changed. */
const EVENT_COLUMNS = ['event_id', 'tenant_id', 'created_at', 'event'] as const;
/** The delivery state: the only columns the delivery role may change. */
const DELIVERY_COLUMNS = ['attempts', 'lease_until', 'delivered_at', 'delivered_ref', 'next_attempt_at', 'last_error', 'dead_at'] as const;

function tableOf(o: OutboxTable | undefined, name: string): string {
  const table = o?.table ?? DEFAULT_TABLE;
  if (typeof table !== 'string' || !NAME.test(table) || table.length > MAX_TABLE) throw new TypeError(`${name}: table is a plain lower-case name of at most ${MAX_TABLE} characters`);
  return table;
}

function positive(n: unknown, name: string): number {
  if (!Number.isSafeInteger(n) || (n as number) < 1 || (n as number) > MAX_INT) throw new TypeError(`${name}: a positive integer`);
  return n as number;
}

function eventIdOf(v: unknown, name: string): string {
  if (typeof v !== 'string' || !OPAQUE.test(v)) throw new TypeError(`${name}: eventId is visible ASCII, 1-256`);
  return v;
}

function reasonOf(v: unknown, name: string): string {
  if (typeof v !== 'string' || !REASON.test(v)) throw new TypeError(`${name}: error is a reason code`);
  return v;
}

/**
 * The statements that create the outbox table, its index of open events and its rules, in order, for
 * the table's owner to run (the host's migration). The rules (a trigger): an event and its scope
 * never change; a delivered or dead-lettered event is final; attempts only grow; nothing is deleted
 * or truncated. With `tenantsTable`, the tenant column references that table's primary key. Names
 * that are not plain lower-case identifiers are refused (TypeError).
 */
export function outboxTableStatements({ table, tenantsTable }: OutboxTable & { readonly tenantsTable?: string } = {}): readonly string[] {
  const t = tableOf(table === undefined ? {} : { table }, 'outboxTableStatements');
  if (tenantsTable !== undefined && (typeof tenantsTable !== 'string' || !NAME.test(tenantsTable))) throw new TypeError('outboxTableStatements: tenantsTable is a plain lower-case name');
  const tenantColumn = tenantsTable === undefined ? 'tenant_id text not null' : `tenant_id text not null references "${tenantsTable}"`;
  return Object.freeze([
    `create table "${t}" (event_id text primary key, ${tenantColumn},
     created_at timestamptz not null default clock_timestamp(), event jsonb not null,
     attempts integer not null default 0 check (attempts >= 0), delivered_at timestamptz, delivered_ref text,
     next_attempt_at timestamptz, lease_until timestamptz, last_error text check (last_error ~ '^[a-z_]{1,32}$'), dead_at timestamptz,
     check (delivered_at is null or dead_at is null), check (delivered_ref is null or delivered_at is not null))`,
    `create index "${t}_pending" on "${t}" (created_at, event_id) where delivered_at is null and dead_at is null`,
    `create function "${t}_guard"() returns trigger language plpgsql as $$
     begin
       if tg_op in ('DELETE', 'TRUNCATE') then raise exception 'audit events are never deleted here'; end if;
       if (new.event_id, new.tenant_id, new.created_at, new.event) is distinct from (old.event_id, old.tenant_id, old.created_at, old.event) then
         raise exception 'an audit event and its scope never change';
       end if;
       if old.delivered_at is not null or old.dead_at is not null then raise exception 'a delivered or dead-lettered audit event is final'; end if;
       if new.attempts < old.attempts then raise exception 'delivery attempts never go down'; end if;
       return new;
     end $$`,
    `create trigger "${t}_guard" before update or delete on "${t}" for each row execute function "${t}_guard"()`,
    `create trigger "${t}_no_truncate" before truncate on "${t}" for each statement execute function "${t}_guard"()`,
  ]);
}

/**
 * The privileges, for the table's owner to grant: the writing role (the host's serving role) INSERT
 * only; the delivery role SELECT and UPDATE of the delivery columns only. At least one role; two
 * different roles. Schema usage is the host's.
 */
export function outboxGrantStatements({ table, writer, worker }: OutboxTable & { readonly writer?: string; readonly worker?: string }): readonly string[] {
  const t = tableOf(table === undefined ? {} : { table }, 'outboxGrantStatements');
  for (const [k, v] of [['writer', writer], ['worker', worker]] as const) {
    if (v !== undefined && (typeof v !== 'string' || !NAME.test(v))) throw new TypeError(`outboxGrantStatements: ${k} is a plain lower-case role name`);
  }
  if (writer === undefined && worker === undefined) throw new TypeError('outboxGrantStatements: a writer or a worker role');
  if (writer !== undefined && writer === worker) throw new TypeError('outboxGrantStatements: the writer and the worker are different roles');
  const out: string[] = [];
  if (writer !== undefined) out.push(`grant insert on "${t}" to "${writer}"`);
  if (worker !== undefined) out.push(`grant select, update (${DELIVERY_COLUMNS.join(', ')}) on "${t}" to "${worker}"`);
  return Object.freeze(out);
}

/**
 * Checks, once at start-up on each connection that writes or delivers events, that the outbox table
 * has the columns and types this module writes and reads, that its rules are in force (both triggers
 * present and enabled), and that the connection can neither bypass them nor remove or change an
 * event: not a superuser, not the table's owner, no DELETE or TRUNCATE, no UPDATE of an event column.
 * Problems are listed; the host refuses to write or deliver on any.
 */
export async function checkOutboxTable(
  // Any database: only information_schema and the catalog are read.
  db: Kysely<any>,
  { table, schema = 'public' }: OutboxTable & { readonly schema?: string } = {},
): Promise<OutboxCheck> {
  const name = table ?? DEFAULT_TABLE;
  if (typeof name !== 'string' || !NAME.test(name) || name.length > MAX_TABLE || typeof schema !== 'string' || !NAME.test(schema)) {
    return Object.freeze({ status: 'mismatch', problems: Object.freeze(['table_name']) });
  }
  const problems: string[] = [];
  const columns = await sql<{ column_name: string; data_type: string }>`select column_name, data_type from information_schema.columns
    where table_schema = ${schema} and table_name = ${name}`.execute(db);
  const actual = new Map(columns.rows.map((r) => [r.column_name, r.data_type]));
  for (const [column, type] of COLUMNS) {
    const t = actual.get(column);
    if (t === undefined) problems.push(`column_missing:${column}`);
    else if (t !== type) problems.push(`column_type:${column}`);
  }
  const rel = (await sql<{ superuser: boolean; owner: boolean; can_delete: boolean; can_truncate: boolean; can_change_event: boolean }>`
    select (select rolsuper from pg_roles where rolname = current_user) as superuser,
      pg_has_role(current_user, c.relowner, 'USAGE') as owner,
      has_table_privilege(c.oid, 'DELETE') as can_delete, has_table_privilege(c.oid, 'TRUNCATE') as can_truncate,
      exists (select 1 from pg_attribute a where a.attrelid = c.oid and not a.attisdropped
        and a.attname = any(cast(${[...EVENT_COLUMNS]} as text[])) and has_column_privilege(c.oid, a.attnum, 'UPDATE')) as can_change_event
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = ${schema} and c.relname = ${name} and c.relkind in ('r', 'p')`.execute(db)).rows[0];
  if (rel === undefined) {
    problems.push('table_missing');
  } else {
    if (rel.superuser !== false) problems.push('role_superuser');
    if (rel.owner !== false) problems.push('role_owner');
    if (rel.can_delete !== false) problems.push('privilege:delete');
    if (rel.can_truncate !== false) problems.push('privilege:truncate');
    if (rel.can_change_event !== false) problems.push('privilege:update_event');
    const triggers = await sql<{ tgname: string; tgenabled: string; tgtype: number }>`select t.tgname, t.tgenabled, t.tgtype
      from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = ${schema} and c.relname = ${name} and not t.tgisinternal`.execute(db);
    // tgtype bits: 1 row, 2 before, 8 delete, 16 update, 32 truncate.
    for (const [trigger, bits, row] of [[`${name}_guard`, 2 | 8 | 16, true], [`${name}_no_truncate`, 2 | 32, false]] as const) {
      const found = triggers.rows.find((r) => r.tgname === trigger);
      if (found === undefined || (found.tgtype & bits) !== bits || ((found.tgtype & 1) === 1) !== row) problems.push(`trigger_missing:${trigger}`);
      else if (found.tgenabled !== 'O' && found.tgenabled !== 'A') problems.push(`trigger_disabled:${trigger}`);
    }
  }
  return problems.length === 0 ? Object.freeze({ status: 'ok' }) : Object.freeze({ status: 'mismatch', problems: Object.freeze(problems) });
}

/**
 * Writes `event` to the outbox in `t`, the host's transaction that changes the business row and writes
 * the receipt (INV-15); returns its event ID. The event is validated first: one that is not an audit
 * event, or a connection that is not a transaction, is refused before any query (TypeError; the error
 * names the key, never a value). A second write of one event ID fails on the primary key (23505).
 */
export async function enqueueAuditEvent(t: Kysely<any>, event: unknown, o: OutboxTable = {}): Promise<string> {
  const table = sql.table(tableOf(o, 'enqueueAuditEvent'));
  if (t?.isTransaction !== true) throw new TypeError('enqueueAuditEvent: t is the host\'s transaction (INV-15)');
  const v = validateAuditEvent(event);
  if (v.status !== 'ok') throw new TypeError(`enqueueAuditEvent: not an audit event (${v.path})`);
  const inserted = await sql`insert into ${table} (event_id, tenant_id, event)
    values (${v.event.eventId}, ${v.event.scope.tenantId}, cast(${JSON.stringify(v.event)} as jsonb))`.execute(t);
  // A BEFORE INSERT trigger can suppress the write without an SQL error.
  // No RETURNING: the host's writer has INSERT only (ADR-057).
  if (inserted.numAffectedRows !== 1n) throw new Error('enqueueAuditEvent: expected one inserted row');
  return v.event.eventId;
}

const OPEN = sql`delivered_at is null and dead_at is null`;
const DUE = sql`${OPEN} and (next_attempt_at is null or next_attempt_at <= clock_timestamp())
  and (lease_until is null or lease_until <= clock_timestamp())`;
const ms = (n: number): RawBuilder<unknown> => sql`cast(${n} as integer) * interval '1 millisecond'`;
const changed = (r: { readonly numAffectedRows?: bigint; readonly rows: readonly unknown[] }): boolean => Number(r.numAffectedRows ?? r.rows.length) === 1;

/** Claims the oldest due event (attempts + 1, a lease of `leaseMs` on the database clock); undefined if none is due. */
export async function claimNext(db: Kysely<any>, o: OutboxTable & { readonly leaseMs: number }): Promise<ClaimedEvent | undefined> {
  const t = sql.table(tableOf(o, 'claimNext'));
  const leaseMs = positive(o?.leaseMs, 'claimNext: leaseMs');
  const row = (await sql<{ event_id: string; tenant_id: string; event: unknown; attempts: number }>`update ${t} o
    set attempts = o.attempts + 1, lease_until = clock_timestamp() + ${ms(leaseMs)}
    where o.event_id = (select event_id from ${t} where ${DUE} order by created_at, event_id limit 1 for update skip locked)
    returning o.event_id, o.tenant_id, o.event, o.attempts`.execute(db)).rows[0];
  if (row === undefined) return undefined;
  return Object.freeze({ eventId: row.event_id, tenantId: row.tenant_id, attempts: Number(row.attempts), event: row.event });
}

/** Marks an event delivered (by any claim of it: the event was sent); false if it is final already. */
export async function markDelivered(db: Kysely<any>, o: OutboxTable & { readonly eventId: string; readonly ref?: string | null }): Promise<boolean> {
  const t = sql.table(tableOf(o, 'markDelivered'));
  const eventId = eventIdOf(o.eventId, 'markDelivered');
  const ref = o.ref ?? null;
  if (ref !== null && (typeof ref !== 'string' || !OPAQUE.test(ref))) throw new TypeError('markDelivered: ref is visible ASCII, 1-256');
  return changed(await sql`update ${t} set delivered_at = clock_timestamp(), delivered_ref = ${ref}, lease_until = null, last_error = null
    where event_id = ${eventId} and ${OPEN}`.execute(db));
}

/** Schedules a retry of this claim after `delayMs`; false if the claim was lost or the event is final. */
export async function markRetry(
  db: Kysely<any>,
  o: OutboxTable & { readonly eventId: string; readonly attempts: number; readonly delayMs: number; readonly error: string },
): Promise<boolean> {
  const t = sql.table(tableOf(o, 'markRetry'));
  const eventId = eventIdOf(o.eventId, 'markRetry');
  const attempts = positive(o.attempts, 'markRetry: attempts');
  const delayMs = positive(o.delayMs, 'markRetry: delayMs');
  const error = reasonOf(o.error, 'markRetry');
  return changed(await sql`update ${t} set next_attempt_at = clock_timestamp() + ${ms(delayMs)}, lease_until = null, last_error = ${error}
    where event_id = ${eventId} and attempts = ${attempts} and ${OPEN}`.execute(db));
}

/** Dead-letters this claim's event; false if the claim was lost or the event is final. */
export async function markDead(db: Kysely<any>, o: OutboxTable & { readonly eventId: string; readonly attempts: number; readonly error: string }): Promise<boolean> {
  const t = sql.table(tableOf(o, 'markDead'));
  const eventId = eventIdOf(o.eventId, 'markDead');
  const attempts = positive(o.attempts, 'markDead: attempts');
  const error = reasonOf(o.error, 'markDead');
  return changed(await sql`update ${t} set dead_at = clock_timestamp(), lease_until = null, next_attempt_at = null, last_error = ${error}
    where event_id = ${eventId} and attempts = ${attempts} and ${OPEN}`.execute(db));
}

/** Gives this claim back without a retry delay (the worker's own cancel); false if the claim was lost or the event is final. */
export async function release(db: Kysely<any>, o: OutboxTable & { readonly eventId: string; readonly attempts: number }): Promise<boolean> {
  const t = sql.table(tableOf(o, 'release'));
  const eventId = eventIdOf(o.eventId, 'release');
  const attempts = positive(o.attempts, 'release: attempts');
  return changed(await sql`update ${t} set lease_until = null where event_id = ${eventId} and attempts = ${attempts} and ${OPEN}`.execute(db));
}

/** The stored event, validated again against its row; undefined if it is not one. */
function storedEvent(row: ClaimedEvent): AuditEvent | undefined {
  try {
    const v = validateAuditEvent(typeof row.event === 'string' ? JSON.parse(row.event) : row.event);
    if (v.status === 'ok' && v.event.eventId === row.eventId && v.event.scope.tenantId === row.tenantId) return v.event;
  } catch {
    // not an event
  }
  return undefined;
}

type SinkAnswer =
  | { readonly status: 'delivered'; readonly ref: string | null }
  | { readonly status: 'retry'; readonly reason: string; readonly retryAfterMs: number }
  | { readonly status: 'rejected'; readonly reason: string };

const RETRY_REASONS: ReadonlySet<string> = new Set(['network', 'timeout', 'aborted', 'unavailable', 'rate_limited', 'unauthorized', 'not_found', 'unknown_response', 'sink_error']);
const REJECT_REASONS: ReadonlySet<string> = new Set(['invalid_event', 'too_large', 'client_error']);
const SINK_ERROR: SinkAnswer = Object.freeze({ status: 'retry', reason: 'sink_error', retryAfterMs: 0 });
const STOPPED: unique symbol = Symbol('stopped');

/** The sink's answer in the port's shapes; anything else a sink error. */
function resultOf(r: unknown): SinkAnswer {
  if (typeof r !== 'object' || r === null) return SINK_ERROR;
  const a = r as { status?: unknown; reason?: unknown; retryAfterMs?: unknown; receipt?: { id?: unknown } };
  if (a.status === 'delivered') {
    const id = a.receipt?.id;
    return { status: 'delivered', ref: typeof id === 'string' && OPAQUE.test(id) ? id : null };
  }
  if (a.status === 'retry' && typeof a.reason === 'string' && RETRY_REASONS.has(a.reason)) {
    const after = Number.isSafeInteger(a.retryAfterMs) && (a.retryAfterMs as number) >= 0 ? (a.retryAfterMs as number) : 0;
    return { status: 'retry', reason: a.reason, retryAfterMs: after };
  }
  if (a.status === 'rejected' && typeof a.reason === 'string' && REJECT_REASONS.has(a.reason)) return { status: 'rejected', reason: a.reason };
  return SINK_ERROR;
}

/** Calls `sink.deliver(event, { signal })` under `signal` and the deadline; the raw answer, or a retry if stopped or thrown. */
async function send(sink: AuditSink, event: AuditEvent, signal: AbortSignal, deliveryTimeoutMs: number): Promise<unknown> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(deliveryTimeoutMs)]);
  const sent = Promise.resolve().then(() => sink.deliver(event, { signal: deadline }));
  sent.catch(() => {}); // a late rejection is dropped
  let onAbort: () => void = () => {};
  const stopped = new Promise<typeof STOPPED>((resolve) => {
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
 * then marks the claim. Returns undefined if none was due, or if `signal` has already ended: then
 * nothing is claimed and the sink is not called (RV-06, DOC-17 R-09). Results: delivered, delivered_already_final
 * (another claim recorded it first), retry, released (cancelled by `signal`), dead_letter (rejected,
 * stored_invalid, or still failing at `maxAttempts`), claim_lost. Options are checked before any query
 * (TypeError), the lease longer than the deadline among them.
 */
export async function deliverOnce(db: Kysely<any>, o: DeliveryOptions): Promise<Delivery | undefined> {
  const table = tableOf(o, 'deliverOnce');
  if (typeof o.sink?.deliver !== 'function') throw new TypeError('deliverOnce: sink is an AuditSink');
  const leaseMs = positive(o.leaseMs, 'deliverOnce: leaseMs');
  const maxAttempts = positive(o.maxAttempts, 'deliverOnce: maxAttempts');
  const delayMs = positive(o.delayMs ?? 1000, 'deliverOnce: delayMs');
  const deliveryTimeoutMs = positive(o.deliveryTimeoutMs ?? 10_000, 'deliverOnce: deliveryTimeoutMs');
  if (leaseMs <= deliveryTimeoutMs) throw new TypeError('deliverOnce: leaseMs is longer than deliveryTimeoutMs');
  const signal = o.signal ?? new AbortController().signal;
  // RV-06 (DOC-17 R-09): a cancelled worker claims nothing (a claim counts an attempt).
  if (signal.aborted) return undefined;
  const row = await claimNext(db, { table, leaseMs });
  if (row === undefined) return undefined;
  const { eventId, attempts } = row;
  const out = (result: DeliveryResult, reason?: string): Delivery => Object.freeze({ eventId, attempt: attempts, result, ...(reason === undefined ? {} : { reason }) });
  const event = storedEvent(row);
  if (event === undefined) return out(await markDead(db, { table, eventId, attempts, error: 'stored_invalid' }) ? 'dead_letter' : 'claim_lost', 'stored_invalid');
  // Cancelled during the claim: given back without calling the sink.
  if (signal.aborted) return out(await release(db, { table, eventId, attempts }) ? 'released' : 'claim_lost', 'aborted');
  const r = resultOf(await send(o.sink, event, signal, deliveryTimeoutMs));
  if (r.status === 'delivered') return out(await markDelivered(db, { table, eventId, ref: r.ref }) ? 'delivered' : 'delivered_already_final');
  if (r.status === 'retry' && signal.aborted) return out(await release(db, { table, eventId, attempts }) ? 'released' : 'claim_lost', r.reason);
  if (r.status === 'retry' && attempts < maxAttempts) {
    const wait = Math.min(Math.max(delayMs, r.retryAfterMs), MAX_INT);
    return out(await markRetry(db, { table, eventId, attempts, delayMs: wait, error: r.reason }) ? 'retry' : 'claim_lost', r.reason);
  }
  return out(await markDead(db, { table, eventId, attempts, error: r.reason }) ? 'dead_letter' : 'claim_lost', r.reason);
}
