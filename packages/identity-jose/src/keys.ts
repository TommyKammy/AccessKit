// G1-01b (ADR-058 §5, "鍵の検査"): a key set for one profile, made from a JWKS document. The
// document is checked here, in the pure entry, so that the fetch of G1-01c (./jwks) and a host that
// pins its keys use the same checks. jose only ever sees a sanitized copy: the public members of the
// usable keys, nothing else.
//
// - Refused as a whole (`invalid`): not a JWKS, more than MAX_KEYS keys, a key that is not an
//   object, a missing or duplicate `kid`, any private member (`d`, `p`, `q`, `dp`, `dq`, `qi`, `oth`,
//   `k`), or malformed key material of a supported key type.
// - Left out (never used): another key type or curve, an RSA key under 2048 bits (counted from the
//   modulus's first non-zero bit: leading zero octets add nothing, RV-07) or with another
//   exponent than 65537, `use` other than `sig`, `key_ops` without `verify`, an `alg` the profile does
//   not accept or that does not fit the key type.
// - No usable key left: `invalid` (`no_usable_key`).
import { createLocalJWKSet } from 'jose';
import type { AccessTokenAlgorithm, TokenProfile } from './profile.js';

export const MAX_KEYS = 32;

export type KeySetInvalidReason = 'malformed' | 'too_many_keys' | 'kid' | 'private_key' | 'no_usable_key';

/** The usable keys of one profile's JWKS. Opaque: only createKeySet makes one. */
export interface KeySet {
  readonly profileId: string;
  /** The `kid` of every usable key. */
  readonly kids: readonly string[];
}

export type KeySetResult =
  | { readonly status: 'ok'; readonly keySet: KeySet }
  | { readonly status: 'invalid'; readonly reason: KeySetInvalidReason };

type Getter = ReturnType<typeof createLocalJWKSet>;
const getters = new WeakMap<KeySet, Getter>();

/** jose's key resolver for a key set made by createKeySet, or undefined. */
export function getterOf(keySet: unknown): Getter | undefined {
  return typeof keySet === 'object' && keySet !== null ? getters.get(keySet as KeySet) : undefined;
}

const PRIVATE_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'];
const B64URL = /^[A-Za-z0-9_-]+$/;
const KID = /^[\x21-\x7e]{1,256}$/;
const ALGORITHMS_OF: Readonly<Record<string, readonly AccessTokenAlgorithm[]>> = { RSA: ['RS256', 'PS256'], EC: ['ES256'], OKP: ['EdDSA'] };

class Refused {
  readonly reason: KeySetInvalidReason;
  constructor(reason: KeySetInvalidReason) {
    this.reason = reason;
  }
}

function plainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** The own data property `k`, or undefined; an accessor is refused. */
function own(o: Record<string, unknown>, k: string): unknown {
  const d = Object.getOwnPropertyDescriptor(o, k);
  if (d === undefined) return undefined;
  if (!('value' in d)) throw new Refused('malformed');
  return d.value;
}

/** The byte length of base64url text without padding, or refused. */
function b64urlBytes(v: unknown): number {
  if (typeof v !== 'string' || !B64URL.test(v) || v.length % 4 === 1) throw new Refused('malformed');
  return Math.floor((v.length * 3) / 4);
}

const B64URL_VALUE: Readonly<Record<string, number>> = Object.freeze(Object.fromEntries(
  [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'].map((c, i) => [c, i])));

/**
 * The bit length of a base64url unsigned integer (an RSA modulus), counted from its first non-zero
 * bit, or refused. RV-07 (DOC-17 R-10): counting the decoded bytes times 8 took a weak modulus padded
 * with leading zero octets as a 2048-bit one.
 */
function uintBits(v: unknown): number {
  const bytes = b64urlBytes(v);
  const text = v as string;
  // Each character holds 6 bits; the bits past the last whole byte are padding and do not count.
  for (let i = 0; i < text.length; i++) {
    const value = B64URL_VALUE[text[i]!]!;
    if (value === 0) continue;
    const bit = i * 6 + (6 - Math.floor(Math.log2(value)) - 1);
    return Math.max(0, bytes * 8 - bit);
  }
  return 0;
}

/** The sanitized public key, or undefined if it is not usable for `algorithms`. */
function usable(jwk: Record<string, unknown>, kid: string, algorithms: readonly AccessTokenAlgorithm[]): Record<string, string> | undefined {
  const kty = own(jwk, 'kty');
  if (typeof kty !== 'string') throw new Refused('malformed');
  const fits = (Object.hasOwn(ALGORITHMS_OF, kty) ? ALGORITHMS_OF[kty]! : []).filter((a) => algorithms.includes(a));
  const alg = own(jwk, 'alg');
  if (alg !== undefined && typeof alg !== 'string') throw new Refused('malformed');
  const use = own(jwk, 'use');
  if (use !== undefined && typeof use !== 'string') throw new Refused('malformed');
  const ops = own(jwk, 'key_ops');
  if (ops !== undefined && (!Array.isArray(ops) || !ops.every((o) => typeof o === 'string'))) throw new Refused('malformed');
  const out: Record<string, string> = { kty, kid };
  if (kty === 'RSA') {
    const bits = uintBits(own(jwk, 'n'));
    const e = own(jwk, 'e');
    b64urlBytes(e);
    if (bits < 2048 || bits > 8192 || e !== 'AQAB') return undefined;
    out['n'] = own(jwk, 'n') as string;
    out['e'] = 'AQAB';
  } else if (kty === 'EC') {
    const crv = own(jwk, 'crv');
    if (crv !== 'P-256') return undefined;
    if (b64urlBytes(own(jwk, 'x')) !== 32 || b64urlBytes(own(jwk, 'y')) !== 32) throw new Refused('malformed');
    Object.assign(out, { crv, x: own(jwk, 'x'), y: own(jwk, 'y') });
  } else if (kty === 'OKP') {
    const crv = own(jwk, 'crv');
    if (crv !== 'Ed25519') return undefined;
    if (b64urlBytes(own(jwk, 'x')) !== 32) throw new Refused('malformed');
    Object.assign(out, { crv, x: own(jwk, 'x') });
  } else {
    return undefined;
  }
  if (fits.length === 0) return undefined;
  if (alg !== undefined) {
    if (!(fits as readonly string[]).includes(alg)) return undefined;
    out['alg'] = alg;
  }
  if (use !== undefined && use !== 'sig') return undefined;
  if (ops !== undefined && !ops.includes('verify')) return undefined;
  return out;
}

function keysOf(jwks: unknown, profile: TokenProfile): { kids: string[]; keys: Record<string, string>[] } {
  if (!plainObject(jwks)) throw new Refused('malformed');
  const list = own(jwks, 'keys');
  if (!Array.isArray(list)) throw new Refused('malformed');
  if (list.length > MAX_KEYS) throw new Refused('too_many_keys');
  const seen = new Set<string>();
  const kids: string[] = [];
  const keys: Record<string, string>[] = [];
  for (let i = 0; i < list.length; i++) {
    const d = Object.getOwnPropertyDescriptor(list, i);
    if (d === undefined || !('value' in d) || !plainObject(d.value)) throw new Refused('malformed');
    const jwk = d.value;
    if (PRIVATE_MEMBERS.some((m) => Object.hasOwn(jwk, m))) throw new Refused('private_key');
    const kid = own(jwk, 'kid');
    if (typeof kid !== 'string' || !KID.test(kid) || seen.has(kid)) throw new Refused('kid');
    seen.add(kid);
    const key = usable(jwk, kid, profile.algorithms);
    if (key !== undefined) {
      kids.push(kid);
      keys.push(key);
    }
  }
  if (keys.length === 0) throw new Refused('no_usable_key');
  return { kids, keys };
}

/** Checks a JWKS document for one profile and keeps its usable public keys. Never throws. */
export function createKeySet(jwks: unknown, profile: TokenProfile): KeySetResult {
  let checked: { kids: string[]; keys: Record<string, string>[] };
  try {
    checked = keysOf(jwks, profile);
  } catch (e) {
    return Object.freeze({ status: 'invalid', reason: e instanceof Refused ? e.reason : 'malformed' });
  }
  const keySet: KeySet = Object.freeze({ profileId: profile.id, kids: Object.freeze([...checked.kids]) });
  getters.set(keySet, createLocalJWKSet({ keys: checked.keys }));
  return Object.freeze({ status: 'ok', keySet });
}
