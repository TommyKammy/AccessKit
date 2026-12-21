// Append one outcome per attempt on the separate delivery connection. The
// (correlation_id, attempt) key fences stale workers. A receiver still has
// to deduplicate the same eventId after concurrent sends or a lost ack.
import { withAuthzContext } from '@accesskit/plan-kysely';

export function sqliteDecisions(db, tenantId) {
  return {
    next: (now = Date.now()) => db.prepare(`SELECT d.*, a.attempt FROM ticket_read_decisions d
      LEFT JOIN ticket_decision_delivery a ON a.correlation_id=d.correlation_id AND a.attempt=(
        SELECT MAX(prior.attempt) FROM ticket_decision_delivery prior WHERE prior.correlation_id=d.correlation_id)
      WHERE d.tenant_id=? AND (a.attempt IS NULL OR (a.state='retry' AND a.next_attempt_ms<=?))
      ORDER BY d.rowid LIMIT 1`).get(tenantId, now),
    save(outcome) {
      const { correlation_id: id, attempt, state, recorded_at_ms, next_attempt_ms, reason } = outcome;
      const result = db.prepare(`INSERT INTO ticket_decision_delivery
        (correlation_id,attempt,state,recorded_at_ms,next_attempt_ms,reason)
        SELECT correlation_id,?,?,?,?,? FROM ticket_read_decisions WHERE correlation_id=? AND tenant_id=?
        ON CONFLICT(correlation_id,attempt) DO NOTHING`)
        .run(attempt, state, recorded_at_ms, next_attempt_ms, reason, id, tenantId);
      if (result.changes === 1n) return true;
      return state === 'delivered' && !!db.prepare(`SELECT 1 FROM ticket_decision_delivery a
        JOIN ticket_read_decisions d USING(correlation_id)
        WHERE d.tenant_id=? AND a.correlation_id=? AND a.attempt=? AND a.state='delivered'`).get(tenantId, id, attempt);
    },
  };
}

export function pgDecisions(db, tenantId) {
  const run = fn => withAuthzContext(db, { 'accesskit.tenant_id': tenantId }, fn);
  return {
    next: (now = Date.now()) => run(tx => tx.selectFrom('ticket_decisions as d')
      .leftJoinLateral(eb => eb.selectFrom('ticket_decision_delivery')
        .select(['attempt','state','next_attempt_ms']).whereRef('correlation_id', '=', 'd.correlation_id')
        .orderBy('attempt','desc').limit(1).as('a'), join => join.onTrue())
      .selectAll('d').select('a.attempt').where('d.tenant_id', '=', tenantId)
      .where(eb => eb.or([eb('a.attempt', 'is', null),
        eb.and([eb('a.state', '=', 'retry'), eb('a.next_attempt_ms', '<=', now)])]))
      .orderBy('d.recorded_at').orderBy('d.correlation_id').executeTakeFirst()),
    save: outcome => run(async tx => {
      const result = await tx.insertInto('ticket_decision_delivery').values({ tenant_id: tenantId, ...outcome })
        .onConflict(c => c.columns(['correlation_id','attempt']).doNothing()).executeTakeFirst();
      if (result.numInsertedOrUpdatedRows === 1n) return true;
      return outcome.state === 'delivered' && !!await tx.selectFrom('ticket_decision_delivery').select('attempt')
        .where('tenant_id', '=', tenantId).where('correlation_id', '=', outcome.correlation_id)
        .where('attempt', '=', outcome.attempt).where('state', '=', 'delivered').executeTakeFirst();
    }),
  };
}

async function send(row, sink) {
  if (!['read','list','field_deny'].includes(row.operation) ||
      !['allow','deny','error'].includes(row.decision) ||
      (row.operation === 'field_deny' && row.decision !== 'deny')) return { state: 'dead', reason: 'stored_invalid' };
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
    if (!signal.aborted) {
      const { status, reason, retryAfterMs } = answer;
      if (status === 'delivered') return { state: 'delivered', reason: null };
      if (status === 'rejected' && ['invalid_event','too_large','client_error'].includes(reason)) {
        return { state: 'dead', reason };
      }
      if (status === 'retry' && Number.isSafeInteger(retryAfterMs) && retryAfterMs > 0) {
        return { state: 'retry', reason: 'transient', retryAfterMs };
      }
    }
  } catch { /* Never persist a receiver's message. */ }
  return { state: 'retry', reason: 'transient' };
}

// One due decision per call. A caller schedules polling and monitors dead
// letters. No receipt or committed operation on this stream.
export async function deliverDecision(port, sink, { now = Date.now, alert = console.warn } = {}) {
  try {
    const row = await port.next(now());
    if (!row) return 'empty';
    const attempt = Number(row.attempt) + 1;
    const result = await send(row, sink);
    const at = now();
    let { state, reason } = result;
    let next = null;
    if (state === 'retry') {
      if (attempt >= 12) {
        state = 'dead';
        reason = 'exhausted';
      } else {
        const delay = 1000 * 2 ** (attempt - 1);
        const jitter = Math.floor(delay * (1 + Math.random()) / 2);
        next = at + Math.min(3600000, Math.max(jitter, result.retryAfterMs ?? 0));
      }
    }
    if (!await port.save({ correlation_id: row.correlation_id, attempt, state,
      recorded_at_ms: at, next_attempt_ms: next, reason })) return 'retry';
    if (state === 'dead') {
      try { await alert({ alert: 'audit_dead_letter', stream: 'decision', attempt, reason }); }
      catch { /* The durable dead letter remains available to the operator. */ }
    }
    return state;
  } catch { return 'retry'; }
}
