import { isDeepStrictEqual } from 'node:util';
import { checkOutboxTable, enqueueAuditEvent } from '@accesskit/audit-kysely';
import { checkRls } from '@accesskit/plan-kysely';

export async function pgOperations({ db, tenant, lookup, readPrincipal, eligible, loaded, revoked, audit }) {
  if ((await checkOutboxTable(db)).status !== 'ok' ||
      (await checkRls(db, ['operation_receipts'])).status !== 'ok') throw new Error('Ticket write schema mismatch');
  const receipt = (tx, p, op) => tx.selectFrom('operation_receipts').selectAll()
    .where('tenant_id', '=', p.tenantId).where('principal_id', '=', p.id).where('operation_id', '=', op).executeTakeFirst();
  const member = r => !!r && r.active && r.member && r.kind === 'human';
  const canWrite = (r, p) => member(r) && r.write_scope && eligible(r, p);
  return {
    lookup: (p, op) => tenant(db, p.tenantId, tx => receipt(tx, p, op)),
    visible: (p, credential) => tenant(db, p.tenantId, async tx =>
      member(await readPrincipal(tx, p.id, p.tenantId)) && !await revoked(tx, credential)),
    writable: (p, credential) => tenant(db, p.tenantId, async tx =>
      canWrite(await readPrincipal(tx, p.id, p.tenantId), p) && !await revoked(tx, credential)),
    transaction: (p, id, credential, run, { checkRequest, beforeCommit }) => tenant(db, p.tenantId, async tx => {
      checkRequest();
      await tx.selectFrom('ticket_policy').select('tenant_id').where('tenant_id', '=', p.tenantId).forShare().execute();
      // Serialize all operation IDs of this principal, even across tickets.
      await tx.selectFrom('ticket_readers').select('principal_id').where('tenant_id', '=', p.tenantId)
        .where('principal_id', '=', p.id).forUpdate().execute();
      const grants = () => readPrincipal(tx, p.id, p.tenantId);
      const result = await run({
        lookup: op => receipt(tx, p, op),
        async lock() {
          const r = await grants();
          if (!canWrite(r, p) || await revoked(tx, credential)) return undefined;
          const before = await lookup(tx, p, id, true);
          if (!before) return undefined;
          return { before, loaded: loaded(before), allowedFields: ['title','status'].filter(k => r['write_' + k]) };
        },
        deny: (correlationId, version) => audit(tx, { principal: p, id, version, correlationId }, 404, 'field_deny'),
        async apply(before, changes) {
          const result = await tx.updateTable('tickets').set(changes).where('tenant_id', '=', p.tenantId)
            .where('id', '=', id).where('version', '=', before.version).executeTakeFirst();
          if (result.numUpdatedRows !== 1n) throw new Error('Update failed');
          const row = await lookup(tx, p, id);
          return { row, after: loaded(row) };
        },
        async save({ event, row }) {
          // The non-null foreign key also catches a silently skipped outbox insert.
          await enqueueAuditEvent(tx, event);
          const result = await tx.insertInto('operation_receipts').values(row).executeTakeFirst();
          if (result.numInsertedOrUpdatedRows !== 1n) throw new Error('Receipt not recorded');
        },
        async confirm(row) {
          return isDeepStrictEqual(await lookup(tx, p, id), row) && canWrite(await grants(), p) &&
            !await revoked(tx, credential);
        },
      });
      beforeCommit(result);
      return result;
    }),
  };
}
