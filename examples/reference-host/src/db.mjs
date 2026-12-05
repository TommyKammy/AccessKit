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
//   epoch can only be raised. Principals and memberships are never deleted, only deactivated, so
//   an epoch value is never reused for a different state.
//
// The catalog attributes and fields map onto ticket columns in snapshot.mjs; nothing else is read.
import { Database } from 'node:sqlite';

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
 */
export function openReadWrite(path) {
  const db = new Database(path, { readBigInts: true });
  db.exec('PRAGMA foreign_keys = ON');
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
  const byId = db.prepare('SELECT * FROM tickets WHERE tenant_id = ? AND id = ?');
  return {
    /** The row, or undefined. A row outside the tenant is never read. */
    find: (tenantId, id) => byId.get(tenantId, id),
    close: () => db.close(),
  };
}
