/**
 * Bearer authentication (G1-02c, ADR-059 §7) for createGateway's `authenticate`.
 *
 * createBearerAuthenticator({ verify, now, resolve }) returns the function the gateway calls with the
 * request's headers. It takes exactly one Authorization header of the form "Bearer <JWS compact>":
 *   - the scheme is case-insensitive, then exactly one space, then the token's three base64url parts;
 *   - another scheme, no header, an empty token, extra spaces or parameters, or two headers (which
 *     Headers joins with ", ") are rejected (401) before anything is verified.
 * The token goes to the host's verifier (ADR-058: createJwksVerifier(...).verify), with the host's
 * time and the request's signal (G1-01d): past the request's deadline, the wait for the IdP's keys
 * ends as unavailable, so the request's place among maxConcurrent comes back with its 503.
 * rejected is 401, unavailable is 503; only verified goes on, to the host's resolve, which maps
 * the verified identity (profile, issuer, subject) to the host's principal and checks what the token
 * cannot say (disabled, membership, epoch: ADR-058 §3). Its result is the gateway's AuthResult.
 * Nothing here reads a clock, the network or the token's claims: the result of verify is closed.
 */
import type { VerifyResult } from '@accesskit-js/identity-jose';
import type { AuthResult } from './route-types.js';

/** What a verified token says, and all that resolve receives. */
export interface VerifiedIdentity {
  readonly profileId: string;
  readonly issuer: string;
  readonly subject: string;
}

export interface BearerOptions<P> {
  /**
   * Verifies a token at a time (ADR-058). A JwksVerifier's verify, bound to it. `signal` is the
   * request's; a verifier that waits (for keys) should stop waiting when it aborts.
   */
  verify(token: string, now: Date, signal: AbortSignal): Promise<VerifyResult>;
  /** The host's clock. */
  now(): Date;
  /** Maps a verified identity to the host's principal, or rejects it (401) or is unavailable (503). */
  resolve(identity: VerifiedIdentity, signal: AbortSignal): Promise<AuthResult<P>>;
}

export type BearerAuthenticator<P> = (headers: Headers, signal: AbortSignal) => Promise<AuthResult<P>>;

/** "Bearer", one space, a JWS in compact serialization (three base64url parts, none empty). */
const BEARER = /^bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i;

const REJECTED: AuthResult<never> = Object.freeze({ status: 'rejected' });
const UNAVAILABLE: AuthResult<never> = Object.freeze({ status: 'unavailable' });

const isFn = (v: unknown): v is (...a: never[]) => unknown => typeof v === 'function';
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** The token of the one Authorization header, if it has the one accepted form. */
export function bearerToken(headers: Headers): string | null {
  const value = headers.get('authorization');
  if (value === null) return null;
  const m = BEARER.exec(value);
  return m === null ? null : m[1]!;
}

export function createBearerAuthenticator<P>(options: BearerOptions<P>): BearerAuthenticator<P> {
  if (!isRecord(options)) throw new TypeError('options must be an object');
  const { verify, now, resolve } = options;
  if (!isFn(verify)) throw new TypeError('verify must be a function');
  if (!isFn(now)) throw new TypeError('now must be a function');
  if (!isFn(resolve)) throw new TypeError('resolve must be a function');

  return async (headers: Headers, signal: AbortSignal): Promise<AuthResult<P>> => {
    const token = bearerToken(headers);
    if (token === null) return REJECTED;
    const time = now();
    if (!(time instanceof Date) || !Number.isFinite(time.getTime())) throw new TypeError('now() must return a valid Date');
    const result: unknown = await verify(token, time, signal);
    if (!isRecord(result)) throw new TypeError('verify returned an unknown result');
    if (result.status === 'rejected') return REJECTED;
    if (result.status === 'unavailable') return UNAVAILABLE;
    if (result.status !== 'verified') throw new TypeError('verify returned an unknown result');
    const { profileId, issuer, subject } = result;
    if (typeof profileId !== 'string' || typeof issuer !== 'string' || typeof subject !== 'string') {
      throw new TypeError('verify returned an unknown result');
    }
    if (signal.aborted) return UNAVAILABLE;
    return resolve(Object.freeze({ profileId, issuer, subject }), signal);
  };
}
