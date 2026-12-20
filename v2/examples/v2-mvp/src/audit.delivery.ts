import type { Pool } from 'pg';
import { createPgTransactionRunner } from '@accesskit/enforce';

export interface AuditDelivery {
  source: string;
  generation: string;
  // Resolve with the exact key only after durable acceptance or verified replay.
  receive(key: string, event: unknown, signal: AbortSignal): Promise<string>;
  timeoutMs: number;
}

// Reference drain of a fixed set of committed rows. Each call can run in a new worker.
export async function dispatchOne(pool: Pool, ids: readonly string[], target: AuditDelivery,
  afterConfirmation?: () => void): Promise<'idle' | 'confirmed' | 'retry'> {
  if (!target.source.trim() || !target.generation.trim()) return 'retry';
  try {
    return await createPgTransactionRunner(pool).withTransaction(async (db) => {
      const { rows: [row] } = await db.query<{ id: string; event: unknown }>(
        `SELECT id::text, to_jsonb(o) - 'dispatched_at' - 'id' AS event FROM audit_outbox o
         WHERE id=ANY($1::bigint[]) AND dispatched_at IS NULL
         ORDER BY o.id LIMIT 1 FOR UPDATE SKIP LOCKED`, [ids]);
      if (!row) return 'idle';
      const key = JSON.stringify([target.source, target.generation, row.id]);
      const signal = AbortSignal.timeout(target.timeoutMs);
      const ack = await Promise.race([
        target.receive(key, row.event, signal),
        new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
      ]);
      if (signal.aborted || ack !== key) throw new Error('Unconfirmed delivery');
      afterConfirmation?.();
      const marked = await db.query(
        'UPDATE audit_outbox SET dispatched_at=clock_timestamp() WHERE id=$1 AND dispatched_at IS NULL', [row.id]);
      if (marked.rowCount !== 1) throw new Error('Unconfirmed outbox update');
      return 'confirmed';
    });
  } catch {
    return 'retry';
  }
}
