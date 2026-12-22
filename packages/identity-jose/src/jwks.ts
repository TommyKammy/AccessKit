// G1-01c (ADR-058 §5; 05 §1; acceptance G02): fetching and caching each profile's JWKS, and the
// verification that uses them. jose only verifies (the pure entry); the fetch is AccessKit's own,
// because jose's remote set has no byte limit, no content type check and no stale-key window.
//
// - The location is the profile's `jwks.url` only (https; loopback http only when the profiles were
//   compiled for tests). Nothing in a token chooses it: a token is verified against the cached keys
//   first, so a malformed token, an unknown issuer, a forbidden header, a disallowed alg or a missing
//   kid never makes a request (only a verification that asked for the profile's keys may refetch).
// - The request: GET, `redirect: 'manual'` (a redirect is a non-200 answer: `bad_status`), a deadline
//   (AbortSignal.timeout, the only timer of the package), Accept and `Accept-Encoding: identity`
//   (G1-01e, DOC-14 option A) and nothing else (no credentials). The host injects fetch
//   (globalThis.fetch is one).
// - The answer: status 200; no Content-Encoding but identity (G1-01e: refused before the body is
//   read, as fetch decodes gzip, deflate, br and zstd by itself and passes an unknown encoding's bytes
//   on as they are; the rule of the upstream client, ADR-060 §4; `encoding`); Content-Type `application/json` or `application/jwk-set+json` (with at
//   most a UTF-8 charset); a declared Content-Length over the limit is refused before reading; the
//   body is read as a stream and given up (cancelled) past the limit; fatal UTF-8; JSON.parse; then
//   createKeySet (the key checks of §5). A body is always read to the end or cancelled.
// - The cache, per profile, with the host's time (no clock is read):
//   - fresh for `refreshAfterMs` after the last success: used as it is;
//   - then due: the next verification of a token for the profile refetches first. A failed refetch
//     keeps the last keys usable for `maxStaleMs` more (ADR-058 decision 4); after that the profile is
//     `unavailable` until a refetch succeeds;
//   - an unknown `kid` refetches once, if `cooldownMs` has passed since the last attempt;
//   - attempts, whatever starts them, are at least `cooldownMs` apart, and concurrent ones are one.
//   - a caller's signal (G1-01d) ends only that caller's wait for the keys, as `unavailable`: the
//     attempt goes on for the others, with its own deadline. An aborted caller starts no attempt.
//   A key the IdP removes is refused after the next successful refetch: at the latest
//   `refreshAfterMs` + `maxStaleMs` after the last success.
// - What leaves: the closed VerifyResult, and to `observe` the profile ID and a closed outcome. No URL,
//   no body, no error message.
import { createKeySet, isTokenProfiles, verifyAccessToken } from './index.js';
import type { KeySet, TokenProfile, TokenProfiles, VerifyResult } from './index.js';

export type JwksOutcome = 'ok' | 'timeout' | 'too_large' | 'bad_status' | 'encoding' | 'bad_type' | 'bad_json' | 'bad_key' | 'network';
export const JWKS_OUTCOMES: readonly JwksOutcome[] = Object.freeze(['ok', 'timeout', 'too_large', 'bad_status', 'encoding', 'bad_type', 'bad_json', 'bad_key', 'network']);

/** The request this module makes. */
export interface JwksRequestInit {
  readonly method: 'GET';
  readonly redirect: 'manual';
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}
/** A fetch function (globalThis.fetch is one). */
export type JwksFetch = (url: string, init: JwksRequestInit) => Promise<Response>;

export interface JwksVerifierOptions {
  /** Compiled with compileTokenProfiles. */
  readonly profiles: TokenProfiles;
  readonly fetch: JwksFetch;
  /** Called after each attempt, with the profile ID and the outcome only (for a metric). Errors are ignored. */
  readonly observe?: (event: { readonly profileId: string; readonly outcome: JwksOutcome }) => void;
  /** 100 to 30,000. Default 5,000. */
  readonly timeoutMs?: number;
  /** 1,024 to 1,048,576. Default 65,536. */
  readonly maxBytes?: number;
  /** 1,000 to 86,400,000. Default 600,000 (10 minutes). */
  readonly refreshAfterMs?: number;
  /** 0 to 3,600,000. Default 30,000. */
  readonly cooldownMs?: number;
  /** 0 to 86,400,000 (24 hours). Default 3,600,000 (1 hour). */
  readonly maxStaleMs?: number;
}

export interface JwksVerifier {
  /**
   * Verifies a token with the cached keys, fetching them when ADR-058 §5 says so. `now` is the host's
   * time. `signal` (the request's) ends the wait for the keys: the result is then `unavailable`, and
   * the fetch, shared with other verifications, goes on. Without it, the wait ends with the fetch.
   */
  verify(token: unknown, now: Date, signal?: AbortSignal): Promise<VerifyResult>;
}

export const JWKS_DEFAULTS: Readonly<{ timeoutMs: number; maxBytes: number; refreshAfterMs: number; cooldownMs: number; maxStaleMs: number }> = Object.freeze({
  timeoutMs: 5_000, maxBytes: 65_536, refreshAfterMs: 600_000, cooldownMs: 30_000, maxStaleMs: 3_600_000,
});
const LIMITS: Readonly<Record<keyof typeof JWKS_DEFAULTS, readonly [number, number]>> = {
  timeoutMs: [100, 30_000], maxBytes: [1_024, 1_048_576], refreshAfterMs: [1_000, 86_400_000], cooldownMs: [0, 3_600_000], maxStaleMs: [0, 86_400_000],
};

const ACCEPT = 'application/jwk-set+json, application/json';
const MEDIA_TYPES = new Set(['application/json', 'application/jwk-set+json']);

/** No Content-Encoding, or identity only (G1-01e, DOC-14 option A). */
function identityEncoding(value: string | null): boolean {
  return value === null || value.trim().toLowerCase() === 'identity';
}

/** True for `application/json` or `application/jwk-set+json`, with no parameter or a UTF-8 charset only. */
function acceptableType(value: string | null): boolean {
  if (value === null) return false;
  const [type, ...params] = value.split(';').map((p) => p.trim().toLowerCase());
  if (type === undefined || !MEDIA_TYPES.has(type)) return false;
  return params.every((p) => p === 'charset=utf-8' || p === 'charset="utf-8"');
}

class Failed {
  readonly outcome: JwksOutcome;
  constructor(outcome: JwksOutcome) {
    this.outcome = outcome;
  }
}

/** The most reads of one body (empty chunks add no bytes, so the byte limit alone does not end a body). */
const MAX_BODY_CHUNKS = 4096;

// Bound both the wait for headers and each read, even when a host ignores the signal.
async function withinDeadline<T>(work: () => Promise<T>, signal: AbortSignal, late?: (value: T) => void): Promise<T> {
  if (signal.aborted) throw new Failed('timeout');
  let onAbort: () => void = () => {};
  const promise = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Failed('timeout'));
  });
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const pending = work();
    if (late !== undefined) {
      void pending.then(value => { if (signal.aborted) late(value); }).catch(() => {});
    }
    return await Promise.race([promise, pending]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function readWithin(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal): Promise<ReadableStreamReadResult<Uint8Array>> {
  return withinDeadline(() => reader.read(), signal);
}

/**
 * The body, read incrementally and given up past `maxBytes`, past MAX_BODY_CHUNKS reads, or at the
 * deadline (each read races `signal`: RV-07, DOC-17 R-13). The reader is always released.
 */
async function bodyOf(res: Response, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> {
  const reader = res.body?.getReader();
  if (reader === undefined) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  let reads = 0;
  try {
    for (;;) {
      if (++reads > MAX_BODY_CHUNKS) throw new Failed('too_large');
      const { done, value } = await readWithin(reader, signal);
      if (done) break;
      // Only bytes count against the limit (an injected fetch could give anything).
      if (!(value instanceof Uint8Array)) throw new Failed('network');
      total += value.byteLength;
      if (total > maxBytes) throw new Failed('too_large');
      chunks.push(value);
    }
  } catch (e) {
    // Given up (past the limit, the deadline, the network): the stream is cancelled and unlocked.
    void reader.cancel().catch(() => undefined);
    throw e;
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** One attempt: the key set of the profile, or the outcome of the failure. */
async function fetchKeySet(profile: TokenProfile, fetch: JwksFetch, timeoutMs: number, maxBytes: number): Promise<{ keySet: KeySet } | { outcome: JwksOutcome }> {
  const signal = AbortSignal.timeout(timeoutMs);
  let res: Response;
  try {
    res = await withinDeadline(
      () => fetch(profile.jwks.url, { method: 'GET', redirect: 'manual', headers: { accept: ACCEPT, 'accept-encoding': 'identity' }, signal }),
      signal,
      response => { void response.body?.cancel().catch(() => undefined); },
    );
  } catch {
    return { outcome: signal.aborted ? 'timeout' : 'network' };
  }
  try {
    if (res.status !== 200) throw new Failed('bad_status');
    if (!identityEncoding(res.headers.get('content-encoding'))) throw new Failed('encoding');
    if (!acceptableType(res.headers.get('content-type'))) throw new Failed('bad_type');
    const declared = res.headers.get('content-length');
    if (declared !== null && (!/^[0-9]{1,16}$/.test(declared.trim()) || Number(declared.trim()) > maxBytes)) throw new Failed('too_large');
    const bytes = await bodyOf(res, maxBytes, signal);
    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
    } catch {
      throw new Failed('bad_json');
    }
    const made = createKeySet(json, profile);
    if (made.status !== 'ok') throw new Failed('bad_key');
    return { keySet: made.keySet };
  } catch (e) {
    void res.body?.cancel().catch(() => undefined);
    if (e instanceof Failed) return { outcome: e.outcome };
    return { outcome: signal.aborted ? 'timeout' : 'network' };
  }
}

/**
 * True once `wait` resolves, false as soon as `signal` aborts. `wait` itself goes on either way, and
 * the listener is removed when it settles. A rejection of `wait` (none is expected: an attempt's
 * failures are outcomes) reaches a caller that is still waiting.
 */
function waitUnlessAborted(wait: Promise<void>, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal === undefined) return wait.then(() => true);
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve, reject) => {
    const onAbort = (): void => resolve(false);
    signal.addEventListener('abort', onAbort, { once: true });
    wait.then(
      () => { signal.removeEventListener('abort', onAbort); resolve(true); },
      (e: unknown) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

function setting(options: JwksVerifierOptions, name: keyof typeof JWKS_DEFAULTS): number {
  const v = options[name];
  if (v === undefined) return JWKS_DEFAULTS[name];
  const [min, max] = LIMITS[name];
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) throw new TypeError(`${name}: an integer from ${min} to ${max}`);
  return v;
}

interface Cache {
  keySet: KeySet | undefined;
  /** The host time (ms) of the last success and of the last attempt. */
  successAt: number;
  attemptAt: number | undefined;
  pending: Promise<void> | undefined;
}

/**
 * A verifier that fetches and caches the JWKS of each profile (ADR-058 §5). Throws TypeError on wrong
 * options; never for a token or an answer of the IdP.
 */
export function createJwksVerifier(options: JwksVerifierOptions): JwksVerifier {
  const { profiles, fetch, observe } = options;
  if (!isTokenProfiles(profiles)) throw new TypeError('profiles: compiled with compileTokenProfiles');
  if (typeof fetch !== 'function') throw new TypeError('fetch: a function');
  if (observe !== undefined && typeof observe !== 'function') throw new TypeError('observe: a function');
  const timeoutMs = setting(options, 'timeoutMs');
  const maxBytes = setting(options, 'maxBytes');
  const refreshAfterMs = setting(options, 'refreshAfterMs');
  const cooldownMs = setting(options, 'cooldownMs');
  const maxStaleMs = setting(options, 'maxStaleMs');

  const caches = new Map<string, Cache>(profiles.profiles.map((p) => [p.id, { keySet: undefined, successAt: 0, attemptAt: undefined, pending: undefined }]));
  const profileById = new Map(profiles.profiles.map((p) => [p.id, p]));
  const since = (at: number, now: number): number => Math.max(0, now - at);
  const fresh = (c: Cache, now: number): KeySet | undefined => (c.keySet !== undefined && since(c.successAt, now) < refreshAfterMs ? c.keySet : undefined);
  const usable = (c: Cache, now: number): KeySet | undefined => (c.keySet !== undefined && since(c.successAt, now) < refreshAfterMs + maxStaleMs ? c.keySet : undefined);

  /** Refetches unless an attempt is under way (then waits for it) or the last one is within the cooldown. */
  async function refetch(id: string, c: Cache, now: number): Promise<void> {
    if (c.pending !== undefined) return c.pending;
    if (c.attemptAt !== undefined && since(c.attemptAt, now) < cooldownMs) return;
    c.attemptAt = now;
    const profile = profileById.get(id) as TokenProfile;
    const run = (async () => {
      const r = await fetchKeySet(profile, fetch, timeoutMs, maxBytes);
      if ('keySet' in r) {
        c.keySet = r.keySet;
        c.successAt = now;
      }
      try {
        observe?.({ profileId: id, outcome: 'keySet' in r ? 'ok' : r.outcome });
      } catch {
        // A metric never breaks a verification.
      }
    })();
    c.pending = run;
    try {
      await run;
    } finally {
      c.pending = undefined;
    }
  }

  return Object.freeze({
    async verify(token: unknown, now: Date, signal?: AbortSignal): Promise<VerifyResult> {
      if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new TypeError('now must be a valid Date');
      if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('signal must be an AbortSignal');
      const t = now.getTime();
      // Whether the verification got as far as asking for the profile's keys (after the input, the
      // headers, the issuer, the alg and the kid were checked).
      let asked = false;
      const verifyWith = (pick: (c: Cache, now: number) => KeySet | undefined): Promise<VerifyResult> => verifyAccessToken(token, {
        profiles, now, keys: { get: (id: string) => { asked = true; const c = caches.get(id); return c === undefined ? undefined : pick(c, t); } },
      });
      // 1. The fresh keys only: everything a token can fail before its keys are needed fails here, with no request.
      const first = await verifyWith(fresh);
      const due = asked && (first.status === 'unavailable' || (first.status === 'rejected' && first.reason === 'unknown_key'));
      if (!due || first.profileId === undefined) return first;
      const c = caches.get(first.profileId);
      if (c === undefined) return first;
      // 2. Keys missing or due, or an unknown kid: one refetch (cooldown and single flight), then the
      // usable keys. The caller's signal ends its own wait only; an aborted caller starts nothing.
      const unavailable: VerifyResult = Object.freeze({ status: 'unavailable', profileId: first.profileId });
      if (signal?.aborted === true) return unavailable;
      const before = c.keySet;
      if (!(await waitUnlessAborted(refetch(first.profileId, c, t), signal))) return unavailable;
      if (first.status === 'rejected' && c.keySet === before && fresh(c, t) !== undefined) return first;
      return verifyWith(usable);
    },
  });
}
