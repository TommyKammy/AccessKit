// I1-08b: revoking a workspace membership, as the host's administrative command (05 §2 "revoke
// membership: 管理専用host command, epoch bump、監査、旧cursor/response無効"; ADR-016, ADR-041, ADR-042;
// INV-11, INV-15).
//
// The command is not an HTTP route of the host and not a decision of the tenant policy: the actor
// needs the host's own permission `membership.revoke` in the tenant (pap_permissions, S18: a published
// policy cannot grant it), read again under the write lock. One BEGIN IMMEDIATE transaction, as the
// PAP's (pap.mjs) and the update's (write.mjs):
//   0. the actor's receipt of the same operation ID (`duplicate` / `operation_conflict`);
//   1. the actor: active, an active member of the tenant, with the permission (else `denied`);
//   2. the target: another principal (else `invalid`: an actor does not revoke itself) with a
//      membership in the tenant (else `not_found`) that is active (else `not_active`; nothing written);
//   3. the membership deactivated. The database moves the target's principal epoch forward in the
//      same statement (db.mjs trigger), so every decision, cursor and pending answer made for the
//      target before it is stale (03 §2, ADR-016); other principals' epochs do not move (I10);
//   4. the audit event and the receipt, then COMMIT. The event names the target by its opaque ID
//      and the changed field (`active`); the receipt's version is the target's principal epoch after
//      the change (a value never reused for another state).
import { createHash, randomUUID } from 'node:crypto';
import { Database } from 'node:sqlite';
import { PRINCIPAL_SNAPSHOT_SQL, snapshotOfRow } from './directory.mjs';

export const MEMBERSHIP_REVOKE = 'membership.revoke';
export const REVOKE_PURPOSE = 'membership.revoke';
const OPAQUE = /^[!-~]{1,256}$/; // as an operation ID and a principal ID elsewhere in the host

/** The fingerprint of a revocation's content: the same operation ID with another target is a conflict. */
const fingerprintOf = (tenantId, targetId) => `sha256:${createHash('sha256').update(JSON.stringify([REVOKE_PURPOSE, tenantId, targetId])).digest('hex')}`;

/** The audit event of a committed revocation (ADR-043's closed shape: the host's permission decided it). */
export function revokeEventOf({ record, tenantId, actor, targetId, operationId, resourceVersion }) {
  return {
    eventId: record.eventId,
    type: REVOKE_PURPOSE,
    occurredAt: record.at,
    scope: { tenantId, resourceType: 'Membership', resourceId: targetId },
    decision: { subjectId: actor.id, subjectKind: actor.kind, action: 'update', authority: 'host', permission: MEMBERSHIP_REVOKE, outcome: 'allow' },
    operation: { operationId, decisionId: record.decisionId, status: 'committed', resourceVersion, changedFields: ['active'] },
  };
}

/**
 * Opens the membership administration of the database at `path`.
 *
 * @param {string} path
 * @param {object} [options]
 * @param {number} [options.busyTimeoutMs] how long BEGIN IMMEDIATE waits for another writer (ms)
 * @param {() => number} [options.now] the clock of the receipt and the event (ms since the epoch)
 */
export function openMembershipAdmin(path, { busyTimeoutMs = 2000, now = Date.now } = {}) {
  const db = new Database(path, { readBigInts: true, timeout: busyTimeoutMs });
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA recursive_triggers = ON');
  const snapshotStmt = db.prepare(PRINCIPAL_SNAPSHOT_SQL);
  const permissionStmt = db.prepare('SELECT 1 FROM pap_permissions WHERE principal_id = ? AND tenant_id = ? AND permission = ?');
  const receiptStmt = db.prepare('SELECT * FROM operation_receipts WHERE tenant_id = ? AND principal_id = ? AND operation_id = ?');
  const targetStmt = db.prepare(`SELECT m.active, p.epoch FROM memberships m JOIN principals p ON p.id = m.principal_id
    WHERE m.principal_id = ? AND m.tenant_id = ?`);
  const deactivate = db.prepare('UPDATE memberships SET active = 0 WHERE principal_id = ? AND tenant_id = ? AND active = 1');
  const insertEvent = db.prepare('INSERT INTO audit_outbox (event_id, tenant_id, created_at, event) VALUES (?, ?, ?, ?)');
  const insertReceipt = db.prepare(`INSERT INTO operation_receipts
    (tenant_id, principal_id, operation_id, purpose, fingerprint, status, resource_type, resource_id, resource_version, committed_at, event_id)
    VALUES (?, ?, ?, ?, ?, 'committed', 'Membership', ?, ?, ?, ?)`);

  /**
   * Revokes `targetId`'s membership in `tenantId` on behalf of `principalId` (see the header).
   *
   * @param {{ tenantId: string, principalId: string, targetId: string, operationId: string }} r
   * @returns {{ status: 'committed', receipt: object, event: object } | { status: 'duplicate', receipt: object }
   *   | { status: 'operation_conflict' | 'denied' | 'invalid' | 'not_found' | 'not_active' | 'busy' }}
   */
  function revoke({ tenantId, principalId, targetId, operationId }) {
    if (![tenantId, principalId, targetId, operationId].every((v) => typeof v === 'string' && OPAQUE.test(v))) {
      throw new TypeError('revoke: tenant, actor, target and operation IDs');
    }
    const fingerprint = fingerprintOf(tenantId, targetId);
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (e) {
      if (e?.errcode === 5 || e?.errcode === 6) return { status: 'busy' }; // SQLITE_BUSY, SQLITE_LOCKED
      throw e;
    }
    let committed = false;
    try {
      // 0. The same operation, committed already?
      const prior = receiptStmt.get(tenantId, principalId, operationId);
      if (prior !== undefined) return prior.fingerprint === fingerprint ? { status: 'duplicate', receipt: prior } : { status: 'operation_conflict' };
      // 1. The actor and its permission, now that no other writer can commit.
      const row = snapshotStmt.get(principalId, tenantId);
      const actor = row === undefined ? undefined : snapshotOfRow(row);
      if (actor === undefined || !actor.active || !actor.membershipActive || permissionStmt.get(principalId, tenantId, MEMBERSHIP_REVOKE) === undefined) {
        return { status: 'denied' };
      }
      // 2. The target's membership.
      if (targetId === principalId) return { status: 'invalid' };
      const before = targetStmt.get(targetId, tenantId);
      if (before === undefined) return { status: 'not_found' };
      if (before.active !== 1n) return { status: 'not_active' };
      // 3. Deactivated; the trigger moves the target's epoch forward in the same statement.
      if (Number(deactivate.run(targetId, tenantId).changes) !== 1) throw new Error('the revocation did not change exactly one membership');
      const after = targetStmt.get(targetId, tenantId);
      if (after.active !== 0n || after.epoch !== before.epoch + 1n) throw new Error('the revocation changed more than it was asked to');
      // 4. The audit event and the receipt, in the same transaction.
      const record = { eventId: randomUUID(), decisionId: randomUUID(), at: new Date(now()).toISOString() };
      const event = revokeEventOf({ record, tenantId, actor, targetId, operationId, resourceVersion: String(after.epoch) });
      insertEvent.run(record.eventId, tenantId, record.at, JSON.stringify(event));
      insertReceipt.run(tenantId, principalId, operationId, REVOKE_PURPOSE, fingerprint, targetId, after.epoch, record.at, record.eventId);
      const receipt = receiptStmt.get(tenantId, principalId, operationId);
      db.exec('COMMIT');
      committed = true;
      return { status: 'committed', receipt, event };
    } finally {
      if (!committed && db.isTransaction) db.exec('ROLLBACK');
    }
  }

  return { revoke, close: () => db.close() };
}
