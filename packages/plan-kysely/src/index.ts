// I3-01a: the PostgreSQL adapter of the list plan, through Kysely (ADR-037, ADR-038, ADR-039; 03 §5;
// INV-12). It turns a QueryPlan of @accesskit/core's planAccess into one Kysely expression whose rows
// are exactly those that the per-row path (attributesOf -> authorize) would allow, and pages that set
// by keyset. The SQLite adapter of the reference host (examples/reference-host/src/plan-sql.mjs) is
// the same clause for a store without column types.
//
// Identifiers come only from the host's mapping (plain lower-case names, quoted by Kysely); every
// value of a plan, a filter or a position is a bound parameter; constants of the clause are fixed
// text of this module. A plan or mapping the adapter cannot express is `unsupported`, never a
// broader query.
//
// The clause is the AND of:
//   tenant     tenant column = plan.tenantId
//   resource   the ID is what authorize accepts at rank 1: visible ASCII, 1-256 characters
//   validity   every mapped attribute is NULL (missing in the snapshot) or a value of its catalog
//              type as attributesOf converts it: a bigint column within the safe integer range, a
//              text column of at most 2,048 UTF-8 bytes (rank 1 and rank 3 of authorize; such a row
//              is an error, not a list row). PostgreSQL text holds no NUL byte, and integer,
//              smallint and boolean columns hold only valid values.
//   required   every attribute the candidate rules refer to IS NOT NULL (rank 7)
//   grants     (group) OR (group) ...  each group is the AND of its conditions; an empty group is true
//   denies     NOT ((group) OR ...)    after `required` these columns are not NULL, so NOT never
//              meets SQL's unknown (03 §5: no NOT over a NULL)
// Strings compare and sort under COLLATE "C" (byte order of UTF-8; equality is byte equality even on
// a column with a non-deterministic collation), the same as === and the binary order of the SQLite
// adapter.
//
// Preconditions the clause relies on, checked by checkMapping against the live database: the
// server encoding is UTF8 (so a stored string is the string the driver returns), and each mapped
// column has the PostgreSQL type the mapping declares (a bigint column, not numeric; text, not
// json). A required attribute the mapping does not have is missing from every snapshot, so no row is
// in the set (the clause is false). The adapter itself refuses (`unsupported`) a mapped attribute
// outside the plan's catalog (authorize would answer INVALID_INPUT for it, rank 3) and any string of
// the plan, a filter or a position that PostgreSQL would not receive unchanged: one that is not
// well-formed Unicode (the driver's UTF-8 encoding would replace a lone surrogate with U+FFFD, so the
// database would compare another string) or that has a NUL character (a text parameter cannot hold
// it, so the query would fail).
//
// I3-01b adds the RLS side (ADR-037): checkRls (start-up: the serving connection cannot skip the
// policies) and withAuthzContext (the policies' context, transaction-local). The update transaction
// against revocation depends on the host's schema; its reference is test/pg-host.mjs (row locks).
import type { AttributeType, PlanCondition, QueryPlan, Scalar } from '@accesskit/core';
import { sql } from 'kysely';
import type { Expression, Kysely, RawBuilder, SelectQueryBuilder, SqlBool } from 'kysely';

/** PostgreSQL column types the adapter supports, per catalog type. */
export type ColumnType = 'text' | 'varchar' | 'bigint' | 'integer' | 'smallint' | 'boolean';

/** One catalog attribute of the host's table: its column, catalog type and declared column type. */
export interface MappedAttribute {
  readonly column: string;
  readonly type: AttributeType;
  readonly columnType: ColumnType;
}

/** The host's fixed mapping of a resource type to its table. Tenant and ID columns are text. */
export interface PlanMapping {
  readonly tenantColumn: string;
  readonly idColumn: string;
  readonly attributes: Readonly<Record<string, MappedAttribute>>;
}

export type Unsupported = { readonly status: 'unsupported'; readonly reason: string };

/** A filter on a field every row of the plan's set discloses (ADR-039), compared with one value. */
export interface PageFilter {
  readonly field: string;
  readonly attribute: string;
  readonly value: unknown;
}

export interface PageSpec {
  readonly filters?: readonly PageFilter[];
  /** The last ID of the previous page (keyset position, ADR-039). */
  readonly after?: string;
  /** Rows to fetch, 1-101: a page of at most 100 and one more to know whether a next page exists. */
  readonly limit: number;
  /** The host's own authorization as a condition on the same rows (written by the host), ANDed before ORDER BY and LIMIT. */
  readonly host?: Expression<SqlBool>;
}

const COLUMN = /^[a-z_][a-z0-9_]{0,62}$/;
const MAX_PAGE_ROWS = 101;
/** contracts/11 §1, 04 §5 (MAX_SCALAR_BYTES in @accesskit/core). */
const MAX_SCALAR_BYTES = 2048;
const COLUMN_TYPES: Readonly<Record<AttributeType, readonly ColumnType[]>> = Object.freeze({
  string: Object.freeze(['text', 'varchar'] as const),
  integer: Object.freeze(['bigint', 'integer', 'smallint'] as const),
  boolean: Object.freeze(['boolean'] as const),
});

const unsupported = (reason: string): Unsupported => Object.freeze({ status: 'unsupported', reason });
const ref = (column: string): RawBuilder<unknown> => sql.ref(column);
/** A column as compared and sorted: strings under COLLATE "C". */
const operand = (m: MappedAttribute): RawBuilder<unknown> => (m.type === 'string' ? sql`${ref(m.column)} collate "C"` : ref(m.column));
/**
 * A bound value with its SQL type spelled out: an integer is a bigint parameter, so a safe integer
 * beyond the range of an integer or smallint column compares as unequal instead of failing the query.
 */
const SQL_TYPE: Readonly<Record<AttributeType, RawBuilder<unknown>>> = Object.freeze({ string: sql.raw('text'), integer: sql.raw('bigint'), boolean: sql.raw('boolean') });
const param = (v: Scalar, type: AttributeType): RawBuilder<unknown> => sql`cast(${v} as ${SQL_TYPE[type]})`;

function mappingProblem(mapping: PlanMapping): string | undefined {
  const { tenantColumn, idColumn, attributes } = mapping;
  if (typeof attributes !== 'object' || attributes === null) return 'column_name';
  const columns = [tenantColumn, idColumn, ...Object.values(attributes).map((a) => a?.column)];
  if (!columns.every((c) => typeof c === 'string' && COLUMN.test(c))) return 'column_name';
  for (const a of Object.values(attributes)) {
    if (!Object.hasOwn(COLUMN_TYPES, a.type) || !COLUMN_TYPES[a.type].includes(a.columnType)) return 'attribute_type';
  }
  return undefined;
}

/** The validity of a mapped attribute: NULL, or a value attributesOf turns into a valid one. */
function validity(m: MappedAttribute): RawBuilder<SqlBool> | undefined {
  const c = ref(m.column);
  if (m.columnType === 'bigint') return sql<SqlBool>`(${c} is null or ${c} between -9007199254740991 and 9007199254740991)`;
  if (m.type === 'string') return sql<SqlBool>`(${c} is null or octet_length(${c}) <= ${sql.lit(MAX_SCALAR_BYTES)})`;
  return undefined; // integer, smallint, boolean: every stored value is valid
}

/**
 * A string PostgreSQL receives unchanged as a text parameter: well-formed Unicode without NUL.
 * node-postgres encodes a parameter as UTF-8, which replaces a lone surrogate with U+FFFD, so the
 * database would compare a different string from the one authorize compares with ===. (A paired
 * surrogate is one code point under the u flag and does not match.) PostgreSQL rejects NUL in text,
 * so the query would fail instead of answering.
 */
const roundTrips = (s: string): boolean => !/[\p{Cs}\u0000]/u.test(s);

/** A plan value as the parameter compared with the stored value, or undefined if the types differ or it would not reach the database unchanged. */
function bind(v: unknown, type: AttributeType): Scalar | undefined {
  if (type === 'string') return typeof v === 'string' && roundTrips(v) ? v : undefined;
  if (type === 'boolean') return typeof v === 'boolean' ? v : undefined;
  if (type === 'integer') return Number.isSafeInteger(v) ? (v as number) : undefined;
  return undefined;
}

const and = (parts: readonly RawBuilder<SqlBool>[]): RawBuilder<SqlBool> => sql<SqlBool>`(${sql.join(parts, sql` and `)})`;
const or = (parts: readonly RawBuilder<SqlBool>[]): RawBuilder<SqlBool> => sql<SqlBool>`(${sql.join(parts, sql` or `)})`;

/**
 * The plan's set as one boolean expression over the host's table (unqualified column names).
 *
 * @param plan an ok plan of planAccess
 * @param mapping the host's fixed mapping of the plan's type
 */
export function whereOf(plan: QueryPlan, mapping: PlanMapping): { readonly status: 'ok'; readonly where: RawBuilder<SqlBool> } | Unsupported {
  if (plan?.status !== 'ok') return unsupported('plan_not_ok');
  const problem = mappingProblem(mapping);
  if (problem !== undefined) return unsupported(problem);
  if (typeof plan.tenantId !== 'string' || !roundTrips(plan.tenantId)) return unsupported('tenant');
  // plan.attributes is the type's whole catalog. A mapped attribute outside it would still be copied
  // into the snapshot by attributesOf, and authorize answers INVALID_INPUT for an unregistered
  // attribute (rank 3), so such a mapping cannot express the set: it is drift, not a list permit.
  const catalog = new Set(plan.attributes.map((a) => a.name));
  if (!Object.keys(mapping.attributes).every((name) => catalog.has(name))) return unsupported('attribute_not_in_catalog');

  const parts: RawBuilder<SqlBool>[] = [];
  parts.push(sql<SqlBool>`${ref(mapping.tenantColumn)} collate "C" = ${param(plan.tenantId, 'string')}`);
  const id = ref(mapping.idColumn);
  parts.push(sql<SqlBool>`(octet_length(${id}) between 1 and 256 and ${id} collate "C" ~ '^[!-~]+$')`);

  const columns = new Map<string, MappedAttribute>();
  for (const { name, type } of plan.attributes) {
    const m = Object.hasOwn(mapping.attributes, name) ? mapping.attributes[name] : undefined;
    if (m === undefined) continue;
    if (m.type !== type) return unsupported('attribute_type');
    columns.set(name, m);
    const v = validity(m);
    if (v !== undefined) parts.push(v);
  }

  for (const name of plan.requiredAttributes) {
    const m = columns.get(name);
    if (m === undefined) return Object.freeze({ status: 'ok', where: sql<SqlBool>`false` });
    parts.push(sql<SqlBool>`${ref(m.column)} is not null`);
  }

  const groups = (gs: readonly (readonly PlanCondition[])[]): RawBuilder<SqlBool>[] | undefined => {
    const out: RawBuilder<SqlBool>[] = [];
    for (const g of gs) {
      const conds: RawBuilder<SqlBool>[] = [];
      for (const cond of g) {
        const m = columns.get(cond.field);
        if (m === undefined) return undefined;
        const values = cond.op === 'eq' ? [cond.value] : cond.op === 'in' ? cond.values : undefined;
        if (values === undefined || values.length === 0) return undefined;
        const bound: RawBuilder<unknown>[] = [];
        for (const v of values) {
          const b = bind(v, m.type);
          if (b === undefined) return undefined;
          bound.push(param(b, m.type));
        }
        conds.push(bound.length === 1 && cond.op === 'eq'
          ? sql<SqlBool>`${operand(m)} = ${bound[0]}`
          : sql<SqlBool>`${operand(m)} in (${sql.join(bound)})`);
      }
      out.push(conds.length === 0 ? sql<SqlBool>`true` : and(conds));
    }
    return out;
  };
  const grants = groups(plan.anyGrant);
  if (grants === undefined || grants.length === 0) return unsupported('grant_condition');
  parts.push(or(grants));
  const denies = groups(plan.noDeny);
  if (denies === undefined) return unsupported('deny_condition');
  if (denies.length > 0) parts.push(sql<SqlBool>`not ${or(denies)}`);

  return Object.freeze({ status: 'ok', where: and(parts) });
}

/**
 * One page of the plan's set in ID order (keyset paging, ADR-039): the plan's clause, the host's own
 * condition, the allow-listed filters, then `id > after`, ORDER BY id, LIMIT. A filter is applied
 * only on a field every row of the set discloses (plan.disclosedFields), so the rows that come back
 * reveal no value of a field a row would not show.
 *
 * @param query the host's select from the mapped table (its own columns; no where, order or limit yet)
 */
export function pageOf<DB, TB extends keyof DB, O>(
  query: SelectQueryBuilder<DB, TB, O>,
  plan: QueryPlan,
  mapping: PlanMapping,
  page: PageSpec,
): { readonly status: 'ok'; readonly query: SelectQueryBuilder<DB, TB, O> } | Unsupported {
  const where = whereOf(plan, mapping);
  if (where.status !== 'ok') return where;
  if (plan.status !== 'ok') return unsupported('plan_not_ok');
  const { filters = [], after, limit, host } = page;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_ROWS) return unsupported('limit');
  const parts: Expression<SqlBool>[] = [where.where];
  if (host !== undefined) {
    if (typeof host?.toOperationNode !== 'function') return unsupported('host_condition');
    // Parenthesized: a host condition `a or b` must not bind to the clauses around it.
    parts.push(sql<SqlBool>`(${host})`);
  }
  for (const f of filters) {
    if (!plan.disclosedFields.includes(f.field)) return unsupported('filter_not_disclosed');
    const m = Object.hasOwn(mapping.attributes, f.attribute) ? mapping.attributes[f.attribute] : undefined;
    const declared = plan.attributes.find((a) => a.name === f.attribute);
    if (m === undefined || declared === undefined || declared.type !== m.type) return unsupported('filter_attribute');
    const bound = bind(f.value, m.type);
    if (bound === undefined) return unsupported('filter_value');
    parts.push(sql<SqlBool>`${operand(m)} = ${param(bound, m.type)}`);
  }
  const id = sql`${ref(mapping.idColumn)} collate "C"`;
  if (after !== undefined) {
    if (typeof after !== 'string' || !roundTrips(after)) return unsupported('position');
    parts.push(sql<SqlBool>`${id} > ${param(after, 'string')}`);
  }
  const clause = sql<SqlBool>`(${sql.join(parts, sql` and `)})`;
  return Object.freeze({ status: 'ok', query: query.where(clause).orderBy(id).limit(limit) });
}

/**
 * The snapshot attributes of a row read through node-postgres (or any driver): catalog attribute ->
 * value, NULL left out (missing), the same conversion the clause assumes. An integer column read as
 * a decimal string (int8) or a BigInt becomes a number in the safe range; outside it, it stays a
 * BigInt, which authorize rejects (INVALID_INPUT), as the clause excludes the row. Other values pass
 * as read (a wrong type is authorize's to reject).
 */
export function attributesOf(row: Readonly<Record<string, unknown>>, mapping: PlanMapping): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, m] of Object.entries(mapping.attributes)) {
    const v = row[m.column];
    if (v === null || v === undefined) continue;
    out[name] = m.type === 'integer' ? integerOf(v) : v;
  }
  return out;
}

function integerOf(v: unknown): unknown {
  const big = typeof v === 'bigint' ? v : typeof v === 'string' && /^-?[0-9]{1,20}$/.test(v) ? BigInt(v) : undefined;
  if (big === undefined) return v;
  return big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
}

/** information_schema's data_type of each supported column type. */
const DATA_TYPE: Readonly<Record<ColumnType, string>> = Object.freeze({
  text: 'text', varchar: 'character varying', bigint: 'bigint', integer: 'integer', smallint: 'smallint', boolean: 'boolean',
});

/**
 * Checks the clause's preconditions against the live database, once at start-up: the server
 * encoding is UTF8, and each column of the mapping exists in `table` with the declared type (tenant
 * and ID columns text or varchar). Problems are listed; the host refuses the list route on any.
 */
export async function checkMapping(
  // Any database: only the server encoding and information_schema are read.
  db: Kysely<any>,
  table: string,
  mapping: PlanMapping,
  { schema = 'public' }: { readonly schema?: string } = {},
): Promise<{ readonly status: 'ok' } | { readonly status: 'mismatch'; readonly problems: readonly string[] }> {
  const problems: string[] = [];
  const shape = mappingProblem(mapping);
  if (shape !== undefined || !COLUMN.test(table) || !COLUMN.test(schema)) return Object.freeze({ status: 'mismatch', problems: Object.freeze([shape ?? 'table_name']) });
  const encoding = await sql<{ e: string }>`select current_setting('server_encoding') as e`.execute(db);
  if (encoding.rows[0]?.e !== 'UTF8') problems.push('server_encoding');
  const result = await sql<{ column_name: string; data_type: string }>`select column_name, data_type from information_schema.columns where table_schema = ${schema} and table_name = ${table}`.execute(db);
  const actual = new Map(result.rows.map((r) => [r.column_name, r.data_type]));
  const want: [string, readonly string[]][] = [
    [mapping.tenantColumn, [DATA_TYPE.text, DATA_TYPE.varchar]],
    [mapping.idColumn, [DATA_TYPE.text, DATA_TYPE.varchar]],
    ...Object.values(mapping.attributes).map((a): [string, readonly string[]] => [a.column, [DATA_TYPE[a.columnType]]]),
  ];
  for (const [column, types] of want) {
    const t = actual.get(column);
    if (t === undefined) problems.push(`column_missing:${column}`);
    else if (!types.includes(t)) problems.push(`column_type:${column}`);
  }
  return problems.length === 0 ? Object.freeze({ status: 'ok' }) : Object.freeze({ status: 'mismatch', problems: Object.freeze(problems) });
}

// I3-01b: RLS alongside the plan (ADR-037: RLS never replaces authorize and the plan; it is a second
// fence whose own failure modes are checked here). A table's policy compares its tenant column with a
// setting of the authorization context (for example `current_setting('accesskit.tenant_id', true)`),
// which withAuthzContext sets for one transaction only.

/** A custom setting name: `<prefix>.<name>`, plain lower-case parts (PostgreSQL custom options have a dot). */
const SETTING = /^[a-z_][a-z0-9_]{0,62}\.[a-z_][a-z0-9_]{0,62}$/;

/**
 * Runs `fn` in a transaction whose authorization context is `context` (setting name -> value), set
 * with `set_config(name, value, true)`: transaction-local, so the values end with the transaction
 * (COMMIT or ROLLBACK) and a pooled connection never carries them into its next use. On a
 * transaction (`db.isTransaction`), the context is set on that transaction and `fn` runs in it;
 * otherwise a new transaction is opened with Kysely's defaults.
 *
 * A name that is not `<prefix>.<name>`, or a value that is empty or would not reach PostgreSQL
 * unchanged (a lone surrogate or NUL), is refused (TypeError) before any query.
 */
export async function withAuthzContext<DB, T>(
  db: Kysely<DB>,
  context: Readonly<Record<string, string>>,
  fn: (trx: Kysely<DB>) => Promise<T>,
): Promise<T> {
  const entries = typeof context === 'object' && context !== null ? Object.entries(context) : [];
  if (entries.length === 0 || !entries.every(([k, v]) => SETTING.test(k) && typeof v === 'string' && v.length > 0 && roundTrips(v))) {
    throw new TypeError('withAuthzContext: settings are <prefix>.<name> with non-empty well-formed values without NUL');
  }
  if (typeof fn !== 'function') throw new TypeError('withAuthzContext: fn is a function');
  const run = async (trx: Kysely<DB>): Promise<T> => {
    for (const [name, value] of entries) await sql`select set_config(${name}, ${value}, true)`.execute(trx);
    return fn(trx);
  };
  return db.isTransaction ? run(db) : db.transaction().execute(run);
}

/**
 * Checks, once at start-up and on the connection the host serves requests with, that RLS on
 * `tables` cannot be bypassed by that connection (ADR-037, I3-01b):
 * - the role is not a superuser and has no BYPASSRLS (either skips every policy);
 * - each table exists, has row level security enabled and at least one policy;
 * - the role does not have the privileges of the table's owner (an owner, or a member that inherits
 *   the owner's privileges, skips the policies) unless the table forces row level security.
 * Problems are listed; the host refuses the routes on any. What a policy compares is the host's
 * (this check reads only the catalog).
 */
export async function checkRls(
  // Any database: only the catalog is read.
  db: Kysely<any>,
  tables: readonly string[],
  { schema = 'public' }: { readonly schema?: string } = {},
): Promise<{ readonly status: 'ok' } | { readonly status: 'mismatch'; readonly problems: readonly string[] }> {
  if (!Array.isArray(tables) || tables.length === 0 || !tables.every((t) => typeof t === 'string' && COLUMN.test(t)) || !COLUMN.test(schema)) {
    return Object.freeze({ status: 'mismatch', problems: Object.freeze(['table_name']) });
  }
  const problems: string[] = [];
  const role = await sql<{ rolsuper: boolean; rolbypassrls: boolean }>`select rolsuper, rolbypassrls from pg_roles where rolname = current_user`.execute(db);
  const r = role.rows[0];
  if (r?.rolsuper !== false) problems.push('role_superuser');
  if (r?.rolbypassrls !== false) problems.push('role_bypassrls');
  const result = await sql<{ relname: string; enabled: boolean; forced: boolean; owner_privileges: boolean; policies: number }>`
    select c.relname, c.relrowsecurity as enabled, c.relforcerowsecurity as forced,
      pg_has_role(current_user, c.relowner, 'USAGE') as owner_privileges,
      (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = ${schema} and c.relname = any(cast(${[...tables]} as text[])) and c.relkind in ('r', 'p')`.execute(db);
  const found = new Map(result.rows.map((row) => [row.relname, row]));
  for (const t of tables) {
    const row = found.get(t);
    if (row === undefined) { problems.push(`table_missing:${t}`); continue; }
    if (row.enabled !== true) problems.push(`rls_disabled:${t}`);
    if (row.owner_privileges !== false && row.forced !== true) problems.push(`owner_bypasses:${t}`);
    if (!(row.policies > 0)) problems.push(`no_policy:${t}`);
  }
  return problems.length === 0 ? Object.freeze({ status: 'ok' }) : Object.freeze({ status: 'mismatch', problems: Object.freeze(problems) });
}
