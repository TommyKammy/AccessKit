import type { Pool, PoolClient } from 'pg';
import { err, ok, type Result } from '@accesskit/contract';
import type { AuditEvent, AuditSink, SqlQueryable, TransactionRunner } from './types.js';

const INSERT_AUDIT_SQL = `
  INSERT INTO audit_outbox (
    tenant_id, correlation_id, principal_id, principal_kind,
    actor_id, actor_kind, channel, action, resource_type, resource_id,
    policy_version, decision, reason_tag, accessed_fields, redacted_fields, dlp_applied
  ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
  RETURNING 1
`;

export class PgAuditOutboxSink implements AuditSink<PoolClient> {
  constructor(private readonly pool: SqlQueryable) {}

  async record(event: AuditEvent, tx?: PoolClient): Promise<Result<void>> {
    const db = tx ?? this.pool;
    const { ctx } = event;
    try {
      const { rows } = await db.query(INSERT_AUDIT_SQL, [
        ctx.tenantId,
        ctx.correlationId,
        ctx.principal.id,
        ctx.principal.kind,
        ctx.actor?.id ?? null,
        ctx.actor?.kind ?? null,
        ctx.channel,
        event.action,
        event.resourceType,
        event.resourceId,
        ctx.policyVersion,
        event.decision,
        event.reasonTag,
        [...event.accessedFields],
        [...event.redactedFields],
        event.dlpApplied,
      ]);
      if (rows.length === 1) return ok(undefined);
    } catch {
      // An exception and a suppressed INSERT both leave no confirmed outbox row.
    }
    return err({
      code: 'AUDIT_UNAVAILABLE',
      publicMessage: 'Security audit service is unavailable.',
      httpStatus: 503,
      reasonTag: 'audit.pg_outbox_write_failed',
    });
  }
}

export function createPgTransactionRunner(pool: Pool): TransactionRunner<PoolClient> {
  return {
    async withTransaction<T>(fn: (tx: PoolClient) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const res = await fn(client);
        await client.query('COMMIT');
        return res;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
  };
}
