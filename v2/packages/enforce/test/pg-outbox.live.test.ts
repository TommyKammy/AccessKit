import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { PoolClient } from 'pg';
import { openDisposablePool } from '../../../scripts/disposable-db.js';
import { JsonProtector } from '@accesskit/protect';
import {
  AccessKitEnforcer,
  createPgTransactionRunner,
  PgAuditOutboxSink,
} from '../src/index.js';
import {
  createTestAuthz,
  failing503Dlp,
  makeCtx,
  maskJohnDlp,
  TestTicketContract,
  ticketArrayFilters,
  type TestTicketRecord,
} from './fixtures.js';

const DATABASE_URL = process.env.DATABASE_URL;
const TARGET_TICKET_ID = '11111111-1111-4111-8111-000000000002';

async function loadTicketForUpdate(
  tx: PoolClient,
  tenantId: string,
  ticketId: string,
): Promise<TestTicketRecord | null> {
  const { rows } = await tx.query<Omit<TestTicketRecord, 'comments'>>(
    `SELECT id, tenant_id, assignee_id, status, priority, title,
            description, customer_email, internal_note, version
     FROM tickets
     WHERE id = $1::uuid AND tenant_id = $2
     FOR UPDATE`,
    [ticketId, tenantId],
  );
  const row = rows[0];
  if (!row) return null;
  const cmRes = await tx.query<TestTicketRecord['comments'][number]>(
    `SELECT id, author_id, is_internal, body, created_at::text AS created_at
     FROM ticket_comments
     WHERE tenant_id = $1 AND ticket_id = $2::uuid
     ORDER BY created_at ASC, id ASC`,
    [tenantId, row.id],
  );
  return { ...row, comments: cmRes.rows };
}

describe(
  'pg-outbox.live: 実 PostgreSQL 16 での ROLLBACK / deny COMMIT / 原子更新',
  { skip: !DATABASE_URL ? 'Set DATABASE_URL with docker compose up' : false },
  () => {
    it('実 PG で DLP 503 ロールバック・deny 監査 COMMIT 保持・正常原子更新が成立する', async () => {
      const pool = await openDisposablePool(process.env.DATABASE_URL, 4);
      const txRunner = createPgTransactionRunner(pool);
      const auditSink = new PgAuditOutboxSink(pool);
      const corrPrefix = `live-test-${crypto.randomUUID()}`;

      const origRes = await pool.query<{ status: string; title: string; version: number }>(
        'SELECT status, title, version FROM tickets WHERE id = $1::uuid',
        [TARGET_TICKET_ID],
      );
      const orig = origRes.rows[0];
      assert.ok(orig);

      const applyPgPatch = async (args: {
        tx: PoolClient;
        current: TestTicketRecord;
        patch: Readonly<Record<string, unknown>>;
        permittedFields: readonly string[];
        expectedVersion: number;
      }): Promise<TestTicketRecord | null> => {
        const sets: string[] = [];
        const params: unknown[] = [];
        for (const f of args.permittedFields) {
          params.push(args.patch[f]);
          sets.push(`${f} = $${params.length}`);
        }
        sets.push('version = version + 1', 'updated_at = now()');
        params.push(args.current.id, args.current.tenant_id, args.expectedVersion);

        const up = await args.tx.query<Omit<TestTicketRecord, 'comments'>>(
          `UPDATE tickets SET ${sets.join(', ')}
           WHERE id = $${params.length - 2}::uuid
             AND tenant_id = $${params.length - 1}
             AND version = $${params.length}
           RETURNING id, tenant_id, assignee_id, status, priority, title,
                     description, customer_email, internal_note, version`,
          params,
        );
        if (!up.rows[0]) return null;
        return { ...up.rows[0], comments: args.current.comments };
      };

      try {
        // 1. DLP 503 → 実 ROLLBACK
        const res503 = await new AccessKitEnforcer<PoolClient>(
          createTestAuthz(),
          new JsonProtector(failing503Dlp),
          { auditSink },
        ).enforceWrite({
          ctx: makeCtx({ roles: ['agent'], correlationId: `${corrPrefix}-rb` }),
          contract: TestTicketContract,
          action: 'ticket:update',
          resourceId: TARGET_TICKET_ID,
          rawInput: { version: orig.version, title: 'SHOULD_ROLLBACK' },
          txRunner,
          arrayItemFilters: ticketArrayFilters,
          loadForUpdate: (tx) => loadTicketForUpdate(tx, 'tenant-alpha', TARGET_TICKET_ID),
          applyPatch: applyPgPatch,
        });
        assert.equal(res503.ok, false);
        const afterRb = await pool.query<{ version: number }>(
          'SELECT version FROM tickets WHERE id = $1::uuid',
          [TARGET_TICKET_ID],
        );
        assert.equal(afterRb.rows[0]!.version, orig.version);

        // 2. deny 監査 COMMIT 保持
        const okEnforcer = new AccessKitEnforcer<PoolClient>(
          createTestAuthz(),
          new JsonProtector(maskJohnDlp),
          { auditSink },
        );
        const res403 = await okEnforcer.enforceWrite({
          ctx: makeCtx({ roles: ['agent'], correlationId: `${corrPrefix}-deny` }),
          contract: TestTicketContract,
          action: 'ticket:update',
          resourceId: TARGET_TICKET_ID,
          rawInput: { version: orig.version, priority: 'urgent' },
          txRunner,
          arrayItemFilters: ticketArrayFilters,
          loadForUpdate: (tx) => loadTicketForUpdate(tx, 'tenant-alpha', TARGET_TICKET_ID),
          applyPatch: applyPgPatch,
        });
        assert.equal(res403.ok, false);
        const auditDeny = await pool.query<{ decision: string }>(
          'SELECT decision FROM audit_outbox WHERE correlation_id = $1',
          [`${corrPrefix}-deny`],
        );
        assert.equal(auditDeny.rows[0]?.decision, 'deny');

        // 3. 正常原子更新
        const res200 = await okEnforcer.enforceWrite({
          ctx: makeCtx({ roles: ['agent'], correlationId: `${corrPrefix}-allow` }),
          contract: TestTicketContract,
          action: 'ticket:update',
          resourceId: TARGET_TICKET_ID,
          rawInput: { version: orig.version, title: 'Updated atomically' },
          txRunner,
          arrayItemFilters: ticketArrayFilters,
          loadForUpdate: (tx) => loadTicketForUpdate(tx, 'tenant-alpha', TARGET_TICKET_ID),
          applyPatch: applyPgPatch,
        });
        assert.equal(res200.ok, true);
      } finally {
        await pool.query(
          'UPDATE tickets SET status = $1, title = $2, version = $3 WHERE id = $4::uuid',
          [orig.status, orig.title, orig.version, TARGET_TICKET_ID],
        );
        await pool.query('DELETE FROM audit_outbox WHERE correlation_id LIKE $1', [`${corrPrefix}%`]);
        await pool.end();
      }
    });
  },
);
