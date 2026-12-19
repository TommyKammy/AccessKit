// I1-04, I1-05: the reference host's ticket update transaction (03 §4 更新; 05 §3; ADR-016 and its
// DOC-01 conditions; ADR-040, ADR-041; INV-11, INV-13, INV-15; acceptance I03, I05, I06, I07).
//
// SQLite serializes write transactions on the database lock. The update runs in one
// `BEGIN IMMEDIATE` transaction on its own read-write connection: the write lock is taken before
// anything is read, so between the re-checks below and the COMMIT no other connection (in this
// process or another) can commit a change. A revocation is an UPDATE of the directory tables that
// moves the principal epoch (or the tenant policy epoch) forward in the same statement (db.mjs), so
// every revocation is ordered before or after the update by the database itself:
//
//   - committed before the update takes the lock: the update reads the new epoch and refuses
//     (`stale`; the host then decides again on a fresh snapshot);
//   - committed after: it waits for the update's COMMIT (busy timeout), and the update was decided
//     on the state before it.
//
// The transaction never awaits: it is one synchronous run from BEGIN to COMMIT, so no other work of
// this process interleaves with it either. A connection that cannot get the lock within the busy
// timeout gives up before reading anything (`busy`: nothing was changed).
//
// Inside the transaction, in this order (03 §4: "transaction内で現在のepochとresource version、権限を再検証"):
//   0. I1-05: the principal's receipt of the same operation ID: the same content was committed
//      already (`duplicate`, with the receipt: nothing is changed again), or other content
//      (`operation_conflict`). Checked first, under the lock, so that two runs of one operation
//      commit at most once whichever reaches the lock first: a run that loaded the version its own
//      operation committed (in another run, after this run's lookup outside the transaction) is
//      answered from the receipt, never refused as a conflict (PR #23 review);
//   1. the principal's snapshot in the tenant, with the same SQL as the directory; its composed
//      access epoch must be the one the write decision was made on (else `stale`);
//   2. the ticket, in the tenant (gone: `denied`, decided again and then 404);
//   3. the host's authorization callback, on that snapshot and that row (else `denied`);
//   4. only now the versions: the row's must be the authorized one, and the client's expected
//      version that one too (else `conflict`, 409). RV-01 (DOC-17 R-02): a `conflict` before the
//      permission told a caller the host does not allow that the row exists, and its version;
//   5. the ticket rules on the state after the change (else `invalid`, 400; after the permission,
//      for the same reason);
//   6. one UPDATE of only the writable columns and the version, guarded by the version;
//   7. the row read again: only the changed columns differ and the version moved by one (変更後検証,
//      S08); anything else rolls the transaction back and throws;
//   8. I1-05: the audit event into the outbox and the operation receipt, then COMMIT. The event
//      holds the decision made in step 3 and the operation, never a value: no patch, no field value,
//      only the names of the changed fields (05 §3 "body原文…は送らない"). Its scope (tenant,
//      resource type and ID) is fixed when it is written (db.mjs triggers). If either insert fails,
//      the business change is rolled back with it (06: "監査必須更新はtransaction rollback").
//
// I1-08b: the transaction is the same for every row type (openRowWriter): the table, its writable
// columns and its rules come from the type (the Project type of the second fixture: projects.mjs).
import { Database } from 'node:sqlite';
import { PRINCIPAL_SNAPSHOT_SQL, snapshotOfRow } from './directory.mjs';
import { TICKET } from './snapshot.mjs';

/** Catalog write field -> column: the only columns a general update can change (03 §4, INV-13). */
export const TICKET_WRITABLE = Object.freeze({ title: 'title', status: 'status' });

/** The ticket rules on the state after a change (03 §4 "変更後の業務制約"). */
export const TICKET_STATUSES = Object.freeze(['open', 'resolved', 'closed']);
const MAX_TITLE_CODE_POINTS = 200;
const CONTROL = /[\u0000-\u001f\u007f]/;
export function ticketRulesHold(row) {
  if (!TICKET_STATUSES.includes(row.status)) return false;
  if (typeof row.title !== 'string' || CONTROL.test(row.title)) return false;
  const n = [...row.title].length;
  return n >= 1 && n <= MAX_TITLE_CODE_POINTS;
}

// Columns the update must leave as they were (with the NUL flags of TICKET_SELECT).
const unchangedExcept = (before, after, changed) =>
  Object.keys(before).every((k) => k === 'version' || changed.has(k) || before[k] === after[k]);

/**
 * I1-05: the audit event of a committed update (05 §3 decision and operation evidence). Built from
 * the transaction's own decision evidence; no request or field value is copied into it.
 */
export function auditEventOf({ eventId, occurredAt, decisionId, evidence, operationId, purpose, resourceVersion, changedFields }) {
  return {
    eventId,
    type: purpose,
    occurredAt,
    scope: { tenantId: evidence.tenantId, resourceType: evidence.resourceType, resourceId: evidence.resourceId },
    decision: {
      subjectId: evidence.principalId,
      subjectKind: evidence.principalKind,
      action: evidence.action,
      policyRef: { id: evidence.policyRef.id, revision: evidence.policyRef.revision, digest: evidence.policyRef.digest },
      outcome: evidence.outcome,
    },
    operation: { operationId, decisionId, status: 'committed', resourceVersion, changedFields },
  };
}

/**
 * Opens the update connection of the database at `path` for one row type.
 *
 * @param {string} path
 * @param {object} spec
 * @param {ReturnType<typeof import('./snapshot.mjs').defineRowType>} spec.rowType the table and its type
 * @param {Readonly<Record<string, string>>} spec.writable catalog write field -> column: the only
 *   columns a general update can change (03 §4, INV-13)
 * @param {(row: object) => boolean} spec.rulesHold the type's rules on the state after a change
 * @param {number} [spec.busyTimeoutMs] how long BEGIN IMMEDIATE waits for another writer (ms)
 */
export function openRowWriter(path, { rowType, writable, rulesHold, busyTimeoutMs = 2000 }) {
  const db = new Database(path, { readBigInts: true, timeout: busyTimeoutMs });
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA recursive_triggers = ON');
  const snapshotStmt = db.prepare(PRINCIPAL_SNAPSHOT_SQL);
  const rowStmt = db.prepare(`SELECT ${rowType.select} FROM ${rowType.table} WHERE tenant_id = ? AND id = ?`);
  const receiptStmt = db.prepare('SELECT * FROM operation_receipts WHERE tenant_id = ? AND principal_id = ? AND operation_id = ?');
  const insertEvent = db.prepare('INSERT INTO audit_outbox (event_id, tenant_id, created_at, event) VALUES (?, ?, ?, ?)');
  const insertReceipt = db.prepare(`INSERT INTO operation_receipts
    (tenant_id, principal_id, operation_id, purpose, fingerprint, status, resource_type, resource_id, resource_version, committed_at, event_id)
    VALUES (?, ?, ?, ?, ?, 'committed', ?, ?, ?, ?, ?)`);

  /**
   * Updates one row, or changes nothing (see the header).
   *
   * @param {object} u
   * @param {string} u.tenantId the session's tenant
   * @param {string} u.id the row
   * @param {string} u.principalId the session's principal
   * @param {string} u.accessEpoch the access epoch of the write decision
   * @param {string} u.version the authorized resource version (opaque string)
   * @param {string} u.expectedVersion the client's expected version (compared in step 4, after the permission)
   * @param {Readonly<Record<string, string>>} u.changes validated changes: catalog write field -> value
   * @param {(principal: object, row: object) => { allow: boolean, evidence?: object }} u.authorize the
   *   host's re-check, on the transaction's snapshot and row (synchronous; it must not await); on an
   *   allow, the decision's evidence (it goes into the audit event)
   * @param {{ operationId: string, purpose: string, fingerprint: string }} u.operation the client's
   *   operation (I1-05)
   * @param {{ decisionId: string, eventId: string, at: string }} u.record IDs and time of the receipt and event
   * @returns {{ status: 'committed', row: object, receipt: object }
   *   | { status: 'duplicate', receipt: object }
   *   | { status: 'operation_conflict' | 'stale' | 'conflict' | 'denied' | 'invalid' | 'busy' }}
   */
  function update({ tenantId, id, principalId, accessEpoch, version, expectedVersion, changes, authorize, operation, record }) {
    const fields = Object.keys(changes);
    if (fields.length === 0 || fields.some((f) => !Object.hasOwn(writable, f))) {
      // validateWrite admits only the update action's fields; anything else is a host error.
      throw new Error('a general update changes only the writable fields');
    }
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (e) {
      if (e?.errcode === 5 || e?.errcode === 6) return { status: 'busy' }; // SQLITE_BUSY, SQLITE_LOCKED
      throw e;
    }
    let committed = false;
    try {
      // 0. The same operation, committed already?
      const prior = receiptStmt.get(tenantId, principalId, operation.operationId);
      if (prior !== undefined) return prior.fingerprint === operation.fingerprint ? { status: 'duplicate', receipt: prior } : { status: 'operation_conflict' };
      // 1. The epoch, now that no other writer can commit.
      const p = snapshotStmt.get(principalId, tenantId);
      const principal = p === undefined ? undefined : snapshotOfRow(p);
      if (principal === undefined || principal.accessEpoch !== accessEpoch) return { status: 'stale' };
      // 2. The row as it is now.
      const before = rowStmt.get(tenantId, id);
      if (before === undefined) return { status: 'denied' };
      // 3. The permission, on this snapshot and this row.
      const decision = authorize(principal, before);
      if (decision?.allow !== true || typeof decision.evidence !== 'object' || decision.evidence === null) return { status: 'denied' };
      // 4. Only now the versions (RV-01): the row at the authorized version, and the client's at it too.
      if (String(before.version) !== version || expectedVersion !== version) return { status: 'conflict' };
      // 5. The rules on the state after the change.
      const columns = fields.map((f) => writable[f]);
      const intended = { ...before };
      for (const f of fields) intended[writable[f]] = changes[f];
      if (!rulesHold(intended)) return { status: 'invalid' };
      // 6. Only the writable columns, and the version, guarded by the version read in step 2.
      const set = columns.map((c) => `${c} = ?`).join(', ');
      const r = db.prepare(`UPDATE ${rowType.table} SET ${set}, version = version + 1 WHERE tenant_id = ? AND id = ? AND version = ?`)
        .run(...fields.map((f) => changes[f]), tenantId, id, before.version);
      if (Number(r.changes) !== 1) throw new Error('the guarded update did not change exactly one row');
      // 7. The change as intended, and nothing else.
      const after = rowStmt.get(tenantId, id);
      const changed = new Set(columns.flatMap((c) => [c, `nul_${c}`]));
      if (after === undefined || after.version !== before.version + 1n || columns.some((c) => after[c] !== intended[c]) || !unchangedExcept(before, after, changed)) {
        throw new Error('the update changed more than it was asked to');
      }
      // 8. The audit event and the receipt, in the same transaction as the change.
      const resourceVersion = String(after.version);
      const event = auditEventOf({
        eventId: record.eventId, occurredAt: record.at, decisionId: record.decisionId, evidence: decision.evidence,
        operationId: operation.operationId, purpose: operation.purpose, resourceVersion, changedFields: fields,
      });
      insertEvent.run(record.eventId, tenantId, record.at, JSON.stringify(event));
      insertReceipt.run(tenantId, principalId, operation.operationId, operation.purpose, operation.fingerprint, rowType.type, id, after.version, record.at, record.eventId);
      const receipt = receiptStmt.get(tenantId, principalId, operation.operationId);
      db.exec('COMMIT');
      committed = true;
      return { status: 'committed', row: after, receipt };
    } finally {
      if (!committed && db.isTransaction) db.exec('ROLLBACK');
    }
  }

  return { update, close: () => db.close() };
}

/** The ticket update connection (openRowWriter of the Ticket type): `updateTicket` is its update. */
export function openTicketWriter(path, { busyTimeoutMs = 2000 } = {}) {
  const w = openRowWriter(path, { rowType: TICKET, writable: TICKET_WRITABLE, rulesHold: ticketRulesHold, busyTimeoutMs });
  return { updateTicket: w.update, close: w.close };
}
