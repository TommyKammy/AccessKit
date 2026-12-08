// I3-01d: a reference of one list page on PostgreSQL (test side, not product code; 03 §4-§5, ADR-007,
// ADR-037, ADR-038, ADR-039; INV-11, INV-12; I1-08e §3.4). The plan's clause (pageOf) selects the
// rows; every row on the page is decided by authorize on its own snapshot, as a single read is; the
// page is then confirmed against the epoch it was planned on; the next page's cursor goes to the
// shared store (pg-cursor.mjs). Two ways to read the page's rows:
//
//   per_row (the SQLite host's way, I1-02): the clause selects IDs; each row is loaded on its own and
//     read again for the single read's final check, and the page reads every row once more to confirm
//     it (1 + 3 x rows statements: the N+1 of I1-02 #4);
//   batched: the clause selects the rows themselves, each is decided from that one read; then one
//     statement reads the page's rows again (each still at the version it was decided on and still
//     matching the filters) and one reads the principal's epoch again.
//
// Both decide each row with the same authorize on the same snapshot and the same columns, and both
// confirm the page after its rows (03 §4, INV-11): under READ COMMITTED another transaction can
// commit a change of a page row after the rows were read (a ticket closed: the version moves, no
// epoch does; PR #42 review), and the principal or the policy can change. A row no longer at its
// version, or a revocation committed after the snapshot, refuses the page: tried once more (the
// second try reads the rows and the snapshot again), then `unavailable`.
//
// The policy (PR #42 review): the caller passes the compiled policy with the tenant policy epoch it
// was loaded at. The page is decided only while the tenants row has that epoch: a different epoch
// when the snapshot is read, or at the confirmation after the rows (an activation committed during
// the page), refuses the page (`unavailable`, `policy_changed`) and is never tried again with the
// same compiled policy, which would decide the rows with the old policy under the new epoch. The
// host loads the active policy again and asks for the page again (the SQLite host reloads the policy
// on each attempt and confirms the page against it, samePolicy).
//
// The whole page runs in one READ COMMITTED transaction in the session's tenant (withAuthzContext:
// the tickets' RLS policy ANDs with the plan).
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
import { authorize, planAccess } from '@accesskit/core';
import { attributesOf, pageOf, withAuthzContext } from '@accesskit/plan-kysely';
import { TICKET_MAPPING, snapshotOf } from './pg-host.mjs';
import { findCursor, forgetCursor, issueCursor, refusalAfterPlan, refusalBeforePlan } from './pg-cursor.mjs';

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
export const TICKET_FILTERS = Object.freeze({ status: Object.freeze({ field: 'status', attribute: 'status' }) });
/** Catalog field -> column, for the items (the fields this table has). */
const FIELD_COLUMNS = Object.freeze({ id: 'id', title: 'title', status: 'status' });
const COLUMNS = ['tenant_id', 'id', 'version', 'owner_id', 'restricted', 'status', 'title', 'priority'];
export const MAX_LIMIT = 100;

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
 * One page of the principal's tickets.
 *
 * @param {import('kysely').Kysely<any>} db the application role's connection
 * @param {object} o
 * @param {object} o.compiled the tenant's active policy (compiled)
 * @param {number} o.policyEpoch the tenant policy epoch `compiled` was loaded at (tenants.policy_epoch)
 * @param {string} o.tenantId @param {string} o.principalId
 * @param {readonly { name: string, value: string }[]} [o.filters] allow-listed filters (TICKET_FILTERS)
 * @param {string} [o.cursor] the handle of the previous page's cursor
 * @param {number} [o.limit] 1-100
 * @param {'batched' | 'per_row'} [o.mode]
 * @param {(principal: object, row: object) => readonly string[]} [o.hostReadFields] host disclosure for this row
 * @param {object} [o.cursorOptions] issueCursor's options
 * @param {(principal: object) => import('kysely').Expression<import('kysely').SqlBool>} [o.host] the existing host's own
 *   read rule as a condition on tickets, from the snapshot's principal (I3-02 dual, ADR-045, ADR-054): ANDed with the
 *   plan's clause before LIMIT (pageOf host). A cursor of such a list is bound to it (`filterKey`).
 * @returns {Promise<{ status: 'ok', items: object[], nextCursor?: string, retried: boolean }
 *   | { status: 'invalid_cursor', reason: string } | { status: 'empty', reasonCode: string }
 *   | { status: 'unsupported', reason: string } | { status: 'unavailable', reason: string }>}
 *   `unavailable` with `policy_changed`: the tenant's policy epoch is not `policyEpoch` (load the policy again)
 */
export async function listPage(db, { compiled, policyEpoch, tenantId, principalId, filters = [], cursor, limit = MAX_LIMIT, mode = 'batched', cursorOptions, host, hostReadFields }) {
  if (!Number.isSafeInteger(policyEpoch) || policyEpoch < 1) throw new TypeError('policyEpoch: the epoch the policy was loaded at');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new TypeError('limit: 1-100');
  if (mode !== 'batched' && mode !== 'per_row') throw new TypeError('mode');
  if (filters.some((f) => !Object.hasOwn(TICKET_FILTERS, f.name) || typeof f.value !== 'string')) return { status: 'unsupported', reason: 'filter' };
  if (host !== undefined && typeof host !== 'function') throw new TypeError('host: a function of the principal');
  const filterKey = JSON.stringify(filters.map((f) => [f.name, f.value])) + (host === undefined ? '' : '+host');
  // The snapshot's access epoch is t<tenant policy epoch>.p<principal epoch> (pg-host.mjs).
  const policyHolds = (snapshot) => snapshot.accessEpoch.startsWith(`t${policyEpoch}.`);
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
      if (!policyHolds(principal)) return { status: 'unavailable', reason: 'policy_changed' };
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
      const select = db.selectFrom('tickets').select(mode === 'batched' ? COLUMNS : ['id']);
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
      if (mode === 'batched') {
        for (const row of pageRows) {
          const d = decide(compiled, principal, row);
          // A row the clause selected that authorize does not allow: the plan and the per-row path
          // disagree; the page is refused, never filtered afterwards (INV-12).
          if (d.outcome !== 'allow') return { status: 'unavailable', reason: 'row_refused' };
          items.push(disclosedItem(row, d.fields));
        }
        // The page's confirmation in one statement: every row still at the version it was decided on
        // and still matching the filters.
        if (pageRows.length > 0) {
          const ids = pageRows.map((r) => r.id);
          const now = new Map((await sql`select ${sql.join(COLUMNS.map((c) => sql.ref(c)))} from tickets
            where tenant_id = ${tenantId} and id = any(cast(${ids} as text[]))`.execute(t)).rows.map((r) => [r.id, r]));
          changed = pageRows.some((row) => {
            const again = now.get(row.id);
            const attrs = again === undefined ? {} : attributesOf(again, TICKET_MAPPING);
            return again?.version !== row.version || !pageFilters.every((f) => attrs[f.attribute] === f.value);
          });
        }
      } else {
        const versions = [];
        for (const { id } of pageRows) {
          const row = await loadRow(t, tenantId, id);
          if (row === undefined) return { status: 'unavailable', reason: 'row_refused' };
          const d = decide(compiled, principal, row);
          if (d.outcome !== 'allow') return { status: 'unavailable', reason: 'row_refused' };
          // The single read's final check: the row is still at the version it was decided on.
          const again = await loadRow(t, tenantId, id);
          if (again?.version !== row.version) return { status: 'unavailable', reason: 'row_refused' };
          items.push(disclosedItem(row, d.fields));
          versions.push(row.version);
        }
        // The page's confirmation: every row still at its version and still matching the filters.
        for (const [i, { id }] of pageRows.entries()) {
          const row = await loadRow(t, tenantId, id);
          const attrs = row === undefined ? {} : attributesOf(row, TICKET_MAPPING);
          if (row?.version !== versions[i] || !pageFilters.every((f) => attrs[f.attribute] === f.value)) changed = true;
        }
      }
      // The confirmation of the epoch (a statement after the rows): a revocation committed since the
      // snapshot refuses this page.
      const latest = await snapshotOf(t, principalId, tenantId);
      // A policy activated during the page: refused, not tried again with this policy.
      if (latest !== undefined && !policyHolds(latest)) return { status: 'unavailable', reason: 'policy_changed' };
      if (changed || latest?.accessEpoch !== plan.accessEpoch) {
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
