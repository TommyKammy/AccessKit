import { Kind, OptionalKind, ReadonlyKind, Type, type TSchema } from '@sinclair/typebox';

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

// Enumerable symbols follow TypeBox property copies without entering JSON.
// A versioned key lets a second installation read the same constraints.
const stringSource = Symbol.for('@accesskit-js/contract/string-source/v1');

function lengthPattern(minLength?: number, maxLength?: number): string | undefined {
  // TypeBox counts UTF-16 units in native length checks. Match complete code points.
  const point = /(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|[^\uD800-\uDFFF])/.source;
  return minLength === undefined && maxLength === undefined ? undefined
    : '^' + point + '{' + (minLength ?? 0) + ',' + (maxLength ?? '') + '}$';
}

export function validationString(node: TSchema): TSchema {
  const { minLength, maxLength, pattern } = node;
  if (minLength === undefined && maxLength === undefined && pattern === undefined) return node;
  const length = lengthPattern(minLength, maxLength);
  const text = Type.String(length === undefined ? {} : { pattern: length });
  // Type.String's pattern runs without 'u'. Type.RegExp supports 'u' but its
  // interpreter coerces non-strings, so always run the string guard first.
  const validation = pattern === undefined ? text
    : Type.Intersect([text, Type.RegExp(new RegExp(pattern, 'u'))]);
  const classified = Object.hasOwn(node, 'x-ak') ? { ...validation, 'x-ak': node['x-ak'] } : validation;
  const property = node[ReadonlyKind] ? Type.Readonly(classified) : classified;
  const result = node[OptionalKind] ? Type.Optional(property) : property;
  const source = Object.freeze({
    type: 'string',
    ...(minLength === undefined ? {} : { minLength }),
    ...(maxLength === undefined ? {} : { maxLength }),
    ...(pattern === undefined ? {} : { pattern }),
  });
  return { ...result, [stringSource]: source };
}

// Undo only the validation representation we generated. Keep the current
// classification and TypeBox modifiers, even after Partial/Required or a spread.
export function restoreString(node: TSchema): TSchema {
  const generated = stringSource in node && Object.hasOwn(node, stringSource);
  // An unconstrained string has no source marker, but a copy can add bounds.
  if (generated || node[Kind] === 'String') checkBounds(node, 'minLength', 'maxLength', 0);
  if (!generated) return node;
  const source = node[stringSource] as Record<string, unknown>;
  keys(source, ['type', 'minLength', 'maxLength', 'pattern']);
  check(source.type === 'string', 'Invalid string source');
  const original = { ...Type.String(source) };
  variant(original);
  const { minLength, maxLength, pattern } = original;
  const length = lengthPattern(minLength, maxLength);
  const edited = 'Modified validation node: derive from the original Type.String definition';
  if (pattern === undefined) {
    keys(node, ['type', 'pattern', 'minLength', 'maxLength', 'x-ak']);
    check(node[Kind] === 'String' && node.type === 'string' && node.pattern === length, edited);
  } else {
    keys(node, ['allOf', 'x-ak']);
    check(node[Kind] === 'Intersect' && Array.isArray(node.allOf) && node.allOf.length === 2, edited);
    const [text, regex] = node.allOf;
    keys(text, ['type', 'pattern']);
    keys(regex, ['type', 'source', 'flags']);
    check(text[Kind] === 'String' && text.type === 'string' && text.pattern === length &&
      regex[Kind] === 'RegExp' && regex.type === 'RegExp' && regex.flags === 'u' &&
      regex.source === new RegExp(pattern, 'u').source, edited);
  }

  // Explicit bounds on a copied string apply alongside its generated length pattern.
  if (Object.hasOwn(node, 'minLength')) original.minLength = Math.max(minLength ?? 0, node.minLength);
  if (Object.hasOwn(node, 'maxLength')) original.maxLength = Math.min(maxLength ?? Number.MAX_SAFE_INTEGER, node.maxLength);
  checkBounds(original, 'minLength', 'maxLength', 0);
  if (Object.hasOwn(node, 'x-ak')) original['x-ak'] = node['x-ak'];
  if (node[ReadonlyKind]) original[ReadonlyKind] = node[ReadonlyKind];
  if (node[OptionalKind]) original[OptionalKind] = node[OptionalKind];
  return original;
}

// Only plain data crosses the build boundary. Do not invoke schema-provided serializers.
export function copy(value: unknown, keepMeta = false): unknown {
  if (Array.isArray(value)) return value.map(item => copy(item, keepMeta));
  if (value && typeof value === 'object') {
    const source = restoreString(value as TSchema);
    return Object.fromEntries(Object.entries(source).filter(([k]) => keepMeta || k !== 'x-ak').map(([k, v]) => [k, copy(v, keepMeta)]));
  }
  return value;
}

export function stripAkMeta<T extends TSchema>(schema: T): Record<string, unknown> {
  return copy(schema) as Record<string, unknown>;
}

export type FieldType = 'string' | 'boolean' | 'integer';

function checkBounds(schema: TSchema, lo: string, hi: string, min: number): void {
  for (const key of [lo, hi]) {
    if (Object.hasOwn(schema, key)) check(Number.isSafeInteger(schema[key]) && schema[key] >= min, 'Invalid limit');
  }
  check(!(schema[lo] > schema[hi]), 'Reversed limits');
}

// The catalog has one scalar type per field. Accept null only as a union alternative.
// Reject unvisited schema branches and options instead of forwarding them into public data.
function variant(schema: TSchema): FieldType | 'null' {
  const allowed = ['type'];
  switch (schema[Kind]) {
    case 'String':
      check(schema.type === 'string', 'Invalid string');
      allowed.push('minLength', 'maxLength');
      checkBounds(schema, 'minLength', 'maxLength', 0);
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
      allowed.push('minimum', 'maximum');
      checkBounds(schema, 'minimum', 'maximum', Number.MIN_SAFE_INTEGER);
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
