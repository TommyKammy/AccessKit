// I3-02a: a reference of the two stages of applying AccessKit to an existing business host on
// PostgreSQL (test side, not product code; DOC-01 D17, ADR-054; ADR-045; 05 §2; INV-01, INV-11,
// INV-12, INV-14). The existing host here is a stand-in for tickets, with its own rules and its own
// data (ticket_assignees), deliberately not the same as the ticket policy, so that the stages have
// differences to show:
//   - a principal that is not active, or not an active member of the tenant, is refused;
//   - read: an agent reads every ticket (restricted ones too); an employee reads the tickets it owns
//     and those assigned to it; the L1 service reads open tickets; nothing else (an auditor reads
//     nothing). Its responses show id, title and status;
//   - update: an agent updates a ticket that is not closed.
// Two forms of its read rule: `hostCheck` for one row and `hostListClause` for the list's SQL; the
// test checks they select the same rows. Its data is guarded like the principals' own: adding or
// removing an assignment moves the principal's epoch in the same statement (a trigger), so the
// AccessKit epoch checks also cover the host's data (ADR-045 §2).
//
// The stages (the mode is the host's configuration per resource type and action, never a request's):
//   off: the host alone, before AccessKit is applied. AccessKit is not evaluated and nothing is
//     recorded; the baseline the shadow latency is measured against (I3-02c, bench/shadow.mjs).
//   shadow: the host's own decision and response, unchanged. AccessKit is evaluated beside it on the
//     same snapshot and row, and only the differences are recorded. AccessKit never changes what the
//     host answers or commits: its errors are recorded as `error`. Its reads in the host's transaction
//     run under a savepoint, so a failed AccessKit statement cannot abort the host's transaction.
//   dual: AND (ADR-045): allowed only when both allow; a deny or an error of either refuses; never OR.
//     The fields are the intersection of both grants. The list ANDs the host's clause with the plan before LIMIT (pageOf
//     host); the update re-checks both in the update transaction (pg-host.mjs updateTicket).
// A difference is recorded without any value of a row or a request (INV-14): the path, the mode, the
// resource type and ID, the principal ID, the action, each side's outcome (allow, AccessKit's reason
// code or error; the host's allow, deny or error) and, when both allow, the field names only one side
// shows.
import { sql } from 'kysely';
import { authorize, planAccess } from '@accesskit-js/core';
import { attributesOf, whereOf, withAuthzContext } from '@accesskit-js/plan-kysely';
import { TICKET_MAPPING, TICKET_PRINCIPALS, TICKET_RESOURCE, snapshotOf, updateTicket } from './pg-host.mjs';
import { listPage } from './pg-list.mjs';
import { epochConfirmed, policyHolds, rowsChanged } from '@accesskit-js/plan-kysely/list';

/** The host's own data, as the owner (needs pg-host's schema and its bump_principal trigger function). */
export const HOST_SCHEMA = [
  `create table ticket_assignees (tenant_id text not null, ticket_id text not null, principal_id text not null,
     primary key (tenant_id, ticket_id, principal_id),
     foreign key (tenant_id, ticket_id) references tickets, foreign key (principal_id, tenant_id) references memberships)`,
  // An assignment is added or removed, never changed (each of those moves the principal's epoch).
  `create function ticket_assignees_fixed() returns trigger language plpgsql as $$
   begin raise exception 'an assignment is added or removed, never changed'; end $$`,
  `create trigger ticket_assignees_fixed before update on ticket_assignees for each row execute function ticket_assignees_fixed()`,
  `create trigger ticket_assignees_bump after insert or delete on ticket_assignees for each row execute function bump_principal()`,
  `alter table ticket_assignees enable row level security`,
  `alter table ticket_assignees force row level security`,
  `create policy ticket_assignees_tenant on ticket_assignees
     using (tenant_id = current_setting('accesskit.tenant_id', true))
     with check (tenant_id = current_setting('accesskit.tenant_id', true))`,
];
export const hostGrantsTo = (role) => [`grant select on ticket_assignees to ${role}`];

export const MODES = Object.freeze(['off', 'shadow', 'dual']);
const HOST_FIELDS = Object.freeze(['id', 'title', 'status']);
const defaultHostFields = () => HOST_FIELDS;
const FIELD_COLUMNS = Object.freeze({ id: 'id', title: 'title', status: 'status' });
const COLUMNS = ['tenant_id', 'id', 'version', 'owner_id', 'restricted', 'status', 'title', 'priority'];
const columns = sql.join(COLUMNS.map((c) => sql.ref(c)));
const project = (row, fields) => Object.fromEntries(fields.filter((f) => Object.hasOwn(FIELD_COLUMNS, f)).map((f) => [f, row[FIELD_COLUMNS[f]]]));
const active = (p) => p?.active === true && p.membershipActive === true;
const has = (p, kind, role) => p.kind === kind && p.roles.includes(role);

/** The host's decision on one ticket (it reads its own assignments); 'allow' or 'deny'. */
export async function hostCheck(t, { principal, action, row }) {
  if (!active(principal) || row === undefined || row.tenant_id !== principal.tenantId) return 'deny';
  if (action === 'read') {
    if (has(principal, 'human', 'agent')) return 'allow';
    if (has(principal, 'service', 'l1-responder') && row.status === 'open') return 'allow';
    if (has(principal, 'human', 'employee')) {
      if (row.owner_id === principal.id) return 'allow';
      const r = await sql`select 1 from ticket_assignees where tenant_id = ${row.tenant_id} and ticket_id = ${row.id} and principal_id = ${principal.id}`.execute(t);
      return r.rows.length === 1 ? 'allow' : 'deny';
    }
    return 'deny';
  }
  if (action === 'update') return has(principal, 'human', 'agent') && row.status !== 'closed' ? 'allow' : 'deny';
  return 'deny';
}

/** The same read rule as a condition on tickets (the host writes it; no value of a request). */
export function hostListClause({ principal, action }) {
  if (action !== 'read') return undefined;
  if (!active(principal)) return sql`false`;
  const parts = [];
  if (has(principal, 'human', 'agent')) parts.push(sql`true`);
  if (has(principal, 'service', 'l1-responder')) parts.push(sql`status = 'open'`);
  if (has(principal, 'human', 'employee')) {
    parts.push(sql`(owner_id = ${principal.id} or exists (select 1 from ticket_assignees a
      where a.tenant_id = tickets.tenant_id and a.ticket_id = tickets.id and a.principal_id = ${principal.id}))`);
  }
  return parts.length === 0 ? sql`false` : sql`(${sql.join(parts, sql` or `)})`;
}

/** Whether `mode` lets the request through, from both outcomes. Never an OR. */
export function admits(mode, { accesskit, host }) {
  if (mode === 'off' || mode === 'shadow') return host === 'allow';
  if (mode === 'dual') return accesskit === 'allow' && host === 'allow';
  throw new TypeError('mode: off, shadow or dual');
}

// One process-local observation window. A real host exports these bounded counters per instance.
const counts = Object.fromEntries(['read', 'list', 'update'].map((path) => [path, {
  evaluated: 0, evaluationErrors: 0, pendingRecords: 0, recordFailures: 0,
}]));
export const shadowCounts = () => structuredClone(counts);

// Collect differences during the comparison. Invoke the sink only after the host transaction
// commits. An asynchronous sink may finish later; its pending and failed deliveries are visible.
function observation(path, mode, sink) {
  const entries = [];
  if (mode === 'dual') return { evaluated() {}, record: sink, finish: (result) => result };
  const counters = counts[path];
  return {
    evaluated(outcome) {
      counters.evaluated++;
      if (outcome === 'error') counters.evaluationErrors++;
    },
    record(entry) { entries.push(entry); },
    finish(result) {
      for (const entry of entries) {
        counters.pendingRecords++;
        Promise.resolve().then(() => sink(entry)).catch(() => {
          counters.recordFailures++;
        }).finally(() => {
          counters.pendingRecords--;
        });
      }
      return result;
    },
  };
}

/** The difference of two outcomes (and, when both allow, of their field names), or undefined. */
export function differenceOf({ accesskit, host, accesskitFields = [], hostFields = [] }) {
  if ((accesskit === 'allow') !== (host === 'allow')) return { accesskit, host };
  if (accesskit === 'allow') {
    const accesskitOnly = accesskitFields.filter((f) => !hostFields.includes(f)).sort();
    const hostOnly = hostFields.filter((f) => !accesskitFields.includes(f)).sort();
    if (accesskitOnly.length > 0 || hostOnly.length > 0) return { accesskit, host, fields: { accesskitOnly, hostOnly } };
  }
  return undefined;
}

/** AccessKit's decision on a row: { outcome: 'allow' | reason code | 'error', fields }; never throws. */
function decideAccessKit({ compiled, policyEpoch, principal, row, action }) {
  try {
    if (!policyHolds(principal, policyEpoch)) return { outcome: 'error', fields: [] };
    const d = authorize(compiled, {
      principal,
      resource: { type: 'Ticket', id: row.id, tenantId: row.tenant_id, version: String(row.version), attributes: attributesOf(row, TICKET_MAPPING) },
      action,
      expectedAccessEpoch: principal.accessEpoch,
    });
    return d.outcome === 'allow' ? { outcome: 'allow', fields: [...d.fields], evidence: d.evidence } : { outcome: d.outcome === 'error' ? 'error' : d.reasonCode ?? d.outcome, fields: [] };
  } catch {
    return { outcome: 'error', fields: [] };
  }
}

/**
 * Runs `fn` (AccessKit's part, in the host's transaction) under a savepoint: a failed statement is
 * rolled back to it and the host's transaction goes on. Resolves to fn's value, or to `fallback`.
 */
async function isolated(t, fn, fallback) {
  await sql`savepoint accesskit_shadow`.execute(t);
  try {
    const v = await fn();
    await sql`release savepoint accesskit_shadow`.execute(t);
    return v;
  } catch {
    await sql`rollback to savepoint accesskit_shadow`.execute(t);
    return fallback;
  }
}

/** AccessKit's result as the paths use it; anything else is an error (never an allow). */
const normalized = (v) => (v !== null && typeof v === 'object' && typeof v.outcome === 'string'
  ? { outcome: v.outcome, fields: Array.isArray(v.fields) ? v.fields.filter((f) => typeof f === 'string') : [], evidence: v.evidence, planSelects: v.planSelects === undefined ? undefined : v.planSelects === true }
  : { outcome: 'error', fields: [], planSelects: false });

/**
 * AccessKit's decision on an update covers the change only when it allows every changed field (as the
 * reference host: an allow of the action with fewer fields refuses the whole change; PR #43 review).
 */
const covering = (ak, changed) => (ak.outcome === 'allow' && !changed.every((f) => ak.fields.includes(f)) ? { ...ak, outcome: 'fields', evidence: undefined } : ak);

const hostOutcome = async (t, c) => {
  try {
    const v = await hostCheck(t, c);
    return v === 'allow' || v === 'deny' ? v : 'error';
  } catch {
    return 'error';
  }
};

/**
 * One ticket. shadow: the host's answer (its fields), AccessKit evaluated beside it. dual: both must
 * allow (their common fields); a change of the ticket (its version) or of the principal or policy (the
 * epoch) between the decision and the confirmation refuses (tried once more).
 *
 * @param {import('kysely').Kysely<any>} db the application role's connection
 * @param {{ mode: 'shadow' | 'dual', compiled: object, policyEpoch: number, tenantId: string, principalId: string, id: string,
 *   recordDifference: (entry: object) => void, accesskit?: (t: object, principal: object, row: object) => Promise<{ outcome: string, fields: string[] }> }} o
 *   `accesskit` replaces AccessKit's evaluation (the tests' way to make it fail)
 * @returns {Promise<{ status: 'ok', item: object } | { status: 'not_found' }>}
 */
export async function readTicket(db, { mode, compiled, policyEpoch, tenantId, principalId, id, recordDifference, accesskit, hostReadFields = defaultHostFields }) {
  if (!MODES.includes(mode)) throw new TypeError('mode: off, shadow or dual');
  const evaluate = accesskit ?? (async (_t, principal, row) => decideAccessKit({ compiled, policyEpoch, principal, row, action: 'read' }));
  const obs = observation('read', mode, recordDifference);
  return db.transaction().setIsolationLevel('read committed').execute((trx) => withAuthzContext(trx, { 'accesskit.tenant_id': tenantId }, async (t) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const principal = await snapshotOf(t, principalId, tenantId);
      const row = (await sql`select ${columns} from tickets where tenant_id = ${tenantId} and id = ${id}`.execute(t)).rows[0];
      const host = principal === undefined ? 'deny' : await hostOutcome(t, { principal, action: 'read', row });
      if (mode === 'off') {
        if (host !== 'allow') return { status: 'not_found' };
        return { status: 'ok', item: project(row, hostReadFields(principal, row)) };
      }
      const ak = principal === undefined || row === undefined ? { outcome: 'NOT_FOUND', fields: [] }
        : normalized(await isolated(t, () => evaluate(t, principal, row), undefined));
      if (principal !== undefined && row !== undefined) obs.evaluated(ak.outcome);
      if (mode === 'dual' && admits(mode, { accesskit: ak.outcome, host })) {
        // The confirmation (03 §4, INV-11): the row still at the version both decided on (a change of
        // the ticket moves no epoch; PR #43 review), then the principal (and the host's data, through
        // its epoch) as decided (@accesskit-js/plan-kysely/list, I3-04b).
        const changed = await rowsChanged(t, TICKET_RESOURCE, { tenantId, rows: [row] });
        const epoch = await epochConfirmed(t, TICKET_PRINCIPALS, { tenantId, principalId, accessEpoch: principal.accessEpoch });
        if (changed || epoch !== 'held') {
          if (attempt === 0) continue;
          return { status: 'not_found' };
        }
      }
      const fields = host === 'allow' ? hostReadFields(principal, row) : [];
      const diff = row === undefined ? undefined : differenceOf({ accesskit: ak.outcome, host, accesskitFields: ak.fields, hostFields: fields });
      if (diff !== undefined) obs.record({ path: 'read', mode, resourceType: 'Ticket', resourceId: id, principalId, action: 'read', ...diff });
      if (!admits(mode, { accesskit: ak.outcome, host })) return { status: 'not_found' };
      return { status: 'ok', item: project(row, mode === 'shadow' ? fields : ak.fields.filter((f) => fields.includes(f))) };
    }
    return { status: 'not_found' };
  })).then(obs.finish);
}

/**
 * One page of the principal's tickets.
 *   shadow: the host's own list (its clause, keyset on the ID after `after`, its fields). Beside it,
 *     AccessKit decides each row of the page, and the plan's clause is run on the page's IDs (one
 *     statement under the savepoint): a row the host shows and AccessKit does not allow is a
 *     difference; a row where the plan's clause and authorize disagree is recorded as
 *     `plan_mismatch` (the adapter's list and its single decision would not agree). Rows AccessKit
 *     would allow that the host does not list are not on the page: the comparison report shows them.
 *   dual: pg-list.mjs listPage with the host's clause ANDed before LIMIT (cursor, confirmation and
 *     the common fields). Rows are composed in SQL, so no row difference arises.
 *
 * @returns {Promise<{ status: 'ok', items: object[], next?: string } | object>} shadow's `next` is the
 *   host's own position; dual answers as listPage
 */
export async function listTickets(db, { mode, compiled, policyEpoch, tenantId, principalId, after, cursor, limit = 100, recordDifference, accesskit, hostReadFields = defaultHostFields }) {
  if (mode === 'dual') {
    return listPage(db, { compiled, policyEpoch, tenantId, principalId, cursor, limit, hostReadFields, host: (principal) => hostListClause({ principal, action: 'read' }) });
  }
  if (mode !== 'shadow' && mode !== 'off') throw new TypeError('mode: off, shadow or dual');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError('limit: 1-100');
  const evaluate = accesskit ?? (async (t, principal, rows) => {
    let plan;
    try {
      plan = planAccess(compiled, principal, 'Ticket', 'read', principal.accessEpoch);
    } catch {
      plan = undefined;
    }
    const where = plan === undefined || plan.status !== 'ok' ? undefined : whereOf(plan, TICKET_MAPPING);
    const ids = rows.map((r) => r.id);
    // The clause on the rows as they are now, with their versions: under READ COMMITTED a row may have
    // changed since the host's page was read (PR #43 review). A row at another version is not
    // compared (`planSelects` undefined): the clause and authorize would see different states.
    const now = where?.status === 'ok' && ids.length > 0
      ? new Map((await sql`select id, version, coalesce((${where.where}), false) as selects from tickets
          where tenant_id = ${principal.tenantId} and id = any(cast(${ids} as text[]))`.execute(t)).rows.map((r) => [r.id, r]))
      : new Map();
    return rows.map((row) => {
      const at = now.get(row.id);
      const planSelects = where?.status !== 'ok' ? false : at === undefined || at.version !== row.version ? undefined : at.selects === true;
      return { ...decideAccessKit({ compiled, policyEpoch, principal, row, action: 'read' }), planSelects };
    });
  });
  const obs = observation('list', mode, recordDifference);
  return db.transaction().setIsolationLevel('read committed').execute((trx) => withAuthzContext(trx, { 'accesskit.tenant_id': tenantId }, async (t) => {
    const principal = await snapshotOf(t, principalId, tenantId);
    if (principal === undefined) return { status: 'ok', items: [] };
    const clause = hostListClause({ principal, action: 'read' });
    // The tenant and the order under COLLATE "C", as the list index (pg-list.mjs LIST_INDEXES): under
    // the database's collation the index does not serve the page and every page reads the tenant (I3-02c).
    const rows = (await sql`select ${columns} from tickets where tenant_id collate "C" = ${tenantId} and ${clause}
      ${after === undefined ? sql`` : sql`and id collate "C" > ${after}`} order by id collate "C" limit ${limit + 1}`.execute(t)).rows;
    const page = rows.slice(0, limit);
    const next = rows.length > limit ? { next: page.at(-1).id } : {};
    if (mode === 'off') return { status: 'ok', items: page.map((row) => project(row, hostReadFields(principal, row))), ...next };
    const evaluated = await isolated(t, () => evaluate(t, principal, page), undefined);
    const decided = Array.isArray(evaluated) && evaluated.length === page.length ? evaluated.map(normalized) : page.map(() => normalized(undefined));
    for (const [i, row] of page.entries()) {
      const ak = decided[i];
      obs.evaluated(ak.outcome);
      const diff = differenceOf({ accesskit: ak.outcome, host: 'allow', accesskitFields: ak.fields, hostFields: hostReadFields(principal, row) });
      if (diff !== undefined) obs.record({ path: 'list', mode, resourceType: 'Ticket', resourceId: row.id, principalId, action: 'read', ...diff });
      if (ak.outcome !== 'error' && ak.planSelects !== undefined && ak.planSelects !== (ak.outcome === 'allow')) {
        obs.record({ path: 'list', mode, resourceType: 'Ticket', resourceId: row.id, principalId, action: 'read', plan_mismatch: true, accesskit: ak.outcome, planSelects: ak.planSelects });
      }
    }
    return { status: 'ok', items: page.map((row) => project(row, hostReadFields(principal, row))), ...next };
  })).then(obs.finish);
}

/**
 * The host's own update path (a stand-in), in shadow: its lock, its decision, its write. AccessKit's
 * decision is evaluated in the same transaction after the host's lock, under a savepoint, and only
 * recorded; it never changes what commits, and it writes nothing (no receipt, no event: the host's
 * write is not AccessKit's). `mode: 'off'` is the same path without AccessKit (the baseline).
 */
export async function shadowUpdate(db, { mode = 'shadow', compiled, policyEpoch, tenantId, principalId, id, status, recordDifference, accesskit }) {
  if (mode !== 'shadow' && mode !== 'off') throw new TypeError('mode: off or shadow');
  const evaluate = accesskit ?? (async (_t, principal, row) => decideAccessKit({ compiled, policyEpoch, principal, row, action: 'update' }));
  const obs = observation('update', mode, recordDifference);
  return db.transaction().setIsolationLevel('read committed').execute((trx) => withAuthzContext(trx, { 'accesskit.tenant_id': tenantId }, async (t) => {
    const row = (await sql`select ${columns} from tickets where tenant_id = ${tenantId} and id = ${id} for update`.execute(t)).rows[0];
    const principal = await snapshotOf(t, principalId, tenantId);
    if (row === undefined || principal === undefined) return { status: 'not_found' };
    const host = await hostOutcome(t, { principal, action: 'update', row });
    if (mode !== 'off') {
      const ak = covering(normalized(await isolated(t, () => evaluate(t, principal, row), undefined)), ['status']);
      obs.evaluated(ak.outcome);
      const diff = differenceOf({ accesskit: ak.outcome, host });
      if (diff !== undefined) obs.record({ path: 'update', mode: 'shadow', resourceType: 'Ticket', resourceId: id, principalId, action: 'update', ...diff });
    }
    if (host !== 'allow') return { status: 'denied' };
    const r = await sql`update tickets set status = ${status}, version = version + 1 where tenant_id = ${tenantId} and id = ${id} returning version`.execute(t);
    return { status: 'committed', version: Number(r.rows[0].version) };
  })).then(obs.finish);
}

/**
 * dual: AccessKit's update transaction (pg-host.mjs updateTicket: locks, receipt, event) with both
 * decisions re-checked on its snapshot and row: allowed only when both allow and AccessKit's allow
 * covers every changed field; the evidence is AccessKit's. A difference is recorded.
 */
export function dualUpdate(db, { compiled, policyEpoch, recordDifference, accesskit, ...u }) {
  return updateTicket(db, {
    ...u,
    authorize: async (principal, row) => {
      let ak;
      try {
        ak = normalized(accesskit === undefined ? decideAccessKit({ compiled, policyEpoch, principal, row, action: 'update' }) : await accesskit(principal, row));
      } catch {
        ak = { outcome: 'error', fields: [] };
      }
      ak = covering(ak, Object.keys(u.changes ?? {}));
      // The host's update rule reads nothing beyond the row and the snapshot (no statement here).
      const host = await hostOutcome(undefined, { principal, action: 'update', row });
      const diff = differenceOf({ accesskit: ak.outcome, host });
      if (diff !== undefined) recordDifference({ path: 'update', mode: 'dual', resourceType: 'Ticket', resourceId: row.id, principalId: principal.id, action: 'update', ...diff });
      return admits('dual', { accesskit: ak.outcome, host }) ? { allow: true, evidence: ak.evidence } : { allow: false };
    },
  });
}
