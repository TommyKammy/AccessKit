// I3-04b (ADR-055 P2): one list page on PostgreSQL and the confirmation after a decision (03 §4-§5,
// ADR-007, ADR-037, ADR-039, ADR-054; INV-11, INV-12, INV-14). Promoted from the test-side references
// of I3-01d (test/pg-list.mjs, the batched page) and I3-03c (test/pg-recheck.mjs) with the same
// semantics; the host's table, mapping and principal snapshot come in as a checked descriptor and two
// functions.
//
// The page: the plan's clause (pageOf) selects the rows themselves; every row is decided by authorize
// on its own snapshot, as a single read is, from that one read (a row the clause selected that
// authorize does not allow refuses the page: the plan and the single decision disagree, INV-12). Then
// the confirmation after the decision (INV-11), in this order:
//   1. rowsChanged: one statement reads the page's rows again; each must still be at the version it
//      was decided on and still match the filters (under READ COMMITTED another transaction can commit
//      a change of a page row after it was read: a ticket closed moves its version, no epoch);
//   2. epochConfirmed: one statement reads the principal's snapshot again; its access epoch must be
//      the one the page was planned on (a revocation, a change of membership or roles, an activated
//      policy).
// A change refuses the page: tried once more (the second try reads the rows and the snapshot again),
// then `unavailable` (`stale`). The policy: the caller passes the compiled policy with the tenant
// policy epoch it was loaded at; the page is decided only while the snapshot shows that epoch (when it
// is read and at the confirmation). Otherwise `unavailable` (`policy_changed`), never tried again with
// the same compiled policy: the host loads the active policy and asks again.
//
// The next page's cursor goes to the shared store (./cursor), bound to the tenant, the principal, the
// plan, the epoch and the filters (and to the existing host's condition, when there is one: ADR-054
// dual). The statements of a page do not depend on its size: 10 for a first page, 11 for a page after
// a cursor (ADR-037, I3-01d).
//
// Not here: the per_row way of the SQLite host (I3-01d's point of comparison stays on the test side,
// ADR-055 §3); the update's transaction, which locks the host's rows (ADR-055 §4).
//
// The host's snapshotOf must read the principal in one statement on the transaction it is given (the
// page's): the confirmation is only as fresh as that read (INV-11; the host checks its own).
import { authorize, planAccess } from '@accesskit/core';
import type { AuthorizationDecision, CompiledPolicy, PrincipalSnapshot, Scalar } from '@accesskit/core';
import { sql } from 'kysely';
import type { Expression, Kysely, RawBuilder, SqlBool } from 'kysely';
import { attributesOf, checkMapping, checkRls, pageOf, withAuthzContext } from './index.js';
import type { PlanMapping } from './index.js';
import { findCursor, forgetCursor, issueCursor, refusalAfterPlan, refusalBeforePlan } from './cursor.js';
import type { CursorRefusal, CursorTable, FoundCursor } from './cursor.js';
import { COLUMN, SETTING, roundTrips } from './names.js';

/** An allow-listed filter: the catalog field it is disclosed as (plan.disclosedFields) and the attribute compared. */
export interface ListFilter {
  readonly field: string;
  readonly attribute: string;
}

/** The host's table of one subject type, as a list reads it. Names are checked and quoted. */
export interface ListResource {
  readonly table: string;
  readonly subjectType: string;
  readonly mapping: PlanMapping;
  /**
   * The row's version (a change of the row moves it): an integer or text column, so two reads of the
   * same version compare equal as read (checkListResource refuses other types: a timestamp, for
   * example, is read as a new Date object each time and would never compare equal).
   */
  readonly versionColumn: string;
  /** Catalog field -> column, for the items (the fields this table has). */
  readonly fieldColumns: Readonly<Record<string, string>>;
  /** The allow-listed filters: query name -> field and attribute. */
  readonly filters?: Readonly<Record<string, ListFilter>>;
}

/** The host's principals. */
export interface PrincipalSource {
  /** The principal's snapshot in the tenant, read in one statement on `trx`; undefined if there is none. */
  readonly snapshotOf: (trx: Kysely<any>, principalId: string, tenantId: string) => Promise<PrincipalSnapshot | undefined>;
  /** Whether a snapshot was taken at the tenant policy epoch `policyEpoch`. Default: policyHolds. */
  readonly policyHolds?: (snapshot: PrincipalSnapshot, policyEpoch: number) => boolean;
}

/** A row as decided on: its ID and its version as read. */
export interface DecidedRow {
  readonly id: string;
  readonly version: unknown;
}

export type ListPage =
  | { readonly status: 'ok'; readonly items: readonly Readonly<Record<string, unknown>>[]; readonly nextCursor?: string; readonly retried: boolean }
  | { readonly status: 'invalid_cursor'; readonly reason: CursorRefusal['reason'] }
  | { readonly status: 'empty'; readonly reasonCode: string }
  | { readonly status: 'unsupported'; readonly reason: string }
  | { readonly status: 'unavailable'; readonly reason: 'policy_changed' | 'row_refused' | 'stale' };

export interface ListRequest {
  /** The tenant's active policy (compiled). */
  readonly compiled: CompiledPolicy;
  /** The tenant policy epoch `compiled` was loaded at. */
  readonly policyEpoch: number;
  readonly tenantId: string;
  readonly principalId: string;
  /** Allow-listed filters (ListResource.filters) with a string, integer or boolean value. */
  readonly filters?: readonly { readonly name: string; readonly value: Scalar }[];
  /** The handle of the previous page's cursor. */
  readonly cursor?: string;
  /** 1-100 (default 100). */
  readonly limit?: number;
  /** The cursor store's table and issueCursor's options. */
  readonly cursorOptions?: CursorTable & { readonly ttlMs?: number; readonly maxPerPrincipal?: number; readonly sweepBatch?: number };
  /** The setting the tenant's RLS policies compare with (withAuthzContext). Default `accesskit.tenant_id`. */
  readonly tenantSetting?: string;
  /**
   * The existing host's own read rule as a condition on the table, from the snapshot's principal
   * (ADR-054 dual): ANDed with the plan's clause before LIMIT. A cursor of such a list is bound to it.
   */
  readonly host?: (principal: PrincipalSnapshot) => Expression<SqlBool>;
  /** The existing host's fields for an allowed row (ADR-054 dual): an item shows only fields both allow. */
  readonly hostReadFields?: (principal: PrincipalSnapshot, row: Readonly<Record<string, unknown>>) => readonly string[];
}

export const MAX_LIST_LIMIT = 100;

/**
 * The default PrincipalSource.policyHolds: the reference host's synthetic access epoch
 * t<tenant policy epoch>.p<principal epoch> (ADR-016) starts with the whole policy epoch.
 */
export const policyHolds = (snapshot: Pick<PrincipalSnapshot, 'accessEpoch'>, policyEpoch: number): boolean => snapshot.accessEpoch.startsWith(`t${policyEpoch}.`);

const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && roundTrips(v);

/** What is wrong with a descriptor's shape, or undefined. */
function resourceProblem(resource: ListResource): string | undefined {
  if (typeof resource !== 'object' || resource === null) return 'resource';
  const { table, subjectType, mapping, versionColumn, fieldColumns, filters = {} } = resource;
  if (typeof table !== 'string' || !COLUMN.test(table)) return 'table_name';
  if (!text(subjectType)) return 'subject_type';
  if (typeof mapping !== 'object' || mapping === null || typeof mapping.attributes !== 'object' || mapping.attributes === null) return 'column_name';
  if (typeof fieldColumns !== 'object' || fieldColumns === null || typeof filters !== 'object' || filters === null) return 'column_name';
  const columns = [mapping.tenantColumn, mapping.idColumn, versionColumn, ...Object.values(mapping.attributes).map((a) => a?.column), ...Object.values(fieldColumns)];
  if (!columns.every((c) => typeof c === 'string' && COLUMN.test(c))) return 'column_name';
  for (const f of Object.values(filters)) {
    if (typeof f !== 'object' || f === null || !text(f.field) || !Object.hasOwn(mapping.attributes, f.attribute)) return 'filter';
  }
  return undefined;
}

function checkResource(resource: ListResource, where: string): void {
  const problem = resourceProblem(resource);
  if (problem !== undefined) throw new TypeError(`${where}: resource (${problem})`);
}

/** The columns a decision and its confirmation read: tenant, ID, version, the mapped attributes. */
const decidedColumns = ({ mapping, versionColumn }: ListResource): string[] =>
  [...new Set([mapping.tenantColumn, mapping.idColumn, versionColumn, ...Object.values(mapping.attributes).map((a) => a.column)])];
const refs = (columns: readonly string[]): RawBuilder<unknown> => sql.join(columns.map((c) => sql.ref(c)));

/**
 * Whether any of `rows` (as decided on) has changed since, in one statement: gone, at another
 * version, or no longer matching `filters` (the mapping's attributes compared with their values).
 * No statement for no rows. A malformed descriptor or argument is refused (TypeError) before any query.
 *
 * @param t the transaction (in the tenant's authorization context)
 */
export async function rowsChanged(
  t: Kysely<any>,
  resource: ListResource,
  { tenantId, rows, filters = [] }: { readonly tenantId: string; readonly rows: readonly DecidedRow[]; readonly filters?: readonly { readonly attribute: string; readonly value: unknown }[] },
): Promise<boolean> {
  checkResource(resource, 'rowsChanged');
  if (!text(tenantId) || !Array.isArray(rows) || !rows.every((r) => text(r?.id)) || !Array.isArray(filters)) throw new TypeError('rowsChanged: tenantId, rows ({ id, version }) and filters');
  if (rows.length === 0) return false;
  const { table, mapping, versionColumn } = resource;
  const ids = rows.map((r) => r.id);
  const read = await sql<Record<string, unknown>>`select ${refs(decidedColumns(resource))} from ${sql.table(table)}
    where ${sql.ref(mapping.tenantColumn)} = ${tenantId} and ${sql.ref(mapping.idColumn)} = any(cast(${ids} as text[]))`.execute(t);
  const now = new Map(read.rows.map((r) => [r[mapping.idColumn], r]));
  return rows.some((row) => {
    const again = now.get(row.id);
    if (again === undefined || again[versionColumn] !== row.version) return true;
    const attrs = attributesOf(again, mapping);
    return !filters.every((f) => attrs[f.attribute] === f.value);
  });
}

/**
 * The principal's snapshot read again (a statement after the rows' confirmation):
 *   `held`: its access epoch is still `accessEpoch`;
 *   `policy_changed`: `policyEpoch` is given and the snapshot no longer holds it (the policy in use is
 *     not the active one: load it again, do not try again with this one);
 *   `changed`: anything else (a revocation, a change of membership or roles, the principal gone).
 */
export async function epochConfirmed(
  t: Kysely<any>,
  principals: PrincipalSource,
  { tenantId, principalId, accessEpoch, policyEpoch }: { readonly tenantId: string; readonly principalId: string; readonly accessEpoch: string; readonly policyEpoch?: number },
): Promise<'held' | 'policy_changed' | 'changed'> {
  if (typeof principals?.snapshotOf !== 'function') throw new TypeError('epochConfirmed: principals.snapshotOf');
  const holds = principals.policyHolds ?? policyHolds;
  const latest = await principals.snapshotOf(t, principalId, tenantId);
  if (latest !== undefined && policyEpoch !== undefined && !holds(latest, policyEpoch)) return 'policy_changed';
  return latest !== undefined && latest.accessEpoch === accessEpoch ? 'held' : 'changed';
}

/**
 * One page of the principal's rows of `resource` (action `read`), in one READ COMMITTED transaction
 * in the tenant's authorization context (the table's RLS policy ANDs with the plan).
 *
 * @param db the application role's connection (not a transaction)
 * @returns `unavailable` with `policy_changed`: the tenant's policy epoch is not `policyEpoch` (load the policy again)
 */
export async function listPage<DB>(db: Kysely<DB>, resource: ListResource, principals: PrincipalSource, request: ListRequest): Promise<ListPage> {
  checkResource(resource, 'listPage');
  if (typeof principals?.snapshotOf !== 'function') throw new TypeError('listPage: principals.snapshotOf');
  const { compiled, policyEpoch, tenantId, principalId, filters = [], cursor, limit = MAX_LIST_LIMIT, cursorOptions, tenantSetting = 'accesskit.tenant_id', host, hostReadFields } = request;
  if (!Number.isSafeInteger(policyEpoch) || policyEpoch < 1) throw new TypeError('policyEpoch: the epoch the policy was loaded at');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) throw new TypeError('limit: 1-100');
  if (!text(tenantId) || !text(principalId)) throw new TypeError('listPage: tenantId and principalId');
  if (typeof tenantSetting !== 'string' || !SETTING.test(tenantSetting)) throw new TypeError('listPage: tenantSetting');
  if (host !== undefined && typeof host !== 'function') throw new TypeError('host: a function of the principal');
  if (hostReadFields !== undefined && typeof hostReadFields !== 'function') throw new TypeError('hostReadFields: a function of the principal and the row');
  const allowed = resource.filters ?? {};
  const scalar = (v: unknown): boolean => typeof v === 'string' || typeof v === 'boolean' || Number.isSafeInteger(v);
  if (!Array.isArray(filters) || filters.some((f) => !Object.hasOwn(allowed, f?.name) || !scalar(f.value))) return { status: 'unsupported', reason: 'filter' };
  const filterKey = JSON.stringify(filters.map((f) => [f.name, f.value])) + (host === undefined ? '' : '+host');
  const store = cursorOptions?.table === undefined ? {} : { table: cursorOptions.table };
  const { table, subjectType, mapping, versionColumn, fieldColumns } = resource;
  const selected = [...new Set([...decidedColumns(resource), ...Object.values(fieldColumns)])];
  const pageFilters = filters.map((f) => ({ ...allowed[f.name]!, value: f.value }));
  const holds = principals.policyHolds ?? policyHolds;

  const decide = (principal: PrincipalSnapshot, row: Readonly<Record<string, unknown>>): AuthorizationDecision => authorize(compiled, {
    principal,
    resource: {
      type: subjectType, id: row[mapping.idColumn] as string, tenantId: row[mapping.tenantColumn] as string,
      version: String(row[versionColumn]), attributes: attributesOf(row, mapping) as Record<string, Scalar>,
    },
    action: 'read',
    expectedAccessEpoch: principal.accessEpoch,
  });
  const itemOf = (row: Readonly<Record<string, unknown>>, fields: readonly string[]): Record<string, unknown> =>
    Object.fromEntries(fields.filter((f) => Object.hasOwn(fieldColumns, f)).map((f) => [f, row[fieldColumns[f]!]]));

  return (db as Kysely<any>).transaction().setIsolationLevel('read committed').execute((trx) => withAuthzContext(trx, { [tenantSetting]: tenantId }, async (t): Promise<ListPage> => {
    let bound: FoundCursor | undefined;
    if (cursor !== undefined) {
      bound = await findCursor(t, cursor, store);
      const refused = refusalBeforePlan(bound, { tenantId, principalId, filterKey });
      if (refused !== undefined) {
        if (refused.forget) await forgetCursor(t, cursor, store);
        return { status: 'invalid_cursor', reason: refused.reason };
      }
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const principal = await principals.snapshotOf(t, principalId, tenantId);
      if (principal === undefined) return { status: 'empty', reasonCode: 'NO_PRINCIPAL' };
      if (!holds(principal, policyEpoch)) return { status: 'unavailable', reason: 'policy_changed' };
      const plan = planAccess(compiled, principal, subjectType, 'read', principal.accessEpoch);
      if (bound !== undefined && cursor !== undefined) {
        const refused = refusalAfterPlan(bound, plan);
        if (refused !== undefined) {
          await forgetCursor(t, cursor, store);
          return { status: 'invalid_cursor', reason: refused.reason };
        }
      }
      if (plan.status !== 'ok') return { status: 'empty', reasonCode: plan.reasonCode };
      const page = pageOf(t.selectFrom(table).select(selected), plan, mapping, {
        filters: pageFilters, limit: limit + 1, ...(bound === undefined ? {} : { after: bound.position }), ...(host === undefined ? {} : { host: host(principal) }),
      });
      if (page.status !== 'ok') return { status: 'unsupported', reason: page.reason };
      const listed: Readonly<Record<string, unknown>>[] = await page.query.execute();
      const pageRows = listed.slice(0, limit);
      const more = listed.length > limit;
      const items: Record<string, unknown>[] = [];
      for (const row of pageRows) {
        const d = decide(principal, row);
        // A row the clause selected that authorize does not allow: the plan and the single decision
        // disagree; the page is refused, never filtered afterwards (INV-12).
        if (d.outcome !== 'allow') return { status: 'unavailable', reason: 'row_refused' };
        const shown = hostReadFields === undefined ? d.fields : d.fields.filter((f) => hostReadFields(principal, row).includes(f));
        items.push(itemOf(row, shown));
      }
      // 1. The rows in one statement: each still at the version it was decided on and still matching the filters.
      const decided = pageRows.map((row) => ({ id: row[mapping.idColumn] as string, version: row[versionColumn] }));
      const changed = await rowsChanged(t, resource, { tenantId, rows: decided, filters: pageFilters });
      // 2. Then the epoch: a revocation committed since the snapshot refuses this page.
      const epoch = await epochConfirmed(t, principals, { tenantId, principalId, accessEpoch: plan.accessEpoch, policyEpoch });
      // A policy activated during the page: refused, not tried again with this policy.
      if (epoch === 'policy_changed') return { status: 'unavailable', reason: 'policy_changed' };
      if (changed || epoch !== 'held') {
        if (attempt === 0) continue;
        return { status: 'unavailable', reason: 'stale' };
      }
      const nextCursor = more
        ? await issueCursor(t, {
            tenantId, principalId: plan.principalId, subjectType: plan.subjectType, action: plan.action,
            policyDigest: plan.policyRef.digest, policyRevision: plan.policyRef.revision, accessEpoch: plan.accessEpoch,
            filterKey, sort: 'id', position: decided.at(-1)!.id,
          }, cursorOptions)
        : undefined;
      return { status: 'ok', items, ...(nextCursor === undefined ? {} : { nextCursor }), retried: attempt > 0 };
    }
    return { status: 'unavailable', reason: 'stale' };
  }));
}

/** information_schema's data_type of the version columns compared as read: integers (a number, or a string for bigint) and text. */
const VERSION_TYPES: readonly string[] = Object.freeze(['bigint', 'integer', 'smallint', 'text', 'character varying']);

/**
 * Checks a descriptor against the live database, once at start-up and on the connection the host
 * serves the list with: the mapping (checkMapping: encoding, columns and types), the version and
 * field columns exist (the version an integer or text column), and the table's RLS cannot be bypassed by that connection (checkRls).
 * Problems are listed; the host refuses the list route on any.
 */
export async function checkListResource(
  db: Kysely<any>,
  resource: ListResource,
  { schema = 'public' }: { readonly schema?: string } = {},
): Promise<{ readonly status: 'ok' } | { readonly status: 'mismatch'; readonly problems: readonly string[] }> {
  const shape = resourceProblem(resource);
  if (shape !== undefined || typeof schema !== 'string' || !COLUMN.test(schema)) return Object.freeze({ status: 'mismatch', problems: Object.freeze([shape ?? 'table_name']) });
  const { table, mapping, versionColumn, fieldColumns } = resource;
  const mapped = await checkMapping(db, table, mapping, { schema });
  const problems: string[] = mapped.status === 'ok' ? [] : [...mapped.problems];
  const result = await sql<{ column_name: string; data_type: string }>`select column_name, data_type from information_schema.columns where table_schema = ${schema} and table_name = ${table}`.execute(db);
  const present = new Map(result.rows.map((r) => [r.column_name, r.data_type]));
  for (const c of new Set([versionColumn, ...Object.values(fieldColumns)])) {
    if (!present.has(c) && !problems.includes(`column_missing:${c}`)) problems.push(`column_missing:${c}`);
  }
  // The version is compared as read (rowsChanged): only types read as a string or a number.
  const versionType = present.get(versionColumn);
  if (versionType !== undefined && !VERSION_TYPES.includes(versionType) && !problems.includes(`column_type:${versionColumn}`)) problems.push(`column_type:${versionColumn}`);
  const rls = await checkRls(db, [table], { schema });
  if (rls.status !== 'ok') problems.push(...rls.problems);
  return problems.length === 0 ? Object.freeze({ status: 'ok' }) : Object.freeze({ status: 'mismatch', problems: Object.freeze(problems) });
}
