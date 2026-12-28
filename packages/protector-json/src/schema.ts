// Output schemas (D1-01, D1-02; 04 §2 "出力Schemaは削除後のoptional fieldやmask表現を明示") and
// write input schemas (D1-03; 04 §2 "write DTOは別Schemaと許可fieldで検査する").
// The JSON Schema (2020-12) of what a read can return: a closed object whose properties are the
// action's disclosable fields, all optional, each of its catalog type. After a protection profile
// (profile.ts) removed and blocked fields are gone and masked fields are the constant mask text.
// Schemas are derived from the compiled catalog and the profile, never from the input data.
import type { ActionDescription, CompiledPolicy } from '@accesskit-js/core';
import { describeAction } from '@accesskit-js/core';

export type PropertySchema =
  | { readonly type: 'string' }
  | { readonly type: 'string'; readonly const: string }
  | { readonly type: 'boolean' }
  | { readonly type: 'integer'; readonly minimum: number; readonly maximum: number };

export interface OutputSchema {
  readonly $schema: 'https://json-schema.org/draft/2020-12/schema';
  readonly type: 'object';
  readonly additionalProperties: false;
  readonly properties: Readonly<Record<string, PropertySchema>>;
  readonly required: readonly string[];
}

/** The output schema of `action` on `resourceType`; undefined unless it is a registered read action. */
export function outputSchemaOf(compiled: CompiledPolicy, resourceType: string, action: string): OutputSchema | undefined {
  const desc = describeAction(compiled, resourceType, action);
  return desc === undefined || desc.direction !== 'read' ? undefined : readSchemaOf(desc);
}

/** The schema of a read action's projection (no profile applied). */
export function readSchemaOf(desc: ActionDescription): OutputSchema {
  return Object.freeze({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    properties: propertiesOf(desc),
    required: Object.freeze([]),
  });
}

/** The input schema of a write action: a closed, non-empty object of its writable fields. */
export interface WriteSchema extends OutputSchema {
  readonly minProperties: 1;
}

/**
 * The input schema of `action` on `resourceType`: the action's fields (hard-prohibited ones never
 * included), all optional, at least one, each of its catalog type. Undefined unless it is a
 * registered write action. A decision may allow fewer fields (validateWrite: FIELD_NOT_ALLOWED);
 * strings must also be well-formed Unicode, which JSON Schema does not express.
 */
export function writeSchemaOf(compiled: CompiledPolicy, resourceType: string, action: string): WriteSchema | undefined {
  const desc = describeAction(compiled, resourceType, action);
  if (desc === undefined || desc.direction !== 'write') return undefined;
  return Object.freeze({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    properties: propertiesOf(desc),
    required: Object.freeze([]),
    minProperties: 1,
  });
}

function propertiesOf(desc: ActionDescription): Readonly<Record<string, PropertySchema>> {
  const types = new Map(desc.typeFields.map((f) => [f.name, f.type]));
  const properties: Record<string, PropertySchema> = {};
  for (const name of desc.actionFields) {
    const type = types.get(name);
    if (type === undefined) continue; // not reachable: action fields are type fields in a compiled catalog
    properties[name] = Object.freeze(
      type === 'integer' ? { type, minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER } : type === 'boolean' ? { type: 'boolean' } : { type: 'string' },
    );
  }
  return Object.freeze(properties);
}

/**
 * True if `value` (a flat object of primitives) conforms to `schema`: only listed properties, each
 * of its type, within its range or equal to its constant. Required properties are present.
 */
export function conforms(schema: OutputSchema, value: Readonly<Record<string, unknown>>): boolean {
  for (const name of schema.required) if (!Object.hasOwn(value, name)) return false;
  for (const name of Object.keys(value)) {
    const p = Object.hasOwn(schema.properties, name) ? schema.properties[name] : undefined;
    const v = value[name];
    if (p === undefined) return false;
    if (p.type === 'string') {
      if (typeof v !== 'string' || ('const' in p && v !== p.const)) return false;
    } else if (p.type === 'boolean') {
      if (typeof v !== 'boolean') return false;
    } else if (!Number.isSafeInteger(v) || (v as number) < p.minimum || (v as number) > p.maximum) return false;
  }
  return true;
}
