// G1-01b (ADR-058; 05 §1 "認証（jose）"; 06 S04; acceptance G01): verification of a server-to-server
// Bearer access token (JWT, JWS Compact) against fixed token profiles, with jose (pinned, ADR-019).
//
// - The input is bounded first: at most MAX_TOKEN_LENGTH characters of base64url in three parts. A
//   longer or other token is never decoded.
// - The key location is never taken from the token: a header with `jku`, `x5u`, `jwk` or `x5c` is
//   refused, and so is `crit` (no extension is recognized). The keys are the profile's key set
//   (createKeySet), passed in by the host.
// - The unverified `iss` only selects one profile from the fixed list (ADR-058 decision 3, option A);
//   the verification then uses that profile alone, and checks `iss` again, signed.
// - The header's `alg` must be one the profile accepts (asymmetric only), and `kid` must name a key.
// - jose verifies the signature and the claims: `iss`, `aud`, `exp` and `sub` are required (jose
//   makes `exp` mandatory only through requiredClaims), `nbf` when present, the clock tolerance of
//   the profile, `iat` when the profile has a maximum age, and the `typ` header when the profile
//   tells ID tokens apart by it.
// - When the profile tells ID tokens apart by a claim, the claim must hold that exact value.
// - The result is closed: `verified` with the profile, the issuer and the subject only, `rejected`
//   with a reason from a closed list, or `unavailable` (no key set for the profile). Roles, tenants
//   and every other claim stay in the token: the host resolves the subject to its own principal and
//   checks it there (05 §1, ADR-032). No message of jose, no claim value and no token leaves this
//   function (INV-14).
// - The time is passed in (`now`): this entry reads no clock (INV-19's idea), does no I/O and makes
//   no timer.
import { decodeJwt, decodeProtectedHeader, errors, jwtVerify } from 'jose';
import { getterOf } from './keys.js';
import { isTokenProfiles } from './profile.js';
import type { KeySet } from './keys.js';
import type { TokenProfile, TokenProfiles } from './profile.js';

export { ACCESS_TOKEN_ALGORITHMS, MAX_AUDIENCES, MAX_CLOCK_TOLERANCE_SECONDS, MAX_PROFILES, MAX_TOKEN_AGE_SECONDS, compileTokenProfiles, isTokenProfiles } from './profile.js';
export type { AccessTokenAlgorithm, CompileTokenProfilesOptions, TokenProfile, TokenProfileDefinition, TokenProfiles, TokenProfilesResult, TokenType } from './profile.js';
export { MAX_KEYS, createKeySet } from './keys.js';
export type { KeySet, KeySetInvalidReason, KeySetResult } from './keys.js';

/** The longest token accepted, in characters (ASCII). */
export const MAX_TOKEN_LENGTH = 8192;
/** The longest subject accepted, in UTF-16 code units. */
export const MAX_SUBJECT_LENGTH = 256;

export type RejectReason =
  | 'malformed'
  | 'forbidden_header'
  | 'unknown_issuer'
  | 'algorithm'
  | 'unknown_key'
  | 'signature'
  | 'claims'
  | 'expired'
  | 'not_yet_valid'
  | 'token_type';
export const REJECT_REASONS: readonly RejectReason[] = Object.freeze([
  'malformed', 'forbidden_header', 'unknown_issuer', 'algorithm', 'unknown_key', 'signature', 'claims', 'expired', 'not_yet_valid', 'token_type',
]);

export type VerifyResult =
  | { readonly status: 'verified'; readonly profileId: string; readonly issuer: string; readonly subject: string }
  | { readonly status: 'rejected'; readonly profileId: string | undefined; readonly reason: RejectReason }
  | { readonly status: 'unavailable'; readonly profileId: string };

export interface VerifyOptions {
  /** Compiled with compileTokenProfiles. */
  readonly profiles: TokenProfiles;
  /** The key set of each profile, by profile ID (a Map will do). */
  readonly keys: { get(profileId: string): KeySet | undefined };
  /** The time of the verification, from the host's clock. */
  readonly now: Date;
}

const COMPACT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
/** Key locations (never taken from a token) and `crit` (no extension is recognized: RFC 7515 §4.1.11). */
const FORBIDDEN_HEADERS = ['jku', 'x5u', 'jwk', 'x5c', 'crit'];

const rejected = (profileId: string | undefined, reason: RejectReason): VerifyResult => Object.freeze({ status: 'rejected', profileId, reason });

/** The reason for an error of jose's verification. Anything else is malformed: never an allow. */
function reasonOf(e: unknown): RejectReason {
  if (e instanceof errors.JWTExpired) return 'expired';
  if (e instanceof errors.JWTClaimValidationFailed) return e.claim === 'nbf' ? 'not_yet_valid' : e.claim === 'typ' ? 'token_type' : 'claims';
  if (e instanceof errors.JWSSignatureVerificationFailed) return 'signature';
  if (e instanceof errors.JOSEAlgNotAllowed) return 'algorithm';
  if (e instanceof errors.JWKSNoMatchingKey || e instanceof errors.JWKSMultipleMatchingKeys || e instanceof errors.JWKInvalid || e instanceof errors.JWKSInvalid) return 'unknown_key';
  return 'malformed';
}

function own(o: Record<string, unknown>, k: string): unknown {
  const d = Object.getOwnPropertyDescriptor(o, k);
  return d !== undefined && 'value' in d ? d.value : undefined;
}

/** Verifies an access token. Throws only on a wrong call (TypeError): never for a token. */
export async function verifyAccessToken(token: unknown, options: VerifyOptions): Promise<VerifyResult> {
  const { profiles, keys, now } = options;
  if (!isTokenProfiles(profiles)) throw new TypeError('profiles must come from compileTokenProfiles');
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new TypeError('now must be a valid Date');

  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH || !COMPACT.test(token)) return rejected(undefined, 'malformed');
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = decodeProtectedHeader(token) as Record<string, unknown>;
    payload = decodeJwt(token) as Record<string, unknown>;
  } catch {
    return rejected(undefined, 'malformed');
  }
  if (FORBIDDEN_HEADERS.some((h) => Object.hasOwn(header, h))) return rejected(undefined, 'forbidden_header');

  const iss = own(payload, 'iss');
  const profile: TokenProfile | undefined = typeof iss === 'string' ? profiles.byIssuer(iss) : undefined;
  if (profile === undefined) return rejected(undefined, 'unknown_issuer');

  const alg = own(header, 'alg');
  if (typeof alg !== 'string' || !(profile.algorithms as readonly string[]).includes(alg)) return rejected(profile.id, 'algorithm');
  const kid = own(header, 'kid');
  if (typeof kid !== 'string' || kid.length === 0) return rejected(profile.id, 'unknown_key');

  const keySet = keys.get(profile.id);
  if (keySet === undefined) return Object.freeze({ status: 'unavailable', profileId: profile.id });
  const getKey = getterOf(keySet);
  if (getKey === undefined || keySet.profileId !== profile.id) throw new TypeError('keys must hold the key set createKeySet made for each profile');

  let claims: Record<string, unknown>;
  try {
    const verified = await jwtVerify(token, getKey, {
      algorithms: [...profile.algorithms],
      issuer: profile.issuer,
      audience: [...profile.audience],
      requiredClaims: ['iss', 'aud', 'exp', 'sub'],
      clockTolerance: profile.clockToleranceSeconds,
      currentDate: now,
      ...('typ' in profile.tokenType ? { typ: profile.tokenType.typ } : {}),
      ...(profile.maxTokenAgeSeconds === undefined ? {} : { maxTokenAge: profile.maxTokenAgeSeconds }),
    });
    claims = verified.payload as Record<string, unknown>;
  } catch (e) {
    return rejected(profile.id, reasonOf(e));
  }

  if ('claim' in profile.tokenType && own(claims, profile.tokenType.claim) !== profile.tokenType.equals) return rejected(profile.id, 'token_type');
  const subject = own(claims, 'sub');
  if (typeof subject !== 'string' || subject.length === 0 || subject.length > MAX_SUBJECT_LENGTH) return rejected(profile.id, 'claims');
  return Object.freeze({ status: 'verified', profileId: profile.id, issuer: profile.issuer, subject });
}
