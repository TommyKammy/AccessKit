// I3-01d: a reference of one list page on PostgreSQL (test side; 03 §4-§5, ADR-007, ADR-037,
// ADR-038, ADR-039; INV-11, INV-12; I1-08e §3.4). Two ways to read the page's rows:
//
//   batched: the product's listPage (@accesskit-js/plan-kysely/list, I3-04b, ADR-055 P2): the clause
//     selects the rows themselves, each is decided from that one read; then one statement reads the
//     page's rows again and one reads the principal's epoch again. Its presenter (I3-04d, DOC-11) is
//     PLAIN_PRESENTER unless the call gives one: the allowed values as they are, which is what the
//     per_row page's items are, so the two stay comparable;
//   per_row (the SQLite host's way, I1-02; stays here as I3-01d's point of comparison, ADR-055 §3):
//     the clause selects IDs; each row is loaded on its own and read again for the single read's
//     final check, and the page reads every row once more to confirm it (1 + 3 x rows statements: the
//     N+1 of I1-02 #4).
//
// Both decide each row with the same authorize on the same snapshot and the same columns, confirm
// the page after its rows (03 §4, INV-11: the rows, then the epoch, with the product's rowsChanged and
// epochConfirmed), try once more on a change, and refuse a policy that is no longer the tenant's
// (`policy_changed`, PR #42 review). The cursor goes to the shared store (@accesskit-js/plan-kysely/cursor).
//
// Indexes and statistics (LIST_SCHEMA):
// - The clause compares and orders strings under COLLATE "C" (ADR-037). An index serves that only if
//   its columns have the same collation; a primary key under the database's collation (C.UTF-8 here,
//   a libc collation) does not, and every page then reads the tenant's rows and sorts them. So the
//   list's indexes are declared with COLLATE "C": the tenant and the ID (the order of every page)
//   and, for the rule that compares the owner with the principal (eqPrincipalId, ADR-047 §2), the
//   tenant, the owner and the ID.
// - The indexes alone are not enough. The clause also carries the guards that make it agree with
//   authorize (an ID of 1-256 bytes, strings of at most 2,048 bytes: octet_length(...)). PostgreSQL
//   has no statistics for an expression it has not been told about and estimates such a range at
//   0.5%; for the dense list of 27,000 rows it estimated 14 and chose to read every row and sort them
//   rather than walk the index. Statistics on each guarded expression (CREATE STATISTICS on
//   octet_length of the ID and of every mapped string column; PostgreSQL 14 and later) give the real
//   estimate, and the index is used.

import { sql } from 'kysely';
import { authorize, planAccess } from '@accesskit-js/core';
import { attributesOf, pageOf, withAuthzContext } from '@accesskit-js/plan-kysely';
import { findCursor, forgetCursor, issueCursor, refusalAfterPlan, refusalBeforePlan } from '@accesskit-js/plan-kysely/cursor';
import { epochConfirmed, listPage as productListPage, policyHolds, rowsChanged } from '@accesskit-js/plan-kysely/list';
import { TICKET_MAPPING, TICKET_PRINCIPALS, TICKET_RESOURCE, snapshotOf } from './pg-host.mjs';

export const LIST_INDEXES = [
  `create index tickets_list on tickets (tenant_id collate "C", id collate "C")`,
  `create index tickets_owner_list on tickets (tenant_id collate "C", owner_id collate "C", id collate "C")`,
];
/** Statistics on the clause's length guards (the ID and each mapped string column), so the planner estimates them. */
export const LIST_STATISTICS = [
  `create statistics tickets_id_octets on (octet_length(id)) from tickets`,
  `create statistics tickets_owner_octets on (octet_length(owner_id)) from tickets`,
  `create statistics tickets_status_octets on (octet_length(status)) from tickets`,
];
/** What a list of tickets needs beyond the table (then ANALYZE). */
export const LIST_SCHEMA = [...LIST_INDEXES, ...LIST_STATISTICS];

/** The allow-listed filters: query name -> catalog field (disclosedFields) and attribute (SQL). */
export const TICKET_FILTERS = TICKET_RESOURCE.filters;
const FIELD_COLUMNS = TICKET_RESOURCE.fieldColumns;
const COLUMNS = ['tenant_id', 'id', 'version', 'owner_id', 'restricted', 'status', 'title', 'priority'];
export const MAX_LIMIT = 100;
/**
 * The presenter the batched page uses unless the call gives one: the source's values as they are,
 * every field of the Ticket read shown (no read profile, no DLP). The protected presenter is
 * @accesskit-js/enforcement's listPresenterOf (list.pg.mjs, I3-04d).
 */
export const PLAIN_PRESENTER = Object.freeze({
  shownFields: Object.freeze(['id', 'title', 'status', 'internalNote']),
  present: ({ source }) => ({ status: 'deliver', item: { ...source.values } }),
});

const decide = (compiled, principal, row) => authorize(compiled, {
  principal,
  resource: { type: 'Ticket', id: row.id, tenantId: row.tenant_id, version: String(row.version), attributes: attributesOf(row, TICKET_MAPPING) },
  action: 'read',
  expectedAccessEpoch: principal.accessEpoch,
});
const itemOf = (row, fields) => Object.fromEntries(fields.filter((f) => Object.hasOwn(FIELD_COLUMNS, f)).map((f) => [f, row[FIELD_COLUMNS[f]]]));
const loadRow = async (t, tenantId, id) => (await sql`select ${sql.join(COLUMNS.map((c) => sql.ref(c)))} from tickets
  where tenant_id = ${tenantId} and id = ${id}`.execute(t)).rows[0];

/**
 * One page of the principal's tickets: `batched` (default) is the product's listPage on the tickets;
 * `per_row` the reference below. Options as the product's ListRequest, plus `mode`.
 *
 * @param {import('kysely').Kysely<any>} db the application role's connection
 * @param {object} o
 * @param {'batched' | 'per_row'} [o.mode]
 */
export async function listPage(db, { mode = 'batched', ...o }) {
  if (mode === 'batched') return productListPage(db, TICKET_RESOURCE, TICKET_PRINCIPALS, { presenter: PLAIN_PRESENTER, ...o });
  if (mode !== 'per_row') throw new TypeError('mode');
  return perRowPage(db, o);
}

/** The per_row page (the SQLite host's way): as the product's listPage, with each row loaded and confirmed on its own. */
async function perRowPage(db, { compiled, policyEpoch, tenantId, principalId, filters = [], cursor, limit = MAX_LIMIT, cursorOptions, host, hostReadFields }) {
  if (!Number.isSafeInteger(policyEpoch) || policyEpoch < 1) throw new TypeError('policyEpoch: the epoch the policy was loaded at');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new TypeError('limit: 1-100');
  if (filters.some((f) => !Object.hasOwn(TICKET_FILTERS, f.name) || typeof f.value !== 'string')) return { status: 'unsupported', reason: 'filter' };
  if (host !== undefined && typeof host !== 'function') throw new TypeError('host: a function of the principal');
  const filterKey = JSON.stringify(filters.map((f) => [f.name, f.value])) + (host === undefined ? '' : '+host');
  return db.transaction().setIsolationLevel('read committed').execute((trx) => withAuthzContext(trx, { 'accesskit.tenant_id': tenantId }, async (t) => {
    let bound;
    if (cursor !== undefined) {
      bound = await findCursor(t, cursor);
      const refused = refusalBeforePlan(bound, { tenantId, principalId, filterKey });
      if (refused !== undefined) {
        if (refused.forget) await forgetCursor(t, cursor);
        return { status: 'invalid_cursor', reason: refused.reason };
      }
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const principal = await snapshotOf(t, principalId, tenantId);
      if (principal === undefined) return { status: 'empty', reasonCode: 'NO_PRINCIPAL' };
      if (!policyHolds(principal, policyEpoch)) return { status: 'unavailable', reason: 'policy_changed' };
      const plan = planAccess(compiled, principal, 'Ticket', 'read', principal.accessEpoch);
      if (bound !== undefined) {
        const refused = refusalAfterPlan(bound, plan);
        if (refused !== undefined) {
          await forgetCursor(t, cursor);
          return { status: 'invalid_cursor', reason: refused.reason };
        }
      }
      if (plan.status !== 'ok') return { status: 'empty', reasonCode: plan.reasonCode };
      const pageFilters = filters.map((f) => ({ ...TICKET_FILTERS[f.name], value: f.value }));
      const select = db.selectFrom('tickets').select(['id']);
      const page = pageOf(select, plan, TICKET_MAPPING, { filters: pageFilters, after: bound?.position, limit: limit + 1, ...(host === undefined ? {} : { host: host(principal) }) });
      if (page.status !== 'ok') return { status: 'unsupported', reason: page.reason };
      const listed = (await t.executeQuery(page.query.compile())).rows;
      const pageRows = listed.slice(0, limit);
      const more = listed.length > limit;
      const disclosedItem = (row, fields) => {
        if (hostReadFields === undefined) return itemOf(row, fields);
        const allowed = hostReadFields(principal, row);
        return itemOf(row, fields.filter((f) => allowed.includes(f)));
      };
      const items = [];
      let changed = false;
      const versions = [];
      for (const { id } of pageRows) {
        const row = await loadRow(t, tenantId, id);
        if (row === undefined) return { status: 'unavailable', reason: 'row_refused' };
        const d = decide(compiled, principal, row);
        if (d.outcome !== 'allow') return { status: 'unavailable', reason: 'row_refused' };
        // The single read's final check: the row is still at the version it was decided on.
        if (await rowsChanged(t, TICKET_RESOURCE, { tenantId, rows: [row] })) return { status: 'unavailable', reason: 'row_refused' };
        items.push(disclosedItem(row, d.fields));
        versions.push(row.version);
      }
      // The page's confirmation: every row still at its version and still matching the filters (a
      // statement per row, as N single reads would).
      for (const [i, { id }] of pageRows.entries()) {
        if (await rowsChanged(t, TICKET_RESOURCE, { tenantId, rows: [{ id, version: versions[i] }], filters: pageFilters })) changed = true;
      }
      // The confirmation of the epoch (a statement after the rows).
      const epoch = await epochConfirmed(t, TICKET_PRINCIPALS, { tenantId, principalId, accessEpoch: plan.accessEpoch, policyEpoch });
      if (epoch === 'policy_changed') return { status: 'unavailable', reason: 'policy_changed' };
      if (changed || epoch !== 'held') {
        if (attempt === 0) continue;
        return { status: 'unavailable', reason: 'stale' };
      }
      const nextCursor = more
        ? await issueCursor(t, {
            tenantId, principalId: plan.principalId, subjectType: plan.subjectType, action: plan.action,
            policyDigest: plan.policyRef.digest, policyRevision: plan.policyRef.revision, accessEpoch: plan.accessEpoch,
            filterKey, sort: 'id', position: pageRows.at(-1).id,
          }, cursorOptions)
        : undefined;
      return { status: 'ok', items, ...(nextCursor === undefined ? {} : { nextCursor }), retried: attempt > 0 };
    }
    return { status: 'unavailable', reason: 'stale' };
  }));
}
