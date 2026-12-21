import {
  Kind, OptionalKind, ReadonlyKind, Type, type TArray, type TIntersect, type TObject,
  type TOptional, type TProperties, type TReadonly, type TReadonlyOptional,
  type TRegExp, type TSchema, type TString, type TUnion,
} from '@sinclair/typebox';
import { check, copy, keys, normalize, restoreString, scalarType, stripAkMeta, validationString, type AkFieldMeta, type FieldType } from './schema.js';

export interface FieldMapping {
  readonly path: string;
  readonly id: string;
  readonly column: string;
}

export interface ResourceContractDefinition<T extends TObject> {
  readonly name: string;
  readonly version: string;
  readonly tenantColumn: string;
  readonly versionColumn: string;
  readonly readSchema: T;
  readonly fieldMappings: readonly FieldMapping[];
}

export interface CompiledField extends FieldMapping {
  readonly meta: Required<AkFieldMeta>;
  readonly type: FieldType;
}

// Type.String does not encode its options in TString. Model both validation
// shapes at every depth while keeping the property modifiers used by Static.
type ValidationObject<P extends TProperties> = TObject<{ [K in keyof P]: ValidationNode<P[K]> }>;
type ValidationNode<T extends TSchema> =
  T extends TReadonlyOptional<infer S> ? TReadonlyOptional<ValidationShape<S>> :
  T extends TOptional<infer S> ? TOptional<ValidationShape<S>> :
  T extends TReadonly<infer S> ? TReadonly<ValidationShape<S>> :
  ValidationShape<T>;

// Explicitly exclude keys from the other branch. TypeBox's open option bag
// would otherwise turn a missing property into any before narrowing by Kind.
type PatternCheck = TIntersect<[TString, TRegExp]>;
type ValidationString =
  | (TString & { allOf?: never; unevaluatedProperties?: never })
  | (PatternCheck & {
      type?: never; pattern?: never; minLength?: never; maxLength?: never;
      format?: never; contentEncoding?: never; contentMediaType?: never;
    });
type ValidationShape<T extends TSchema> = (
  T extends TString | PatternCheck ? ValidationString :
  T extends TObject<infer P> ? ValidationObject<P> :
  T extends TArray<infer Item> ? TArray<ValidationNode<Item>> :
  T extends TUnion<infer Members> ? TUnion<{ [K in keyof Members]: ValidationNode<Members[K]> }> :
  T
) & (T extends { readonly 'x-ak': infer Meta } ? { readonly 'x-ak': Meta } : unknown);

export interface CompiledResourceContract<T extends TObject> {
  readonly name: string;
  readonly version: string;
  readonly tenantColumn: string;
  readonly versionColumn: string;
  readonly index: Readonly<Record<string, CompiledField>>;
  readonly catalogFields: readonly { readonly name: string; readonly type: FieldType }[];
  readonly readFields: readonly string[];
  readonly writeFields: readonly string[];
  readonly writableKeys: readonly string[];
  /** Internal plain data for a structured protection profile. Never publish as a client schema. */
  readonly readProtection: {
    readonly name: string;
    readonly version: string;
    readonly schema: Readonly<Record<string, unknown>>;
    readonly index: Readonly<Record<string, CompiledField>>;
  };
  readonly readSchema: ValidationObject<T['properties']>;
  readonly patchSchema: TObject;
  readonly listEnvelopeSchema: TObject;
  readonly publicSchemas: Readonly<Record<'read' | 'patch' | 'list', Record<string, unknown>>>;
}

const reserved = new Set(['__proto__', 'constructor', 'prototype', 'all', 'manage', 'x-ak']);
const managed = new Set(['operationId', 'expectedVersion', 'patch', 'tenant', 'tenantId', 'tenant_id', 'version']);

function identifier(value: string): void {
  check(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value) && !reserved.has(value),
    'Invalid identifier');
}

function column(value: string): void {
  check(typeof value === 'string' && /^[a-z_][a-z0-9_]{0,62}$/.test(value) && !reserved.has(value),
    'Invalid column');
}

function mappings(def: ResourceContractDefinition<TObject>): Map<string, FieldMapping> {
  const { fieldMappings, tenantColumn, versionColumn } = def;
  column(tenantColumn);
  column(versionColumn);
  check(tenantColumn !== versionColumn, 'Overlapping system columns');
  check(Array.isArray(fieldMappings), 'Missing field mappings');
  const paths = new Map<string, FieldMapping>();
  const ids = new Set<string>();
  const columns = new Map<string, string>();
  const roots = new Map<string, string>();
  for (const mapping of fieldMappings) {
    keys(mapping, ['path', 'id', 'column']);
    const { path, id, column: db } = mapping;
    identifier(id);
    column(db);
    check(typeof path === 'string' && !managed.has(id) && id !== tenantColumn && id !== versionColumn &&
      !managed.has(db) && db !== tenantColumn && db !== versionColumn,
      'Reserved mapping');
    check(!paths.has(path) && !ids.has(id), 'Duplicate field mapping');
    // One physical column per replacement root. Sibling leaves share the same JSON value.
    const root = path.split(/[.\[]/, 1)[0]!;
    check((columns.get(db) ?? root) === root && (roots.get(root) ?? db) === db, 'Ambiguous column mapping');
    paths.set(path, { path, id, column: db });
    ids.add(id);
    columns.set(db, root);
    roots.set(root, db);
  }
  return paths;
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

// JSON Schema counts code points. TypeBox checks minLength/maxLength in UTF-16 units.
// Adapt only the TypeBox validation tree, keeping ordinary bounds for JSON and protection.
function forTypeBox(node: TSchema): TSchema {
  switch (node[Kind]) {
    case 'Object':
      return { ...node, properties: Object.fromEntries(Object.entries<TSchema>(node.properties)
        .map(([key, child]) => [key, forTypeBox(child)])) };
    case 'Array': return { ...node, items: forTypeBox(node.items) };
    case 'Union': return { ...node, anyOf: node.anyOf.map(forTypeBox) };
    case 'String': return validationString(node);
    default: return node;
  }
}

function boundedScalar(node: TSchema): TSchema {
  return node[Kind] === 'Integer'
    ? { minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER, ...node }
    : { ...node };
}

interface Branch {
  internal: TSchema;
  visible?: TSchema;
}

export function defineResourceContract<T extends TObject>(
  definition: ResourceContractDefinition<T>,
): CompiledResourceContract<T> {
  keys(definition, ['name', 'version', 'tenantColumn', 'versionColumn', 'readSchema', 'fieldMappings']);
  const { name, version, tenantColumn, versionColumn, readSchema: source } = definition;
  identifier(name);
  check(typeof version === 'string' && /^[!-~]{1,128}$/.test(version), 'Invalid resource version');
  check(source[Kind] === 'Object' && !source[OptionalKind] && !Object.hasOwn(source, 'x-ak'), 'Invalid root');
  const remaining = mappings(definition);
  const leaves: CompiledField[] = [];
  const writeProps: TProperties = {};

  // Walk both trees together. A parent never supplies classification or a grant to a leaf.
  function visit(input: TSchema, path: string, depth: number, writable: boolean, hidden: boolean): Branch {
    // Re-enter through the same scalar checks as a fresh definition, including union members.
    const node = input[Kind] === 'Union' && Array.isArray(input.anyOf)
      ? { ...input, anyOf: input.anyOf.map(restoreString) } : restoreString(input);
    const item = path.endsWith('[]');
    const meta = Object.hasOwn(node, 'x-ak') ? normalize(node['x-ak']) : undefined;
    if (item) check(!node[OptionalKind], 'Optional array element at ' + path);
    if (!item || meta) check((meta?.writable ?? false) === writable, 'Conflicting writable flag at ' + path);
    hidden ||= meta?.mask === 'remove';
    if (node[Kind] !== 'Object' && node[Kind] !== 'Array') {
      check(meta, 'Unclassified leaf at ' + path);
      const type = scalarType(node);
      check(type === 'string' || (!meta.freeText && (meta.mask === 'none' || meta.mask === 'remove')),
        'String protection required at ' + path);
      const mapping = remaining.get(path);
      check(mapping, 'Missing field mapping at ' + path);
      remaining.delete(path);
      check(!writable || (mapping.id !== 'id' && mapping.column !== 'id'), 'Writable identifier');
      // A removed parent also removes its descendants from the projection ceiling.
      const effective = hidden ? { ...meta, mask: 'remove' as const } : meta;
      leaves.push({ ...mapping, type, meta: effective });
      const internal: TSchema = { ...boundedScalar(node), 'x-ak': effective };
      if (node[Kind] === 'Union') internal.anyOf = node.anyOf.map(boundedScalar);
      return hidden ? { internal } : { internal, visible: internal };
    }
    check(!meta?.freeText && (!meta || meta.mask === 'none' || meta.mask === 'remove'),
      'Unsupported container protection at ' + path);
    const options = meta ? { 'x-ak': meta } : {};
    const wrap = (child: TSchema) => {
      const value = node[ReadonlyKind] ? Type.Readonly(child) : child;
      return node[OptionalKind] ? Type.Optional(value) : value;
    };
    if (node[Kind] === 'Array') {
      keys(node, ['type', 'items', 'x-ak', 'minItems', 'maxItems']);
      check(!item && node.type === 'array', 'Unsupported array at ' + path);
      const { minItems = 0, maxItems = Number.MAX_SAFE_INTEGER } = node;
      check(Number.isSafeInteger(minItems) && Number.isSafeInteger(maxItems) &&
        minItems >= 0 && maxItems >= minItems, 'Invalid array bounds');
      const child = visit(node.items, path + '[]', depth, writable, hidden);
      const array = (items: TSchema) => wrap({ ...node, ...options, items });
      return child.visible ? { internal: array(child.internal), visible: array(child.visible) }
        : { internal: array(child.internal) };
    }

    keys(node, ['type', 'properties', 'required', 'additionalProperties', 'x-ak']);
    check(depth < 2 && node.type === 'object' && (node.additionalProperties === undefined || node.additionalProperties === false),
      'Open or too deep object at ' + path);
    check(Object.getPrototypeOf(node.properties) === Object.prototype || Object.getPrototypeOf(node.properties) === null,
      'Invalid property dictionary');
    const props: TProperties = {};
    const visible: TProperties = {};
    for (const [key, child] of Object.entries<TSchema>(node.properties)) {
      identifier(key);
      check(!managed.has(key) && key !== tenantColumn && key !== versionColumn,
        'Reserved field name ' + key);
      const mayWrite = depth === 0 ? child['x-ak']?.writable === true : writable;
      check(!mayWrite || key !== 'id', 'Writable identifier');
      const branch = visit(child, path ? path + '.' + key : key, depth + 1, mayWrite, hidden);
      props[key] = branch.internal;
      if (branch.visible) visible[key] = branch.visible;
      if (depth === 0 && mayWrite) writeProps[key] = Type.Optional(branch.internal);
    }
    check(Object.keys(props).length, 'Empty object at ' + path);
    const object = (children: TProperties) => wrap(Type.Object(children, { ...options, additionalProperties: false }));
    const internal = object(props);
    check(JSON.stringify(node.required) === JSON.stringify(internal.required), 'Inconsistent required fields at ' + path);
    return Object.keys(visible).length ? { internal, visible: object(visible) } : { internal };
  }

  const { internal, visible } = visit(source, '', 0, false, false);
  check(remaining.size === 0, 'Unknown field mapping');
  check(visible, 'No visible fields');
  const fields = leaves.filter(field => field.meta.mask !== 'remove');
  const opaque = Type.String({ minLength: 1, maxLength: 256, pattern: '^[!-~]+$' });
  const patchSchema = Type.Object({
    operationId: opaque, expectedVersion: opaque,
    patch: Type.Object(writeProps, { minProperties: 1, additionalProperties: false }),
  }, { additionalProperties: false });
  const list = (schema: TSchema) => Type.Object({
    items: Type.Array(schema), nextCursor: Type.Optional(Type.String({ minLength: 1 })),
  }, { additionalProperties: false });
  const readSchema = forTypeBox(internal) as ValidationObject<T['properties']>;
  const index = Object.fromEntries(leaves.map(field => [field.path, field]));
  return freeze({
    name, version, tenantColumn, versionColumn, index,
    readProtection: { name, version, schema: copy(internal, true) as Record<string, unknown>, index },
    catalogFields: fields.map(({ id, type }) => ({ name: id, type })),
    readFields: fields.map(field => field.id),
    writeFields: fields.filter(field => field.meta.writable).map(field => field.id),
    writableKeys: Object.keys(writeProps),
    readSchema, patchSchema: forTypeBox(patchSchema) as TObject, listEnvelopeSchema: list(readSchema),
    publicSchemas: { read: stripAkMeta(visible), patch: stripAkMeta(patchSchema), list: stripAkMeta(list(visible)) },
  });
}
