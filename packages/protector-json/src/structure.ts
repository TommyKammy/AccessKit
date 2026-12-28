// ADR-069. Compile trusted, serializable contract data once. TypeBox stays at definition time.
import type { ActionDescription } from '@accesskit-js/core';
import { dataArray, dataRecord, LONE_SURROGATE } from './record.js';

export type ProtectionEffect = 'remove' | 'mask' | 'block';

export interface StructuredOptions {
  readonly version: string;
  readonly contract: {
    readonly name: string;
    readonly version: string;
    readonly schema: Readonly<Record<string, unknown>>;
    readonly index: Readonly<Record<string, unknown>>;
  };
}

type Schema = Readonly<Record<string, unknown>>;
export interface StructuredSchema {
  readonly $schema: 'https://json-schema.org/draft/2020-12/schema';
  readonly type: 'object';
  readonly properties: Readonly<Record<string, Schema>>;
  readonly additionalProperties: false;
  readonly required: readonly string[];
}
type FieldMask = 'none' | 'remove' | 'redact_fixed' | 'mask_email' | 'mask_phone_last4';
export interface Leaf {
  readonly kind: 'leaf';
  readonly id: string;
  readonly mask: FieldMask;
  readonly freeText: boolean;
  readonly writable: boolean;
  readonly valid: (value: unknown) => boolean;
}
type Branch =
  | { readonly kind: 'object'; readonly children: ReadonlyMap<string, Node>; readonly required: ReadonlySet<string> }
  | { readonly kind: 'array'; readonly item: Node; readonly min: number; readonly max: number }
  | Leaf;
export type Node = Branch & { readonly output?: Schema };
export interface Structure {
  readonly root: Node;
  readonly schema: StructuredSchema;
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new TypeError('Invalid structured read contract');
}

function record(input: unknown, keys: string[]): Record<string, unknown> {
  const entries = dataRecord(input, keys.length);
  check(entries && [...entries.keys()].every(k => keys.includes(k)));
  return Object.assign(Object.create(null), Object.fromEntries(entries));
}

function identifier(value: unknown): asserts value is string {
  check(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value) &&
    !['constructor', 'prototype', 'all', 'manage', 'operationId', 'expectedVersion', 'patch', 'tenant', 'tenantId', 'tenant_id', 'version', 'x-ak'].includes(value));
}

function bounds(raw: Record<string, unknown>, lo: string, hi: string, floor = 0): [number, number] {
  const min = Object.hasOwn(raw, lo) ? raw[lo] : floor;
  const max = Object.hasOwn(raw, hi) ? raw[hi] : Number.MAX_SAFE_INTEGER;
  check(typeof min === 'number' && typeof max === 'number' && Number.isSafeInteger(min) &&
    Number.isSafeInteger(max) && min >= floor && min <= max);
  return [min, max];
}

// Reject unsupported constraints at registration. No runtime evaluation of schema-supplied regexes.
function variant(input: unknown, type: string): { schema: Schema; valid: (value: unknown) => boolean } {
  const raw = record(input, ['type', 'const', 'minLength', 'maxLength', 'minimum', 'maximum']);
  const schema = Object.freeze(raw);
  const keys = Object.keys(raw);
  if (raw.type === 'null') {
    check(keys.length === 1);
    return { schema, valid: v => v === null };
  }
  check(raw.type === type);
  if (Object.hasOwn(raw, 'const')) {
    check(keys.length === 2 && (type === 'string' || type === 'boolean') && typeof raw.const === type &&
      (typeof raw.const !== 'string' || !LONE_SURROGATE.test(raw.const)));
    return { schema, valid: v => v === raw.const };
  }
  if (type === 'string') {
    check(keys.every(k => ['type', 'minLength', 'maxLength'].includes(k)));
    const [min, max] = bounds(raw, 'minLength', 'maxLength');
    return { schema, valid: v => {
      if (typeof v !== 'string' || LONE_SURROGATE.test(v)) return false;
      if (min === 0 && v.length <= max) return true;
      let size = 0;
      for (const _ of v) if (++size > max) return false;
      return size >= min;
    } };
  }
  if (type === 'integer') {
    check(keys.every(k => ['type', 'minimum', 'maximum'].includes(k)));
    const [min, max] = bounds(raw, 'minimum', 'maximum', Number.MIN_SAFE_INTEGER);
    return { schema, valid: v => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max };
  }
  check(type === 'boolean' && keys.length === 1);
  return { schema, valid: v => typeof v === 'boolean' };
}

function metadata(input: unknown): { mask: FieldMask; freeText: boolean; writable: boolean } {
  const { sensitivity, mask, freeText, writable, auditAccess } = record(input, ['sensitivity', 'mask', 'freeText', 'writable', 'auditAccess']);
  check(typeof sensitivity === 'string' && ['PUBLIC', 'INTERNAL', 'PII', 'RESTRICTED'].includes(sensitivity));
  check(typeof mask === 'string' && ['none', 'remove', 'redact_fixed', 'mask_email', 'mask_phone_last4'].includes(mask));
  check(typeof freeText === 'boolean' && typeof writable === 'boolean' && typeof auditAccess === 'boolean');
  check((sensitivity !== 'RESTRICTED' || mask === 'remove') && (!writable || mask === 'none'));
  return { mask: mask as FieldMask, freeText, writable };
}

export function compileStructure(
  input: unknown, desc: ActionDescription, effects: ReadonlyMap<string, ProtectionEffect>, fixed: string | undefined,
): Structure {
  const opts = record(input, ['version', 'contract']);
  const contract = record(opts.contract, ['name', 'version', 'schema', 'index']);
  check(contract.name === desc.resourceType && typeof opts.version === 'string' && /^[!-~]{1,128}$/.test(opts.version) &&
    opts.version === contract.version);
  const index = dataRecord(contract.index, 4096);
  check(index);
  const catalog = new Map(desc.typeFields.map(f => [f.name, f.type]));
  const ids = new Set<string>();
  const columns = new Map<string, string>();
  const roots = new Map<string, string>();
  let remaining = 8192;

  function visit(input: unknown, path: string, depth: number, hidden: boolean, writable: boolean): Node {
    check(--remaining >= 0);
    const raw = record(input, ['type', 'properties', 'required', 'additionalProperties', 'items', 'minItems', 'maxItems',
      'x-ak', 'anyOf', 'const', 'minimum', 'maximum', 'minLength', 'maxLength']);
    const meta = Object.hasOwn(raw, 'x-ak') ? metadata(raw['x-ak']) : undefined;
    const item = path.endsWith('[]');
    if (depth === 1 && !item) writable = meta?.writable ?? false;
    if (!item || meta) check((meta?.writable ?? false) === writable);
    const { 'x-ak': classification, ...body } = raw;
    if (raw.type === 'object' || raw.type === 'array') {
      check(!meta?.freeText && (!meta || meta.mask === 'none' || meta.mask === 'remove'));
      hidden ||= meta?.mask === 'remove';
      if (raw.type === 'array') {
        check(!item && path && Object.keys(body).every(k => ['type', 'items', 'minItems', 'maxItems'].includes(k)));
        const [min, max] = bounds(raw, 'minItems', 'maxItems');
        const child = visit(raw.items, path + '[]', depth, hidden, writable);
        return { kind: 'array', item: child, min, max,
          ...(child.output ? { output: Object.freeze({ ...body, items: child.output }) } : {}) };
      }
      check(depth < 2 && raw.additionalProperties === false && Object.keys(body).every(k =>
        ['type', 'properties', 'required', 'additionalProperties'].includes(k)));
      const props = dataRecord(raw.properties, 4096);
      check(props && props.size > 0);
      const names = Object.hasOwn(raw, 'required') ? dataArray(raw.required, props.size) : [];
      check(names && names.every(k => typeof k === 'string' && props.has(k)) && new Set(names).size === names.length);
      const children = new Map<string, Node>();
      const properties: Record<string, Schema> = Object.create(null);
      for (const [key, value] of props) {
        identifier(key);
        const child = visit(value, path ? path + '.' + key : key, depth + 1, hidden, writable);
        children.set(key, child);
        if (child.output) properties[key] = child.output;
      }
      // Decisions may omit any leaf. Required input fields are checked before projection.
      const output = Object.freeze({ type: 'object', properties: Object.freeze(properties), additionalProperties: false, required: Object.freeze([]) });
      return { kind: 'object', children, required: new Set(names as string[]), ...(path && !Object.keys(properties).length ? {} : { output }) };
    }

    check(meta && index);
    const field = record(index.get(path), ['path', 'id', 'column', 'type', 'meta']);
    index.delete(path);
    const { id, column, type } = field;
    identifier(id);
    check(field.path === path && !ids.has(id) && typeof type === 'string' && ['string', 'boolean', 'integer'].includes(type));
    ids.add(id);
    const root = path.split(/[.\[]/, 1)[0]!;
    check(typeof column === 'string' && /^[a-z_][a-z0-9_]{0,62}$/.test(column) &&
      (columns.get(column) ?? root) === root && (roots.get(root) ?? column) === column);
    columns.set(column, root);
    roots.set(root, column);
    const indexed = dataRecord(field.meta, 5);
    const classified = dataRecord(classification, 5);
    check(indexed && classified && [...classified].every(([key, value]) => indexed.get(key) === value));
    check(!hidden || meta.mask === 'remove');
    const visible = meta.mask !== 'remove';
    if (visible) {
      check(catalog.get(id) === type && desc.actionFields.includes(id) && writable === desc.writableFields.includes(id));
      catalog.delete(id);
    } else check(!catalog.has(id));
    const alternatives = Object.hasOwn(body, 'anyOf') ? dataArray(body.anyOf, 64) : [body];
    check(alternatives && (!Object.hasOwn(body, 'anyOf') || Object.keys(body).length === 1));
    const variants = alternatives.map(v => variant(v, type));
    check(variants.some(v => v.schema.type === type));
    const valid = (v: unknown) => variants.some(a => a.valid(v));
    const effect = effects.get(id);
    const masked = (visible && meta.mask !== 'none') || effect === 'mask';
    check(!meta.freeText || type === 'string');
    if (masked) {
      check(type === 'string' && !writable && id !== 'id' && column !== 'id' && !/(^|\.)id(?:\[\])?$/.test(path));
      check(!meta.freeText || (meta.mask !== 'mask_email' && meta.mask !== 'mask_phone_last4'));
      check(effect === 'mask' ? valid(fixed) : valid('***'));
      if (effect !== 'mask' && meta.mask !== 'redact_fixed') {
        check(variants.some(v => v.schema.type === 'string' && Object.keys(v.schema).length === 1));
      }
    }
    const schemas = variants.map(v => {
      if (!masked || v.schema.type === 'null') return v.schema;
      if (effect === 'mask' || meta.mask === 'redact_fixed') return Object.freeze({ type, const: effect === 'mask' ? fixed : '***' });
      return v.schema;
    });
    const output = schemas.length === 1 ? schemas[0]! : Object.freeze({ anyOf: Object.freeze(schemas) });
    return { kind: 'leaf', id, ...meta, valid, ...(visible && effect !== 'block' && effect !== 'remove' ? { output } : {}) };
  }

  const root = visit(contract.schema, '', 0, false, false);
  check(root.kind === 'object' && root.output && !index.size && !catalog.size);
  const schema = Object.freeze({ $schema: 'https://json-schema.org/draft/2020-12/schema', ...root.output }) as StructuredSchema;
  return { root, schema };
}
