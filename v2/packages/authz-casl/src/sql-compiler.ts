import type { TSchema } from '@sinclair/typebox';
import { err, ok, type Result } from '@accesskit/contract';
import { FORBIDDEN_KEYS, isInvalidPolicy, isPlainObject, MAX_AST_DEPTH, supportsLogicalGroups } from './conditions.js';
import type {
  AccessKitAbility,
  AnyContract,
  CompiledSqlWhere,
  SqlCompileOptions,
  StandardAction,
} from './types.js';

const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;
const MAX_IN_ELEMENTS = 100;

type SqlPrimitive = string | number | boolean;

interface Column {
  readonly name: string;
  readonly type: 'string' | 'number' | 'integer' | 'boolean';
  readonly nullable: boolean;
}

// PostgreSQL may coerce a bound value that CASL would compare strictly.
// Restrict filters to top-level scalars with one unambiguous non-null type.
function scalarColumn(name: string, schema: TSchema): Column | undefined {
  const variants: TSchema[] = schema.anyOf ?? [schema];
  const types = new Set(variants.map((variant) => variant.type));
  const nullable = types.delete('null');
  const [type] = types;
  if (types.size !== 1 || !['string', 'number', 'integer', 'boolean'].includes(type)) return;
  return { name, type, nullable };
}

function accepts(column: Column, value: unknown): value is SqlPrimitive {
  if (column.type === 'integer') return Number.isSafeInteger(value);
  if (column.type === 'number') return Number.isFinite(value);
  return typeof value === column.type;
}

function buildColumnAllowlist(contract: AnyContract): Result<ReadonlyMap<string, Column>> {
  const map = new Map<string, Column>();

  if (!IDENTIFIER_RE.test(contract.tenantColumn)) {
    return err({
      code: 'CONTRACT_INVALID_SCHEMA',
      publicMessage: 'Invalid resource contract configuration.',
      httpStatus: 403,
      reasonTag: 'sql.invalid_tenant_column',
    });
  }

  for (const [path, entry] of contract.index.fields.entries()) {
    if (path.includes('.') || path.includes('[')) continue;
    const dbCol = entry.meta.dbColumn ?? path;
    if (!IDENTIFIER_RE.test(dbCol)) {
      return err({
        code: 'CONTRACT_INVALID_SCHEMA',
        publicMessage: 'Invalid resource contract column mapping.',
        httpStatus: 403,
        reasonTag: 'sql.invalid_column_identifier',
      });
    }
    const schema = contract.readSchema.properties[path];
    const column = schema && scalarColumn(dbCol, schema);
    if (column) map.set(path, column);
  }

  return ok(map);
}

interface CompileState {
  readonly colMap: ReadonlyMap<string, Column>;
  readonly colPrefix: string;
  readonly params: unknown[];
  readonly startIndex: number;
}

export function compileAbilitiesToPgWhere(
  abilities: readonly AccessKitAbility[],
  action: StandardAction,
  contract: AnyContract,
  tenantId: string,
  options: SqlCompileOptions = {},
): Result<CompiledSqlWhere> {
  const startParamIndex = options.startParamIndex ?? 1;
  if (!Number.isInteger(startParamIndex) || startParamIndex < 1) {
    return failSql('sql.invalid_param_index');
  }

  if (options.tableAlias !== undefined && !IDENTIFIER_RE.test(options.tableAlias)) {
    return failSql('sql.invalid_table_alias');
  }

  const colMapRes = buildColumnAllowlist(contract);
  if (!colMapRes.ok) return colMapRes;

  const tenant = colMapRes.value.get(contract.tenantColumn);
  if (!tenant || tenant.type !== 'string') return failSql('sql.invalid_tenant_column');

  const state: CompileState = {
    colMap: colMapRes.value,
    colPrefix: options.tableAlias ? `"${options.tableAlias}".` : '',
    params: [],
    startIndex: startParamIndex,
  };

  const tenantPlaceholder = pushParam(state, tenantId);
  const tenantClause = `(${state.colPrefix}"${tenant.name}" = ${tenantPlaceholder})`;

  const abilityClauses: string[] = [];
  for (const ability of abilities) {
    const compiled = compileSingleAbilityRules(ability, action, contract.name, state);
    if (!compiled.ok) return compiled;
    abilityClauses.push(compiled.value);
  }

  // Keep the mandatory tenant predicate even for an empty intersection.
  const denied = !abilityClauses.length || abilityClauses.includes('FALSE');
  if (denied) state.params.length = 1;
  const filter = denied ? 'FALSE' : abilityClauses.map((c) => `(${c})`).join(' AND ');
  return ok({
    sql: `${tenantClause} AND (${filter})`,
    params: Object.freeze(state.params),
    nextParamIndex: startParamIndex + state.params.length,
  });
}

function compileSingleAbilityRules(
  ability: AccessKitAbility,
  action: StandardAction,
  subjectName: string,
  state: CompileState,
): Result<string> {
  if (isInvalidPolicy(ability)) return failSql('sql.invalid_condition_node');
  // CASL returns highest priority first. Validate even field denials and
  // unreachable rules, but bind only predicates that can affect row selection.
  const rules = ability.possibleRulesFor(action, subjectName);
  const clauses: { inverted: boolean; sql: string; start: number }[] = [];
  let stopped = false;
  for (const rule of rules) {
    const cond = rule.conditions;
    const fieldDeny = rule.inverted && Boolean(rule.fields?.length);
    if (cond === undefined || (isPlainObject(cond) && !Object.keys(cond).length)) {
      if (!rule.inverted) return failSql('sql.unconditional_can_forbidden');
      if (!fieldDeny) stopped = true;
      continue;
    }
    const start = state.params.length;
    const compiled = compileConditionObject(cond, state, 0);
    if (!compiled.ok) return compiled;
    if (('$and' in cond || '$or' in cond) && !supportsLogicalGroups(ability)) {
      return failSql('sql.unsupported_logical_matcher');
    }
    if (fieldDeny || stopped) {
      state.params.length = start;
      continue;
    }
    clauses.push({ inverted: rule.inverted, sql: compiled.value, start });
  }

  let result = 'FALSE';
  for (const { inverted, sql, start } of clauses.reverse()) {
    if (!inverted) {
      result = result === 'FALSE' ? sql : `(${sql} OR ${result})`;
    } else if (result === 'FALSE') {
      // No lower-priority grant to veto. Remove its unused placeholders too.
      state.params.length = start;
    } else {
      result = `(NOT COALESCE(${sql}, FALSE) AND ${result})`;
    }
  }
  return ok(result);
}

function compileConditionObject(
  obj: Record<string, unknown>,
  state: CompileState,
  depth: number,
): Result<string> {
  if (depth > MAX_AST_DEPTH) {
    return failSql('sql.ast_depth_exceeded');
  }
  if (!isPlainObject(obj)) {
    return failSql('sql.invalid_condition_node');
  }

  const entries = Object.entries(obj);
  if (entries.length === 0) {
    return failSql('sql.empty_condition_object');
  }

  const parts: string[] = [];

  for (const [key, value] of entries) {
    if (FORBIDDEN_KEYS.has(key)) {
      return failSql('sql.forbidden_key');
    }

    if (key === '$and' || key === '$or') {
      if (!Array.isArray(value) || value.length === 0) {
        return failSql(`sql.invalid_logical_${key}`);
      }
      const subParts: string[] = [];
      for (const item of value) {
        if (!isPlainObject(item)) return failSql(`sql.invalid_logical_item_${key}`);
        const sub = compileConditionObject(item, state, depth + 1);
        if (!sub.ok) return sub;
        subParts.push(sub.value);
      }
      const joiner = key === '$and' ? ' AND ' : ' OR ';
      parts.push(`(${subParts.join(joiner)})`);
      continue;
    }

    if (key.startsWith('$')) {
      return failSql('sql.unsupported_top_operator');
    }

    const dbCol = state.colMap.get(key);
    if (!dbCol) {
      return failSql('sql.unmapped_column');
    }

    const fieldExpr = compileFieldCondition(dbCol, value, state);
    if (!fieldExpr.ok) return fieldExpr;
    parts.push(fieldExpr.value);
  }

  return ok(parts.length === 1 ? parts[0]! : `(${parts.join(' AND ')})`);
}

function compileFieldCondition(
  column: Column,
  value: unknown,
  state: CompileState,
): Result<string> {
  const columnRef = `${state.colPrefix}"${column.name}"`;
  if (value === null) {
    return ok(`${columnRef} IS NULL`);
  }
  if (accepts(column, value)) {
    return ok(`${columnRef} = ${pushParam(state, value)}`);
  }
  if (!isPlainObject(value)) {
    return failSql('sql.unsupported_field_value');
  }

  const opEntries = Object.entries(value);
  if (opEntries.length === 0) {
    return failSql('sql.empty_operator_object');
  }

  const opParts: string[] = [];
  for (const [op, operand] of opEntries) {
    if (FORBIDDEN_KEYS.has(op)) return failSql('sql.forbidden_operator_key');

    switch (op) {
      case '$eq': {
        if (operand === null) {
          opParts.push(`${columnRef} IS NULL`);
        } else if (accepts(column, operand)) {
          opParts.push(`${columnRef} = ${pushParam(state, operand)}`);
        } else {
          return failSql('sql.invalid_eq_operand');
        }
        break;
      }
      case '$ne': {
        if (operand === null) {
          opParts.push(`${columnRef} IS DISTINCT FROM NULL`);
        } else if (accepts(column, operand)) {
          opParts.push(`${columnRef} IS DISTINCT FROM ${pushParam(state, operand)}`);
        } else {
          return failSql('sql.invalid_ne_operand');
        }
        break;
      }
      case '$in': {
        if (!Array.isArray(operand) || operand.length > MAX_IN_ELEMENTS) {
          return failSql('sql.invalid_in_operand');
        }
        if (operand.length === 0) {
          opParts.push('FALSE');
          break;
        }
        const nonNulls: SqlPrimitive[] = [];
        let hasNull = false;
        for (const el of operand) {
          if (el === null) hasNull = true;
          else if (accepts(column, el)) nonNulls.push(el);
          else return failSql('sql.invalid_in_element');
        }
        const clauses: string[] = [];
        if (nonNulls.length > 0) {
          const phs = nonNulls.map((v) => pushParam(state, v));
          clauses.push(`${columnRef} IN (${phs.join(', ')})`);
        }
        if (hasNull) clauses.push(`${columnRef} IS NULL`);
        opParts.push(clauses.length === 1 ? clauses[0]! : `(${clauses.join(' OR ')})`);
        break;
      }
      case '$nin': {
        if (!Array.isArray(operand) || operand.length > MAX_IN_ELEMENTS) {
          return failSql('sql.invalid_nin_operand');
        }
        if (operand.length === 0) {
          opParts.push('TRUE');
          break;
        }
        const nonNulls: SqlPrimitive[] = [];
        let hasNull = false;
        for (const el of operand) {
          if (el === null) hasNull = true;
          else if (accepts(column, el)) nonNulls.push(el);
          else return failSql('sql.invalid_nin_element');
        }
        if (hasNull && nonNulls.length === 0) {
          opParts.push(`${columnRef} IS NOT NULL`);
        } else if (hasNull) {
          const phs = nonNulls.map((v) => pushParam(state, v));
          opParts.push(`(${columnRef} IS NOT NULL AND ${columnRef} NOT IN (${phs.join(', ')}))`);
        } else {
          const phs = nonNulls.map((v) => pushParam(state, v));
          opParts.push(`(${columnRef} IS NULL OR ${columnRef} NOT IN (${phs.join(', ')}))`);
        }
        break;
      }
      case '$gt':
      case '$gte':
      case '$lt':
      case '$lte': {
        // Nullable ordering and locale-dependent text order differ across engines.
        if (column.nullable || typeof operand !== 'number' || !accepts(column, operand)) {
          return failSql('sql.invalid_range_operand');
        }
        const sqlOp =
          op === '$gt' ? '>' : op === '$gte' ? '>=' : op === '$lt' ? '<' : '<=';
        opParts.push(`${columnRef} ${sqlOp} ${pushParam(state, operand)}`);
        break;
      }
      default:
        return failSql('sql.unsupported_field_operator');
    }
  }

  return ok(opParts.length === 1 ? opParts[0]! : `(${opParts.join(' AND ')})`);
}

function pushParam(state: CompileState, value: unknown): string {
  const index = state.startIndex + state.params.length;
  state.params.push(value);
  return `$${index}`;
}

function failSql(reasonTag: string): Result<never> {
  return err({
    code: 'AUTHZ_DENIED',
    publicMessage: 'Access denied.',
    httpStatus: 403,
    reasonTag,
  });
}
