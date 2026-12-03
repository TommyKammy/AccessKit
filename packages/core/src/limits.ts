// Limits and identifier rules of strict/1 (docs/04 §5, contracts/11 §1.3, policy.schema.json).
// The schema enforces counts and identifier shapes; the values here cover what it cannot.

/** Compact JSON of the policy, UTF-8 (04 §5). */
export const MAX_POLICY_BYTES: number = 64 * 1024;
/** grants + mandatoryDenies (04 §5). Each list is capped at 256 by the schema; the sum is not. */
export const MAX_RULES = 256;
/** Scalar condition strings, UTF-8 (04 §5). The schema's maxLength counts code points. */
export const MAX_SCALAR_BYTES = 2048;
/** PolicyRef/CatalogRef digest and provider version: opaque, visible ASCII, bounded. */
export const MAX_OPAQUE_LENGTH = 256;

/** Roles of one principal in an authorization request (unregistered ones included). */
export const MAX_PRINCIPAL_ROLES = 256;
/** Keys of resource.attributes. The catalog allows at most 64 attributes per resource type. */
export const MAX_RESOURCE_ATTRIBUTES = 64;

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const RESERVED = new Set(['__proto__', 'constructor', 'prototype', 'all', 'manage']);
const OPAQUE = /^[\x21-\x7e]+$/;

/** Same rule as `$defs/identifier` in policy.schema.json and catalog.schema.json. */
export function isIdentifier(v: unknown): v is string {
  return typeof v === 'string' && IDENTIFIER.test(v) && !RESERVED.has(v);
}

/** Non-empty visible ASCII (no spaces or control characters), at most MAX_OPAQUE_LENGTH. */
export function isOpaqueToken(v: unknown): v is string {
  return typeof v === 'string' && v.length <= MAX_OPAQUE_LENGTH && OPAQUE.test(v);
}

/** Positive safe integer, as `revision` in both schemas. */
export function isRevision(v: unknown): v is number {
  return Number.isSafeInteger(v) && (v as number) >= 1;
}
