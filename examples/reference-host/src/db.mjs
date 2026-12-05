// The SQLite database of the reference host (node:sqlite, Node 26: Stability 1.2 release candidate).
// STRICT makes SQLite enforce the column types, so a TEXT column never yields a number.
//
// I0: one table, tickets. I1-01 adds the host's directory: tenants, principals, memberships and
// role assignments, so the principal snapshot comes from the same database as the rows
// (directory.mjs). The database itself keeps the rules the snapshot relies on (ADR-032):
//
// - Tenant isolation: every row of a tenant-owned table carries its tenant; ticket IDs are unique
//   only within a tenant (primary key (tenant_id, id)), and a ticket's tenant must exist.
// - Principal IDs are unique across kinds (ADR-014): one table, one primary key.
// - Epochs only grow (ADR-016): a principal's epoch moves forward, in the same statement, with
//   every change of its kind, active flag, memberships or roles (triggers), and a tenant's policy
//   epoch can only be raised. Tenants, principals and memberships are never deleted (principals and
//   memberships are deactivated) and their keys are inserted once, so a replacing insert cannot
//   reset a row behind the triggers, and an epoch value is never reused for a different state.
// - I1-04: ticket versions only grow the same way: every UPDATE of a ticket moves its version
//   forward, its keys are fixed, and tickets are inserted once and never deleted. The host's
//   update transaction is in write.mjs.
// - I1-05: operation receipts and audit events are inserted once and never changed or deleted
//   (an event's delivery state is the only thing that changes, I1-07).
//
// The catalog attributes and fields map onto ticket columns in snapshot.mjs; nothing else is read.
import { Database } from 'node:sqlite';
import { pageQueryOf } from './plan-sql.mjs';
import { TICKET_PLAN_MAPPING, TICKET_SELECT } from './snapshot.mjs';

export const SCHEMA = `
CREATE TABLE tenants (
  tenant_id     TEXT    NOT NULL PRIMARY KEY,
  policy_epoch  INTEGER NOT NULL CHECK (policy_epoch >= 1)
) STRICT;

CREATE TABLE principals (
  id            TEXT    NOT NULL PRIMARY KEY,
  kind          TEXT    NOT NULL CHECK (kind IN ('human', 'service')),
  active        INTEGER NOT NULL CHECK (active IN (0, 1)),
  epoch         INTEGER NOT NULL DEFAULT 1 CHECK (epoch >= 1)
) STRICT;

CREATE TABLE memberships (
  principal_id  TEXT    NOT NULL REFERENCES principals (id),
  tenant_id     TEXT    NOT NULL REFERENCES tenants (tenant_id),
  active        INTEGER NOT NULL CHECK (active IN (0, 1)),
  PRIMARY KEY (principal_id, tenant_id)
) STRICT;

CREATE TABLE role_assignments (
  principal_id  TEXT    NOT NULL,
  tenant_id     TEXT    NOT NULL,
  role          TEXT    NOT NULL,
  PRIMARY KEY (principal_id, tenant_id, role),
  FOREIGN KEY (principal_id, tenant_id) REFERENCES memberships (principal_id, tenant_id)
) STRICT;

CREATE TABLE tickets (
  tenant_id     TEXT    NOT NULL REFERENCES tenants (tenant_id),
  id            TEXT    NOT NULL,
  version       INTEGER NOT NULL CHECK (version >= 1),
  owner_id      TEXT,
  restricted    INTEGER NOT NULL CHECK (restricted IN (0, 1)),
  status        TEXT    NOT NULL,
  priority      INTEGER NOT NULL,
  title         TEXT    NOT NULL,
  internal_note TEXT    NOT NULL,
  PRIMARY KEY (tenant_id, id)
) STRICT;

-- I1-05 (03 §4, 05 §3; INV-15): the audit outbox and the operation receipts. An update commits its
-- business change, its receipt and its audit event in one transaction (write.mjs). The event's
-- content, scope included, is fixed when it is written; only the delivery state (I1-07) changes.
CREATE TABLE audit_outbox (
  event_id      TEXT    NOT NULL PRIMARY KEY,
  tenant_id     TEXT    NOT NULL REFERENCES tenants (tenant_id),
  created_at    TEXT    NOT NULL,
  event         TEXT    NOT NULL CHECK (json_valid(event)),
  attempts      INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  delivered_at  TEXT
) STRICT;

-- One committed operation of one principal in one tenant: the operation ID is the client's, unique
-- per (tenant, principal). The fingerprint is of the request's content: the same ID with other
-- content is a conflict, the same content is answered with this receipt (I07).
CREATE TABLE operation_receipts (
  tenant_id        TEXT    NOT NULL REFERENCES tenants (tenant_id),
  principal_id     TEXT    NOT NULL REFERENCES principals (id),
  operation_id     TEXT    NOT NULL,
  purpose          TEXT    NOT NULL,
  fingerprint      TEXT    NOT NULL,
  status           TEXT    NOT NULL CHECK (status IN ('committed')),
  resource_type    TEXT    NOT NULL,
  resource_id      TEXT    NOT NULL,
  resource_version INTEGER NOT NULL CHECK (resource_version >= 1),
  committed_at     TEXT    NOT NULL,
  event_id         TEXT    NOT NULL UNIQUE REFERENCES audit_outbox (event_id),
  PRIMARY KEY (tenant_id, principal_id, operation_id)
) STRICT;

CREATE TRIGGER audit_outbox_insert_once BEFORE INSERT ON audit_outbox
  WHEN EXISTS (SELECT 1 FROM audit_outbox WHERE event_id = NEW.event_id)
  BEGIN SELECT RAISE(ABORT, 'an audit event is inserted once'); END;
CREATE TRIGGER audit_outbox_no_delete BEFORE DELETE ON audit_outbox
  BEGIN SELECT RAISE(ABORT, 'audit events are never deleted here'); END;
CREATE TRIGGER audit_outbox_event_fixed BEFORE UPDATE OF event_id, tenant_id, created_at, event ON audit_outbox
  WHEN NEW.event_id IS NOT OLD.event_id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.created_at IS NOT OLD.created_at OR NEW.event IS NOT OLD.event
  BEGIN SELECT RAISE(ABORT, 'an audit event and its scope never change'); END;
-- Both keys (PR #23 review): REPLACE on the UNIQUE event_id would delete another receipt without the
-- delete guard when recursive_triggers is off.
CREATE TRIGGER operation_receipts_insert_once BEFORE INSERT ON operation_receipts
  WHEN EXISTS (SELECT 1 FROM operation_receipts WHERE tenant_id = NEW.tenant_id AND principal_id = NEW.principal_id AND operation_id = NEW.operation_id)
    OR EXISTS (SELECT 1 FROM operation_receipts WHERE event_id = NEW.event_id)
  BEGIN SELECT RAISE(ABORT, 'an operation receipt is inserted once'); END;
CREATE TRIGGER operation_receipts_fixed BEFORE UPDATE ON operation_receipts
  BEGIN SELECT RAISE(ABORT, 'an operation receipt never changes'); END;
CREATE TRIGGER operation_receipts_no_delete BEFORE DELETE ON operation_receipts
  BEGIN SELECT RAISE(ABORT, 'operation receipts are never deleted'); END;

-- A key is inserted once. INSERT OR REPLACE (and REPLACE INTO) would delete the existing row and insert
-- a new one: no UPDATE trigger runs, so the epoch would not move (principals) or could go back
-- (tenants), and the delete guards do not run unless recursive_triggers is on. These guards run on
-- any connection, whatever its pragmas; an UPSERT is refused too, so every change is an UPDATE.
CREATE TRIGGER tenants_insert_once BEFORE INSERT ON tenants
  WHEN EXISTS (SELECT 1 FROM tenants WHERE tenant_id = NEW.tenant_id)
  BEGIN SELECT RAISE(ABORT, 'a tenant is inserted once; change it with UPDATE'); END;
CREATE TRIGGER principals_insert_once BEFORE INSERT ON principals
  WHEN EXISTS (SELECT 1 FROM principals WHERE id = NEW.id)
  BEGIN SELECT RAISE(ABORT, 'a principal is inserted once; change it with UPDATE'); END;
CREATE TRIGGER memberships_insert_once BEFORE INSERT ON memberships
  WHEN EXISTS (SELECT 1 FROM memberships WHERE principal_id = NEW.principal_id AND tenant_id = NEW.tenant_id)
  BEGIN SELECT RAISE(ABORT, 'a membership is inserted once; change it with UPDATE'); END;

CREATE TRIGGER tenants_no_delete BEFORE DELETE ON tenants
  BEGIN SELECT RAISE(ABORT, 'tenants are never deleted'); END;
CREATE TRIGGER principals_no_delete BEFORE DELETE ON principals
  BEGIN SELECT RAISE(ABORT, 'principals are deactivated, never deleted'); END;
CREATE TRIGGER memberships_no_delete BEFORE DELETE ON memberships
  BEGIN SELECT RAISE(ABORT, 'memberships are deactivated, never deleted'); END;
CREATE TRIGGER principals_keys_fixed BEFORE UPDATE OF id ON principals
  BEGIN SELECT RAISE(ABORT, 'a principal id never changes'); END;
CREATE TRIGGER memberships_keys_fixed BEFORE UPDATE OF principal_id, tenant_id ON memberships
  BEGIN SELECT RAISE(ABORT, 'a membership key never changes'); END;
CREATE TRIGGER role_assignments_fixed BEFORE UPDATE ON role_assignments
  BEGIN SELECT RAISE(ABORT, 'role assignments are added or removed, never changed'); END;
CREATE TRIGGER principals_epoch_forward BEFORE UPDATE OF epoch ON principals WHEN NEW.epoch <= OLD.epoch
  BEGIN SELECT RAISE(ABORT, 'a principal epoch only grows'); END;
CREATE TRIGGER tenants_epoch_forward BEFORE UPDATE OF policy_epoch ON tenants WHEN NEW.policy_epoch <= OLD.policy_epoch
  BEGIN SELECT RAISE(ABORT, 'a tenant policy epoch only grows'); END;

-- I1-04 (03 §3-4, ADR-016): a ticket's version identifies one committed state. Every change of a
-- row is an UPDATE that moves its version forward, its keys never change, and a row is never deleted
-- or replaced, so a version (and an ID) is never reused for a different state ("ID再発行、削除再作成
-- でも旧versionを再使用しない"). A decision bound to a version then never matches a later state.
CREATE TRIGGER tickets_insert_once BEFORE INSERT ON tickets
  WHEN EXISTS (SELECT 1 FROM tickets WHERE tenant_id = NEW.tenant_id AND id = NEW.id)
  BEGIN SELECT RAISE(ABORT, 'a ticket is inserted once; change it with UPDATE'); END;
CREATE TRIGGER tickets_no_delete BEFORE DELETE ON tickets
  BEGIN SELECT RAISE(ABORT, 'tickets are never deleted'); END;
CREATE TRIGGER tickets_keys_fixed BEFORE UPDATE OF tenant_id, id ON tickets
  WHEN NEW.tenant_id IS NOT OLD.tenant_id OR NEW.id IS NOT OLD.id
  BEGIN SELECT RAISE(ABORT, 'a ticket key never changes'); END;
CREATE TRIGGER tickets_version_forward BEFORE UPDATE ON tickets WHEN NEW.version <= OLD.version
  BEGIN SELECT RAISE(ABORT, 'every change of a ticket moves its version forward'); END;

CREATE TRIGGER principals_change_bumps AFTER UPDATE OF kind, active ON principals
  BEGIN UPDATE principals SET epoch = epoch + 1 WHERE id = NEW.id; END;
CREATE TRIGGER memberships_insert_bumps AFTER INSERT ON memberships
  BEGIN UPDATE principals SET epoch = epoch + 1 WHERE id = NEW.principal_id; END;
CREATE TRIGGER memberships_change_bumps AFTER UPDATE OF active ON memberships
  BEGIN UPDATE principals SET epoch = epoch + 1 WHERE id = NEW.principal_id; END;
CREATE TRIGGER roles_insert_bumps AFTER INSERT ON role_assignments
  BEGIN UPDATE principals SET epoch = epoch + 1 WHERE id = NEW.principal_id; END;
CREATE TRIGGER roles_delete_bumps AFTER DELETE ON role_assignments
  BEGIN UPDATE principals SET epoch = epoch + 1 WHERE id = OLD.principal_id; END;
`;

/**
 * Opens a read-write connection with foreign keys enforced. node:sqlite turns them on by default
 * (`enableForeignKeyConstraints`); the pragma states it, so the rules do not rest on that default.
 * Recursive triggers make the delete guards also run for rows a REPLACE conflict resolution
 * deletes. This is defence in depth: the insert-once triggers refuse those inserts on any connection.
 */
export function openReadWrite(path) {
  const db = new Database(path, { readBigInts: true });
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA recursive_triggers = ON');
  return db;
}

/**
 * Creates the tables in a new database file and inserts the given data (one transaction).
 *
 * @param {string} path
 * @param {object} data
 * @param {object[]} [data.tickets] rows of the tickets table
 * @param {Record<string, number>} [data.tenants] tenant ID -> policy epoch
 * @param {{ id: string, kind: 'human' | 'service', active: boolean,
 *   memberships: { tenantId: string, active: boolean, roles: string[] }[] }[]} [data.principals]
 */
export function createDatabase(path, { tickets = [], tenants = {}, principals = [] } = {}) {
  const db = openReadWrite(path);
  try {
    db.exec(SCHEMA);
    db.exec('BEGIN');
    const tenant = db.prepare('INSERT INTO tenants (tenant_id, policy_epoch) VALUES (?, ?)');
    for (const [id, epoch] of Object.entries(tenants)) tenant.run(id, epoch);
    const principal = db.prepare('INSERT INTO principals (id, kind, active) VALUES (?, ?, ?)');
    const membership = db.prepare('INSERT INTO memberships (principal_id, tenant_id, active) VALUES (?, ?, ?)');
    const role = db.prepare('INSERT INTO role_assignments (principal_id, tenant_id, role) VALUES (?, ?, ?)');
    for (const p of principals) {
      principal.run(p.id, p.kind, p.active ? 1 : 0);
      for (const m of p.memberships) {
        membership.run(p.id, m.tenantId, m.active ? 1 : 0);
        for (const r of m.roles) role.run(p.id, m.tenantId, r);
      }
    }
    const insert = db.prepare(`INSERT INTO tickets (tenant_id, id, version, owner_id, restricted, status, priority, title, internal_note)
      VALUES (:tenant_id, :id, :version, :owner_id, :restricted, :status, :priority, :title, :internal_note)`);
    for (const r of tickets) insert.run(r);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

/**
 * A read-only connection for the GET route. Every lookup is scoped to the caller's tenant in SQL
 * (INV-02 defence in depth: authorize checks the tenant again).
 */
export function openTicketStore(path) {
  // Integers as BigInt: an out-of-range value then reaches the snapshot (and becomes INVALID_INPUT)
  // instead of throwing inside the lookup, which would answer differently for existing rows.
  const db = new Database(path, { readOnly: true, readBigInts: true });
  const byId = db.prepare(`SELECT ${TICKET_SELECT} FROM tickets WHERE tenant_id = ? AND id = ?`);
  const receipt = db.prepare('SELECT * FROM operation_receipts WHERE tenant_id = ? AND principal_id = ? AND operation_id = ?');
  return {
    /** The row, or undefined. A row outside the tenant is never read. */
    find: (tenantId, id) => byId.get(tenantId, id),
    /** I1-05: the receipt of a committed operation of this principal in this tenant, or undefined. */
    findReceipt: (tenantId, principalId, operationId) => receipt.get(tenantId, principalId, operationId),
    /**
     * I1-02, I1-03: the IDs of one page of the plan's rows, in ID order (ADR-007, ADR-038, ADR-039):
     * the plan in the WHERE clause, then the allow-listed filters and the keyset position, before
     * ORDER BY and LIMIT, so rows outside the plan take no place in the page. One statement: the IDs
     * come from one committed state.
     */
    listIds: (plan, page) => {
      const q = pageQueryOf(plan, TICKET_PLAN_MAPPING, page);
      if (q.status !== 'ok') return q;
      const rows = db.prepare(`SELECT id FROM tickets ${q.sql}`).all(...q.params);
      return { status: 'ok', ids: rows.map((r) => r.id) };
    },
    close: () => db.close(),
  };
}
