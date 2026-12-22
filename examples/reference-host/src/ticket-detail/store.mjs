// ADR-063. Only a newly created synthetic database can opt into this schema.
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { createDatabase, openReadWrite } from '../db.mjs';
import { PRINCIPAL_SNAPSHOT_SQL, principalRecords, snapshotOfRow } from '../directory.mjs';
import { activatePolicy, activateProtection, readDocument } from '../policy.mjs';
import { sqliteOperations } from './sqlite-operations.mjs';
import { TICKET_STATUSES, ticketRulesHold } from '../write.mjs';

const config = file => new URL('../../config/' + file, import.meta.url);
const policy = config('ticket-policy.json');
const catalog = config('ticket-catalog.json');

export function checkContract(definition, expected) {
  const names = ['id', 'title', 'status'];
  const { columns, schema } = definition;
  if (definition.version !== 'detail/1' || !isDeepStrictEqual(definition.catalog, expected) ||
      !isDeepStrictEqual(schema.required, names) || !isDeepStrictEqual(Object.keys(schema.properties), names) ||
      schema.type !== 'object' || schema.properties.id.type !== 'string' || schema.properties.title.type !== 'string' ||
      !isDeepStrictEqual(schema.properties.status, { anyOf: TICKET_STATUSES.map(value => ({ const: value, type: 'string' })) }) ||
      schema.additionalProperties !== false || JSON.stringify(schema).includes('x-ak') ||
      !isDeepStrictEqual(columns, names.map(name => ({
        name, column: name, sensitivity: 'INTERNAL', freeText: name === 'title',
      })))) throw new TypeError('Ticket detail contract mismatch');
}

export function createDetailDatabase(path, { tenants, principals, tickets }) {
  const doc = readDocument(policy).value;
  createDatabase(path, { tenants, principals: principalRecords(principals), policies: [{
    tenantId: doc.tenantId, policyId: doc.id, revision: doc.revision, document: readFileSync(policy),
    catalogDigest: readDocument(catalog).digest, active: true,
  }] });
  const db = openReadWrite(path);
  try {
    db.exec(`BEGIN;
      ALTER TABLE tickets ADD COLUMN assignee_id TEXT
        CHECK (assignee_id IS NULL OR (length(assignee_id)>0 AND instr(assignee_id,char(0))=0));
      CREATE TABLE revoked_ticket_credentials (credential_ref TEXT PRIMARY KEY) STRICT;
      CREATE TABLE ticket_read_scopes (
        principal_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
        scope TEXT NOT NULL CHECK (scope='tickets:read'),
        PRIMARY KEY(principal_id,tenant_id,scope),
        FOREIGN KEY(principal_id,tenant_id) REFERENCES memberships(principal_id,tenant_id)
      ) STRICT;
      CREATE TRIGGER scope_granted AFTER INSERT ON ticket_read_scopes
        BEGIN UPDATE principals SET epoch=epoch+1 WHERE id=NEW.principal_id; END;
      CREATE TRIGGER scope_revoked AFTER DELETE ON ticket_read_scopes
        BEGIN UPDATE principals SET epoch=epoch+1 WHERE id=OLD.principal_id; END;
      CREATE TRIGGER scope_immutable BEFORE UPDATE ON ticket_read_scopes
        BEGIN SELECT RAISE(ABORT,'replace scope through revoke and grant'); END;
      CREATE TABLE ticket_write_scopes (
        principal_id TEXT NOT NULL, tenant_id TEXT NOT NULL, scope TEXT NOT NULL CHECK(scope='tickets:write'),
        title INTEGER NOT NULL CHECK(title IN (0,1)), status INTEGER NOT NULL CHECK(status IN (0,1)),
        PRIMARY KEY(principal_id,tenant_id),
        FOREIGN KEY(principal_id,tenant_id) REFERENCES memberships(principal_id,tenant_id)
      ) STRICT;
      CREATE TRIGGER writer_granted AFTER INSERT ON ticket_write_scopes
        BEGIN UPDATE principals SET epoch=epoch+1 WHERE id=NEW.principal_id; END;
      CREATE TRIGGER writer_revoked AFTER DELETE ON ticket_write_scopes
        BEGIN UPDATE principals SET epoch=epoch+1 WHERE id=OLD.principal_id; END;
      CREATE TRIGGER writer_immutable BEFORE UPDATE ON ticket_write_scopes
        BEGIN SELECT RAISE(ABORT,'replace scope through revoke and grant'); END;
      CREATE TABLE ticket_read_decisions (
        operation TEXT NOT NULL DEFAULT 'read' CHECK(operation IN ('read','field_deny')),
        correlation_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, principal_id TEXT NOT NULL,
        resource_id TEXT NOT NULL, resource_version TEXT, access_epoch TEXT NOT NULL,
        policy_digest TEXT NOT NULL, contract_version TEXT NOT NULL,
        decision TEXT NOT NULL CHECK (decision IN ('allow','deny','error')),
        recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      ) STRICT;
      CREATE TABLE ticket_decision_leases (
        correlation_id TEXT PRIMARY KEY REFERENCES ticket_read_decisions(correlation_id),
        token TEXT NOT NULL, expires_ms INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE ticket_decision_delivery (
        correlation_id TEXT NOT NULL REFERENCES ticket_read_decisions(correlation_id),
        attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 12),
        state TEXT NOT NULL CHECK (state IN ('retry','dead','delivered')),
        recorded_at_ms INTEGER NOT NULL, next_attempt_ms INTEGER,
        reason TEXT CHECK (reason IN ('invalid_event','too_large','client_error','stored_invalid','transient','exhausted')),
        PRIMARY KEY (correlation_id, attempt),
        CHECK ((state='retry' AND attempt<12 AND next_attempt_ms IS NOT NULL AND next_attempt_ms>recorded_at_ms)
            OR (state<>'retry' AND next_attempt_ms IS NULL)),
        CHECK ((state='delivered') = (reason IS NULL))
      ) STRICT;
      CREATE TRIGGER decision_no_update BEFORE UPDATE ON ticket_read_decisions
        BEGIN SELECT RAISE(ABORT,'immutable decision'); END;
      CREATE TRIGGER decision_no_delete BEFORE DELETE ON ticket_read_decisions
        BEGIN SELECT RAISE(ABORT,'immutable decision'); END;
      CREATE TRIGGER decision_once BEFORE INSERT ON ticket_read_decisions
        WHEN EXISTS (SELECT 1 FROM ticket_read_decisions WHERE correlation_id=NEW.correlation_id)
        BEGIN SELECT RAISE(ABORT,'duplicate decision'); END;`);
    const scope = db.prepare('INSERT INTO ticket_read_scopes VALUES (?, ?, ?)');
    const writer = db.prepare('INSERT INTO ticket_write_scopes VALUES (?, ?, ?, ?, ?)');
    for (const p of principals) for (const grant of p.scopes ?? []) {
      if (grant === 'tickets:write') {
        const fields = p.writeFields ?? ['title','status'];
        writer.run(p.id, p.tenantId, grant, Number(fields.includes('title')), Number(fields.includes('status')));
      } else scope.run(p.id, p.tenantId, grant);
    }
    const insert = db.prepare(`INSERT INTO tickets
      (tenant_id,id,version,owner_id,assignee_id,restricted,status,priority,title,internal_note)
      VALUES (:tenant_id,:id,:version,:owner_id,:assignee_id,:restricted,:status,:priority,:title,:internal_note)`);
    for (const ticket of tickets) insert.run(ticket);
    db.exec('COMMIT');
  } finally { db.close(); }
}

export function ticketReadContract() {
  const def = readDocument(config('ticket-detail.generated.json')).value;
  const { compiled, catalog: registered } = activatePolicy(policy, catalog);
  checkContract(def, registered);
  const protection = activateProtection(compiled, config('ticket-read.profile.json'));
  return { def, compiled, protection };
}

// Detail decisions start after admission. A lost credential is an
// authentication error, distinct from a resource authorization denial.
export function detailDecision(status) {
  return status === 200 ? 'allow' : status === 404 ? 'deny' : 'error';
}

export function openDetailStore(path, { writes = false } = {}) {
  const contract = ticketReadContract();
  const db = openReadWrite(path);
  const store = bindStore(db, contract);
  if (writes) {
    const ops = sqliteOperations(path, db, tx => bindStore(tx, contract), contract);
    store.ops = ops;
    const { finish, close } = store;
    // A timed-out request can still be finishing its refusal audit.
    store.close = () => ops.serialize(close);
    // Keep reads and scans concurrent. Queue only the final audit transaction,
    // and check the request again once the writer ahead of it has settled.
    store.finish = (ctx, status) => ops.serialize(() => finish(ctx, ctx.requestStatus(status)));
  }
  return store;
}

function bindStore(db, { def, compiled, protection }) {
  try {
    const columns = new Map(db.prepare('PRAGMA table_info(tickets)').all().map(c => [c.name, c]));
    for (const [name, type] of Object.entries({
      id: 'TEXT', tenant_id: 'TEXT', version: 'INTEGER', restricted: 'INTEGER',
      owner_id: 'TEXT', assignee_id: 'TEXT', title: 'TEXT', status: 'TEXT',
    })) {
      const column = columns.get(name);
      if (column?.type !== type || (!['owner_id', 'assignee_id'].includes(name) && !column.notnull)) {
        throw new TypeError('Ticket detail column mismatch');
      }
    }
    const keys = ['tenant_id', 'id'].map(name => columns.get(name).pk);
    const guards = db.prepare(`SELECT name FROM sqlite_schema WHERE type='trigger' AND name IN
      ('tickets_version_forward','tickets_keys_fixed','tickets_no_delete','tickets_insert_once',
       'scope_granted','scope_revoked','scope_immutable')`).all();
    if (!isDeepStrictEqual(keys, [1n, 2n]) || guards.length !== 7) throw new TypeError('Ticket detail schema mismatch');
    const active = db.prepare(`SELECT r.digest, r.catalog_digest FROM tenants t JOIN policy_revisions r
      ON r.tenant_id=t.tenant_id AND r.policy_id=t.active_policy_id AND r.revision=t.active_revision
      WHERE t.tenant_id=? AND r.policy_id=? AND r.revision=?`);
    const policyCurrent = () => {
      const ref = compiled.policyRef;
      const row = active.get(compiled.tenantId, ref.id, ref.revision);
      return row?.digest === ref.digest && row.catalog_digest === compiled.catalogRef.digest;
    };
    if (!policyCurrent()) throw new TypeError('Ticket policy not active');
    const revoked = db.prepare('SELECT 1 FROM revoked_ticket_credentials WHERE credential_ref=?');
    const isRevoked = ref => !!revoked.get(ref);
    const revoke = ref => db.prepare('INSERT OR IGNORE INTO revoked_ticket_credentials VALUES (?)').run(ref);
    const principal = db.prepare(PRINCIPAL_SNAPSHOT_SQL);
    const scope = db.prepare("SELECT 1 FROM ticket_read_scopes WHERE principal_id=? AND tenant_id=? AND scope='tickets:read'");
    const find = db.prepare(`SELECT id,tenant_id,version,owner_id,assignee_id,restricted,title,status,
      (instr(title,char(0))=0 AND instr(status,char(0))=0 AND instr(assignee_id,char(0))=0
       AND (owner_id IS NULL OR instr(owner_id,char(0))=0)) AS valid_text
      FROM tickets WHERE tenant_id=? AND id=? AND assignee_id IS NOT NULL AND assignee_id<>''`);
    function checkedRow(tenantId, id) {
      const row = find.get(tenantId, id);
      if (row && (row.valid_text !== 1n || !ticketRulesHold(row) || ![0n, 1n].includes(row.restricted) ||
          typeof row.version !== 'bigint' || row.version < 1n)) throw new Error('Invalid stored ticket');
      return row;
    }
    const record = db.prepare(`INSERT INTO ticket_read_decisions
      (correlation_id,tenant_id,principal_id,resource_id,resource_version,access_epoch,policy_digest,contract_version,decision)
      VALUES (?,?,?,?,?,?,?,?,?)`);

    function eligible(p) {
      return p.tenantId === compiled.tenantId && p.active && p.membershipActive && p.kind === 'human' &&
        p.roles.includes('agent') && !!scope.get(p.id, p.tenantId) && policyCurrent();
    }

    function load(p, id) {
      if (!eligible(p)) return undefined;
      const r = checkedRow(p.tenantId, id);
      if (!r) return undefined;
      const attributes = { restricted: r.restricted === 1n, assigneeId: r.assignee_id, status: r.status };
      if (r.owner_id !== null) attributes.ownerId = r.owner_id;
      return {
        resource: { type: 'Ticket', id: r.id, tenantId: r.tenant_id, version: String(r.version), attributes },
        values: Object.fromEntries(def.columns.map(c => [c.name, r[c.column]])),
      };
    }

    function current(p, id, version) {
      const row = principal.get(p.id, p.tenantId);
      const fresh = row && snapshotOfRow(row);
      if (!fresh || fresh.accessEpoch !== p.accessEpoch || !eligible(fresh) || !version) return false;
      const ticket = checkedRow(p.tenantId, id);
      return !!ticket && String(ticket.version) === version;
    }

    // A short synchronous transaction serializes the last revision check and the
    // decision audit. No detector or network work under the SQLite writer lock.
    function finish({ correlationId, principal: p, id, version, credential, requestStatus }, status) {
      const insert = code => {
        const result = record.run(correlationId, p.tenantId, p.id, id, version ?? null, p.accessEpoch,
          compiled.policyRef.digest, def.version, detailDecision(code));
        if (result.changes !== 1n) throw new Error('Decision not recorded');
      };
      db.exec('BEGIN IMMEDIATE');
      try {
        if (isRevoked(credential)) status = 401;
        if ((status === 200 || status === 503) && !current(p, id, version)) status = 404;
        status = requestStatus(status);
        insert(status);
        if (status !== 200 || requestStatus(status) === 200) {
          db.exec('COMMIT');
          return status;
        }
      } catch (e) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw e;
      }
      // Only a late refusal reaches here. Once the allow is rolled back,
      // the error insert owns a separate implicit SQLite transaction.
      db.exec('ROLLBACK');
      insert(503);
      return 503;
    }
    return { compiled, protection, load, current, isRevoked, revoke, finish, close: () => db.close() };
  } catch (e) { db.close(); throw e; }
}
