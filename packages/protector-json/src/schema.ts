// outputSchemaOf (D1-01; 04 §2 "出力Schemaは削除後のoptional fieldやmask表現を明示").
// The JSON Schema (2020-12) of what projectRead can return for one read action: a closed object
// whose properties are the action's disclosable fields, all optional, each of its catalog type.
// The schema is derived from the compiled catalog, never from the input data.
import type { CompiledPolicy } from '@accesskit/core';
import { describeAction } from '@accesskit/core';

type PropertySchema =
  | { readonly type: 'string' }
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
  if (desc === undefined || desc.direction !== 'read') return undefined;
  const types = new Map(desc.typeFields.map((f) => [f.name, f.type]));
  const properties: Record<string, PropertySchema> = {};
  for (const name of desc.actionFields) {
    const type = types.get(name);
    if (type === undefined) return undefined; // not reachable for a compiled catalog
    properties[name] = Object.freeze(type === 'integer' ? { type, minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER } : { type });
  }
  return Object.freeze({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    properties: Object.freeze(properties),
    required: Object.freeze([]),
  });
}
