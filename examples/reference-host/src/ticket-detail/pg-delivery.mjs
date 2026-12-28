// ADR-057/063. Open on a dedicated delivery connection, independently of
// HTTP. The host schedules polling, observes dead letters and owns the sinks.
import { checkOutboxTable, deliverOnce } from '@accesskit-js/audit-kysely';
import { checkRls } from '@accesskit-js/plan-kysely';
import { pgDecisions } from './decisions.mjs';

export async function openTicketDelivery(db) {
  const tables = ['ticket_decisions', 'ticket_decision_leases', 'ticket_decision_delivery'];
  if ((await checkOutboxTable(db)).status !== 'ok' || (await checkRls(db, tables)).status !== 'ok') {
    throw new Error('Ticket delivery schema mismatch');
  }
  return Object.freeze({
    // This sink is trusted for the whole success outbox. Never infer a
    // tenant filter here from the separate decision stream.
    deliverSuccess({ sink, leaseMs, deliveryTimeoutMs, delayMs, maxAttempts, signal }) {
      return deliverOnce(db, { sink, leaseMs, deliveryTimeoutMs, delayMs, maxAttempts, signal });
    },
    decisionsFor: tenantId => pgDecisions(db, tenantId),
  });
}
