// protectRead (D1-02; 04 §2 steps 3-5; contracts/11 §3; ADR-005, ADR-026; INV-09, INV-10).
// projectRead (D1-01) -> protection profile -> final schema check -> UTF-8 bytes under the byte
// limit -> a sealed ProtectedResponse. The bytes are fixed inside the package; the response hands
// out a fresh copy on every call and holds no reference to the decision, the source or the DTO.
//
// Results (first that applies; never throws):
//   error   INVALID_PROFILE   the protection did not come from compileProtectionProfile
//   error   NOT_ALLOWED / BINDING_MISMATCH / INVALID_SOURCE   from projectRead
//   error   PROFILE_MISMATCH  the decision is for another resource type or action than the profile
//   blocked BLOCKED_FIELD     an allowed, present field has a block rule (whole response withheld)
//   error   OUTPUT_INVALID    the protected object does not conform to the profile's schema
//   error   LIMIT_EXCEEDED    the UTF-8 bytes exceed maxOutputBytes (counted before serializing, nothing truncated)
//   protected                 the sealed response
import type { AuthorizationDecision } from '@accesskit/core';
import type { CompiledProtection } from './profile.js';
import { protectionOf } from './profile.js';
import type { FieldSource } from './project.js';
import { projectRead } from './project.js';
import type { OutputSchema } from './schema.js';
import { conforms } from './schema.js';
import { encodeUtf8, jsonUtf8Length } from './utf8.js';

/** contracts/11 §3. */
export interface ProtectionEvidence {
  profileId: string;
  revision: number;
  outcome: 'allow' | 'redact';
  detectorVersions: readonly string[];
  findingCount: number;
}

/** contracts/11 §3: the only thing a host sends. copyBytes() returns a defensive copy each time. */
export interface ProtectedResponse {
  contentType: 'application/json' | 'text/plain';
  copyBytes(): Uint8Array;
  evidence: Readonly<ProtectionEvidence>;
}

export const PROTECTION_ERROR_CODES: readonly [
  'INVALID_PROFILE', 'NOT_ALLOWED', 'BINDING_MISMATCH', 'INVALID_SOURCE', 'PROFILE_MISMATCH', 'BLOCKED_FIELD', 'OUTPUT_INVALID', 'LIMIT_EXCEEDED',
] = Object.freeze([
  'INVALID_PROFILE', 'NOT_ALLOWED', 'BINDING_MISMATCH', 'INVALID_SOURCE', 'PROFILE_MISMATCH', 'BLOCKED_FIELD', 'OUTPUT_INVALID', 'LIMIT_EXCEEDED',
] as const);
export type ProtectionErrorCode = (typeof PROTECTION_ERROR_CODES)[number];

/** contracts/11 §3, with the reason codes narrowed to PROTECTION_ERROR_CODES (ADR-026). */
export type ProtectionResult =
  | { readonly status: 'protected'; readonly response: ProtectedResponse }
  | { readonly status: 'blocked' | 'error'; readonly reasonCode: ProtectionErrorCode };

const fail = (status: 'blocked' | 'error', reasonCode: ProtectionErrorCode): ProtectionResult => Object.freeze({ status, reasonCode });

/**
 * Protects the read that `decision` allows: projection of `source` (the same row the decision was
 * made on), then the profile's remove / mask / block, then the sealed UTF-8 bytes.
 */
export function protectRead(protection: CompiledProtection, decision: AuthorizationDecision, source: FieldSource): ProtectionResult {
  const internal = protectionOf(protection);
  if (internal === undefined) return fail('error', 'INVALID_PROFILE');

  const projected = projectRead(internal.compiled, decision, source);
  if (projected.status !== 'ok') return fail('error', projected.reasonCode);
  // projectRead accepted the decision, so it is an allow of this compiled policy for a read.
  let sameAction: boolean;
  try {
    const ev = decision.evidence as { resourceType?: unknown; action?: unknown };
    sameAction = ev.resourceType === internal.resourceType && ev.action === internal.action;
  } catch {
    sameAction = false;
  }
  if (!sameAction) return fail('error', 'PROFILE_MISMATCH');

  const dto = projected.dto;
  const names = Object.keys(dto); // the action's order
  if (names.some((n) => internal.effects.get(n) === 'block')) return fail('blocked', 'BLOCKED_FIELD');

  // A new null-prototype object of primitives: JSON.stringify looks up toJSON only on objects (the
  // values here are primitives) and on this object itself, which has no prototype to inherit one
  // from, so a polluted Object.prototype cannot change the sealed text.
  const out: Record<string, string | number | boolean> = Object.create(null);
  let redacted = false;
  for (const name of names) {
    const effect = internal.effects.get(name);
    if (effect === 'remove') {
      redacted = true;
      continue;
    }
    if (effect === 'mask') {
      out[name] = internal.mask as string;
      redacted = true;
      continue;
    }
    out[name] = dto[name] as string | number | boolean;
  }
  if (!conforms(internal.schema, out)) return fail('error', 'OUTPUT_INVALID');

  // Count first (escaping included, stopping at the limit), so the JSON text of an oversized field
  // is never built; then serialize what fits and encode it under the same limit.
  if (jsonUtf8Length(out, internal.maxOutputBytes) === undefined) return fail('error', 'LIMIT_EXCEEDED');
  const bytes = encodeUtf8(JSON.stringify(out), internal.maxOutputBytes);
  if (bytes === undefined) return fail('error', 'LIMIT_EXCEEDED');

  const evidence: Readonly<ProtectionEvidence> = Object.freeze({
    profileId: internal.identity.profileId,
    revision: internal.identity.revision,
    outcome: redacted ? 'redact' : 'allow',
    detectorVersions: Object.freeze([]),
    findingCount: 0,
  });
  const response: ProtectedResponse = Object.freeze({
    contentType: 'application/json',
    copyBytes: (): Uint8Array => bytes.slice(),
    evidence,
  });
  return Object.freeze({ status: 'protected', response });
}

/** The schema every protected response of `protection` conforms to; undefined for anything else. */
export function protectedSchemaOf(protection: CompiledProtection): OutputSchema | undefined {
  return protectionOf(protection)?.schema;
}
