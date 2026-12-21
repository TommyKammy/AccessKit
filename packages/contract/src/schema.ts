import { Kind, type TSchema } from '@sinclair/typebox';

export type SensitivityLevel = 'PUBLIC' | 'INTERNAL' | 'PII' | 'RESTRICTED';
export type StructuredMaskStrategy = 'none' | 'redact_fixed' | 'mask_email' | 'mask_phone_last4' | 'remove';

export interface AkFieldMeta {
  readonly sensitivity: SensitivityLevel;
  readonly freeText?: boolean;
  readonly mask?: StructuredMaskStrategy;
  readonly auditAccess?: boolean;
  readonly writable?: boolean;
}

export type TWithAkMeta<T extends TSchema> = T & { readonly 'x-ak': Required<AkFieldMeta> };

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new TypeError(message);
}

export function keys(value: object, allowed: string[]): void {
  check(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null,
    'Expected a plain record');
  for (const key of Object.keys(value)) check(allowed.includes(key), 'Unsupported option ' + key);
}

export function normalize(input: AkFieldMeta): Required<AkFieldMeta> {
  keys(input, ['sensitivity', 'freeText', 'mask', 'auditAccess', 'writable']);
  const { sensitivity, freeText = false, writable = false,
    mask = sensitivity === 'RESTRICTED' ? 'remove' : sensitivity === 'PII' ? 'redact_fixed' : 'none',
    auditAccess = sensitivity === 'PII' || sensitivity === 'RESTRICTED' } = input;
  check(['PUBLIC', 'INTERNAL', 'PII', 'RESTRICTED'].includes(sensitivity), 'Invalid sensitivity');
  check(['none', 'redact_fixed', 'mask_email', 'mask_phone_last4', 'remove'].includes(mask), 'Invalid mask');
  check([freeText, writable, auditAccess].every(flag => typeof flag === 'boolean'), 'Invalid field flag');
  check(sensitivity !== 'RESTRICTED' || mask === 'remove', 'Restricted fields must be removed');
  check(!writable || mask !== 'remove', 'Hidden fields cannot be writable');
  return Object.freeze({ sensitivity, mask, freeText, writable, auditAccess });
}

export function akField<T extends TSchema>(schema: T, meta: AkFieldMeta): TWithAkMeta<T> {
  check(!Object.hasOwn(schema, 'x-ak'), 'Duplicate classification');
  return { ...schema, 'x-ak': normalize(meta) };
}

// Only plain data crosses the build boundary. Do not invoke schema-provided serializers.
export function copy(value: unknown, keepMeta = false): unknown {
  if (Array.isArray(value)) return value.map(item => copy(item, keepMeta));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([k]) => keepMeta || k !== 'x-ak').map(([k, v]) => [k, copy(v, keepMeta)]));
  }
  return value;
}

export function stripAkMeta<T extends TSchema>(schema: T): Record<string, unknown> {
  return copy(schema) as Record<string, unknown>;
}

export type FieldType = 'string' | 'boolean' | 'integer';

// The catalog has one scalar type per field. Accept null only as a union alternative.
// Reject unvisited schema branches and options instead of forwarding them into public data.
function variant(schema: TSchema): FieldType | 'null' {
  const allowed = ['type'];
  const bounds = (lo: string, hi: string, min: number) => {
    allowed.push(lo, hi);
    for (const key of [lo, hi]) {
      if (Object.hasOwn(schema, key)) check(Number.isSafeInteger(schema[key]) && schema[key] >= min, 'Invalid limit');
    }
    check(!(schema[lo] > schema[hi]), 'Reversed limits');
  };
  switch (schema[Kind]) {
    case 'String':
      check(schema.type === 'string', 'Invalid string');
      bounds('minLength', 'maxLength', 0);
      if (Object.hasOwn(schema, 'pattern')) {
        // Definitions are trusted build inputs. Require valid syntax in both schema engines.
        check(typeof schema.pattern === 'string', 'Invalid pattern');
        new RegExp(schema.pattern);
        new RegExp(schema.pattern, 'u');
        allowed.push('pattern');
      }
      break;
    case 'Integer':
      check(schema.type === 'integer', 'Invalid integer');
      bounds('minimum', 'maximum', Number.MIN_SAFE_INTEGER);
      break;
    case 'Boolean': check(schema.type === 'boolean', 'Invalid boolean'); break;
    case 'Null': check(schema.type === 'null', 'Invalid null'); break;
    case 'Literal':
      check((schema.type === 'string' || schema.type === 'boolean') && typeof schema.const === schema.type,
        'Unsupported literal');
      allowed.push('const');
      break;
    default: throw new TypeError('Unsupported scalar or union member');
  }
  keys(schema, allowed);
  return schema.type;
}

export function scalarType(schema: TSchema): FieldType {
  const { 'x-ak': _meta, ...body } = schema;
  if (schema[Kind] !== 'Union') {
    const type = variant(body);
    check(type !== 'null', 'Missing scalar type');
    return type;
  }
  keys(body, ['anyOf']);
  check(Array.isArray(body.anyOf), 'Invalid union');
  const types = new Set(body.anyOf.map(variant));
  types.delete('null');
  const [type] = types;
  check(types.size === 1 && type && type !== 'null', 'Incompatible union members');
  return type;
}
