// protectRead (D1-02; 04 §2 steps 3-5; contracts/11 §3; ADR-005, ADR-026), in two steps so that
// output DLP (04 §4 G; ADR-050) can run between them:
//
//   draftRead   projectRead (D1-01) -> the protection profile's remove / mask / block, on a copy of
//               the projected values taken in the same synchronous step as the decision
//   sealDraft   optional redactions of the draft's string fields (ranges replaced by a fixed mask)
//               -> final schema check -> UTF-8 bytes under the byte limit -> a sealed ProtectedResponse
//
// protectRead owns both steps, with optional inspection. The bytes are fixed inside the package;
// the response hands out a fresh copy on every call and holds no reference to the decision, the
// source, the DTO or the draft.
//
// draftRead results (first that applies; never throws):
//   error   INVALID_PROFILE   the protection did not come from compileProtectionProfile
//   error   NOT_ALLOWED / BINDING_MISMATCH / INVALID_SOURCE   from projectRead
//   error   PROFILE_MISMATCH  the decision is for another resource type or action than the profile
//   blocked BLOCKED_FIELD     an allowed, present field has a block rule (whole response withheld)
//   draft                     the draft
// sealDraft results (first that applies; never throws):
//   error   INVALID_DRAFT     the draft did not come from draftRead
//   error   INVALID_DETECTION the redactions are not plain data naming the draft's string fields
//                             (each at most once) with sorted, non-overlapping, in-range ranges
//                             that split no surrogate pair, a valid mask, versions and a count
//   blocked REDACT_WRITABLE   a redaction falls in a field a write action accepts (a client could
//                             write the replaced text back over the original; as ADR-026's mask)
//   error   OUTPUT_INVALID    the protected object does not conform to the profile's schema
//   error   LIMIT_EXCEEDED    the UTF-8 bytes exceed maxOutputBytes (counted before serializing, nothing truncated)
//   protected                 the sealed response
import type { AuthorizationDecision } from '@accesskit-js/core';
import type { CompiledProtection } from './profile.js';
import type { ProtectionInternal } from './profile.js';
import { MAX_MASK_LENGTH, protectionOf } from './profile.js';
import type { FieldSource } from './project.js';
import { projectRead } from './project.js';
import type { OutputSchema } from './schema.js';
import { conforms } from './schema.js';
import { dataArray, dataRecord, LONE_SURROGATE } from './record.js';
import { snapshot, type StructuredDraft } from './structured-read.js';
import type { StructuredSchema } from './structure.js';
import { encodeUtf8, jsonUtf8Length, type Json } from './utf8.js';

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
  'INVALID_DRAFT', 'INVALID_DETECTION', 'REDACT_WRITABLE',
] = Object.freeze([
  'INVALID_PROFILE', 'NOT_ALLOWED', 'BINDING_MISMATCH', 'INVALID_SOURCE', 'PROFILE_MISMATCH', 'BLOCKED_FIELD', 'OUTPUT_INVALID', 'LIMIT_EXCEEDED',
  'INVALID_DRAFT', 'INVALID_DETECTION', 'REDACT_WRITABLE',
] as const);
export type ProtectionErrorCode = (typeof PROTECTION_ERROR_CODES)[number];

/** contracts/11 §3, with the reason codes narrowed to PROTECTION_ERROR_CODES (ADR-026). */
export type ProtectionResult =
  | { readonly status: 'protected'; readonly response: ProtectedResponse }
  | { readonly status: 'blocked' | 'error'; readonly reasonCode: ProtectionErrorCode };

const fail = (status: 'blocked' | 'error', reasonCode: ProtectionErrorCode): ProtectionResult => Object.freeze({ status, reasonCode });

/** A protected read before its seal. Only its profile's identity is visible; its values stay inside the package. */
interface ReadDraft {
  readonly profileId: string;
  readonly revision: number;
}

/** A string field of a draft that output DLP may scan: its value after the profile (never a masked or removed field). */
interface DraftField {
  readonly field: string;
  readonly text: string;
  /** A write action of the type accepts the field: a redaction in it blocks the seal (REDACT_WRITABLE). */
  readonly writable: boolean;
}

type DraftResult =
  | { readonly status: 'draft'; readonly draft: ReadDraft; readonly fields: readonly DraftField[] }
  | { readonly status: 'blocked' | 'error'; readonly reasonCode: ProtectionErrorCode };

/** Ranges of one string field of a draft to replace by the mask: half-open UTF-16 offsets, sorted, not overlapping. */
interface Redaction {
  readonly field: string;
  readonly ranges: readonly (readonly [number, number])[];
}

/** What output DLP found on a draft (ADR-050): the redactions to apply, and the evidence's detector versions and finding count. */
interface InspectionResult {
  /** The fixed replacement: 1-MAX_MASK_LENGTH UTF-16 units, well-formed. */
  readonly mask: string;
  readonly redactions: readonly Redaction[];
  /** `<id>@<version>` of the detectors whose results were used; at most MAX_DETECTOR_VERSIONS, each at most MAX_DETECTOR_VERSION_LENGTH. */
  readonly detectorVersions: readonly string[];
  readonly findingCount: number;
}

export const MAX_DETECTOR_VERSIONS = 16;
/** `<id>@<version>` with an ID and a version of up to 128 characters each (@accesskit-js/dlp's label limit). */
export const MAX_DETECTOR_VERSION_LENGTH: number = 128 + 1 + 128;

interface DraftInternal {
  readonly internal: ProtectionInternal;
  readonly structured?: StructuredDraft;
  /** The values after the profile: a frozen null-prototype object of primitives (see draftRead). */
  readonly out: Readonly<Record<string, string | number | boolean>>;
  /** The profile removed or masked a field. */
  readonly redacted: boolean;
}

// Only this module mints the bytes, after validating both the projected data and inspection.
// The brand never travels on a consumer's mutable copy.
declare const sealed: unique symbol;
type SealedJsonBytes = Uint8Array & { readonly [sealed]: true };

function responseOf(bytes: SealedJsonBytes, evidence: Readonly<ProtectionEvidence>): ProtectedResponse {
  return Object.freeze({
    contentType: 'application/json',
    copyBytes: (): Uint8Array => bytes.slice(),
    evidence,
  });
}

const drafts = new WeakMap<ReadDraft, DraftInternal>();

/**
 * Drafts the read that `decision` allows: projection of `source` (the same row the decision was
 * made on), then the profile's remove / mask / block, copied into the draft.
 */
export function draftRead(protection: CompiledProtection, decision: AuthorizationDecision, source: FieldSource): DraftResult {
  const internal = protectionOf(protection);
  if (internal === undefined) return fail('error', 'INVALID_PROFILE') as DraftResult;

  if (internal.structure) {
    const structured = snapshot(internal, internal.structure, decision, source);
    if (typeof structured === 'string') {
      return fail(structured === 'BLOCKED_FIELD' ? 'blocked' : 'error', structured) as DraftResult;
    }
    const fields = Object.entries(structured.texts).map(([field, text]) =>
      Object.freeze({ field, text, writable: structured.writable.has(field) }));
    const draft = Object.freeze({ ...internal.identity });
    drafts.set(draft, Object.freeze({ internal, structured, out: structured.texts, redacted: structured.redacted }));
    return Object.freeze({ status: 'draft', draft, fields: Object.freeze(fields) });
  }

  const projected = projectRead(internal.compiled, decision, source);
  if (projected.status !== 'ok') return fail('error', projected.reasonCode) as DraftResult;
  // projectRead accepted the decision, so it is an allow of this compiled policy for a read.
  let sameAction: boolean;
  try {
    const ev = decision.evidence as { resourceType?: unknown; action?: unknown };
    sameAction = ev.resourceType === internal.resourceType && ev.action === internal.action;
  } catch {
    sameAction = false;
  }
  if (!sameAction) return fail('error', 'PROFILE_MISMATCH') as DraftResult;

  const dto = projected.dto;
  const names = Object.keys(dto); // the action's order
  if (names.some((n) => internal.effects.get(n) === 'block')) return fail('blocked', 'BLOCKED_FIELD') as DraftResult;

  // A new null-prototype object of primitives: JSON.stringify looks up toJSON only on objects (the
  // values here are primitives) and on this object itself, which has no prototype to inherit one
  // from, so a polluted Object.prototype cannot change the sealed text.
  const out: Record<string, string | number | boolean> = Object.create(null);
  const fields: DraftField[] = [];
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
    const v = dto[name] as string | number | boolean;
    out[name] = v;
    if (typeof v === 'string') fields.push(Object.freeze({ field: name, text: v, writable: internal.writable.has(name) }));
  }
  const draft: ReadDraft = Object.freeze({ profileId: internal.identity.profileId, revision: internal.identity.revision });
  drafts.set(draft, Object.freeze({ internal, out: Object.freeze(out), redacted }));
  return Object.freeze({ status: 'draft', draft, fields: Object.freeze(fields) });
}

/** The detection checked against the draft: per field its ranges, or why it is refused. */
function checkDetection(d: DraftInternal, detection: unknown):
  | { readonly ok: true; readonly mask: string; readonly ranges: ReadonlyMap<string, readonly (readonly [number, number])[]>; readonly versions: readonly string[]; readonly count: number }
  | { readonly ok: false; readonly reasonCode: 'INVALID_DETECTION' | 'REDACT_WRITABLE' } {
  const bad = { ok: false, reasonCode: 'INVALID_DETECTION' } as const;
  const rec = dataRecord(detection, 4);
  if (rec === undefined || rec.size !== 4 || !['mask', 'redactions', 'detectorVersions', 'findingCount'].every((k) => rec.has(k))) return bad;
  const mask = rec.get('mask');
  if (typeof mask !== 'string' || mask.length < 1 || mask.length > MAX_MASK_LENGTH || LONE_SURROGATE.test(mask)) return bad;
  const count = rec.get('findingCount');
  if (!Number.isSafeInteger(count) || (count as number) < 0) return bad;
  const versionList = dataArray(rec.get('detectorVersions'), MAX_DETECTOR_VERSIONS);
  if (versionList === undefined || versionList.some((v) => typeof v !== 'string' || v.length < 1 || v.length > MAX_DETECTOR_VERSION_LENGTH || LONE_SURROGATE.test(v))) return bad;
  const list = dataArray(rec.get('redactions'), Object.keys(d.out).length);
  if (list === undefined) return bad;
  const ranges = new Map<string, readonly (readonly [number, number])[]>();
  let writable = false;
  for (const item of list) {
    const r = dataRecord(item, 2);
    if (r === undefined || r.size !== 2 || !r.has('field') || !r.has('ranges')) return bad;
    const field = r.get('field');
    // Only a string field the draft kept as it was (the profile's masked fields hold the mask).
    if (typeof field !== 'string' || ranges.has(field) || !Object.hasOwn(d.out, field) || (!d.structured && d.internal.effects.get(field) === 'mask')) return bad;
    const text = d.out[field];
    if (typeof text !== 'string') return bad;
    const pairs = dataArray(r.get('ranges'), text.length);
    if (pairs === undefined || pairs.length === 0) return bad;
    const checked: (readonly [number, number])[] = [];
    let at = 0;
    for (const pair of pairs) {
      const p = dataArray(pair, 2);
      if (p === undefined || p.length !== 2) return bad;
      const [s, e] = p;
      if (!Number.isSafeInteger(s) || !Number.isSafeInteger(e)) return bad;
      const start = s as number;
      const end = e as number;
      if (start < at || end <= start || end > text.length || splitsPair(text, start) || splitsPair(text, end)) return bad;
      checked.push(Object.freeze([start, end] as const));
      at = end;
    }
    if ((d.structured?.writable ?? d.internal.writable).has(field)) writable = true;
    ranges.set(field, Object.freeze(checked));
  }
  if (writable) return { ok: false, reasonCode: 'REDACT_WRITABLE' };
  return { ok: true, mask, ranges, versions: Object.freeze(versionList as string[]), count: count as number };
}

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;
/** True if offset `i` falls between the two halves of a surrogate pair of `text`. */
const splitsPair = (text: string, i: number): boolean => i > 0 && i < text.length && isHigh(text.charCodeAt(i - 1)) && isLow(text.charCodeAt(i));

/**
 * Seals a draft of draftRead: the detection's redactions (each range of a field replaced by the
 * mask), then the schema check and the UTF-8 bytes. Without a detection, the draft as it is.
 */
export function sealDraft(draft: ReadDraft, detection?: InspectionResult): ProtectionResult {
  const d = typeof draft === 'object' && draft !== null ? drafts.get(draft) : undefined;
  if (d === undefined) return fail('error', 'INVALID_DRAFT');
  const { internal } = d;
  let checked: ReturnType<typeof checkDetection> | undefined;
  if (detection !== undefined) {
    try {
      checked = checkDetection(d, detection);
    } catch {
      checked = { ok: false, reasonCode: 'INVALID_DETECTION' }; // a Proxy trap in the host's object
    }
    if (!checked.ok) return fail(checked.reasonCode === 'REDACT_WRITABLE' ? 'blocked' : 'error', checked.reasonCode);
  }

  if (d.structured?.mandatory && (!checked?.ok || !checked.versions.length)) return fail('error', 'INVALID_DETECTION');

  // A new null-prototype object again (see draftRead), with the redacted texts.
  const out: Record<string, string | number | boolean> = Object.create(null);
  for (const name of Object.keys(d.out)) {
    const v = d.out[name] as string | number | boolean;
    const ranges = checked?.ok === true ? checked.ranges.get(name) : undefined;
    if (ranges === undefined || typeof v !== 'string') {
      out[name] = v;
      continue;
    }
    let text = '';
    let at = 0;
    for (const [s, e] of ranges) {
      text += v.slice(at, s) + (checked as { mask: string }).mask;
      at = e;
    }
    out[name] = text + v.slice(at);
  }
  let body: Json = out;
  if (d.structured) {
    try {
      body = d.structured.render(out as Record<string, string>);
    } catch {
      return fail('error', 'OUTPUT_INVALID');
    }
  } else if (!conforms(internal.schema, out)) return fail('error', 'OUTPUT_INVALID');

  // Count first (escaping included, stopping at the limit), so the JSON text of an oversized field
  // is never built; then serialize what fits and encode it under the same limit.
  if (jsonUtf8Length(body, internal.maxOutputBytes) === undefined) return fail('error', 'LIMIT_EXCEEDED');
  const bytes = encodeUtf8(JSON.stringify(body), internal.maxOutputBytes);
  if (bytes === undefined) return fail('error', 'LIMIT_EXCEEDED');

  const dlpRedacted = checked?.ok === true && checked.ranges.size > 0;
  const evidence: Readonly<ProtectionEvidence> = Object.freeze({
    profileId: internal.identity.profileId,
    revision: internal.identity.revision,
    outcome: d.redacted || dlpRedacted ? 'redact' : 'allow',
    detectorVersions: checked?.ok === true ? checked.versions : Object.freeze([]),
    findingCount: checked?.ok === true ? checked.count : 0,
  });
  const response = responseOf(bytes as SealedJsonBytes, evidence);
  return Object.freeze({ status: 'protected', response });
}

// The trusted composition receives only the unmasked text fields, never a draft or a seal
// operation. It can propose ranges against the original strings, never a replacement DTO.
type Inspect = (
  fields: readonly { readonly field: string; readonly text: string }[],
  /** Present for structured reads only, derived from the actual projected strings. */
  requiresDetector?: boolean,
) => Promise<InspectionResult | undefined>;

async function inspectAndSeal(r: DraftResult, inspect: Inspect): Promise<ProtectionResult> {
  if (r.status !== 'draft') return r;
  try {
    const fields = Object.freeze(r.fields.map(({ field, text }) => Object.freeze({ field, text })));
    const structured = drafts.get(r.draft)?.structured;
    const detection = structured ? await inspect(fields, structured.mandatory) : await inspect(fields);
    if (detection !== undefined) return sealDraft(r.draft, detection);
  } catch {
    // No evidence of successful inspection. Never fall back to the uninspected path.
  }
  return fail('error', 'INVALID_DETECTION');
}

/** Snapshot synchronously. When inspection is requested, seal only after checking its ranges. */
export function protectRead(protection: CompiledProtection, decision: AuthorizationDecision, source: FieldSource): ProtectionResult;
export function protectRead(protection: CompiledProtection, decision: AuthorizationDecision, source: FieldSource, inspect: Inspect): Promise<ProtectionResult>;
export function protectRead(protection: CompiledProtection, decision: AuthorizationDecision, source: FieldSource, inspect?: Inspect): ProtectionResult | Promise<ProtectionResult> {
  const r = draftRead(protection, decision, source);
  if (arguments.length > 3) return inspectAndSeal(r, inspect as Inspect);
  return r.status === 'draft' ? sealDraft(r.draft) : r;
}

/** The schema every protected response of `protection` conforms to; undefined for anything else. */
export function protectedSchemaOf(protection: CompiledProtection): OutputSchema | StructuredSchema | undefined {
  const internal = protectionOf(protection);
  return internal?.structure?.schema ?? internal?.schema;
}
