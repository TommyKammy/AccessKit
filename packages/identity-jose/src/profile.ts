// G1-01b (ADR-058 §2): token profiles, fixed by the administrator and checked when compiled.
// A profile names one issuer, its audiences, the asymmetric algorithms it accepts, how its access
// tokens are told apart from ID tokens, the clock tolerance and the JWKS location. Nothing here is
// taken from a token.

/** The signature algorithms a profile may accept: asymmetric only (never HS*, never none). */
export type AccessTokenAlgorithm = 'RS256' | 'PS256' | 'ES256' | 'EdDSA';
export const ACCESS_TOKEN_ALGORITHMS: readonly AccessTokenAlgorithm[] = Object.freeze(['RS256', 'PS256', 'ES256', 'EdDSA']);

/**
 * How access tokens are told apart from ID tokens (ADR-058 decision 2): the JWT `typ` header
 * `at+jwt` (RFC 9068), or a claim that only the IdP's access tokens carry, with its exact value.
 */
export type TokenType = { readonly typ: 'at+jwt' } | { readonly claim: string; readonly equals: string };

export interface TokenProfileDefinition {
  readonly id: string;
  readonly issuer: string;
  readonly audience: readonly string[];
  readonly algorithms: readonly AccessTokenAlgorithm[];
  readonly tokenType: TokenType;
  /** 0 to 60. Default 0. */
  readonly clockToleranceSeconds?: number;
  /** 1 to 86,400. When given, `iat` is required. */
  readonly maxTokenAgeSeconds?: number;
  readonly jwks: { readonly url: string };
}

export interface TokenProfile {
  readonly id: string;
  readonly issuer: string;
  readonly audience: readonly string[];
  readonly algorithms: readonly AccessTokenAlgorithm[];
  readonly tokenType: TokenType;
  readonly clockToleranceSeconds: number;
  readonly maxTokenAgeSeconds: number | undefined;
  readonly jwks: { readonly url: string };
}

/** Compiled profiles: the only form verifyAccessToken accepts. */
export interface TokenProfiles {
  readonly profiles: readonly TokenProfile[];
  /** The profile whose issuer is exactly `issuer`, if any. */
  byIssuer(issuer: string): TokenProfile | undefined;
}

export type TokenProfilesResult =
  | { readonly status: 'ok'; readonly profiles: TokenProfiles }
  | { readonly status: 'error'; readonly code: 'INVALID_PROFILE'; readonly path: string };

export interface CompileTokenProfilesOptions {
  /**
   * Accept `http:` JWKS URLs on a loopback host (127.0.0.1, [::1], localhost). For tests only;
   * every other JWKS URL must be `https:`.
   */
  readonly allowLoopbackHttp?: boolean;
}

/** At most this many profiles, audiences per profile. */
export const MAX_PROFILES = 16;
export const MAX_AUDIENCES = 16;
export const MAX_CLOCK_TOLERANCE_SECONDS = 60;
export const MAX_TOKEN_AGE_SECONDS = 86_400;

const PROFILE_ID: RegExp = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** Printable ASCII and beyond, no control characters; issuers and audiences are compared exactly. */
const NAME = /^[^\u0000-\u001f\u007f]{1,2048}$/u;
const CLAIM_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;
/** Claims the verification itself checks: a token type claim may not be one of them. */
const REGISTERED = new Set(['iss', 'sub', 'aud', 'exp', 'nbf', 'iat', 'jti']);
const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);

const compiled = new WeakSet<object>();

/** True if `p` was made by compileTokenProfiles. */
export function isTokenProfiles(p: unknown): p is TokenProfiles {
  return typeof p === 'object' && p !== null && compiled.has(p);
}

class Invalid {
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }
}

function plainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** The own data properties of a plain object with exactly the allowed names (accessors refused). */
function fields(v: unknown, path: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!plainObject(v)) throw new Invalid(path);
  const out: Record<string, unknown> = {};
  for (const name of Reflect.ownKeys(v)) {
    if (typeof name !== 'string' || (!required.includes(name) && !optional.includes(name))) throw new Invalid(`${path}/${String(name)}`);
    const d = Object.getOwnPropertyDescriptor(v, name);
    if (d === undefined || !('value' in d)) throw new Invalid(`${path}/${name}`);
    out[name] = d.value;
  }
  for (const name of required) if (!(name in out)) throw new Invalid(`${path}/${name}`);
  return out;
}

function list(v: unknown, path: string, max: number): readonly unknown[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > max) throw new Invalid(path);
  const out: unknown[] = [];
  for (let i = 0; i < v.length; i++) {
    const d = Object.getOwnPropertyDescriptor(v, i);
    if (d === undefined || !('value' in d)) throw new Invalid(`${path}/${i}`);
    out.push(d.value);
  }
  return out;
}

function name(v: unknown, path: string, re: RegExp = NAME): string {
  if (typeof v !== 'string' || !re.test(v)) throw new Invalid(path);
  return v;
}

function integer(v: unknown, path: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) throw new Invalid(path);
  return v;
}

function unique<T>(values: readonly T[], path: string): readonly T[] {
  if (new Set(values).size !== values.length) throw new Invalid(path);
  return values;
}

function tokenTypeOf(v: unknown, path: string): TokenType {
  if (plainObject(v) && Object.hasOwn(v, 'typ')) {
    const f = fields(v, path, ['typ']);
    if (f['typ'] !== 'at+jwt') throw new Invalid(`${path}/typ`);
    return Object.freeze({ typ: 'at+jwt' });
  }
  const f = fields(v, path, ['claim', 'equals']);
  const claim = name(f['claim'], `${path}/claim`, CLAIM_NAME);
  if (REGISTERED.has(claim)) throw new Invalid(`${path}/claim`);
  return Object.freeze({ claim, equals: name(f['equals'], `${path}/equals`) });
}

function jwksUrlOf(v: unknown, path: string, allowLoopbackHttp: boolean): string {
  const raw = name(v, path);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Invalid(path);
  }
  const loopbackHttp = allowLoopbackHttp && url.protocol === 'http:' && LOOPBACK.has(url.hostname);
  if ((url.protocol !== 'https:' && !loopbackHttp) || url.username !== '' || url.password !== '' || url.hash !== '' || url.href !== raw) throw new Invalid(path);
  return raw;
}

function profileOf(v: unknown, path: string, allowLoopbackHttp: boolean): TokenProfile {
  const f = fields(v, path, ['id', 'issuer', 'audience', 'algorithms', 'tokenType', 'jwks'], ['clockToleranceSeconds', 'maxTokenAgeSeconds']);
  const audience = unique(list(f['audience'], `${path}/audience`, MAX_AUDIENCES).map((a, i) => name(a, `${path}/audience/${i}`)), `${path}/audience`);
  const algorithms = unique(list(f['algorithms'], `${path}/algorithms`, ACCESS_TOKEN_ALGORITHMS.length).map((a, i) => {
    if (!(ACCESS_TOKEN_ALGORITHMS as readonly unknown[]).includes(a)) throw new Invalid(`${path}/algorithms/${i}`);
    return a as AccessTokenAlgorithm;
  }), `${path}/algorithms`);
  const jwks = fields(f['jwks'], `${path}/jwks`, ['url']);
  return Object.freeze({
    id: name(f['id'], `${path}/id`, PROFILE_ID),
    issuer: name(f['issuer'], `${path}/issuer`),
    audience: Object.freeze([...audience]),
    algorithms: Object.freeze([...algorithms]),
    tokenType: tokenTypeOf(f['tokenType'], `${path}/tokenType`),
    clockToleranceSeconds: f['clockToleranceSeconds'] === undefined ? 0 : integer(f['clockToleranceSeconds'], `${path}/clockToleranceSeconds`, 0, MAX_CLOCK_TOLERANCE_SECONDS),
    maxTokenAgeSeconds: f['maxTokenAgeSeconds'] === undefined ? undefined : integer(f['maxTokenAgeSeconds'], `${path}/maxTokenAgeSeconds`, 1, MAX_TOKEN_AGE_SECONDS),
    jwks: Object.freeze({ url: jwksUrlOf(jwks['url'], `${path}/jwks/url`, allowLoopbackHttp) }),
  });
}

/**
 * Checks token profile definitions and compiles them. Profile IDs and issuers must be unique: the
 * unverified `iss` of a token selects at most one profile (ADR-058 decision 3, option A). Never throws.
 */
export function compileTokenProfiles(definitions: unknown, options: CompileTokenProfilesOptions = {}): TokenProfilesResult {
  try {
    const allowLoopbackHttp = options.allowLoopbackHttp === true;
    const profiles = list(definitions, '', MAX_PROFILES).map((d, i) => profileOf(d, `/${i}`, allowLoopbackHttp));
    unique(profiles.map((p) => p.id), '/id');
    unique(profiles.map((p) => p.issuer), '/issuer');
    const byIssuer = new Map(profiles.map((p) => [p.issuer, p]));
    const result: TokenProfiles = Object.freeze({
      profiles: Object.freeze([...profiles]),
      byIssuer: (issuer: string) => byIssuer.get(issuer),
    });
    compiled.add(result);
    return Object.freeze({ status: 'ok', profiles: result });
  } catch (e) {
    return Object.freeze({ status: 'error', code: 'INVALID_PROFILE', path: e instanceof Invalid ? e.path : '' });
  }
}
