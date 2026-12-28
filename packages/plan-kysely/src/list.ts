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
// The items (I3-04d, DOC-11 (a)): each allowed row goes to the host's presenter right after its
// decision and before the confirmation, so the order is a single read's (decide, protect, output DLP,
// then the confirmation: enforceRead's final check). The page's items are what the presenter returned,
// nothing else: no column value leaves the page on its own. The presenter gets the decision and the
// row as a FieldSource whose values hold only the fields the decision allows (and, in dual, the
// existing host's fields too); the projection never shows a field the source does not have. A row
// the presenter refuses refuses the page (`item_refused`, with the row's position and a code only:
// INV-14). @accesskit-js/enforcement's listPresenterOf is the presenter of a read profile and output DLP.
//
// The filters: only allow-listed names, each at most once (DOC-11 (e)); a filter on a field the
// presenter does not show (shownFields: the read profile's protected output schema, without a fixed
// value) is `filter_not_shown` (DOC-11 (c), ADR-039). The cursor is bound to the filters sorted by
// name, so their order in a request does not matter.
//
// The next page's cursor goes to the shared store (./cursor), bound to the tenant, the principal, the
// plan, the epoch and the filters (and to the existing host's condition, when there is one: ADR-054
// dual). The statements of a page do not depend on its size: 10 for a first page, 11 for a page after
// a cursor (ADR-037, I3-01d); the presenter runs no statement. The page's transaction stays open while
// the presenter scans (output DLP), bounded by the request's signal: once it aborts, the page is
// refused (`aborted`) and no cursor is handed out (one made just before is rolled back; the signal is
// read once more after the commit).
//
// Not here: the per_row way of the SQLite host (I3-01d's point of comparison stays on the test side,
// ADR-055 §3); the update's transaction, which locks the host's rows (ADR-055 §4).
//
// The host's snapshotOf must read the principal in one statement on the transaction it is given (the
// page's): the confirmation is only as fresh as that read (INV-11; the host checks its own).
import { authorize, planAccess } from '@accesskit-js/core';
import type { AuthorizationDecision, CompiledPolicy, PrincipalSnapshot, Scalar } from '@accesskit-js/core';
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

/** An allowed row as the presenter gets it: the resource the decision was made for and the values of the fields it allows. */
export interface ListRowSource {
  readonly type: string;
  readonly id: string;
  readonly tenantId: string;
  /** The row's version as the decision has it (the version column as a string). */
  readonly version: string;
  /** Catalog field -> value as read, for the fields the decision allows (in dual, the existing host's too). */
  readonly values: Readonly<Record<string, unknown>>;
}

/** One allowed row for the presenter: its decision, its source and its position in the page. */
export interface ListPresentInput {
  readonly decision: AuthorizationDecision;
  readonly source: ListRowSource;
  readonly row: number;
}

/** The presenter's answer for one row: the item, or a refusal of the page with a code (A-Z, 0-9, _). */
export type ListPresented<Item> =
  | { readonly status: 'deliver'; readonly item: Item }
  | { readonly status: 'refuse'; readonly reasonCode: string };

/**
 * The host's presenter of the list's rows (DOC-11 (a)): makes each allowed row an item. For a read
 * profile and output DLP, @accesskit-js/enforcement's listPresenterOf (one per request).
 */
export interface ListPresenter<Item> {
  /** The fields a filter may compare: what the items show as stored (the protected output schema, without a fixed value). */
  readonly shownFields: readonly string[];
  /** Called once per allowed row, after its decision and before the page's confirmation. */
  readonly present: (input: ListPresentInput) => ListPresented<Item> | PromiseLike<ListPresented<Item>>;
  /** The request's signal: once aborted, the page is refused (`aborted`). */
  readonly signal?: { readonly aborted: boolean } | undefined;
}

export type ListPage<Item = unknown> =
  | { readonly status: 'ok'; readonly items: readonly Item[]; readonly nextCursor?: string; readonly retried: boolean }
  | { readonly status: 'invalid_cursor'; readonly reason: CursorRefusal['reason'] }
  | { readonly status: 'empty'; readonly reasonCode: string }
  | { readonly status: 'unsupported'; readonly reason: string }
  | { readonly status: 'unavailable'; readonly reason: 'policy_changed' | 'row_refused' | 'stale' | 'aborted' }
  | { readonly status: 'unavailable'; readonly reason: 'item_refused'; readonly row: number; readonly reasonCode: string };

export interface ListRequest<Item = unknown> {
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
  /** Makes each allowed row an item (required: DOC-11 (a)). */
  readonly presenter: ListPresenter<Item>;
}

export const MAX_LIST_LIMIT = 100;

/**
 * The default PrincipalSource.policyHolds: the reference host's synthetic access epoch
 * t<tenant policy epoch>.p<principal epoch> (ADR-016) starts with the whole policy epoch.
 */
export const policyHolds = (snapshot: Pick<PrincipalSnapshot, 'accessEpoch'>, policyEpoch: number): boolean => snapshot.accessEpoch.startsWith(`t${policyEpoch}.`);

const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && roundTrips(v);
/** Thrown inside a page's transaction to roll it back when the signal aborts after the cursor was made; never leaves listPage. */
const ABORTED_PAGE: unique symbol = Symbol('aborted page');
/** A presenter's refusal code: an upper-case code, never a value (INV-14). */
const REASON_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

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
/**
 * The row's version as authorize gets it: a number (an integer column) as its decimal string, any
 * other value as read. RV-05 (DOC-17 R-07): `String(v)` made a NULL version the string "null", which
 * authorize took as a version; now a NULL (or any value not an opaque token) reaches authorize as it
 * is and is refused there (INVALID_INPUT: the page is row_refused). checkListResource also requires
 * the column to be NOT NULL.
 */
const versionOf = (v: unknown): unknown => (typeof v === 'number' ? String(v) : v);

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
export async function listPage<DB, Item>(db: Kysely<DB>, resource: ListResource, principals: PrincipalSource, request: ListRequest<Item>): Promise<ListPage<Item>> {
  checkResource(resource, 'listPage');
  if (typeof principals?.snapshotOf !== 'function') throw new TypeError('listPage: principals.snapshotOf');
  const { compiled, policyEpoch, tenantId, principalId, filters = [], cursor, limit = MAX_LIST_LIMIT, cursorOptions, tenantSetting = 'accesskit.tenant_id', host, hostReadFields, presenter } = request;
  if (typeof presenter !== 'object' || presenter === null) throw new TypeError('presenter: { shownFields, present }');
  const { shownFields, present, signal } = presenter;
  if (typeof present !== 'function' || !Array.isArray(shownFields) || !shownFields.every(text)) throw new TypeError('presenter: { shownFields, present }');
  if (signal !== undefined && (typeof signal !== 'object' || signal === null)) throw new TypeError('presenter.signal');
  const shown: ReadonlySet<string> = new Set(shownFields);
  const aborted = (): boolean => signal?.aborted === true;
  if (!Number.isSafeInteger(policyEpoch) || policyEpoch < 1) throw new TypeError('policyEpoch: the epoch the policy was loaded at');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) throw new TypeError('limit: 1-100');
  if (!text(tenantId) || !text(principalId)) throw new TypeError('listPage: tenantId and principalId');
  if (typeof tenantSetting !== 'string' || !SETTING.test(tenantSetting)) throw new TypeError('listPage: tenantSetting');
  if (host !== undefined && typeof host !== 'function') throw new TypeError('host: a function of the principal');
  if (hostReadFields !== undefined && typeof hostReadFields !== 'function') throw new TypeError('hostReadFields: a function of the principal and the row');
  const allowed = resource.filters ?? {};
  const scalar = (v: unknown): boolean => typeof v === 'string' || typeof v === 'boolean' || Number.isSafeInteger(v);
  if (!Array.isArray(filters) || filters.some((f) => !Object.hasOwn(allowed, f?.name) || !scalar(f.value))) return { status: 'unsupported', reason: 'filter' };
  // Each name at most once; the cursor is bound to them sorted by name (their order does not matter).
  const given = filters.map((f) => ({ name: f.name, value: f.value }));
  if (new Set(given.map((f) => f.name)).size !== given.length) return { status: 'unsupported', reason: 'filter' };
  // Only on a field the items show as stored: else the rows returned would tell a value they hide.
  if (given.some((f) => !shown.has(allowed[f.name]!.field))) return { status: 'unsupported', reason: 'filter_not_shown' };
  given.sort((a, b) => (a.name < b.name ? -1 : 1));
  const filterKey = JSON.stringify(given.map((f) => [f.name, f.value])) + (host === undefined ? '' : '+host');
  const store = cursorOptions?.table === undefined ? {} : { table: cursorOptions.table };
  const { table, subjectType, mapping, versionColumn, fieldColumns } = resource;
  const selected = [...new Set([...decidedColumns(resource), ...Object.values(fieldColumns)])];
  const pageFilters = given.map((f) => ({ ...allowed[f.name]!, value: f.value }));
  const holds = principals.policyHolds ?? policyHolds;

  const decide = (principal: PrincipalSnapshot, row: Readonly<Record<string, unknown>>): AuthorizationDecision => authorize(compiled, {
    principal,
    resource: {
      type: subjectType, id: row[mapping.idColumn] as string, tenantId: row[mapping.tenantColumn] as string,
      version: versionOf(row[versionColumn]) as string, attributes: attributesOf(row, mapping) as Record<string, Scalar>,
    },
    action: 'read',
    expectedAccessEpoch: principal.accessEpoch,
  });
  // The row as the decision saw it, with the values of the fields it allows (and, in dual, the host's).
  const sourceOf = (row: Readonly<Record<string, unknown>>, fields: readonly string[]): ListRowSource => Object.freeze({
    type: subjectType, id: row[mapping.idColumn] as string, tenantId: row[mapping.tenantColumn] as string, version: versionOf(row[versionColumn]) as string,
    values: Object.freeze(Object.fromEntries(fields.filter((f) => Object.hasOwn(fieldColumns, f)).map((f) => [f, row[fieldColumns[f]!]]))),
  });
  type Presentation = { readonly item: Item } | { readonly refused: string };
  const presentRow = async (input: ListPresentInput): Promise<Presentation> => {
    const r: unknown = await present.call(presenter, input);
    if (typeof r !== 'object' || r === null) return { refused: 'INVALID_PRESENTATION' };
    const { status } = r as { status?: unknown };
    if (status === 'deliver' && Object.hasOwn(r, 'item')) return { item: (r as { item: Item }).item };
    if (status !== 'refuse') return { refused: 'INVALID_PRESENTATION' };
    const code = (r as { reasonCode?: unknown }).reasonCode;
    return { refused: typeof code === 'string' && REASON_CODE.test(code) ? code : 'INVALID_PRESENTATION' };
  };

  const page = (db as Kysely<any>).transaction().setIsolationLevel('read committed').execute((trx) => withAuthzContext(trx, { [tenantSetting]: tenantId }, async (t): Promise<ListPage<Item>> => {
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
      if (aborted()) return { status: 'unavailable', reason: 'aborted' };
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
      const more = listed.length > limit;
      const items: Item[] = [];
      for (const [index, row] of listed.entries()) {
        const d = decide(principal, row);
        // A row the clause selected that authorize does not allow: the plan and the single decision
        // disagree; the page is refused, never filtered afterwards (INV-12).
        if (d.outcome !== 'allow') return { status: 'unavailable', reason: 'row_refused' };
        // The lookahead determines whether to issue a cursor. Confirm it with the
        // returned rows, but never give it to the presenter or spend its DLP budget.
        if (index >= limit) continue;
        const fields = hostReadFields === undefined ? d.fields : d.fields.filter((f) => hostReadFields(principal, row).includes(f));
        // The item: the presenter's, right after the decision and before the confirmation.
        const presented = await presentRow({ decision: d, source: sourceOf(row, fields), row: index });
        if (aborted()) return { status: 'unavailable', reason: 'aborted' };
        if ('refused' in presented) return { status: 'unavailable', reason: 'item_refused', row: index, reasonCode: presented.refused };
        items.push(presented.item);
      }
      // 1. The rows in one statement: each still at the version it was decided on and still matching the filters.
      const decided = listed.map((row) => ({ id: row[mapping.idColumn] as string, version: row[versionColumn] }));
      const changed = await rowsChanged(t, resource, { tenantId, rows: decided, filters: pageFilters });
      // 2. Then the epoch: a revocation committed since the snapshot refuses this page.
      const epoch = await epochConfirmed(t, principals, { tenantId, principalId, accessEpoch: plan.accessEpoch, policyEpoch });
      // A policy activated during the page: refused, not tried again with this policy.
      if (epoch === 'policy_changed') return { status: 'unavailable', reason: 'policy_changed' };
      if (changed || epoch !== 'held') {
        if (attempt === 0) continue;
        return { status: 'unavailable', reason: 'stale' };
      }
      if (aborted()) return { status: 'unavailable', reason: 'aborted' };
      const nextCursor = more
        ? await issueCursor(t, {
            tenantId, principalId: plan.principalId, subjectType: plan.subjectType, action: plan.action,
            policyDigest: plan.policyRef.digest, policyRevision: plan.policyRef.revision, accessEpoch: plan.accessEpoch,
            filterKey, sort: 'id', position: decided[limit - 1]!.id,
          }, cursorOptions)
        : undefined;
      // Aborted while the cursor was made: rolled back (the record is not kept).
      if (aborted()) throw ABORTED_PAGE;
      return { status: 'ok', items, ...(nextCursor === undefined ? {} : { nextCursor }), retried: attempt > 0 };
    }
    return { status: 'unavailable', reason: 'stale' };
  }));
  try {
    const result = await page;
    // Aborted while the transaction committed: the page is not handed out (its cursor, if any, is
    // never told to anyone and expires).
    return result.status === 'ok' && aborted() ? { status: 'unavailable', reason: 'aborted' } : result;
  } catch (e) {
    if (e === ABORTED_PAGE) return { status: 'unavailable', reason: 'aborted' };
    throw e;
  }
}

/** information_schema's data_type of the version columns compared as read: integers (a number, or a string for bigint) and text. */
const VERSION_TYPES: readonly string[] = Object.freeze(['bigint', 'integer', 'smallint', 'text', 'character varying']);

/**
 * Checks a descriptor against the live database, once at start-up and on the connection the host
 * serves the list with: the mapping (checkMapping: encoding, columns and types), the version and
 * field columns exist (the version an integer or text column, NOT NULL: RV-05), and the table's RLS cannot be bypassed by that connection (checkRls).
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
  const result = await sql<{ column_name: string; data_type: string; is_nullable: string }>`select column_name, data_type, is_nullable from information_schema.columns where table_schema = ${schema} and table_name = ${table}`.execute(db);
  const present = new Map(result.rows.map((r) => [r.column_name, r.data_type]));
  const nullable = new Set(result.rows.filter((r) => r.is_nullable !== 'NO').map((r) => r.column_name));
  for (const c of new Set([versionColumn, ...Object.values(fieldColumns)])) {
    if (!present.has(c) && !problems.includes(`column_missing:${c}`)) problems.push(`column_missing:${c}`);
  }
  // The version is compared as read (rowsChanged): only types read as a string or a number.
  const versionType = present.get(versionColumn);
  if (versionType !== undefined && !VERSION_TYPES.includes(versionType) && !problems.includes(`column_type:${versionColumn}`)) problems.push(`column_type:${versionColumn}`);
  // RV-05 (DOC-17 R-07): a row without a version could not be compared at the confirmation; the column must be NOT NULL.
  if (versionType !== undefined && nullable.has(versionColumn)) problems.push(`column_nullable:${versionColumn}`);
  const rls = await checkRls(db, [table], { schema });
  if (rls.status !== 'ok') problems.push(...rls.problems);
  return problems.length === 0 ? Object.freeze({ status: 'ok' }) : Object.freeze({ status: 'mismatch', problems: Object.freeze(problems) });
}
