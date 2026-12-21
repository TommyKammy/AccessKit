import { isDeepStrictEqual } from 'node:util';
import { openReadWrite } from '../db.mjs';
import { PRINCIPAL_SNAPSHOT_SQL, snapshotOfRow } from '../directory.mjs';

const receipt = (db, p, op) => db.prepare(
  'SELECT * FROM operation_receipts WHERE tenant_id=? AND principal_id=? AND operation_id=?'
).get(p.tenantId, p.id, op);
const grants = (db, p) => db.prepare(
  'SELECT title,status FROM ticket_write_scopes WHERE tenant_id=? AND principal_id=?'
).get(p.tenantId, p.id);
const ticket = (db, p, id) => db.prepare('SELECT * FROM tickets WHERE tenant_id=? AND id=?').get(p.tenantId, id);
function active(db, p, credential) {
  const r = db.prepare(PRINCIPAL_SNAPSHOT_SQL).get(p.id, p.tenantId);
  const fresh = r && snapshotOfRow(r);
  if (!fresh?.active || !fresh.membershipActive || fresh.kind !== 'human' ||
      db.prepare('SELECT 1 FROM revoked_ticket_credentials WHERE credential_ref=?').get(credential)) return undefined;
  return fresh;
}
function one(result) {
  if (result.changes !== 1n) throw new Error('Ticket persistence failed');
}

export function sqliteOperations(path, db, bind, { compiled, def }) {
  // The detector awaits under BEGIN IMMEDIATE. Never share that connection
  // with readers, or block the JS event loop waiting on this host's own lock.
  let queue = Promise.resolve();
  function serialize(write) {
    const next = queue.then(write);
    queue = next.then(() => {}, () => {});
    return next;
  }
  function transaction(p, id, credential, run, { checkRequest, beforeCommit }) {
    return serialize(async () => {
      checkRequest(); // The preceding writer may have outlasted this request.
      const tx = openReadWrite(path);
      const view = bind(tx);
      const lookup = op => receipt(tx, p, op);
      try {
        tx.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
        const result = await run({
          lookup,
          lock() {
            const fresh = active(tx, p, credential);
            const grant = grants(tx, p);
            if (!grant || fresh?.accessEpoch !== p.accessEpoch) return undefined;
            const loaded = view.load(fresh, id);
            if (!loaded) return undefined;
            return { before: ticket(tx, p, id), loaded, allowedFields: Object.keys(grant).filter(k => grant[k] === 1n) };
          },
          deny(correlationId, version) {
            one(tx.prepare(`INSERT INTO ticket_read_decisions
              (operation,correlation_id,tenant_id,principal_id,resource_id,resource_version,access_epoch,policy_digest,contract_version,decision)
              VALUES ('field_deny',?,?,?,?,?,?,?,?,'deny')`).run(correlationId, p.tenantId, p.id, id, version,
                p.accessEpoch, compiled.policyRef.digest, def.version));
          },
          apply(before, changes) {
            const keys = ['title', 'status'].filter(k => Object.hasOwn(changes, k));
            const set = keys.map(k => k + '=?').join(',');
            one(tx.prepare('UPDATE tickets SET ' + set + ',version=version+1 WHERE tenant_id=? AND id=? AND version=?')
              .run(...keys.map(k => changes[k]), p.tenantId, id, before.version));
            return { row: ticket(tx, p, id), after: view.load(p, id) };
          },
          save({ row, event }) {
            one(tx.prepare('INSERT INTO audit_outbox(event_id,tenant_id,created_at,event) VALUES (?,?,?,?)')
              .run(event.eventId, p.tenantId, row.committed_at, JSON.stringify(event)));
            one(tx.prepare(`INSERT INTO operation_receipts(tenant_id,principal_id,operation_id,purpose,fingerprint,
              status,resource_type,resource_id,resource_version,committed_at,event_id)
              VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(row.tenant_id, row.principal_id, row.operation_id, row.purpose,
                row.fingerprint, row.status, row.resource_type, row.resource_id, BigInt(row.resource_version),
                row.committed_at, row.event_id));
          },
          confirm(row) {
            return !view.isRevoked(credential) && view.current(p, id, String(row.version)) &&
              isDeepStrictEqual(ticket(tx, p, id), row);
          },
        });
        beforeCommit(result);
        tx.exec('COMMIT');
        return result;
      } finally {
        if (tx.isTransaction) tx.exec('ROLLBACK');
        view.close();
      }
    });
  }
  return {
    serialize, transaction, lookup: (p, op) => receipt(db, p, op),
    visible: (p, credential) => !!active(db, p, credential),
    writable: (p, credential) => active(db, p, credential)?.accessEpoch === p.accessEpoch && !!grants(db, p),
  };
}
