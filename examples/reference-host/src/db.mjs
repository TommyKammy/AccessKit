// The one SQLite table of the I0 host (node:sqlite, Node 26: Stability 1.2 release candidate).
// STRICT makes SQLite enforce the column types, so a TEXT column never yields a number. The
// catalog attributes and fields map onto columns in snapshot.mjs; nothing else is read.
import { Database } from 'node:sqlite';

export const SCHEMA = `
CREATE TABLE tickets (
  tenant_id     TEXT    NOT NULL,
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
`;

/** Creates the table in a new database file and inserts the given rows (one transaction). */
export function createDatabase(path, rows) {
  const db = new Database(path);
  try {
    db.exec(SCHEMA);
    const insert = db.prepare(`INSERT INTO tickets (tenant_id, id, version, owner_id, restricted, status, priority, title, internal_note)
      VALUES (:tenant_id, :id, :version, :owner_id, :restricted, :status, :priority, :title, :internal_note)`);
    db.exec('BEGIN');
    for (const r of rows) insert.run(r);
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
