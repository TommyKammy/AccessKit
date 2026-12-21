// Dedicated decision stream. Only the separate delivery connection may
// acknowledge it. A lost acknowledgement leaves the same event pending.
import { withAuthzContext } from '@accesskit/plan-kysely';

export function sqliteDecisions(db, tenantId) {
  return {
    next: () => db.prepare(`SELECT d.* FROM ticket_read_decisions d
      LEFT JOIN ticket_decision_delivery a USING(correlation_id)
      WHERE d.tenant_id=? AND a.correlation_id IS NULL ORDER BY d.rowid LIMIT 1`).get(tenantId),
    ack: id => db.prepare('INSERT INTO ticket_decision_delivery(correlation_id) VALUES (?) ON CONFLICT DO NOTHING').run(id),
  };
}

export function pgDecisions(db, tenantId) {
  const run = fn => withAuthzContext(db, { 'accesskit.tenant_id': tenantId }, fn);
  return {
    next: () => run(tx => tx.selectFrom('ticket_decisions as d')
      .leftJoin('ticket_decision_delivery as a', 'a.correlation_id', 'd.correlation_id')
      .selectAll('d').where('d.tenant_id', '=', tenantId).where('a.correlation_id', 'is', null)
      .orderBy('d.recorded_at').orderBy('d.correlation_id').executeTakeFirst()),
    ack: id => run(tx => tx.insertInto('ticket_decision_delivery').values({ tenant_id: tenantId, correlation_id: id })
      .onConflict(c => c.doNothing()).execute()),
  };
}

// One attempt per invocation. The caller owns scheduling and the receiver
// deduplicates on eventId. No receipt or committed operation on this stream.
export async function deliverDecision(port, sink) {
  const row = await port.next();
  if (!row) return 'empty';
  if (!['read','list','field_deny'].includes(row.operation) ||
      !['allow','deny','error'].includes(row.decision) ||
      (row.operation === 'field_deny' && row.decision !== 'deny')) throw new Error('Invalid decision');
  const event = Object.freeze({
    eventId: 'decision.' + row.correlation_id, type: row.operation, outcome: row.decision,
    tenantId: row.tenant_id, principalId: row.principal_id, resourceId: row.resource_id,
    version: row.resource_version, accessEpoch: row.access_epoch,
    policyDigest: row.policy_digest, contractVersion: row.contract_version, recordedAt: row.recorded_at,
  });
  const signal = AbortSignal.timeout(1000);
  try {
    const stopped = new Promise(resolve => signal.addEventListener('abort', () => resolve(undefined), { once: true }));
    const answer = await Promise.race([sink.deliver(event, { signal }), stopped]);
    if (signal.aborted || answer?.status !== 'delivered') return 'retry';
    await port.ack(row.correlation_id);
    return 'delivered';
  } catch { return 'retry'; }
}
