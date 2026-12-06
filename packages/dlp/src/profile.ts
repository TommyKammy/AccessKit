// The DLP profile (04 §3 policy; ADR-049 §2): which detectors a scan runs, which of them are required,
// the effect of each classification, and the fixed mask of a redaction. It is the host's trusted
// configuration; compileDlpProfile checks it as plain JSON (own data properties, exact keys, fixed
// limits) and returns a frozen, compiled profile that only a scanner accepts. Nothing in it can make
// a required check optional at run time, and a classification the profile does not name is blocked.

/** The effect of a classification. block > redact > allow. */
export type DlpEffect = 'block' | 'redact' | 'allow';

/** Fixed limits (04 §5). A host may not raise them. */
export const DLP_LIMITS: Readonly<{
  textBytes: number;
  findings: number;
  detectors: number;
  concurrency: number;
  classifications: number;
  maskLength: number;
}> = Object.freeze({
  /** DLP text per scan, UTF-8 bytes (04 §5: 64 KiB/request; over it, block, never truncate). */
  textBytes: 64 * 1024,
  /** Findings per scan (04 §5: 512/request; over it, block, never use a part). */
  findings: 512,
  /** Detectors per profile (04 §5: 4). */
  detectors: 4,
  /** Detectors running at the same time (04 §5: 2 per request). */
  concurrency: 2,
  /** Classifications a profile names. */
  classifications: 64,
  /** Characters of the mask. */
  maskLength: 32,
});

export interface DlpProfileDetector {
  readonly id: string;
  readonly version: string;
  /** A required detector that does not answer `ok` blocks the scan; an optional one is skipped, and the skip is recorded. */
  readonly required: boolean;
}

/** The profile as the host writes it (plain JSON). */
export interface DlpProfileDocument {
  readonly profileId: string;
  readonly revision: number;
  readonly direction: 'input' | 'output';
  readonly detectors: readonly DlpProfileDetector[];
  readonly classifications: Readonly<Record<string, DlpEffect>>;
  readonly mask: string;
}

/** A checked profile. Only compileDlpProfile makes one; a scanner refuses anything else. */
export interface CompiledDlpProfile {
  readonly profileId: string;
  readonly revision: number;
  readonly direction: 'input' | 'output';
  readonly detectors: readonly DlpProfileDetector[];
  /** The effect of a classification, or undefined if the profile does not name it. */
  effectOf(classification: string): DlpEffect | undefined;
  readonly mask: string;
}

export type DlpProfileResult =
  | { readonly status: 'ok'; readonly profile: CompiledDlpProfile }
  | { readonly status: 'error'; readonly code: 'INVALID_PROFILE'; readonly path: string };

/** Identifiers: profile, detector and version labels. */
export const LABEL: RegExp = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,127}$/;
/** Classification names: lower-case dotted codes. */
export const CLASSIFICATION: RegExp = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MASK = /^[\x20-\x7e]+$/;
const EFFECTS: ReadonlySet<string> = new Set(['block', 'redact', 'allow']);

const compiled = new WeakSet<object>();

/** True if `p` was made by compileDlpProfile. */
export function isCompiledDlpProfile(p: unknown): p is CompiledDlpProfile {
  return typeof p === 'object' && p !== null && compiled.has(p);
}

function plainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** The own data property `k` of a plain object, or a failure if it is an accessor. */
function own(o: Record<string, unknown>, k: string): { ok: true; value: unknown } | { ok: false } {
  const d = Object.getOwnPropertyDescriptor(o, k);
  if (d === undefined) return { ok: true, value: undefined };
  return 'value' in d ? { ok: true, value: d.value } : { ok: false };
}

function exactKeys(o: Record<string, unknown>, keys: readonly string[]): boolean {
  const names = Reflect.ownKeys(o);
  return names.length === keys.length && names.every((n) => typeof n === 'string' && keys.includes(n));
}

class Invalid {
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }
}

/** Checks a DLP profile document and compiles it. Never throws. */
export function compileDlpProfile(doc: unknown): DlpProfileResult {
  try {
    return Object.freeze({ status: 'ok', profile: compile(doc) });
  } catch (e) {
    return Object.freeze({ status: 'error', code: 'INVALID_PROFILE', path: e instanceof Invalid ? e.path : '' });
  }
}

function compile(doc: unknown): CompiledDlpProfile {
  if (!plainObject(doc) || !exactKeys(doc, ['profileId', 'revision', 'direction', 'detectors', 'classifications', 'mask'])) throw new Invalid('');
  const get = (o: Record<string, unknown>, k: string, path: string): unknown => {
    const r = own(o, k);
    if (!r.ok) throw new Invalid(path);
    return r.value;
  };
  const profileId = get(doc, 'profileId', '/profileId');
  if (typeof profileId !== 'string' || !LABEL.test(profileId)) throw new Invalid('/profileId');
  const revision = get(doc, 'revision', '/revision');
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) throw new Invalid('/revision');
  const direction = get(doc, 'direction', '/direction');
  if (direction !== 'input' && direction !== 'output') throw new Invalid('/direction');

  const list = get(doc, 'detectors', '/detectors');
  if (!Array.isArray(list) || list.length < 1 || list.length > DLP_LIMITS.detectors || Object.getPrototypeOf(list) !== Array.prototype) throw new Invalid('/detectors');
  const detectors: DlpProfileDetector[] = [];
  const ids = new Set<string>();
  for (let i = 0; i < list.length; i++) {
    const path = `/detectors/${i}`;
    const r = own(list as unknown as Record<string, unknown>, String(i));
    const d = r.ok ? r.value : undefined;
    if (!plainObject(d) || !exactKeys(d, ['id', 'version', 'required'])) throw new Invalid(path);
    const id = get(d, 'id', `${path}/id`);
    const version = get(d, 'version', `${path}/version`);
    const required = get(d, 'required', `${path}/required`);
    if (typeof id !== 'string' || !LABEL.test(id) || ids.has(id)) throw new Invalid(`${path}/id`);
    if (typeof version !== 'string' || !LABEL.test(version)) throw new Invalid(`${path}/version`);
    if (typeof required !== 'boolean') throw new Invalid(`${path}/required`);
    ids.add(id);
    detectors.push(Object.freeze({ id, version, required }));
  }

  const table = get(doc, 'classifications', '/classifications');
  if (!plainObject(table)) throw new Invalid('/classifications');
  const names = Reflect.ownKeys(table);
  if (names.length < 1 || names.length > DLP_LIMITS.classifications) throw new Invalid('/classifications');
  const effects = new Map<string, DlpEffect>();
  for (const name of names) {
    if (typeof name !== 'string' || !CLASSIFICATION.test(name)) throw new Invalid('/classifications');
    const effect = get(table, name, `/classifications/${name}`);
    if (typeof effect !== 'string' || !EFFECTS.has(effect)) throw new Invalid(`/classifications/${name}`);
    effects.set(name, effect as DlpEffect);
  }

  const mask = get(doc, 'mask', '/mask');
  if (typeof mask !== 'string' || mask.length > DLP_LIMITS.maskLength || !MASK.test(mask)) throw new Invalid('/mask');

  const profile: CompiledDlpProfile = Object.freeze({
    profileId,
    revision,
    direction,
    detectors: Object.freeze(detectors),
    effectOf: (classification: string): DlpEffect | undefined => (typeof classification === 'string' ? effects.get(classification) : undefined),
    mask,
  });
  compiled.add(profile);
  return profile;
}
