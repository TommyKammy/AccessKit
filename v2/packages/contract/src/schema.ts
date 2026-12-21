import { Type, type TObject, type TProperties, type TSchema } from '@sinclair/typebox';

export type SensitivityLevel = 'PUBLIC' | 'INTERNAL' | 'PII' | 'RESTRICTED';

export type StructuredMaskStrategy =
  | 'none'
  | 'redact_fixed'
  | 'mask_email'
  | 'mask_phone_last4'
  | 'remove';

export interface AkFieldMeta {
  readonly sensitivity: SensitivityLevel;
  /** true の場合、権限不足時または MCP チャネル時に Presidio 動的DLPの対象になる */
  readonly freeText?: boolean;
  /** 構造化保護時の既定マスク方式（省略時は sensitivity に応じた安全な既定値を使用） */
  readonly mask?: StructuredMaskStrategy;
  /** true の場合、この項目を原文閲覧・マスクした際に監査イベントへ記録 */
  readonly auditAccess?: boolean;
  /** Write 時に外部入力を受け付けてよいか（未指定は false = 読み取り専用） */
  readonly writable?: boolean;
  /** PostgreSQL カラム名（DTO フィールド名と異なる場合のみ指定） */
  readonly dbColumn?: string;
}

export const AK_META_KEY = 'x-ak' as const;

export type TWithAkMeta<T extends TSchema> = T & {
  readonly [AK_META_KEY]: AkFieldMeta;
};

export function akField<T extends TSchema>(
  schema: T,
  meta: AkFieldMeta,
): TWithAkMeta<T> {
  const defaultMask: StructuredMaskStrategy =
    meta.mask ??
    (meta.sensitivity === 'RESTRICTED'
      ? 'remove'
      : meta.sensitivity === 'PII'
        ? 'redact_fixed'
        : 'none');

  return {
    ...schema,
    [AK_META_KEY]: Object.freeze({
      ...meta,
      freeText: meta.freeText ?? false,
      mask: defaultMask,
      auditAccess: meta.auditAccess ?? (meta.sensitivity === 'PII' || meta.sensitivity === 'RESTRICTED'),
      writable: meta.writable ?? false,
    }),
  };
}

export interface CompiledFieldEntry {
  readonly path: string;
  readonly meta: Required<Pick<AkFieldMeta, 'sensitivity' | 'freeText' | 'mask' | 'auditAccess' | 'writable'>> & {
    readonly dbColumn?: string;
  };
}

export interface CompiledSchemaIndex {
  /** Includes unclassified containers and array items for descendant authorization. */
  readonly nestedPaths: readonly string[];
  readonly fields: ReadonlyMap<string, CompiledFieldEntry>;
  /** Top-level PATCH keys. Descendant metadata is available in fields. */
  readonly writableFields: ReadonlySet<string>;
  readonly freeTextPaths: readonly string[];
  readonly restrictedPaths: readonly string[];
}

const MAX_NESTING_DEPTH = 2;

// Only scalar schemas and unions of scalars may be projected as opaque leaves.
function isScalarVariant(schema: TSchema): boolean {
  if (schema.allOf !== undefined || schema.oneOf !== undefined) return false;
  if (schema.anyOf !== undefined) {
    return Array.isArray(schema.anyOf) && schema.anyOf.length > 0 && schema.anyOf.every(isScalarVariant);
  }
  return ['string', 'number', 'integer', 'boolean', 'null'].includes(schema.type);
}

export function compileSchemaIndex(root: TObject): CompiledSchemaIndex {
  const nestedPaths: string[] = [];
  const fields = new Map<string, CompiledFieldEntry>();
  const writableFields = new Set<string>();
  const freeTextPaths: string[] = [];
  const restrictedPaths: string[] = [];

  function walk(node: TSchema, prefix: string, depth: number, replacement?: boolean, arrayItem = false): void {
    if (depth > MAX_NESTING_DEPTH) {
      throw new Error(`AccessKit MVP constraint violation: depth > ${MAX_NESTING_DEPTH} at "${prefix}"`);
    }

    if (node.allOf !== undefined || node.oneOf !== undefined || node.patternProperties !== undefined) {
      throw new Error(`AccessKit contract error: unsupported composite schema at "${prefix}"`);
    }

    if (depth > 1 || arrayItem) nestedPaths.push(prefix);
    const nodeMeta = (node as Partial<TWithAkMeta<TSchema>>)[AK_META_KEY];

    // A PATCH key replaces its entire value, including omitted children.
    // Unclassified array-item containers are structural; every named field
    // and every classified item must agree with the replacement root.
    if (replacement !== undefined && (!arrayItem || nodeMeta) &&
        (nodeMeta?.writable === true) !== replacement) {
      throw new Error(`AccessKit contract error: conflicting writable flag at "${prefix}"`);
    }
    const replacing = replacement ?? (nodeMeta?.writable === true);
    if (depth === 1 && !arrayItem && replacing) writableFields.add(prefix);

    if (node.type === 'object' && node.properties) {
      if (prefix && nodeMeta) {
        register(prefix, nodeMeta);
      }
      for (const [key, child] of Object.entries<TSchema>(node.properties)) {
        const nextPath = prefix ? `${prefix}.${key}` : key;
        walk(child, nextPath, depth + 1, depth === 0 ? undefined : replacing);
      }
      return;
    }

    if (node.type === 'array' && node.items) {
      if (prefix && nodeMeta) {
        register(prefix, nodeMeta);
      }
      const itemSchema = node.items as TSchema;
      walk(itemSchema, `${prefix}[]`, depth, replacing, true);
      return;
    }

    if (!isScalarVariant(node)) {
      const kind = node.anyOf === undefined ? 'leaf' : 'union';
      throw new Error(`AccessKit contract error: unsupported ${kind} at "${prefix}" (scalar variants only)`);
    }
    if (!nodeMeta) {
      throw new Error(`AccessKit contract error: missing x-ak classification on leaf field "${prefix}"`);
    }
    register(prefix, nodeMeta);
  }

  function register(path: string, meta: AkFieldMeta): void {
    const normalized: CompiledFieldEntry['meta'] = Object.freeze({
      sensitivity: meta.sensitivity,
      freeText: meta.freeText ?? false,
      mask: meta.mask ?? 'none',
      auditAccess: meta.auditAccess ?? false,
      writable: meta.writable ?? false,
      dbColumn: meta.dbColumn,
    });
    fields.set(path, Object.freeze({ path, meta: normalized }));
    if (normalized.freeText) freeTextPaths.push(path);
    if (normalized.sensitivity === 'RESTRICTED') restrictedPaths.push(path);
  }

  walk(root, '', 0);

  return Object.freeze({
    fields,
    nestedPaths: Object.freeze(nestedPaths),
    writableFields,
    freeTextPaths: Object.freeze(freeTextPaths),
    restrictedPaths: Object.freeze(restrictedPaths),
  });
}

export function stripAkMeta<T extends TSchema>(schema: T): Record<string, unknown> {
  const clone = structuredClone(schema) as Record<string, unknown>;
  const strip = (obj: unknown): void => {
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      obj.forEach(strip);
      return;
    }
    const rec = obj as Record<string, unknown>;
    delete rec[AK_META_KEY];
    for (const v of Object.values(rec)) strip(v);
  };
  strip(clone);
  return clone;
}

// Keep the read schema intact. Replacement objects, including array items,
// must reject properties that have no field metadata.
function patchValue(schema: TSchema): TSchema {
  if (schema.type === 'array') return { ...schema, items: patchValue(schema.items) };
  if (schema.type !== 'object') return schema;
  const properties = Object.fromEntries(
    Object.entries<TSchema>(schema.properties).map(([key, child]) => [key, patchValue(child)]),
  );
  return { ...schema, properties, additionalProperties: false };
}

export function derivePatchSchema<T extends TProperties>(
  root: TObject<T>,
  writableFields: ReadonlySet<string>,
  extraRequired: TProperties = {},
): TObject {
  const patchProps: TProperties = { ...extraRequired };
  for (const key of writableFields) {
    if (Object.hasOwn(extraRequired, key)) {
      throw new Error(`AccessKit contract error: required PATCH field "${key}" cannot be writable`);
    }
    patchProps[key] = Type.Optional(patchValue(root.properties[key]!));
  }
  return Type.Object(patchProps, { additionalProperties: false });
}
