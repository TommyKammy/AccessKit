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
//   (an event's delivery state is the only thing that changes: I1-07, audit.mjs; a delivered or
//   dead-lettered event is final, and its attempt count never goes down).
// - I1-06 (ADR-042): policy revisions are the stored bytes of a published policy, inserted once with
//   their digest and never changed or deleted; a policy ID's revisions only grow. A tenant's active
//   revision is a pointer in its row: changing it moves the tenant policy epoch forward in the same
//   statement (trigger), so no decision made before an activation matches the epoch after it. The
//   host's PAP permissions (publish, activate) are rows of their own, outside the tenant policy.
// - I1-08b: the second fixture's projects (Workspace = tenant, Project = row) follow the ticket rules:
//   tenant-scoped keys, inserted once, never deleted, keys fixed, every change moves the version
//   forward. Revoking a membership is a host command with its own permission (membership.revoke,
//   membership.mjs), in the same table as the PAP permissions.
// - I1-08c: project_members is the existing host's own authorization data (the stand-in composed by
//   AND with AccessKit's decision, host-authz.mjs). Its rows are added or removed, never changed, and
//   each insert or delete moves the principal's epoch forward, as a role change does: a decision,
//   cursor or answer made before a project membership changed is stale.
//
// The catalog attributes and fields map onto columns in snapshot.mjs (tickets) and projects.mjs
// (projects); nothing else is read.
import { createHash } from 'node:crypto';
import { Database } from 'node:sqlite';
import { pageQueryOf } from './plan-sql.mjs';
import { TICKET } from './snapshot.mjs';

export const SCHEMA = `
CREATE TABLE tenants (
  tenant_id         TEXT    NOT NULL PRIMARY KEY,
  policy_epoch      INTEGER NOT NULL CHECK (policy_epoch >= 1),
  -- I1-06: the active policy revision (none: no policy, every request is refused).
  active_policy_id  TEXT,
  active_revision   INTEGER,
  CHECK ((active_policy_id IS NULL) = (active_revision IS NULL)),
  FOREIGN KEY (tenant_id, active_policy_id, active_revision) REFERENCES policy_revisions (tenant_id, policy_id, revision)
) STRICT;

-- I1-06 (03 §4; ADR-024, ADR-042; INV-18): one published revision of a tenant's policy: the stored
-- UTF-8 bytes, their digest, and the catalog it was compiled against. Inserted once, never changed.
-- published_by and event_id are NULL only for revisions put in when the database was created.
CREATE TABLE policy_revisions (
  tenant_id       TEXT    NOT NULL REFERENCES tenants (tenant_id),
  policy_id       TEXT    NOT NULL,
  revision        INTEGER NOT NULL CHECK (revision >= 1),
  digest          TEXT    NOT NULL CHECK (length(digest) = 71 AND substr(digest, 1, 7) = 'sha256:'),
  document        BLOB    NOT NULL,
  catalog_digest  TEXT    NOT NULL,
  published_at    TEXT    NOT NULL,
  published_by    TEXT    REFERENCES principals (id),
  event_id        TEXT    UNIQUE REFERENCES audit_outbox (event_id),
  PRIMARY KEY (tenant_id, policy_id, revision)
) STRICT;

-- I1-06: the host's PAP permissions of a principal in a tenant. Not part of any tenant policy: a
-- published policy cannot grant them (S18). Read under the write lock by every PAP transaction.
-- I1-08b: also the host's membership revocation (membership.mjs), a host command outside the policy.
CREATE TABLE pap_permissions (
  principal_id  TEXT    NOT NULL,
  tenant_id     TEXT    NOT NULL,
  permission    TEXT    NOT NULL CHECK (permission IN ('policy.publish', 'policy.activate', 'membership.revoke')),
  PRIMARY KEY (principal_id, tenant_id, permission),
  FOREIGN KEY (principal_id, tenant_id) REFERENCES memberships (principal_id, tenant_id)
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

-- I1-08b: the second fixture (examples/reference-host/fixtures/workspace-project): a workspace is a
-- tenant, a project one of its rows. lead_id is the project's lead. It is NOT NULL: strict/1 makes a
-- missing attribute that a candidate rule refers to an error (INVALID_INPUT, case F09), not a non-match,
-- and the lead-read grant is a candidate for every member, so a project without a lead would be an
-- error for all of them. visibility is 'workspace' or 'private' (the host's rules keep it in that set).
CREATE TABLE projects (
  tenant_id     TEXT    NOT NULL REFERENCES tenants (tenant_id),
  id            TEXT    NOT NULL,
  version       INTEGER NOT NULL CHECK (version >= 1),
  lead_id       TEXT    NOT NULL,
  visibility    TEXT    NOT NULL,
  archived      INTEGER NOT NULL CHECK (archived IN (0, 1)),
  status        TEXT    NOT NULL,
  name          TEXT    NOT NULL,
  description   TEXT    NOT NULL,
  PRIMARY KEY (tenant_id, id)
) STRICT;

-- I1-05 (03 §4, 05 §3; INV-15): the audit outbox and the operation receipts. An update commits its
-- business change, its receipt and its audit event in one transaction (write.mjs). The event's
-- content, scope included, is fixed when it is written; only the delivery state (I1-07) changes.
--
-- I1-07 (ADR-043): the delivery state, changed only by the outbox delivery (audit.mjs). attempts
-- counts claims (a claim whose result is lost still counts) and never goes down; lease_until keeps
-- other workers off a claimed event; next_attempt_at is the earliest next try; last_error is the
-- class of the last failure (never a message); a delivered or dead-lettered event is final.
CREATE TABLE audit_outbox (
  event_id        TEXT    NOT NULL PRIMARY KEY,
  tenant_id       TEXT    NOT NULL REFERENCES tenants (tenant_id),
  created_at      TEXT    NOT NULL,
  event           TEXT    NOT NULL CHECK (json_valid(event)),
  attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  delivered_at    TEXT,
  delivered_ref   TEXT,
  next_attempt_at TEXT,
  lease_until     TEXT,
  last_error      TEXT    CHECK (last_error IS NULL OR last_error IN (
    'network', 'timeout', 'aborted', 'unavailable', 'rate_limited', 'unauthorized', 'not_found', 'unknown_response', 'sink_error',
    'invalid_event', 'too_large', 'client_error', 'stored_invalid')),
  dead_at         TEXT,
  CHECK (delivered_at IS NULL OR dead_at IS NULL),
  CHECK (delivered_ref IS NULL OR delivered_at IS NOT NULL)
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
-- I1-08e (08 §2 DB一覧 "適切なindex"): the ownership attributes that rules compare with the principal
-- (eqPrincipalId: Ticket ownerId, Project leadId). Without them, a sparse or empty list for one owner
-- scans the tenant's rows in ID order on every page (measured: about 64 ms at 100,000 rows); with
-- them the plan's page reads the owner's rows in ID order. Dense lists use the primary key.
CREATE INDEX tickets_owner ON tickets (tenant_id, owner_id, id);
CREATE INDEX projects_lead ON projects (tenant_id, lead_id, id);

-- I1-07 (PR #25 review): the delivery polls only unfinished events, in order, without scanning the
-- delivered and dead-lettered history (which only grows) while it holds the write lock.
CREATE INDEX audit_outbox_pending ON audit_outbox (created_at, event_id) WHERE delivered_at IS NULL AND dead_at IS NULL;
-- I1-08d: the backlog gauges count dead letters after each delivery run, also without the history.
CREATE INDEX audit_outbox_dead ON audit_outbox (event_id) WHERE dead_at IS NOT NULL;
CREATE TRIGGER audit_outbox_final BEFORE UPDATE ON audit_outbox
  WHEN OLD.delivered_at IS NOT NULL OR OLD.dead_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'a delivered or dead-lettered audit event is final'); END;
CREATE TRIGGER audit_outbox_attempts_grow BEFORE UPDATE OF attempts ON audit_outbox
  WHEN NEW.attempts < OLD.attempts
  BEGIN SELECT RAISE(ABORT, 'delivery attempts never go down'); END;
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

-- I1-06: a revision is inserted once and is never changed or deleted, and a policy ID's revisions only
-- grow (03 §4 "同じID/revisionの上書き禁止"); the guard also refuses INSERT OR REPLACE. Changing a
-- tenant's active revision moves its policy epoch forward in the same statement (03 §4 "更新と権限失効
-- のversion bumpは同一commit"). PAP permissions are added or removed, never changed.
CREATE TRIGGER policy_revisions_forward BEFORE INSERT ON policy_revisions
  WHEN EXISTS (SELECT 1 FROM policy_revisions WHERE tenant_id = NEW.tenant_id AND policy_id = NEW.policy_id AND revision >= NEW.revision)
    OR (NEW.event_id IS NOT NULL AND EXISTS (SELECT 1 FROM policy_revisions WHERE event_id = NEW.event_id))
  BEGIN SELECT RAISE(ABORT, 'a policy revision is inserted once, above every earlier revision of its policy'); END;
CREATE TRIGGER policy_revisions_fixed BEFORE UPDATE ON policy_revisions
  BEGIN SELECT RAISE(ABORT, 'a policy revision never changes'); END;
CREATE TRIGGER policy_revisions_no_delete BEFORE DELETE ON policy_revisions
  BEGIN SELECT RAISE(ABORT, 'policy revisions are never deleted'); END;
CREATE TRIGGER tenants_activation_bumps BEFORE UPDATE OF active_policy_id, active_revision ON tenants
  WHEN (NEW.active_policy_id IS NOT OLD.active_policy_id OR NEW.active_revision IS NOT OLD.active_revision)
    AND NEW.policy_epoch <= OLD.policy_epoch
  BEGIN SELECT RAISE(ABORT, 'an activation moves the tenant policy epoch forward'); END;
CREATE TRIGGER pap_permissions_fixed BEFORE UPDATE ON pap_permissions
  BEGIN SELECT RAISE(ABORT, 'PAP permissions are added or removed, never changed'); END;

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

-- I1-08c: the existing host's project memberships (host-authz.mjs), outside the AccessKit policy.
CREATE TABLE project_members (
  tenant_id     TEXT    NOT NULL,
  project_id    TEXT    NOT NULL,
  principal_id  TEXT    NOT NULL,
  role          TEXT    NOT NULL CHECK (role IN ('viewer', 'editor')),
  PRIMARY KEY (tenant_id, project_id, principal_id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects (tenant_id, id),
  FOREIGN KEY (principal_id, tenant_id) REFERENCES memberships (principal_id, tenant_id)
) STRICT;
CREATE TRIGGER project_members_fixed BEFORE UPDATE ON project_members
  BEGIN SELECT RAISE(ABORT, 'project memberships are added or removed, never changed'); END;
CREATE TRIGGER project_members_insert_bumps AFTER INSERT ON project_members
  BEGIN UPDATE principals SET epoch = epoch + 1 WHERE id = NEW.principal_id; END;
CREATE TRIGGER project_members_delete_bumps AFTER DELETE ON project_members
  BEGIN UPDATE principals SET epoch = epoch + 1 WHERE id = OLD.principal_id; END;

-- I1-08b: the same rules for projects.
CREATE TRIGGER projects_insert_once BEFORE INSERT ON projects
  WHEN EXISTS (SELECT 1 FROM projects WHERE tenant_id = NEW.tenant_id AND id = NEW.id)
  BEGIN SELECT RAISE(ABORT, 'a project is inserted once; change it with UPDATE'); END;
CREATE TRIGGER projects_no_delete BEFORE DELETE ON projects
  BEGIN SELECT RAISE(ABORT, 'projects are never deleted'); END;
CREATE TRIGGER projects_keys_fixed BEFORE UPDATE OF tenant_id, id ON projects
  WHEN NEW.tenant_id IS NOT OLD.tenant_id OR NEW.id IS NOT OLD.id
  BEGIN SELECT RAISE(ABORT, 'a project key never changes'); END;
CREATE TRIGGER projects_version_forward BEFORE UPDATE ON projects WHEN NEW.version <= OLD.version
  BEGIN SELECT RAISE(ABORT, 'every change of a project moves its version forward'); END;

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
 *   memberships: { tenantId: string, active: boolean, roles: string[], papPermissions?: string[] }[] }[]} [data.principals]
 * @param {{ tenantId: string, policyId: string, revision: number, document: Uint8Array | string,
 *   catalogDigest: string, active?: boolean }[]} [data.policies] I1-06: policy revisions put in at
 *   creation (the stored bytes as given; the digest is computed here). An active one is made active
 *   with the tenant's policy epoch moved forward by one, as any activation.
 * @param {object[]} [data.projects] I1-08b: rows of the projects table
 * @param {{ tenantId: string, projectId: string, principalId: string, role: 'viewer' | 'editor' }[]} [data.projectMembers]
 *   I1-08c: the existing host's project memberships
 */
export function createDatabase(path, { tickets = [], tenants = {}, principals = [], policies = [], projects = [], projectMembers = [] } = {}) {
  const db = openReadWrite(path);
  try {
    db.exec(SCHEMA);
    db.exec('BEGIN');
    const tenant = db.prepare('INSERT INTO tenants (tenant_id, policy_epoch) VALUES (?, ?)');
    for (const [id, epoch] of Object.entries(tenants)) tenant.run(id, epoch);
    const principal = db.prepare('INSERT INTO principals (id, kind, active) VALUES (?, ?, ?)');
    const membership = db.prepare('INSERT INTO memberships (principal_id, tenant_id, active) VALUES (?, ?, ?)');
    const role = db.prepare('INSERT INTO role_assignments (principal_id, tenant_id, role) VALUES (?, ?, ?)');
    const permission = db.prepare('INSERT INTO pap_permissions (principal_id, tenant_id, permission) VALUES (?, ?, ?)');
    for (const p of principals) {
      principal.run(p.id, p.kind, p.active ? 1 : 0);
      for (const m of p.memberships) {
        membership.run(p.id, m.tenantId, m.active ? 1 : 0);
        for (const r of m.roles) role.run(p.id, m.tenantId, r);
        for (const x of m.papPermissions ?? []) permission.run(p.id, m.tenantId, x);
      }
    }
    const revision = db.prepare(`INSERT INTO policy_revisions (tenant_id, policy_id, revision, digest, document, catalog_digest, published_at)
      VALUES (?, ?, ?, ?, ?, ?, '1970-01-01T00:00:00.000Z')`);
    const activate = db.prepare('UPDATE tenants SET active_policy_id = ?, active_revision = ?, policy_epoch = policy_epoch + 1 WHERE tenant_id = ?');
    for (const r of policies) {
      const bytes = typeof r.document === 'string' ? Buffer.from(r.document, 'utf8') : r.document;
      revision.run(r.tenantId, r.policyId, r.revision, `sha256:${createHash('sha256').update(bytes).digest('hex')}`, bytes, r.catalogDigest);
      if (r.active) activate.run(r.policyId, r.revision, r.tenantId);
    }
    const insert = db.prepare(`INSERT INTO tickets (tenant_id, id, version, owner_id, restricted, status, priority, title, internal_note)
      VALUES (:tenant_id, :id, :version, :owner_id, :restricted, :status, :priority, :title, :internal_note)`);
    for (const r of tickets) insert.run(r);
    const project = db.prepare(`INSERT INTO projects (tenant_id, id, version, lead_id, visibility, archived, status, name, description)
      VALUES (:tenant_id, :id, :version, :lead_id, :visibility, :archived, :status, :name, :description)`);
    for (const r of projects) project.run(r);
    const projectMember = db.prepare('INSERT INTO project_members (tenant_id, project_id, principal_id, role) VALUES (?, ?, ?, ?)');
    for (const m of projectMembers) projectMember.run(m.tenantId, m.projectId, m.principalId, m.role);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

/**
 * A read-only connection for the read routes of one row type (snapshot.mjs defineRowType). Every
 * lookup is scoped to the caller's tenant in SQL (INV-02 defence in depth: authorize checks the
 * tenant again). I1-08b: the ticket store is this store for the Ticket type.
 */
export function openRowStore(path, rowType) {
  // Integers as BigInt: an out-of-range value then reaches the snapshot (and becomes INVALID_INPUT)
  // instead of throwing inside the lookup, which would answer differently for existing rows.
  const db = new Database(path, { readOnly: true, readBigInts: true });
  const byId = db.prepare(`SELECT ${rowType.select} FROM ${rowType.table} WHERE tenant_id = ? AND id = ?`);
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
      const q = pageQueryOf(plan, rowType.planMapping, page);
      if (q.status !== 'ok') return q;
      const rows = db.prepare(`SELECT id FROM ${rowType.table} ${q.sql}`).all(...q.params);
      return { status: 'ok', ids: rows.map((r) => r.id) };
    },
    close: () => db.close(),
  };
}

/** The read-only connection of the Ticket routes (openRowStore of the Ticket type). */
export const openTicketStore = (path) => openRowStore(path, TICKET);
