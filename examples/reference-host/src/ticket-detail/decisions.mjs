// Only the short claim/settlement transactions touch the lease. Never hold
// a transaction over the sink call. A lost worker's token cannot settle a
// replacement's claim. The receiver deduplicates retries by the same eventId.
import { withAuthzContext } from '@accesskit-js/plan-kysely';

const deliveryMs = 1000;
const leaseMs = 5000;
const settlementReserveMs = 1000;

function hasSendWindow(claim, at) {
  const remaining = claim.expiresMs - at;
  return remaining >= deliveryMs + settlementReserveMs && remaining <= leaseMs;
}

export function sqliteDecisions(db, tenantId) {
  function atomic(run) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      db.exec('COMMIT');
      return result;
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
    }
  }
  const next = (now = Date.now()) => db.prepare(`SELECT d.*, a.attempt FROM ticket_read_decisions d
    LEFT JOIN ticket_decision_delivery a ON a.correlation_id=d.correlation_id AND a.attempt=(
      SELECT MAX(prior.attempt) FROM ticket_decision_delivery prior WHERE prior.correlation_id=d.correlation_id)
    LEFT JOIN ticket_decision_leases l ON l.correlation_id=d.correlation_id
    WHERE d.tenant_id=? AND (a.attempt IS NULL OR (a.state='retry' AND a.next_attempt_ms<=?))
      AND (l.expires_ms IS NULL OR l.expires_ms<=?)
    ORDER BY d.rowid LIMIT 1`).get(tenantId, now, now);
  return {
    next,
    claim: now => atomic(() => {
      const row = next(now);
      if (!row) return undefined;
      const token = crypto.randomUUID();
      const result = db.prepare(`INSERT INTO ticket_decision_leases(correlation_id,token,expires_ms)
        VALUES (?,?,?) ON CONFLICT(correlation_id) DO UPDATE SET token=excluded.token,expires_ms=excluded.expires_ms
        WHERE expires_ms<=?`).run(row.correlation_id, token, now + leaseMs, now);
      if (result.changes !== 1n) throw new Error('Decision lease unavailable');
      return { row, token, expiresMs: now + leaseMs };
    }),
    reclaim: ({ row, token }, now) => atomic(() => {
      const fresh = crypto.randomUUID();
      const result = db.prepare(`UPDATE ticket_decision_leases SET token=?, expires_ms=?
        WHERE correlation_id=? AND token=?
        AND EXISTS (SELECT 1 FROM ticket_read_decisions WHERE correlation_id=? AND tenant_id=?)`)
        .run(fresh, now + leaseMs, row.correlation_id, token, row.correlation_id, tenantId);
      if (result.changes !== 1n) return undefined;
      return { row, token: fresh, expiresMs: now + leaseMs };
    }),
    save: (outcome, token) => atomic(() => {
      const { correlation_id: id, attempt, state, recorded_at_ms, next_attempt_ms, reason } = outcome;
      const released = db.prepare(`DELETE FROM ticket_decision_leases WHERE correlation_id=? AND token=?
        AND EXISTS (SELECT 1 FROM ticket_read_decisions WHERE correlation_id=? AND tenant_id=?)`)
        .run(id, token, id, tenantId);
      if (released.changes === 1n) {
        const result = db.prepare(`INSERT INTO ticket_decision_delivery
          (correlation_id,attempt,state,recorded_at_ms,next_attempt_ms,reason)
          VALUES (?,?,?,?,?,?) ON CONFLICT(correlation_id,attempt) DO NOTHING`)
          .run(id, attempt, state, recorded_at_ms, next_attempt_ms, reason);
        if (result.changes === 1n) return true;
      }
      return state === 'delivered' && !!db.prepare(`SELECT 1 FROM ticket_decision_delivery a
        JOIN ticket_read_decisions d USING(correlation_id)
        WHERE d.tenant_id=? AND a.correlation_id=? AND a.attempt=? AND a.state='delivered'`).get(tenantId, id, attempt);
    }),
  };
}

export function pgDecisions(db, tenantId) {
  const run = fn => db.transaction().setIsolationLevel('read committed')
    .execute(tx => withAuthzContext(tx, { 'accesskit.tenant_id': tenantId }, fn));
  const next = (tx, now) => tx.selectFrom('ticket_decisions as d')
    .leftJoinLateral(eb => eb.selectFrom('ticket_decision_delivery')
      .select(['attempt','state','next_attempt_ms']).whereRef('correlation_id', '=', 'd.correlation_id')
      .orderBy('attempt','desc').limit(1).as('a'), join => join.onTrue())
    .leftJoin('ticket_decision_leases as l', 'l.correlation_id', 'd.correlation_id')
    .selectAll('d').select('a.attempt').where('d.tenant_id', '=', tenantId)
    .where(eb => eb.or([eb('l.expires_ms','is',null), eb('l.expires_ms','<=',now)]))
    .where(eb => eb.or([eb('a.attempt', 'is', null),
      eb.and([eb('a.state', '=', 'retry'), eb('a.next_attempt_ms', '<=', now)])]))
    .orderBy('d.recorded_at').orderBy('d.correlation_id').executeTakeFirst();
  const release = (tx, id, token) => tx.deleteFrom('ticket_decision_leases')
    .where('tenant_id', '=', tenantId).where('correlation_id', '=', id).where('token', '=', token).executeTakeFirst();
  return {
    next: (now = Date.now()) => run(tx => next(tx, now)),
    claim: now => run(async tx => {
      const row = await next(tx, now);
      if (!row) return undefined;
      const id = row.correlation_id;
      const lease = { token: crypto.randomUUID(), expires_ms: now + leaseMs };
      const result = await tx.insertInto('ticket_decision_leases').values({ tenant_id: tenantId, correlation_id: id, ...lease })
        .onConflict(c => c.column('correlation_id').doUpdateSet(lease)
          .where('ticket_decision_leases.expires_ms', '<=', now)).executeTakeFirst();
      if (result.numInsertedOrUpdatedRows !== 1n) return undefined;
      // A concurrent sender may have settled and removed its lease since
      // selection. Check again after taking ownership, in a fresh snapshot.
      const latest = await tx.selectFrom('ticket_decision_delivery').select('attempt')
        .where('correlation_id', '=', id).orderBy('attempt', 'desc').limit(1).executeTakeFirst();
      if ((latest?.attempt ?? null) !== row.attempt) {
        await release(tx, id, lease.token);
        return undefined;
      }
      return { row, token: lease.token, expiresMs: lease.expires_ms };
    }),
    reclaim: ({ row, token }, now) => run(async tx => {
      const lease = { token: crypto.randomUUID(), expires_ms: now + leaseMs };
      const result = await tx.updateTable('ticket_decision_leases').set(lease)
        .where('tenant_id', '=', tenantId).where('correlation_id', '=', row.correlation_id)
        .where('token', '=', token).executeTakeFirst();
      if (result.numUpdatedRows !== 1n) return undefined;
      return { row, token: lease.token, expiresMs: lease.expires_ms };
    }),
    save: (outcome, token) => run(async tx => {
      const released = await release(tx, outcome.correlation_id, token);
      if (released.numDeletedRows === 1n) {
        const result = await tx.insertInto('ticket_decision_delivery').values({ ...outcome, tenant_id: tenantId })
          .onConflict(c => c.columns(['correlation_id','attempt']).doNothing()).executeTakeFirst();
        if (result.numInsertedOrUpdatedRows === 1n) return true;
      }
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
  // A one-shot worker may have no other active handle after HTTP shutdown.
  const controller = new AbortController();
  const { signal } = controller;
  const stopped = Promise.withResolvers();
  const deadline = performance.now() + deliveryMs;
  const timer = setTimeout(() => {
    stopped.resolve(undefined);
    controller.abort(new DOMException('Decision delivery deadline', 'TimeoutError'));
  }, deliveryMs);
  try {
    const answer = await Promise.race([sink.deliver(event, { signal }), stopped.promise]);
    if (!signal.aborted && performance.now() < deadline) {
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
  finally { clearTimeout(timer); }
  return { state: 'retry', reason: 'transient' };
}

// One due decision per call. A caller schedules polling and monitors dead
// letters. No receipt or committed operation on this stream.
export async function deliverDecision(port, sink, { now = Date.now, alert = console.warn } = {}) {
  try {
    let claim = await port.claim(now());
    if (!claim) return 'empty';
    // The pool, a lock or commit may have consumed the lease before the
    // sender even starts. Reacquire once with a fresh token only if the
    // prior token is still present. Never send on a short second lease.
    const ready = now();
    if (!hasSendWindow(claim, ready)) {
      claim = await port.reclaim(claim, ready);
      if (!claim || !hasSendWindow(claim, now())) return 'retry';
    }
    const { row, token } = claim;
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
      recorded_at_ms: at, next_attempt_ms: next, reason }, token)) return 'retry';
    if (state === 'dead') {
      // Notification is best effort. Monitor the durable dead letters even
      // when the notifier is unavailable or the worker is shutting down.
      void Promise.resolve()
        .then(() => alert({ alert: 'audit_dead_letter', stream: 'decision', attempt, reason }))
        .catch(() => {});
    }
    return state;
  } catch { return 'retry'; }
}
