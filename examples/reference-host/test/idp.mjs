// G1-02d: a synthetic identity provider for the reference host's tests. One ES256 key (Web Crypto), one
// token profile, and the real verifier of @accesskit-js/identity-jose (createJwksVerifier, ADR-058) over a
// JWKS that an injected fetch serves; nothing goes to the network. Tokens are made here and expire an
// hour after they are made, by the test process's clock (the host's `identity.now`).
import { compileTokenProfiles } from '@accesskit-js/identity-jose';
import { createJwksVerifier } from '@accesskit-js/identity-jose/jwks';

export const ISSUER = 'https://idp.example.test/reference';
export const AUDIENCE = 'https://api.example.test';
export const PROFILE_ID = 'idp-test';
const JWKS_URL = 'https://idp.example.test/reference/jwks';

const b64u = (bytes) => Buffer.from(bytes).toString('base64url');
const json64 = (o) => b64u(new TextEncoder().encode(JSON.stringify(o)));

async function pair(kid) {
  const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', publicKey);
  return { kid, privateKey, jwk: { kty, crv, x, y, kid, alg: 'ES256', use: 'sig' } };
}

const key = await pair('k-1');
/** Another key with the same kid: its tokens never verify. */
export const strangerKey = await pair('k-1');

/** An ES256 access token (typ at+jwt) of `subject`; `claims` and `header` override the defaults. */
export async function issue(subject, { claims = {}, header = {}, signer = key } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const input = `${json64({ alg: 'ES256', kid: signer.kid, typ: 'at+jwt', ...header })}.${json64({ iss: ISSUER, sub: subject, aud: AUDIENCE, iat: now, exp: now + 3600, ...claims })}`;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer.privateKey, new TextEncoder().encode(input));
  return `${input}.${b64u(new Uint8Array(sig))}`;
}

const compiled = compileTokenProfiles([{ id: PROFILE_ID, issuer: ISSUER, audience: [AUDIENCE], algorithms: ['ES256'], tokenType: { typ: 'at+jwt' }, jwks: { url: JWKS_URL } }]);
if (compiled.status !== 'ok') throw new Error('the test token profile did not compile');

/**
 * The host's `identity` option: a fresh verifier (its own key cache) over the test key. `jwks: 'down'`
 * makes the IdP unreachable, so a token cannot be verified (unavailable).
 */
export function testIdentity({ jwks = 'ok' } = {}) {
  const verifier = createJwksVerifier({
    profiles: compiled.profiles,
    fetch: async () => {
      if (jwks === 'down') throw new Error('network');
      return new Response(JSON.stringify({ keys: [key.jwk] }), { headers: { 'content-type': 'application/json' } });
    },
  });
  return { verify: (token, now, signal) => verifier.verify(token, now, signal), now: () => new Date() };
}

const subjects = new WeakMap(); // directory -> Map(principal and tenant -> subject)
let next = 0;

/**
 * A token whose verified identity is bound to `id` in `tenantId` (the only membership if omitted) in
 * `directory`; the binding is made the first time and reused after.
 */
export async function tokenFor(directory, id, tenantId) {
  if (!subjects.has(directory)) subjects.set(directory, new Map());
  const bound = subjects.get(directory);
  const k = JSON.stringify([id, tenantId ?? null]);
  if (!bound.has(k)) {
    const subject = `sub-${++next}`;
    directory.bindIdentity({ profileId: PROFILE_ID, issuer: ISSUER, subject }, id, ...(tenantId === undefined ? [] : [tenantId]));
    bound.set(k, subject);
  }
  return issue(bound.get(k));
}

/** G1-02d: whether a request goes to the Gateway (every GET under /v1/tickets/). */
// G1-03d: and the tickets' PATCH (any method under /v1/tickets/ is the Gateway's).
export const forGateway = (method, path) => ['GET', 'PATCH'].includes((method ?? 'GET').toUpperCase()) && path.startsWith('/v1/tickets/');

/**
 * The bearer token for the Gateway of the principal and tenant of a session token (the tests' way to
 * say "this principal"); anything that is not a session is returned as it is (and refused).
 */
export async function gatewayToken(directory, sessionToken) {
  const s = directory.session(sessionToken);
  return s === undefined ? sessionToken : tokenFor(directory, s.principalId, s.tenantId);
}
