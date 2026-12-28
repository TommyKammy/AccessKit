// I3-04c: type check of @accesskit-js/audit-kysely inside the throwaway consumer of
// scripts/package-check.mjs, with the consumer's own Kysely and audit package (lib "dom" for Kysely's
// declarations and AbortSignal, as plan-kysely.ts). Not executed.
import type { AuditSink } from '@accesskit-js/audit';
import {
  checkOutboxTable, claimNext, deliverOnce, enqueueAuditEvent, markDead, markDelivered, markRetry, outboxGrantStatements, outboxTableStatements, release,
  type ClaimedEvent, type Delivery, type DeliveryResult, type OutboxCheck,
} from '@accesskit-js/audit-kysely';
import type { Kysely, Transaction } from 'kysely';

declare const db: Kysely<Record<string, never>>;
declare const trx: Transaction<Record<string, never>>;
declare const sink: AuditSink;

const statements: readonly string[] = outboxTableStatements({ table: 'audit_outbox', tenantsTable: 'tenants' });
const grants: readonly string[] = outboxGrantStatements({ writer: 'app', worker: 'audit_worker' });
void statements;
void grants;
const checked: Promise<OutboxCheck> = checkOutboxTable(db, { schema: 'public' });
void checked;
const id: Promise<string> = enqueueAuditEvent(trx, { eventId: 'e-1' });
void id;
const claimed: Promise<ClaimedEvent | undefined> = claimNext(db, { leaseMs: 60_000 });
void claimed.then((c) => { if (c !== undefined) { const n: number = c.attempts; void n; } });
// @ts-expect-error the lease is required
void claimNext(db, {});
const marks: Promise<boolean>[] = [
  markDelivered(db, { eventId: 'e-1', ref: null }),
  markRetry(db, { eventId: 'e-1', attempts: 1, delayMs: 1000, error: 'timeout' }),
  markDead(db, { eventId: 'e-1', attempts: 1, error: 'client_error' }),
  release(db, { eventId: 'e-1', attempts: 1 }),
];
void marks;
const delivered: Promise<Delivery | undefined> = deliverOnce(db, {
  sink, leaseMs: 60_000, maxAttempts: 12, delayMs: 2_000, deliveryTimeoutMs: 10_000, signal: new AbortController().signal,
});
void delivered.then((d) => { if (d !== undefined) { const r: DeliveryResult = d.result; void r; } });
// @ts-expect-error the sink is required
void deliverOnce(db, { leaseMs: 60_000, maxAttempts: 12 });
