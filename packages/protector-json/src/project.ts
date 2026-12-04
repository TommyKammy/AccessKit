// projectRead (D1-01; 04 §2 steps 1-2; ADR-005, ADR-025; INV-09).
// Builds a new flat object that holds exactly the allowed fields of one resource, from the values
// the host read for the same row it authorized. Nothing of the source object is reused: the
// result holds only primitives copied from own data properties, in a fresh frozen object.
//
// Checks, in order (the first that applies decides; nothing is ever thrown):
//   1 the decision is an allow                                    NOT_ALLOWED
//   2 the decision belongs to this compiled policy, and its action is a registered read
//                                                                 BINDING_MISMATCH
//   3 the source is a plain record of own data properties, keys within the type's catalog fields
//                                                                 INVALID_SOURCE
//   4 the source is the resource the decision was made for (type, id, tenant, version)
//                                                                 BINDING_MISMATCH
//   5 every allowed field present has its catalog type (well-formed strings, safe integers)
//                                                                 INVALID_SOURCE
// An allowed field the source does not have is left out (the output schema makes every field
// optional); a field that is not allowed is never read, never typed and never output.
import type { AttributeType, AuthorizationDecision, CatalogRef, CompiledPolicy, PolicyRef } from '@accesskit/core';
import { describeAction } from '@accesskit/core';

/** The values the host read for one resource: catalog field name -> value (no other keys). */
export interface FieldSource {
  type: string;
  id: string;
  tenantId: string;
  version: string;
  values: Readonly<Record<string, unknown>>;
}

export type FlatDto = Readonly<Record<string, string | number | boolean>>;

export const PROJECTION_ERROR_CODES: readonly ['NOT_ALLOWED', 'BINDING_MISMATCH', 'INVALID_SOURCE'] = Object.freeze([
  'NOT_ALLOWED',
  'BINDING_MISMATCH',
  'INVALID_SOURCE',
] as const);
export type ProjectionErrorCode = (typeof PROJECTION_ERROR_CODES)[number];

export type ProjectionResult =
  | { readonly status: 'ok'; readonly dto: FlatDto }
  | { readonly status: 'error'; readonly reasonCode: ProjectionErrorCode };

const SOURCE_KEYS = ['type', 'id', 'tenantId', 'version', 'values'] as const;
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

const fail = (reasonCode: ProjectionErrorCode): ProjectionResult => Object.freeze({ status: 'error', reasonCode });

/**
 * Projects the fields `decision` allows out of `source`. `decision` must be the allow that
 * `authorize(compiled, …)` returned for this very resource version, and `source.values` must come
 * from the same row the decision's snapshot was made from (the host must not read it again).
 */
export function projectRead(compiled: CompiledPolicy, decision: AuthorizationDecision, source: FieldSource): ProjectionResult {
  try {
    return project(compiled, decision, source);
  } catch {
    // Only host-supplied objects can throw here (a Proxy trap, a revoked Proxy).
    return fail('INVALID_SOURCE');
  }
}

function project(compiled: CompiledPolicy, decision: AuthorizationDecision, source: FieldSource): ProjectionResult {
  // 1. Allow only.
  if (typeof decision !== 'object' || decision === null || decision.outcome !== 'allow') return fail('NOT_ALLOWED');
  const allowedIn: unknown = decision.fields;
  const ev = decision.evidence;
  if (!Array.isArray(allowedIn) || typeof ev !== 'object' || ev === null || ev.outcome !== 'allow') return fail('NOT_ALLOWED');

  // 2. Same compiled policy (refs, provider, tenant) and a registered read action of its catalog.
  if (
    !samePolicyRef(ev.policyRef, compiled.policyRef) ||
    !sameCatalogRef(ev.catalogRef, compiled.catalogRef) ||
    ev.providerVersion !== compiled.providerVersion ||
    ev.tenantId !== compiled.tenantId
  ) {
    return fail('BINDING_MISMATCH');
  }
  const desc = describeAction(compiled, ev.resourceType, ev.action);
  if (desc === undefined || desc.direction !== 'read') return fail('BINDING_MISMATCH');
  const allowed = new Set<string>();
  for (const f of allowedIn as unknown[]) {
    if (typeof f !== 'string' || allowed.has(f) || !desc.actionFields.includes(f)) return fail('BINDING_MISMATCH');
    allowed.add(f);
  }

  // 3. The source and its values: plain records of own, enumerable data properties only. Accessors
  //    are rejected without being called; keys outside the type's catalog fields reject the whole.
  const src = dataRecord(source, SOURCE_KEYS.length);
  if (src === undefined || SOURCE_KEYS.some((k) => !src.has(k))) return fail('INVALID_SOURCE'); // at most 5 keys, all 5 present
  const types = new Map<string, AttributeType>(desc.typeFields.map((f) => [f.name, f.type]));
  const values = dataRecord(src.get('values'), types.size);
  if (values === undefined) return fail('INVALID_SOURCE');
  for (const key of values.keys()) if (!types.has(key)) return fail('INVALID_SOURCE');

  // 4. The resource the decision was made for.
  if (
    src.get('type') !== ev.resourceType ||
    src.get('id') !== ev.resourceId ||
    src.get('tenantId') !== ev.tenantId ||
    src.get('version') !== ev.resourceVersion
  ) {
    return fail('BINDING_MISMATCH');
  }

  // 5. A new tree in the action's field order: allowed fields that are present, each type-checked.
  const dto: Record<string, string | number | boolean> = Object.create(null);
  for (const name of desc.actionFields) {
    if (!allowed.has(name) || !values.has(name)) continue;
    const v = scalarOf(values.get(name), types.get(name) as AttributeType);
    if (v === undefined) return fail('INVALID_SOURCE');
    dto[name] = v;
  }
  return Object.freeze({ status: 'ok', dto: Object.freeze(dto) });
}

/**
 * Own properties of a plain object (prototype Object.prototype or null) as a Map, if every key is
 * a string and every property an enumerable data property; at most `max` keys. Else undefined.
 */
function dataRecord(value: unknown, max: number): Map<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return undefined;
  const keys = Reflect.ownKeys(value);
  if (keys.length > max) return undefined;
  const out = new Map<string, unknown>();
  for (const key of keys) {
    if (typeof key !== 'string') return undefined;
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (d === undefined || !('value' in d) || d.enumerable !== true) return undefined;
    out.set(key, d.value);
  }
  return out;
}

/** The value as an output scalar of `type`, or undefined. No conversion other than -0 to 0. */
function scalarOf(v: unknown, type: AttributeType): string | number | boolean | undefined {
  switch (type) {
    case 'string':
      return typeof v === 'string' && !LONE_SURROGATE.test(v) ? v : undefined;
    case 'integer':
      return Number.isSafeInteger(v) ? (v as number) + 0 : undefined;
    case 'boolean':
      return typeof v === 'boolean' ? v : undefined;
    default:
      return undefined;
  }
}

function samePolicyRef(a: PolicyRef | undefined, b: PolicyRef): boolean {
  return typeof a === 'object' && a !== null && a.id === b.id && a.revision === b.revision && a.digest === b.digest && a.semanticsVersion === b.semanticsVersion;
}

function sameCatalogRef(a: CatalogRef | undefined, b: CatalogRef): boolean {
  return typeof a === 'object' && a !== null && a.id === b.id && a.revision === b.revision && a.digest === b.digest;
}
