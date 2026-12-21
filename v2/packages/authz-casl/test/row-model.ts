// Test oracle for the supported Ticket policy subset. Do not import CASL,
// the SQL compiler, or the provider. Evaluate grants in registration order.
import type { SampleTicketRow } from './fixtures.js';

export interface GeneratedRule {
  readonly kind: 'can' | 'cannot_row' | 'cannot_field';
  readonly condition: Record<string, unknown>;
}

function compare(value: unknown, condition: unknown): boolean {
  if (condition === null || typeof condition !== 'object') return value === condition;
  return Object.entries(condition).every(([op, arg]) => {
    switch (op) {
      case '$eq': return value === arg;
      case '$ne': return value !== arg;
      case '$in': return arg.includes(value);
      case '$nin': return !arg.includes(value);
      case '$gt': return typeof value === 'number' && value > arg;
      case '$gte': return typeof value === 'number' && value >= arg;
      case '$lt': return typeof value === 'number' && value < arg;
      case '$lte': return typeof value === 'number' && value <= arg;
      default: throw new Error('Missing model for ' + op);
    }
  });
}

function matches(row: SampleTicketRow, condition: Record<string, unknown>): boolean {
  return Object.entries(condition).every(([key, arg]) => {
    if (key === '$and' && Array.isArray(arg)) return arg.every((child) => matches(row, child));
    if (key === '$or' && Array.isArray(arg)) return arg.some((child) => matches(row, child));
    if (!Object.hasOwn(row, key)) throw new Error('Unknown model column ' + key);
    return compare(row[key], arg);
  });
}

export function modelAllows(
  rules: readonly GeneratedRule[],
  row: SampleTicketRow,
  field?: 'internal_note',
): boolean {
  if (row.tenant_id !== 'tenant-alpha') return false;
  let allowed = false;
  for (const rule of rules) {
    if (rule.kind === 'cannot_field' && !field) continue;
    if (matches(row, rule.condition)) allowed = rule.kind === 'can';
  }
  return allowed;
}
