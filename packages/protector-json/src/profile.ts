// compileProtectionProfile (D1-02; 04 §2 step 3; ADR-005, ADR-026).
// A protection profile is trusted host configuration for one read action: per disclosable field,
// remove, mask (fixed string) or block. It is validated once against the compiled catalog and
// bound to that CompiledPolicy; protectRead accepts only what this function returned.
//
// Rules of strict validation (any violation: INVALID_PROFILE, nothing partially enabled):
// - exact keys, own data properties only; identifier profileId, positive safe-integer revision;
// - the resource type and action are registered, and the action is a read;
// - each rule names a field the action can disclose, at most once, with a known effect;
// - mask only on string fields (a number or boolean is removed instead: 04 §2.3), never on a field
//   a write action accepts (a client could write the mask back), and only with a mask text;
// - options: maxOutputBytes is a positive safe integer up to MAX_OUTPUT_BYTES (04 §5).
import type { CompiledPolicy } from '@accesskit-js/core';
import { describeAction } from '@accesskit-js/core';
import { dataArray, dataRecord, LONE_SURROGATE } from './record.js';
import type { OutputSchema, PropertySchema } from './schema.js';
import { compileStructure, type ProtectionEffect, type Structure, type StructuredOptions } from './structure.js';
import { readSchemaOf } from './schema.js';

export type { ProtectionEffect } from './structure.js';

export interface JsonProtectionProfile {
  profileId: string;
  revision: number;
  resourceType: string;
  action: string;
  /** The fixed replacement for `mask` rules: 1-64 UTF-16 units, well-formed. Required if any rule masks. */
  mask?: string;
  rules: readonly { field: string; effect: ProtectionEffect }[];
}

export interface ProtectionOptions {
  /** Upper bound of the sealed response in UTF-8 bytes. Default and maximum: MAX_OUTPUT_BYTES. */
  maxOutputBytes?: number;
  /** Opt in with the generated readProtection data and the expected resource version. */
  structured?: StructuredOptions;
}

/** The validated profile. Only its identity is visible; the rules stay inside the package. */
export interface CompiledProtection {
  readonly profileId: string;
  readonly revision: number;
  readonly resourceType: string;
  readonly action: string;
  readonly structured?: true;
}

export const PROFILE_ERROR_DETAILS: readonly [
  'shape', 'options', 'unknown_type_or_action', 'not_read', 'field_not_disclosable', 'duplicate_field',
  'mask_not_string', 'mask_writable', 'mask_text',
] = Object.freeze([
  'shape', 'options', 'unknown_type_or_action', 'not_read', 'field_not_disclosable', 'duplicate_field',
  'mask_not_string', 'mask_writable', 'mask_text',
] as const);
export type ProfileErrorDetail = (typeof PROFILE_ERROR_DETAILS)[number];

export type CompileProtectionResult =
  | { readonly status: 'ok'; readonly protection: CompiledProtection }
  | { readonly status: 'error'; readonly reasonCode: 'INVALID_PROFILE'; readonly detail: ProfileErrorDetail };

/** Output JSON wire limit (04 §5: 1 MiB). */
export const MAX_OUTPUT_BYTES: number = 1024 * 1024;
export const MAX_MASK_LENGTH = 64;

export interface ProtectionInternal {
  readonly compiled: CompiledPolicy;
  readonly resourceType: string;
  readonly action: string;
  readonly effects: ReadonlyMap<string, ProtectionEffect>;
  /** Fields a write action of the type accepts (a client could write a replaced text back). */
  readonly writable: ReadonlySet<string>;
  readonly mask: string | undefined;
  readonly maxOutputBytes: number;
  readonly schema: OutputSchema;
  readonly structure: Structure | undefined;
  readonly identity: { readonly profileId: string; readonly revision: number };
}

const registry = new WeakMap<CompiledProtection, ProtectionInternal>();

/** The internal state of a CompiledProtection returned by compileProtectionProfile, else undefined. */
export function protectionOf(protection: unknown): ProtectionInternal | undefined {
  return typeof protection === 'object' && protection !== null ? registry.get(protection as CompiledProtection) : undefined;
}

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const PROFILE_KEYS = new Set(['profileId', 'revision', 'resourceType', 'action', 'mask', 'rules']);
const EFFECTS: ReadonlySet<string> = new Set(['remove', 'mask', 'block']);

const invalid = (detail: ProfileErrorDetail): CompileProtectionResult => Object.freeze({ status: 'error', reasonCode: 'INVALID_PROFILE', detail });

/** Validates `profile` against the catalog compiled into `compiled`. Never throws. */
export function compileProtectionProfile(compiled: CompiledPolicy, profile: JsonProtectionProfile, options?: ProtectionOptions): CompileProtectionResult {
  try {
    return compile(compiled, profile, options);
  } catch {
    return invalid('shape'); // a Proxy trap or revoked Proxy in the host's configuration object
  }
}

function compile(compiled: CompiledPolicy, profile: JsonProtectionProfile, options: ProtectionOptions | undefined): CompileProtectionResult {
  // Options.
  const opts = options === undefined ? new Map<string, unknown>() : dataRecord(options, 2);
  if (opts === undefined || [...opts.keys()].some((k) => k !== 'maxOutputBytes' && k !== 'structured')) return invalid('options');
  const maxIn = opts.has('maxOutputBytes') ? opts.get('maxOutputBytes') : MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(maxIn) || (maxIn as number) < 1 || (maxIn as number) > MAX_OUTPUT_BYTES) return invalid('options');
  const maxOutputBytes = maxIn as number;

  // Shape of the profile.
  const p = dataRecord(profile, PROFILE_KEYS.size);
  if (p === undefined || [...p.keys()].some((k) => !PROFILE_KEYS.has(k))) return invalid('shape');
  const profileId = p.get('profileId');
  const revision = p.get('revision');
  const resourceType = p.get('resourceType');
  const action = p.get('action');
  if (typeof profileId !== 'string' || !IDENTIFIER.test(profileId)) return invalid('shape');
  if (!Number.isSafeInteger(revision) || (revision as number) < 1) return invalid('shape');
  if (typeof resourceType !== 'string' || typeof action !== 'string') return invalid('shape');

  // The action, as compiled.
  const desc = describeAction(compiled, resourceType, action);
  if (desc === undefined) return invalid('unknown_type_or_action');
  if (desc.direction !== 'read') return invalid('not_read');

  // Mask text.
  let mask: string | undefined;
  if (p.has('mask')) {
    const m = p.get('mask');
    if (typeof m !== 'string' || m.length < 1 || m.length > MAX_MASK_LENGTH || LONE_SURROGATE.test(m)) return invalid('mask_text');
    mask = m;
  }

  // Rules.
  const rules = dataArray(p.get('rules'), desc.actionFields.length);
  if (rules === undefined) return invalid('shape');
  const types = new Map(desc.typeFields.map((f) => [f.name, f.type]));
  const effects = new Map<string, ProtectionEffect>();
  for (const r of rules) {
    const rule = dataRecord(r, 2);
    if (rule === undefined || rule.size !== 2) return invalid('shape');
    const field = rule.get('field');
    const effect = rule.get('effect');
    if (typeof field !== 'string' || typeof effect !== 'string' || !EFFECTS.has(effect)) return invalid('shape');
    if (!desc.actionFields.includes(field)) return invalid('field_not_disclosable');
    if (effects.has(field)) return invalid('duplicate_field');
    if (effect === 'mask') {
      if (types.get(field) !== 'string') return invalid('mask_not_string');
      if (desc.writableFields.includes(field)) return invalid('mask_writable');
      if (mask === undefined) return invalid('mask_text');
    }
    effects.set(field, effect as ProtectionEffect);
  }

  // The output schema after the profile: removed and blocked fields are gone; masked ones are const.
  const read = readSchemaOf(desc);
  const properties: Record<string, PropertySchema> = {};
  for (const [name, schema] of Object.entries(read.properties)) {
    const effect = effects.get(name);
    if (effect === 'remove' || effect === 'block') continue;
    properties[name] = effect === 'mask' ? Object.freeze({ type: 'string', const: mask as string }) : schema;
  }
  const schema: OutputSchema = Object.freeze({ ...read, properties: Object.freeze(properties) });

  const structure = opts.has('structured') ? compileStructure(opts.get('structured'), desc, effects, mask) : undefined;
  const protection: CompiledProtection = Object.freeze({
    profileId, revision: revision as number, resourceType, action, ...(structure ? { structured: true as const } : {}),
  });
  registry.set(protection, Object.freeze({
    compiled,
    resourceType,
    action,
    effects,
    writable: new Set(desc.writableFields),
    mask,
    maxOutputBytes,
    schema,
    structure,
    identity: Object.freeze({ profileId, revision: revision as number }),
  }));
  return Object.freeze({ status: 'ok', protection });
}
