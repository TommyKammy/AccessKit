// ADR-063. PostgreSQL reference composition for both GET routes. The caller
// supplies a checked application connection, never the fixture owner.
import { attributesOf, checkRls, pageOf, withAuthzContext } from '@accesskit-js/plan-kysely';
import { checkListResource } from '@accesskit-js/plan-kysely/list';
import { checkCursorTable, findCursor, forgetCursor, issueCursor, refusalBeforePlan, refusalAfterPlan } from '@accesskit-js/plan-kysely/cursor';
import { detailDecision, ticketReadContract } from './store.mjs';
import { createResourceHost, ticketModel } from './host.mjs';
import { pgOperations } from './pg-operations.mjs';

// Shared with the PostgreSQL equivalence test. Both the row and the plan
// must use exactly this mapping; the expected result reads raw columns.
const text = column => Object.freeze({ column, type: 'string', columnType: 'text' });
const mapping = Object.freeze({
  tenantColumn: 'tenant_id', idColumn: 'id',
  attributes: Object.freeze({
    ownerId: text('owner_id'), assigneeId: text('assignee_id'), status: text('status'),
    restricted: Object.freeze({ column: 'restricted', type: 'boolean', columnType: 'boolean' }),
  }),
});
export { mapping as ticketMapping };
const resource = {
  table: 'tickets', subjectType: 'Ticket', mapping, versionColumn: 'version',
  fieldColumns: { id: 'id', title: 'title', status: 'status' },
  filters: { status: { field: 'status', attribute: 'status' } },
};
const columns = ['tenant_id', 'id', 'version', 'owner_id', 'assignee_id', 'restricted', 'title', 'status'];
const tenant = (db, tenantId, run) => withAuthzContext(db, { 'accesskit.tenant_id': tenantId }, run);
const epoch = row => 't' + row.policy_epoch + '.p' + row.epoch;
const identityKey = ({ profileId, issuer, subject }) => JSON.stringify([profileId, issuer, subject]);

// The transaction runner propagates this private signal only after rollback.
class StaleDetail extends Error {
  constructor(status) { super(); this.status = status; }
}
class LostPageCredential extends Error {}

export async function createPgTicketHost(options) {
  const settings = ticketReadContract();
  return createPgResourceHost(options, settings, {
    ...ticketModel, resource, columns, readers: 'ticket_readers', policies: 'ticket_policy', decisions: 'ticket_decisions',
    roles: ['agent'], statuses: settings.def.schema.properties.status.anyOf.map(s => s.const),
    allowedFields: row => ticketModel.writable.filter(key => row['write_' + key]),
  });
}

export async function createPgResourceHost({ db, identity, provider, corpusLanguage, bindings, writes = false, monotonicNow },
  { compiled, protection, def }, model) {
  // A caller-owned transaction cannot confirm rollback before we record a refusal.
  if (db.isTransaction) throw new TypeError('Resource host requires a pool');
  const { resource, columns, readers, policies, decisions } = model;
  const { mapping, table, subjectType } = resource;
  for (const check of [await checkListResource(db, resource), await checkCursorTable(db),
    await checkRls(db, [readers, policies, decisions])]) {
    if (check.status !== 'ok') throw new Error('PostgreSQL resource mapping or isolation mismatch');
  }
  const identities = new Map();
  for (const { verified, principalId, tenantId } of bindings) {
    const key = identityKey(verified);
    if (identities.has(key)) throw new TypeError('Ambiguous identity');
    identities.set(key, Object.freeze({ principalId, tenantId }));
  }
  const readPrincipal = (tx, id, tid) => tx.selectFrom(readers + ' as r')
    .leftJoin(policies + ' as p', 'r.tenant_id', 'p.tenant_id')
    .selectAll('r').select(['p.policy_epoch', 'p.policy_digest', 'p.catalog_digest', 'p.contract_version'])
    .where('r.principal_id', '=', id).where('r.tenant_id', '=', tid).executeTakeFirst();
  function eligible(row, p) {
    return row && p.tenantId === compiled.tenantId && row.active && row.member && row.read_scope &&
      row.kind === 'human' && model.roles.some(role => row.roles.includes(role)) && epoch(row) === p.accessEpoch &&
      row.policy_digest === compiled.policyRef.digest && row.catalog_digest === compiled.catalogRef.digest &&
      row.contract_version === def.version;
  }
  const directory = {
    identity: verified => identities.get(identityKey(verified)),
    snapshotOf: (id, tid) => tenant(db, tid, async tx => {
      const row = await readPrincipal(tx, id, tid);
      return row && Object.freeze({ tenantId: tid, id, kind: row.kind, roles: Object.freeze(row.roles),
        active: row.active, membershipActive: row.member, accessEpoch: epoch(row) });
    }),
    close() { identities.clear(); },
  };
  const revoked = async (tx, ref) => !!await tx.selectFrom('revoked_credentials')
    .select('credential_ref').where('credential_ref', '=', ref).executeTakeFirst();
  const lookup = (tx, p, id, lock = false) => {
    const query = tx.selectFrom(table).select(columns).where('tenant_id', '=', p.tenantId).where('id', '=', id);
    return (lock ? query.forUpdate() : query).executeTakeFirst();
  };
  // Both reference schemas require a positive PostgreSQL integer. Do not
  // stringify a missing, NULL or malformed version into a usable token.
  function versionOf(row) {
    const version = row[resource.versionColumn];
    if (!Number.isSafeInteger(version) || version <= 0) throw new Error('Invalid resource version');
    return String(version);
  }
  function loaded(row) {
    if (!row || !model.rulesHold(row)) throw new Error('Invalid resource');
    return {
      resource: { type: subjectType, tenantId: row.tenant_id, id: row.id, version: versionOf(row),
        attributes: attributesOf(row, mapping) },
      values: Object.fromEntries(def.columns.map(c => [c.name, row[c.column]])),
    };
  }
  async function current(tx, p, id, version) {
    if (!version || !eligible(await readPrincipal(tx, p.id, p.tenantId), p)) return false;
    const row = await lookup(tx, p, id);
    return !!row && versionOf(row) === version;
  }
  async function audit(tx, ctx, status, operation, hasItems = false) {
    const result = await tx.insertInto(decisions).values({
      correlation_id: ctx.correlationId, tenant_id: ctx.principal.tenantId, principal_id: ctx.principal.id,
      access_epoch: ctx.principal.accessEpoch, operation, resource_id: ctx.id ?? null,
      resource_version: ctx.version ?? null, policy_digest: compiled.policyRef.digest, contract_version: def.version,
      ...model.auditFields?.(ctx, status, operation, hasItems),
      decision: operation === 'read' ? detailDecision(status)
        : status === 200 ? 'allow' : status === 401 || status >= 500 ? 'error' : 'deny',
    }).executeTakeFirst();
    if (result.numInsertedOrUpdatedRows !== 1n) throw new Error('Decision not recorded');
  }

  function list(ctx) {
    const { principal: p, query, credential, valid } = ctx;
    const run = fn => tenant(db, p.tenantId, fn);
    const allowed = async tx => {
      if (ctx.cancelled() || ctx.credentialLost()) return false;
      if (await revoked(tx, credential)) {
        ctx.rejectCredential();
        return false;
      }
      return valid() && eligible(await readPrincipal(tx, p.id, p.tenantId), p);
    };
    const filterKey = JSON.stringify([def.version, compiled.catalogRef.digest, compiled.catalogRef.revision,
      'http', query.status ?? null]);
    const filters = query.status === undefined ? [] : [{ ...resource.filters.status, value: query.status }];
    let plan, after, selected;
    async function continuation(tx, handle = query.cursor) {
      const bound = await findCursor(tx, handle);
      const refusal = refusalBeforePlan(bound, { tenantId: p.tenantId, principalId: p.id, filterKey }) ??
        refusalAfterPlan(bound, plan);
      if (refusal) {
        if (refusal.forget) await forgetCursor(tx, handle);
        return undefined;
      }
      return bound.position;
    }
    function readPage(tx) {
      const page = pageOf(tx.selectFrom(table).select(columns), plan, mapping,
        { filters, after, limit: query.limit + 1 });
      if (page.status !== 'ok') throw new Error('Unsupported list plan');
      return page.query.execute();
    }
    const continuationStands = async tx => query.cursor === undefined || await continuation(tx) === after;
    async function sameRows(tx) {
      const fresh = await readPage(tx);
      return fresh.length === selected.length &&
        fresh.every((r, i) => r.id === selected[i].id && versionOf(r) === versionOf(selected[i]));
    }
    return {
      select(given) {
        if (ctx.cancelled()) return { status: 'unavailable' };
        plan = given;
        return run(async tx => {
          if (!await allowed(tx)) return { status: 'forbidden' };
          if (query.cursor !== undefined) {
            after = await continuation(tx);
            if (after === undefined) return { status: 'invalid_cursor' };
          }
          selected = await readPage(tx);
          return { status: 'ok', rows: selected.map(loaded) };
        });
      },
      // Do not hold a connection during DLP. Re-read the authorized page,
      // including the lookahead, in the transaction which owns the cursor.
      finish(requested) {
        // A cancelled page still receives finish, but has no transaction to start.
        if (ctx.cancelled()) return { status: 503 };
        return run(async tx => {
          let status = requested;
          if (!await allowed(tx)) status = 403;
          if (status === 200 && (!await continuationStands(tx) || !await sameRows(tx))) status = 503;
          // The page recheck may have outlasted the deadline before the abort timer ran.
          if (ctx.cancelled()) throw new Error('Page cancelled');
          if (ctx.credentialLost()) status = 401;
          // Reserve one temporary slot only inside the issuing transaction.
          // A still-valid source may itself be the oldest retained cursor.
          const retention = 100;
          let nextCursor;
          if (status === 200 && selected.length > query.limit) {
            nextCursor = await issueCursor(tx, {
              tenantId: p.tenantId, principalId: p.id, subjectType: plan.subjectType, action: plan.action,
              policyDigest: plan.policyRef.digest, policyRevision: plan.policyRef.revision, accessEpoch: plan.accessEpoch,
              filterKey, sort: 'id', position: selected[query.limit - 1].id,
            }, { ttlMs: 300000, maxPerPrincipal: query.cursor === undefined ? retention : retention + 1 });
          }
          await audit(tx, ctx, status, 'list', status === 200 && selected.length > 0);
          // Both inserts may have waited. Verify persistence and freshness
          // before commit, rolling back both on a late refusal.
          const continued = status !== 200 || await continuationStands(tx);
          if (continued && nextCursor && query.cursor !== undefined) {
            const excess = tx.selectFrom('list_cursors').select('handle_digest')
              .where('tenant_id', '=', p.tenantId).where('principal_id', '=', p.id)
              .orderBy('issued_at', 'desc').orderBy('handle_digest').offset(retention);
            await tx.deleteFrom('list_cursors').where('handle_digest', 'in', excess).execute();
          }
          if (nextCursor && await continuation(tx, nextCursor) !== selected[query.limit - 1].id) {
            throw new Error('Continuation not recorded');
          }
          // A changed page must not short-circuit the final credential check.
          const current = status !== 200 || (continued && await sameRows(tx));
          const authorized = status !== 200 || await allowed(tx);
          if (ctx.cancelled()) throw new Error('Page cancelled');
          if (status !== 401 && ctx.credentialLost()) throw new LostPageCredential();
          if (!current || !authorized) throw new Error('Stale page');
          // The host maps credential loss to 401. ListSetup only accepts 400/403/503 on refusal.
          return { status: status === 401 ? 503 : status, nextCursor };
        }).catch(async error => {
          if (!(error instanceof LostPageCredential) || ctx.cancelled()) throw error;
          // Only a confirmed rollback permits a replacement decision.
          await run(tx => audit(tx, ctx, 401, 'list'));
          return { status: 503 };
        });
      },
    };
  }

  const store = {
    compiled, protection, list, statuses: model.statuses,
    isRevoked: ref => revoked(db, ref),
    revoke: ref => db.insertInto('revoked_credentials').values({ credential_ref: ref })
      .onConflict(c => c.doNothing()).execute(),
    load: (p, id) => tenant(db, p.tenantId, async tx => {
      if (!eligible(await readPrincipal(tx, p.id, p.tenantId), p)) return undefined;
      const row = await lookup(tx, p, id);
      return row && loaded(row);
    }),
    current: (p, id, version) => tenant(db, p.tenantId, tx => current(tx, p, id, version)),
    async finish(ctx, status) {
      const run = fn => tenant(db, ctx.principal.tenantId, fn);
      try {
        return await run(async tx => {
          if (await revoked(tx, ctx.credential)) status = 401;
          if ((status === 200 || status === 503) && !await current(tx, ctx.principal, ctx.id, ctx.version)) status = 404;
          status = ctx.requestStatus(status);
          await audit(tx, ctx, status, 'read');
          if (status === 200) {
            const fresh = await current(tx, ctx.principal, ctx.id, ctx.version);
            const lost = await revoked(tx, ctx.credential);
            const final = ctx.requestStatus(lost ? 401 : fresh ? 200 : 503);
            if (final !== 200) throw new StaleDetail(final);
          }
          return status;
        });
      } catch (error) {
        // No retry on insert/rollback failure or an ambiguous COMMIT.
        if (!(error instanceof StaleDetail)) throw error;
        const refusal = ctx.requestStatus(error.status);
        await run(tx => audit(tx, ctx, refusal, 'read'));
        return refusal;
      }
    },
    close() {}, // the application pool belongs to the host
  };
  if (writes) store.ops = await pgOperations({ db, model, tenant, lookup, readPrincipal, eligible, loaded, revoked, audit });
  return createResourceHost({ store, directory, identity, provider, corpusLanguage, monotonicNow }, model);
}
