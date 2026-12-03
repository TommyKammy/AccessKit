// Closed value sets of the strict/1 contract (contracts/11 §1), as frozen runtime constants.
// test/contract.typetest.ts checks that each list covers its type exactly.
import type { AttributeType, Condition, PrincipalKind, ReasonCode } from './contract.js';

export const SCHEMA_VERSION: 1 = 1;
export const CATALOG_VERSION: 1 = 1;
export const SEMANTICS_VERSION: 'strict/1' = 'strict/1';

export const PRINCIPAL_KINDS: readonly PrincipalKind[] = Object.freeze(['human', 'service'] as const);

export const CONDITION_OPS: readonly Condition['op'][] = Object.freeze(['eq', 'in', 'eqPrincipalId'] as const);

export const ATTRIBUTE_TYPES: readonly AttributeType[] = Object.freeze(['string', 'boolean', 'integer'] as const);

export const REASON_CODES: readonly ReasonCode[] = Object.freeze([
  'TENANT_MISMATCH',
  'INACTIVE',
  'STALE_CONTEXT',
  'MANDATORY_DENY',
  'NO_GRANT',
  'INVALID_INPUT',
  'INVALID_POLICY',
  'UNSUPPORTED',
  'PROVIDER_ERROR',
  'LIMIT_EXCEEDED',
] as const);
