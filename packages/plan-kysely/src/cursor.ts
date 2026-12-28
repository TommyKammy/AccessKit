// I3-04a (ADR-055 P1): the list cursors' shared store on PostgreSQL (03 §5, ADR-039, ADR-037; INV-11,
// INV-12, INV-14). Promoted from the test-side reference of I3-01d (test/pg-cursor.mjs) with the same
// semantics; what the host chooses is passed in as checked names (the table, the tenant setting, the
// tenants table). The SQLite reference host keeps its cursor records in the process's memory
// (examples/reference-host, I1-03), so a cursor works only on the process that issued it. Here the
// records are rows of a table every process of the host reads:
//
// - The handle is 32 random bytes (base64url, 43 characters). The table keeps only its SHA-256
//   digest: a reader of the table (a backup, a replica, an operator) cannot use a cursor. Lookups are
//   by the digest (the primary key). Both come from Web Crypto (crypto.getRandomValues,
//   crypto.subtle.digest), so the package stays free of Node built-ins.
// - A record binds tenant, principal, subject type and action, policy digest and revision, access
//   epoch, filter, sort and position. Expiry is on the database clock (clock_timestamp()), so
//   processes with different clocks agree when a cursor ends.
// - RLS: the table has a tenant policy on the authorization context (withAuthzContext). A lookup runs
//   in the session's tenant, so a handle of another tenant is not found at all (the same answer as an
//   unknown handle; the record is kept). checkCursorTable checks the table and its RLS at start-up.
// - Size: each issue first deletes the tenant's expired records (a bounded batch) and the principal's
//   oldest records beyond `maxPerPrincipal`, so one principal's cursors cannot push out everyone
//   else's. Concurrent issues of one principal may exceed the bound by the number of concurrent
//   issuers (each sees only committed records); the next issue trims it. sweepExpired deletes the
//   expired records of every tenant (a maintenance job on a role the tenant policy does not limit).
//
// The refusals are those of the SQLite host: unknown, expired (the record is deleted), another tenant
// or principal (kept: another's misuse does not end the owner's cursor), another filter (kept); after
// the plan, another plan (deleted) or a changed epoch or policy (deleted). A refusal carries only its
// code (INV-14).
//
// Privileges: the serving role needs SELECT, INSERT and DELETE on the table (a record is never
// changed); the role that sweeps needs SELECT and DELETE without the tenant policy limiting it. The
// statements of cursorTableStatements run as the table's owner (the host's migration).
import type { QueryPlan } from '@accesskit-js/core';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { checkRls } from './index.js';
import { COLUMN, SETTING, roundTrips } from './names.js';

/** What the next page is bound to. */
export interface CursorRecord {
  readonly tenantId: string;
  readonly principalId: string;
  readonly subjectType: string;
  readonly action: string;
  readonly policyDigest: string;
  readonly policyRevision: number;
  readonly accessEpoch: string;
  /** The page's filters (and any host condition) as the host keys them. */
  readonly filterKey: string;
  readonly sort: string;
  /** The keyset position: the last row's ID of the page. */
  readonly position: string;
}

/** A stored record, with whether it has expired on the database clock. */
export interface FoundCursor extends CursorRecord {
  readonly expired: boolean;
}

export type CursorRefusal =
  | { readonly reason: 'unknown' | 'actor' | 'filter'; readonly forget: false }
  | { readonly reason: 'expired' | 'plan' | 'stale'; readonly forget: true };

export interface CursorTable {
  /** The table's name (default list_cursors), unqualified: resolved by the connection's search_path. */
  readonly table?: string;
}

/** The columns of the table and their PostgreSQL types (information_schema.columns.data_type). */
const COLUMNS: readonly (readonly [string, string])[] = Object.freeze([
  ['handle_digest', 'bytea'], ['tenant_id', 'text'], ['principal_id', 'text'], ['subject_type', 'text'], ['action', 'text'],
  ['policy_digest', 'text'], ['policy_revision', 'bigint'], ['access_epoch', 'text'], ['filter_key', 'text'], ['sort', 'text'],
  ['position', 'text'], ['issued_at', 'timestamp with time zone'], ['expires_at', 'timestamp with time zone'],
] as const);

const DEFAULT_TABLE = 'list_cursors';
/** The table's name leaves room for the suffixes of its index and policy names within PostgreSQL's 63 bytes. */
const MAX_TABLE = 53;
const HANDLE = /^[A-Za-z0-9_-]{43}$/;
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const MAX_INT = 2 ** 31 - 1;

function tableOf(o: CursorTable | undefined, name: string): string {
  const table = o?.table ?? DEFAULT_TABLE;
  if (typeof table !== 'string' || !COLUMN.test(table) || table.length > MAX_TABLE) throw new TypeError(`${name}: table is a plain lower-case name of at most ${MAX_TABLE} characters`);
  return table;
}

function positive(n: unknown, name: string): number {
  if (!Number.isSafeInteger(n) || (n as number) < 1 || (n as number) > MAX_INT) throw new TypeError(`${name}: a positive integer`);
  return n as number;
}

/** base64url without padding (RFC 4648 §5). */
function base64url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    const chars = Math.min(4, Math.ceil(((bytes.length - i) * 8) / 6));
    for (let k = 0; k < chars; k++) out += B64URL[(n >> (18 - 6 * k)) & 63];
  }
  return out;
}

const digestOf = async (handle: string): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(handle)));

const STRING_FIELDS = ['tenantId', 'principalId', 'subjectType', 'action', 'policyDigest', 'accessEpoch', 'filterKey', 'sort', 'position'] as const;

function checkRecord(record: CursorRecord): void {
  const r = record as unknown as Record<string, unknown>;
  if (typeof record !== 'object' || record === null) throw new TypeError('issueCursor: record');
  for (const f of STRING_FIELDS) {
    const v = r[f];
    if (typeof v !== 'string' || v.length === 0 || !roundTrips(v)) throw new TypeError(`issueCursor: record.${f} is a non-empty well-formed string without NUL`);
  }
  // RV-05 (DOC-17 R-12 item 5): a policy's revision is 1 or more (policy.schema.json).
  if (!Number.isSafeInteger(r.policyRevision) || (r.policyRevision as number) < 1) throw new TypeError('issueCursor: record.policyRevision is a positive integer');
}

/**
 * The statements that create the cursor table, its indexes and its tenant policy, in order, for the
 * table's owner to run (the host's migration). The policy compares the tenant column with
 * `current_setting(<tenantSetting>, true)`, the setting withAuthzContext sets; with `tenantsTable`,
 * the tenant column references that table's primary key. Names that are not plain lower-case
 * identifiers are refused (TypeError).
 */
export function cursorTableStatements(
  { table, tenantSetting = 'accesskit.tenant_id', tenantsTable }: CursorTable & { readonly tenantSetting?: string; readonly tenantsTable?: string } = {},
): readonly string[] {
  const t = tableOf(table === undefined ? {} : { table }, 'cursorTableStatements');
  if (typeof tenantSetting !== 'string' || !SETTING.test(tenantSetting)) throw new TypeError('cursorTableStatements: tenantSetting is <prefix>.<name>');
  if (tenantsTable !== undefined && (typeof tenantsTable !== 'string' || !COLUMN.test(tenantsTable))) throw new TypeError('cursorTableStatements: tenantsTable is a plain lower-case name');
  const tenantColumn = tenantsTable === undefined ? 'tenant_id text not null' : `tenant_id text not null references "${tenantsTable}"`;
  const setting = `current_setting('${tenantSetting}', true)`;
  return Object.freeze([
    `create table "${t}" (handle_digest bytea primary key check (octet_length(handle_digest) = 32),
     ${tenantColumn}, principal_id text not null, subject_type text not null, action text not null,
     policy_digest text not null, policy_revision bigint not null, access_epoch text not null,
     filter_key text not null, sort text not null, position text not null,
     issued_at timestamptz not null default clock_timestamp(), expires_at timestamptz not null)`,
    `create index "${t}_expiry" on "${t}" (tenant_id, expires_at)`,
    `create index "${t}_principal" on "${t}" (tenant_id, principal_id, issued_at)`,
    `alter table "${t}" enable row level security`,
    `alter table "${t}" force row level security`,
    `create policy "${t}_tenant" on "${t}" using (tenant_id = ${setting}) with check (tenant_id = ${setting})`,
  ]);
}

/**
 * Checks, once at start-up and on the connection the host serves requests with, that the cursor
 * table has the columns and types this module writes and reads, and that its RLS cannot be bypassed
 * by that connection (checkRls). Problems are listed; the host refuses the list route on any.
 */
export async function checkCursorTable(
  // Any database: only information_schema and the catalog are read.
  db: Kysely<any>,
  { table, schema = 'public' }: CursorTable & { readonly schema?: string } = {},
): Promise<{ readonly status: 'ok' } | { readonly status: 'mismatch'; readonly problems: readonly string[] }> {
  const name = table ?? DEFAULT_TABLE;
  if (typeof name !== 'string' || !COLUMN.test(name) || name.length > MAX_TABLE || typeof schema !== 'string' || !COLUMN.test(schema)) {
    return Object.freeze({ status: 'mismatch', problems: Object.freeze(['table_name']) });
  }
  const problems: string[] = [];
  const result = await sql<{ column_name: string; data_type: string }>`select column_name, data_type from information_schema.columns where table_schema = ${schema} and table_name = ${name}`.execute(db);
  const actual = new Map(result.rows.map((r) => [r.column_name, r.data_type]));
  for (const [column, type] of COLUMNS) {
    const t = actual.get(column);
    if (t === undefined) problems.push(`column_missing:${column}`);
    else if (t !== type) problems.push(`column_type:${column}`);
  }
  const rls = await checkRls(db, [name], { schema });
  if (rls.status !== 'ok') problems.push(...rls.problems);
  return problems.length === 0 ? Object.freeze({ status: 'ok' }) : Object.freeze({ status: 'mismatch', problems: Object.freeze(problems) });
}

/**
 * Stores `record` and returns its new handle. `db` is in the record's tenant (withAuthzContext),
 * preferably the transaction of the page the record continues. Defaults: 5 minutes, 100 records per
 * principal, 100 expired records deleted per issue. A malformed record or option is refused
 * (TypeError) before any query.
 */
export async function issueCursor(
  db: Kysely<any>,
  record: CursorRecord,
  o: CursorTable & { readonly ttlMs?: number; readonly maxPerPrincipal?: number; readonly sweepBatch?: number } = {},
): Promise<string> {
  const t = sql.table(tableOf(o, 'issueCursor'));
  const ttlMs = positive(o.ttlMs ?? 5 * 60 * 1000, 'issueCursor: ttlMs');
  const maxPerPrincipal = positive(o.maxPerPrincipal ?? 100, 'issueCursor: maxPerPrincipal');
  const sweepBatch = positive(o.sweepBatch ?? 100, 'issueCursor: sweepBatch');
  checkRecord(record);
  const r = record;
  // The tenant's expired records (a bounded batch), then the principal's oldest beyond the bound
  // (this record included in the count).
  await sql`delete from ${t} where handle_digest in (select handle_digest from ${t}
    where tenant_id = ${r.tenantId} and expires_at <= clock_timestamp() limit ${sweepBatch})`.execute(db);
  await sql`delete from ${t} where handle_digest in (select handle_digest from ${t}
    where tenant_id = ${r.tenantId} and principal_id = ${r.principalId}
    order by issued_at desc, handle_digest offset ${maxPerPrincipal - 1})`.execute(db);
  const handle = base64url(crypto.getRandomValues(new Uint8Array(32)));
  // Bind both timestamps to the same volatile DB clock sample, even on
  // tables whose issued_at default would otherwise read the clock again.
  await sql`insert into ${t} (handle_digest, tenant_id, principal_id, subject_type, action, policy_digest, policy_revision,
      access_epoch, filter_key, sort, position, issued_at, expires_at)
    select ${await digestOf(handle)}, ${r.tenantId}, ${r.principalId}, ${r.subjectType}, ${r.action}, ${r.policyDigest}, ${r.policyRevision},
      ${r.accessEpoch}, ${r.filterKey}, ${r.sort}, ${r.position}, stamp, stamp + cast(${ttlMs} as integer) * interval '1 millisecond'
    from (select clock_timestamp() as stamp) as issuance`.execute(db);
  return handle;
}

/** The record of `handle` in the session's tenant, with `expired` on the database clock; undefined if none (or not a handle). */
export async function findCursor(db: Kysely<any>, handle: unknown, o: CursorTable = {}): Promise<FoundCursor | undefined> {
  const t = sql.table(tableOf(o, 'findCursor'));
  if (typeof handle !== 'string' || !HANDLE.test(handle)) return undefined;
  const row = (await sql<{
    tenant_id: string; principal_id: string; subject_type: string; action: string; policy_digest: string; policy_revision: string | number;
    access_epoch: string; filter_key: string; sort: string; position: string; expired: boolean;
  }>`select tenant_id, principal_id, subject_type, action, policy_digest, policy_revision, access_epoch,
      filter_key, sort, position, expires_at <= clock_timestamp() as expired
    from ${t} where handle_digest = ${await digestOf(handle)}`.execute(db)).rows[0];
  if (row === undefined) return undefined;
  return Object.freeze({
    tenantId: row.tenant_id, principalId: row.principal_id, subjectType: row.subject_type, action: row.action,
    policyDigest: row.policy_digest, policyRevision: Number(row.policy_revision), accessEpoch: row.access_epoch,
    filterKey: row.filter_key, sort: row.sort, position: row.position, expired: row.expired === true,
  });
}

/** Deletes the record of `handle` (in the session's tenant); true if there was one. */
export async function forgetCursor(db: Kysely<any>, handle: unknown, o: CursorTable = {}): Promise<boolean> {
  const t = sql.table(tableOf(o, 'forgetCursor'));
  if (typeof handle !== 'string' || !HANDLE.test(handle)) return false;
  return Number((await sql`delete from ${t} where handle_digest = ${await digestOf(handle)}`.execute(db)).numAffectedRows ?? 0) === 1;
}

/** Deletes up to `limit` (default 1000) expired records of every tenant (a maintenance job's role); the number deleted. */
export async function sweepExpired(db: Kysely<any>, o: CursorTable & { readonly limit?: number } = {}): Promise<number> {
  const t = sql.table(tableOf(o, 'sweepExpired'));
  const limit = positive(o.limit ?? 1000, 'sweepExpired: limit');
  return Number((await sql`delete from ${t} where handle_digest in (select handle_digest from ${t}
    where expires_at <= clock_timestamp() limit ${limit})`.execute(db)).numAffectedRows ?? 0);
}

/**
 * The refusal of a found record before the page is planned (the SQLite host's order): `unknown`,
 * `expired` (forget it), `actor` (another tenant or principal; keep it) or `filter` (keep it);
 * undefined if the page may continue.
 */
export function refusalBeforePlan(
  found: FoundCursor | undefined,
  { tenantId, principalId, filterKey }: { readonly tenantId: string; readonly principalId: string; readonly filterKey: string },
): CursorRefusal | undefined {
  if (found === undefined) return Object.freeze({ reason: 'unknown', forget: false });
  if (found.expired) return Object.freeze({ reason: 'expired', forget: true });
  if (found.tenantId !== tenantId || found.principalId !== principalId) return Object.freeze({ reason: 'actor', forget: false });
  if (found.filterKey !== filterKey) return Object.freeze({ reason: 'filter', forget: false });
  return undefined;
}

/**
 * Only after refusalBeforePlan matched the caller, tenant and filters. The plan must
 * match that same record, and this continuation uses ascending id order.
 * The refusal of a record against the page's plan: `plan` or `stale` (forget it either way); undefined if it continues the plan. */
export function refusalAfterPlan(found: FoundCursor, plan: QueryPlan): CursorRefusal | undefined {
  if (plan.status !== 'ok' || found.tenantId !== plan.tenantId || found.sort !== 'id' ||
      found.principalId !== plan.principalId || found.subjectType !== plan.subjectType || found.action !== plan.action) {
    return Object.freeze({ reason: 'plan', forget: true });
  }
  if (found.accessEpoch !== plan.accessEpoch || found.policyDigest !== plan.policyRef.digest || found.policyRevision !== plan.policyRef.revision) {
    return Object.freeze({ reason: 'stale', forget: true });
  }
  return undefined;
}
