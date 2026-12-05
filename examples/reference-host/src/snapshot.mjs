// Row -> ResourceSnapshot and row -> field values (for the projection) for the Ticket type. The host owns these
// mappings: AccessKit sees catalog attribute names, never column names (03 §2, contracts/11 §1).
//
// Conversion rules found while writing them (recorded in docs/measurements/I0-01-reference-host.md):
// - boolean: SQLite has none; restricted is INTEGER 0/1 (CHECK) and becomes true/false here.
// - integer: the store reads BigInt. A value in the safe range becomes a number; one outside it is
//   passed on as a BigInt, which authorize rejects (INVALID_INPUT), so a bad row is answered like a
//   deny (404) rather than by a lookup error that only existing rows could cause.
// - NULL: an attribute column that is NULL is left out of attributes (missing), so a rule that
//   needs it makes authorize return INVALID_INPUT instead of matching or not matching silently.
// - version: INTEGER in the table, an opaque string in the snapshot (and in the field source, so
//   that the projection can check it is the version that was authorized).
// - I1-02 (PR #20 review): a string attribute with an embedded NUL byte is not a valid value. SQLite
//   readers differ (some cut the string at the NUL, some return all of it), and SQL compares all the
//   bytes, so such a value cannot be compared the same way in SQL and here. The lookup asks SQLite
//   whether the stored bytes contain a NUL (TICKET_SELECT); resourceOf then passes on a value that
//   authorize rejects (INVALID_INPUT), and the plan's SQL excludes the row (plan-sql.mjs).

const SAFE = (v) => (typeof v === 'bigint' && v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v);

export const TICKET_ATTRIBUTES = Object.freeze({
  ownerId: { column: 'owner_id', type: 'string', convert: (v) => v },
  restricted: { column: 'restricted', type: 'boolean', convert: (v) => (v === 1n ? true : v === 0n ? false : v) },
  status: { column: 'status', type: 'string', convert: (v) => v },
  priority: { column: 'priority', type: 'integer', convert: SAFE },
});

const NUL_FLAG = (column) => `nul_${column}`;
const STRING_COLUMNS = Object.values(TICKET_ATTRIBUTES).filter((a) => a.type === 'string').map((a) => a.column);

/** The select list of a ticket lookup: every column, and for each string attribute whether its stored bytes contain a NUL. */
export const TICKET_SELECT = ['*', ...STRING_COLUMNS.map((c) => `instr(CAST(${c} AS BLOB), x'00') > 0 AS ${NUL_FLAG(c)}`)].join(', ');

/** I1-02: the same mapping for the list plan's SQL adapter (plan-sql.mjs): columns and catalog types. */
export const TICKET_PLAN_MAPPING = Object.freeze({
  tenantColumn: 'tenant_id',
  idColumn: 'id',
  attributes: Object.freeze(Object.fromEntries(Object.entries(TICKET_ATTRIBUTES).map(([name, { column, type }]) => [name, Object.freeze({ column, type })]))),
});

/** Catalog field -> column. Only these columns can ever reach a response. */
export const TICKET_FIELDS = Object.freeze({
  id: 'id',
  title: 'title',
  status: 'status',
  internalNote: 'internal_note',
});

export function resourceOf(row) {
  const attributes = {};
  for (const [name, { column, type, convert }] of Object.entries(TICKET_ATTRIBUTES)) {
    if (row[column] === null) continue;
    if (type === 'string') {
      const flag = row[NUL_FLAG(column)];
      // A row not read with TICKET_SELECT is a host error, not a valid snapshot.
      if (flag === undefined) throw new Error('a ticket row must be read with TICKET_SELECT');
      // An embedded NUL: a value authorize rejects (a BigInt is never a valid attribute value).
      if (flag !== 0n && flag !== 0) {
        attributes[name] = -1n;
        continue;
      }
    }
    attributes[name] = convert(row[column]);
  }
  return { type: 'Ticket', id: row.id, tenantId: row.tenant_id, version: String(row.version), attributes };
}

/**
 * The field values of the same row, for projectRead (@accesskit/protector-json, D1-01): every
 * mapped column, NULL left out, under its catalog field name. Only catalog fields are passed; the
 * projection picks the allowed ones and checks their types (no DTO is built here).
 */
export function fieldSourceOf(row) {
  const values = {};
  for (const [name, column] of Object.entries(TICKET_FIELDS)) {
    if (row[column] !== null) values[name] = SAFE(row[column]);
  }
  return { type: 'Ticket', id: row.id, tenantId: row.tenant_id, version: String(row.version), values };
}
