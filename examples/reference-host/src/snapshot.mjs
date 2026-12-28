// Row -> ResourceSnapshot and row -> field values (for the projection) of a host table. The host owns these
// mappings: AccessKit sees catalog attribute names, never column names (03 §2, contracts/11 §1).
//
// I1-08b: one row type per table (defineRowType): the Ticket type of the first fixture and the Project
// type of the second (projects.mjs) are built the same way, with the same conversion rules below.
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

/** The conversions of a catalog type: SQLite value -> snapshot value (a value authorize rejects stays invalid). */
export const CONVERT = Object.freeze({
  string: (v) => v,
  boolean: (v) => (v === 1n ? true : v === 0n ? false : v),
  integer: SAFE,
});

const NUL_FLAG = (column) => `nul_${column}`;
const COLUMN = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * A row type: one table of the host, the catalog resource type it holds, and its mappings.
 *
 * @param {object} spec
 * @param {string} spec.type the catalog resource type
 * @param {string} spec.table the table (tenant_id, id and version columns, as tickets)
 * @param {string} spec.selectName the name of the select list in errors (e.g. TICKET_SELECT)
 * @param {Record<string, { column: string, type: 'string' | 'boolean' | 'integer' }>} spec.attributes
 *   catalog attribute -> column and catalog type
 * @param {Record<string, string>} spec.fields catalog field -> column (only these can reach a response)
 */
export function defineRowType({ type, table, selectName, attributes, fields }) {
  const columns = [table, ...Object.values(attributes).map((a) => a.column), ...Object.values(fields)];
  if (!columns.every((c) => COLUMN.test(c)) || Object.values(attributes).some((a) => !Object.hasOwn(CONVERT, a.type))) {
    throw new TypeError('row type: column names and catalog types');
  }
  const mapped = Object.freeze(Object.fromEntries(Object.entries(attributes).map(([name, { column, type: t }]) => [name, Object.freeze({ column, type: t })])));
  const stringColumns = Object.values(mapped).filter((a) => a.type === 'string').map((a) => a.column);
  /** The select list of a lookup: every column, and for each string attribute whether its stored bytes contain a NUL. */
  const select = ['*', ...stringColumns.map((c) => `instr(CAST(${c} AS BLOB), x'00') > 0 AS ${NUL_FLAG(c)}`)].join(', ');
  const fieldMap = Object.freeze({ ...fields });

  function resourceOf(row) {
    const out = {};
    for (const [name, { column, type: t }] of Object.entries(mapped)) {
      if (row[column] === null) continue;
      if (t === 'string') {
        const flag = row[NUL_FLAG(column)];
        // A row not read with the select list is a host error, not a valid snapshot.
        if (flag === undefined) throw new Error(`a ${type} row must be read with ${selectName}`);
        // An embedded NUL: a value authorize rejects (a BigInt is never a valid attribute value).
        if (flag !== 0n && flag !== 0) {
          out[name] = -1n;
          continue;
        }
      }
      out[name] = CONVERT[t](row[column]);
    }
    return { type, id: row.id, tenantId: row.tenant_id, version: String(row.version), attributes: out };
  }

  /**
   * The field values of the same row, for projectRead (@accesskit-js/protector-json, D1-01): every
   * mapped column, NULL left out, under its catalog field name. Only catalog fields are passed; the
   * projection picks the allowed ones and checks their types (no DTO is built here).
   */
  function fieldSourceOf(row) {
    const values = {};
    for (const [name, column] of Object.entries(fieldMap)) {
      if (row[column] !== null) values[name] = SAFE(row[column]);
    }
    return { type, id: row.id, tenantId: row.tenant_id, version: String(row.version), values };
  }

  return Object.freeze({
    type,
    table,
    attributes: mapped,
    fields: fieldMap,
    select,
    /** I1-02: the mapping for the list plan's SQL adapter (plan-sql.mjs): columns and catalog types. */
    planMapping: Object.freeze({ tenantColumn: 'tenant_id', idColumn: 'id', attributes: mapped }),
    resourceOf,
    fieldSourceOf,
  });
}

/** The Ticket type of the first fixture (catalog.example.json). */
export const TICKET = defineRowType({
  type: 'Ticket',
  table: 'tickets',
  selectName: 'TICKET_SELECT',
  attributes: {
    ownerId: { column: 'owner_id', type: 'string' },
    restricted: { column: 'restricted', type: 'boolean' },
    status: { column: 'status', type: 'string' },
    priority: { column: 'priority', type: 'integer' },
  },
  fields: { id: 'id', title: 'title', status: 'status', internalNote: 'internal_note' },
});

export const TICKET_ATTRIBUTES = TICKET.attributes;
/** The select list of a ticket lookup. */
export const TICKET_SELECT = TICKET.select;
export const TICKET_PLAN_MAPPING = TICKET.planMapping;
/** Catalog field -> column. Only these columns can ever reach a response. */
export const TICKET_FIELDS = TICKET.fields;
export const resourceOf = TICKET.resourceOf;
export const fieldSourceOf = TICKET.fieldSourceOf;
