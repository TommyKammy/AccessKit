// I1-02: the SQLite adapter of the list plan (ADR-007, ADR-038; 03 §5; INV-12). It turns a QueryPlan
// from @accesskit-js/core's planAccess into one WHERE clause whose rows are exactly those that the
// per-row path (snapshot.mjs -> authorize) would allow. Column names come only from the host's fixed
// mapping; every value is a bound parameter; nothing from a request or a plan becomes SQL text.
//
// The clause is the AND of:
//   tenant      tenant column = plan.tenantId
//   resource    the ID is what authorize accepts at rank 1 (text of visible ASCII, 1-256 characters).
//               length() and GLOB on TEXT stop at an embedded NUL, so a NUL byte is excluded first
//               (PR #20 review)
//   validity    every mapped attribute is NULL (missing in the snapshot) or a value of its catalog type
//               as snapshot.mjs converts it (rank 1 and rank 3 of authorize: wrong type, integer out
//               of the safe range, string over 2,048 UTF-8 bytes or with an embedded NUL byte -> that
//               row is an error, not a list row; snapshot.mjs makes the same NUL rule)
//   required    every attribute the candidate rules refer to IS NOT NULL (rank 7)
//   grants      (group) OR (group) ...  each group is the AND of its conditions; an empty group is 1
//   denies      NOT ((group) OR ...)    after `required`, these columns are not NULL, so NOT never
//               meets SQL's unknown (03 §5: no NOT over a NULL)
// Strings compare with COLLATE BINARY (byte equality of UTF-8, the same as === on valid strings);
// a plan string that is not well-formed Unicode (a lone surrogate) is unsupported, since node:sqlite
// binds it as U+FFFD and the clause would compare a different string from the one authorize compares
// (I3-01a §7 #6). A NUL is bound whole and needs no rule here (see wellFormed);
// integers and booleans are bound as BigInt (booleans as 0/1, as stored).
//
// A required attribute the mapping does not have is missing from every snapshot, so no row is in the
// set (the clause is 0). A mapping whose type differs from the catalog is a host error: unsupported.

const COLUMN = /^[a-z_][a-z0-9_]{0,62}$/;
const MAX_PAGE_ROWS = 101; // the list's largest page (100) and one more, to know whether a next page exists
const MAX_SCALAR_BYTES = 2048; // contracts/11 §1, 04 §5 (MAX_SCALAR_BYTES in @accesskit-js/core)
const MIN = BigInt(Number.MIN_SAFE_INTEGER);
const MAX = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * @param {import('@accesskit-js/core').QueryPlan} plan an ok plan
 * @param {{ tenantColumn: string, idColumn: string, attributes: Record<string, { column: string, type: string }> }} mapping
 * @returns {{ status: 'ok', sql: string, params: unknown[] } | { status: 'unsupported', reason: string }}
 */
export function whereOf(plan, mapping) {
  if (plan?.status !== 'ok') return unsupported('plan_not_ok');
  const { tenantColumn, idColumn, attributes } = mapping;
  if (![tenantColumn, idColumn, ...Object.values(attributes).map((a) => a.column)].every((c) => COLUMN.test(c))) return unsupported('column_name');

  if (typeof plan.tenantId !== 'string' || !wellFormed(plan.tenantId)) return unsupported('tenant');

  const parts = [];
  const params = [];
  parts.push(`${tenantColumn} = ?`);
  params.push(plan.tenantId);
  parts.push(`(typeof(${idColumn}) = 'text' AND instr(CAST(${idColumn} AS BLOB), x'00') = 0 AND length(${idColumn}) BETWEEN 1 AND 256 AND ${idColumn} NOT GLOB '*[^!-~]*')`);

  const columns = new Map();
  for (const { name, type } of plan.attributes) {
    const m = Object.hasOwn(attributes, name) ? attributes[name] : undefined;
    if (m === undefined) continue;
    if (m.type !== type) return unsupported('attribute_type');
    columns.set(name, m);
    const c = m.column;
    if (type === 'integer') {
      parts.push(`(${c} IS NULL OR (typeof(${c}) = 'integer' AND ${c} BETWEEN ? AND ?) OR (typeof(${c}) = 'real' AND ${c} = CAST(${c} AS INTEGER) AND ${c} BETWEEN ? AND ?))`);
      params.push(MIN, MAX, MIN, MAX);
    } else if (type === 'string') {
      parts.push(`(${c} IS NULL OR (typeof(${c}) = 'text' AND instr(CAST(${c} AS BLOB), x'00') = 0 AND length(CAST(${c} AS BLOB)) <= ${MAX_SCALAR_BYTES}))`);
    } else if (type === 'boolean') {
      parts.push(`(${c} IS NULL OR (typeof(${c}) = 'integer' AND ${c} IN (0, 1)))`);
    } else {
      return unsupported('attribute_type');
    }
  }

  for (const name of plan.requiredAttributes) {
    const m = columns.get(name);
    if (m === undefined) return { status: 'ok', sql: '0', params: [] };
    parts.push(`${m.column} IS NOT NULL`);
  }

  const groups = (gs) => {
    const out = [];
    for (const g of gs) {
      const conds = [];
      for (const cond of g) {
        const m = columns.get(cond.field);
        if (m === undefined) return undefined;
        const values = cond.op === 'eq' ? [cond.value] : cond.op === 'in' ? cond.values : undefined;
        if (values === undefined || values.length === 0) return undefined;
        const bound = values.map((v) => bind(v, m.type));
        if (bound.includes(undefined)) return undefined;
        const lhs = m.type === 'string' ? `${m.column} COLLATE BINARY` : m.column;
        conds.push(bound.length === 1 && cond.op === 'eq' ? `${lhs} = ?` : `${lhs} IN (${bound.map(() => '?').join(', ')})`);
        params.push(...bound);
      }
      out.push(conds.length === 0 ? '1' : `(${conds.join(' AND ')})`);
    }
    return out;
  };
  const grants = groups(plan.anyGrant);
  if (grants === undefined || grants.length === 0) return unsupported('grant_condition');
  parts.push(`(${grants.join(' OR ')})`);
  const denies = groups(plan.noDeny);
  if (denies === undefined) return unsupported('deny_condition');
  if (denies.length > 0) parts.push(`NOT (${denies.join(' OR ')})`);

  return { status: 'ok', sql: parts.join(' AND '), params };
}

/**
 * I1-03: one page of the plan's set in ID order (keyset paging, ADR-039): the plan's WHERE clause,
 * then the host's allow-listed filters, then `id > after`, ORDER BY id, LIMIT. A filter is applied
 * only on a field every row of the set discloses (plan.disclosedFields), so the rows that come back
 * reveal no value of a field a row would not show. Values are bound; columns come from the mapping.
 *
 * @param {import('@accesskit-js/core').QueryPlan} plan an ok plan
 * @param {Parameters<typeof whereOf>[1]} mapping
 * I1-08c: `host` is the existing host's own authorization as a condition on the same rows (written by
 * the host, never from a request or a plan: host-authz.mjs), ANDed with the plan before the filters,
 * ORDER BY and LIMIT, so rows it refuses take no place in the page either (AND composition, 05 §2).
 *
 * @param {{ filters?: { field: string, attribute: string, value: unknown }[], after?: string, limit: number,
 *   host?: { sql: string, params: unknown[] } }} page
 * @returns {{ status: 'ok', sql: string, params: unknown[] } | { status: 'unsupported', reason: string }}
 *   sql is the text after `SELECT <columns> FROM <table> `
 */
export function pageQueryOf(plan, mapping, { filters = [], after, limit, host }) {
  const where = whereOf(plan, mapping);
  if (where.status !== 'ok') return where;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_ROWS) return unsupported('limit');
  const parts = [`(${where.sql})`];
  const params = [...where.params];
  if (host !== undefined) {
    if (typeof host?.sql !== 'string' || host.sql.length === 0 || !Array.isArray(host.params)) return unsupported('host_condition');
    parts.push(`(${host.sql})`);
    params.push(...host.params);
  }
  for (const { field, attribute, value } of filters) {
    if (!plan.disclosedFields.includes(field)) return unsupported('filter_not_disclosed');
    const m = Object.hasOwn(mapping.attributes, attribute) ? mapping.attributes[attribute] : undefined;
    const declared = plan.attributes.find((a) => a.name === attribute);
    if (m === undefined || declared === undefined || declared.type !== m.type) return unsupported('filter_attribute');
    const bound = bind(value, m.type);
    if (bound === undefined) return unsupported('filter_value');
    parts.push(`${m.column}${m.type === 'string' ? ' COLLATE BINARY' : ''} = ?`);
    params.push(bound);
  }
  if (after !== undefined) {
    if (typeof after !== 'string' || !wellFormed(after)) return unsupported('position');
    parts.push(`${mapping.idColumn} COLLATE BINARY > ?`);
    params.push(after);
  }
  return { status: 'ok', sql: `WHERE ${parts.join(' AND ')} ORDER BY ${mapping.idColumn} COLLATE BINARY LIMIT ?`, params: [...params, BigInt(limit)] };
}

/**
 * A string SQLite receives unchanged as a TEXT parameter: well-formed Unicode. node:sqlite encodes a
 * parameter as UTF-8, which replaces a lone surrogate with U+FFFD (EF BF BD), so `status = '\ud800'`
 * would select a stored U+FFFD that authorize (===) refuses. A paired surrogate is one code point and
 * is sent unchanged. Unlike PostgreSQL text, SQLite takes a NUL in a parameter whole and compares by
 * length and bytes; a stored string with NUL is an error row on both paths (validity, snapshot.mjs),
 * so a NUL in a plan string selects exactly what authorize allows and stays supported.
 */
const wellFormed = (s) => s.isWellFormed();

/** A plan value as the parameter compared with the stored value, or undefined if the types differ or it would not reach SQLite unchanged. */
function bind(v, type) {
  if (type === 'string') return typeof v === 'string' && wellFormed(v) ? v : undefined;
  if (type === 'boolean') return typeof v === 'boolean' ? (v ? 1n : 0n) : undefined;
  if (type === 'integer') return Number.isSafeInteger(v) ? BigInt(v) : undefined;
  return undefined;
}

function unsupported(reason) {
  return { status: 'unsupported', reason };
}
