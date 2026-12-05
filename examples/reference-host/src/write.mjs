// I1-04: the reference host's ticket update transaction (03 §4 更新; ADR-016 and its DOC-01
// conditions; ADR-040; INV-11, INV-13; acceptance I03, I05).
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
//   1. the principal's snapshot in the tenant, with the same SQL as the directory; its composed
//      access epoch must be the one the write decision was made on (else `stale`);
//   2. the ticket, in the tenant; its version must be the authorized one (else `conflict`);
//   3. the host's authorization callback, on that snapshot and that row (else `denied`);
//   4. the ticket rules on the state after the change (else `invalid`);
//   5. one UPDATE of only the writable columns and the version, guarded by the version;
//   6. the row read again: only the changed columns differ and the version moved by one (変更後検証,
//      S08); anything else rolls the transaction back and throws.
// I1-05 adds the operation receipt and the audit outbox to the same transaction.
import { Database } from 'node:sqlite';
import { PRINCIPAL_SNAPSHOT_SQL, snapshotOfRow } from './directory.mjs';
import { TICKET_SELECT } from './snapshot.mjs';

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
 * Opens the update connection of the database at `path`.
 *
 * @param {string} path
 * @param {object} [options]
 * @param {number} [options.busyTimeoutMs] how long BEGIN IMMEDIATE waits for another writer (ms)
 */
export function openTicketWriter(path, { busyTimeoutMs = 2000 } = {}) {
  const db = new Database(path, { readBigInts: true, timeout: busyTimeoutMs });
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA recursive_triggers = ON');
  const snapshotStmt = db.prepare(PRINCIPAL_SNAPSHOT_SQL);
  const rowStmt = db.prepare(`SELECT ${TICKET_SELECT} FROM tickets WHERE tenant_id = ? AND id = ?`);

  /**
   * Updates one ticket, or changes nothing (see the header).
   *
   * @param {object} u
   * @param {string} u.tenantId the session's tenant
   * @param {string} u.id the ticket
   * @param {string} u.principalId the session's principal
   * @param {string} u.accessEpoch the access epoch of the write decision
   * @param {string} u.version the authorized resource version (opaque string)
   * @param {Readonly<Record<string, string>>} u.changes validated changes: catalog write field -> value
   * @param {(principal: object, row: object) => boolean} u.authorize the host's re-check, on the
   *   transaction's snapshot and row (synchronous; it must not await)
   * @returns {{ status: 'committed', row: object }
   *   | { status: 'stale' | 'conflict' | 'denied' | 'invalid' | 'busy' }}
   */
  function updateTicket({ tenantId, id, principalId, accessEpoch, version, changes, authorize }) {
    const fields = Object.keys(changes);
    if (fields.length === 0 || fields.some((f) => !Object.hasOwn(TICKET_WRITABLE, f))) {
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
      // 1. The epoch, now that no other writer can commit.
      const p = snapshotStmt.get(principalId, tenantId);
      const principal = p === undefined ? undefined : snapshotOfRow(p);
      if (principal === undefined || principal.accessEpoch !== accessEpoch) return { status: 'stale' };
      // 2. The row at the authorized version.
      const before = rowStmt.get(tenantId, id);
      if (before === undefined || String(before.version) !== version) return { status: 'conflict' };
      // 3. The permission, on this snapshot and this row.
      if (authorize(principal, before) !== true) return { status: 'denied' };
      // 4. The rules on the state after the change.
      const columns = fields.map((f) => TICKET_WRITABLE[f]);
      const intended = { ...before };
      for (const f of fields) intended[TICKET_WRITABLE[f]] = changes[f];
      if (!ticketRulesHold(intended)) return { status: 'invalid' };
      // 5. Only the writable columns, and the version, guarded by the version read in step 2.
      const set = columns.map((c) => `${c} = ?`).join(', ');
      const r = db.prepare(`UPDATE tickets SET ${set}, version = version + 1 WHERE tenant_id = ? AND id = ? AND version = ?`)
        .run(...fields.map((f) => changes[f]), tenantId, id, before.version);
      if (Number(r.changes) !== 1) throw new Error('the guarded update did not change exactly one row');
      // 6. The change as intended, and nothing else.
      const after = rowStmt.get(tenantId, id);
      const changed = new Set(columns.flatMap((c) => [c, `nul_${c}`]));
      if (after === undefined || after.version !== before.version + 1n || columns.some((c) => after[c] !== intended[c]) || !unchangedExcept(before, after, changed)) {
        throw new Error('the update changed more than it was asked to');
      }
      db.exec('COMMIT');
      committed = true;
      return { status: 'committed', row: after };
    } finally {
      if (!committed && db.isTransaction) db.exec('ROLLBACK');
    }
  }

  return { updateTicket, close: () => db.close() };
}
