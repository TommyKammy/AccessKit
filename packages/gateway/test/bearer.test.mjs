// G1-02c (ADR-059 §7) and G1-01d: Bearer authentication in front of the gateway's routes, with the real
// verifier of @accesskit-js/identity-jose (createJwksVerifier, ADR-058) over loopback HTTP. Keys and
// tokens are synthetic, made here with Web Crypto (ES256); the JWKS comes from an injected fetch and
// the time is the test's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { params } from '../../../test/support/runs.mjs';
import { compileTokenProfiles } from '@accesskit-js/identity-jose';
import { createJwksVerifier } from '@accesskit-js/identity-jose/jwks';
import { bearerToken, createBearerAuthenticator } from '../dist/index.js';
import { createGateway, errorBody, raw, start } from './http.mjs';

const T0 = Date.parse('2026-12-17T00:00:00Z');
const S = Math.floor(T0 / 1000);
const ISSUER = 'https://idp.example.test/a';
const AUDIENCE = 'https://api.example.test';
const JWKS_URL = 'https://idp.example.test/a/jwks';

const b64u = (bytes) => Buffer.from(bytes).toString('base64url');
const json64 = (o) => b64u(new TextEncoder().encode(JSON.stringify(o)));

async function pair(kid) {
  const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', publicKey);
  return { kid, privateKey, jwk: { kty, crv, x, y, kid, alg: 'ES256', use: 'sig' } };
}
/** An ES256 JWS (the signature is r || s, as JWS wants and Web Crypto gives). */
async function sign(key, claims = {}, header = {}) {
  const input = `${json64({ alg: 'ES256', kid: key.kid, typ: 'at+jwt', ...header })}.${json64({ iss: ISSUER, sub: 'svc-1', aud: AUDIENCE, exp: S + 3600, ...claims })}`;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.privateKey, new TextEncoder().encode(input));
  return `${input}.${b64u(new Uint8Array(sig))}`;
}

const k1 = await pair('k-1');
const stranger = await pair('k-1'); // the same kid, another key

const compiled = compileTokenProfiles([{ id: 'idp-a', issuer: ISSUER, audience: [AUDIENCE], algorithms: ['ES256'], tokenType: { typ: 'at+jwt' }, jwks: { url: JWKS_URL } }]);
assert.equal(compiled.status, 'ok');

/** A gateway with one route, the real JWKS verifier and a resolver the test controls. */
function fixture({ jwks = 'ok', resolveWith, limits } = {}) {
  const calls = { verify: 0, resolve: [], fetch: 0, now: 0, signals: [], jwksSignals: [] };
  const jwksFetch = async (url, init) => {
    calls.fetch++;
    calls.jwksSignals.push(init.signal);
    if (jwks === 'down') throw new Error('network');
    // An IdP that does not answer: the fetch ends at the verifier's own deadline only.
    if (jwks === 'hang') return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    return new Response(JSON.stringify({ keys: [k1.jwk] }), { headers: { 'content-type': 'application/json' } });
  };
  const verifier = createJwksVerifier({ profiles: compiled.profiles, fetch: jwksFetch });
  const authenticate = createBearerAuthenticator({
    verify: (token, now, signal) => { calls.verify++; calls.signals.push(signal); return verifier.verify(token, now, signal); },
    now: () => { calls.now++; return new Date(T0); },
    async resolve(identity, signal) {
      calls.resolve.push({ identity, frozen: Object.isFrozen(identity), signal: signal instanceof AbortSignal });
      if (resolveWith !== undefined) return resolveWith(identity);
      return { status: 'authenticated', principal: { id: `${identity.profileId}:${identity.subject}` } };
    },
  });
  const events = [];
  const gateway = createGateway({
    routes: [{ method: 'GET', path: '/v1/me', handle: async (i) => ({ status: 200, body: { who: i.principal.id } }) }],
    authenticate,
    log: (e) => events.push(e),
    ...(limits === undefined ? {} : { limits }),
  });
  return { gateway, calls, events };
}

test('the Authorization header: one, "Bearer", one space, a compact JWS; nothing else', () => {
  const h = (v) => new Headers(v === undefined ? {} : { authorization: v });
  const accepted = [['Bearer a.b.c', 'a.b.c'], ['bearer a.b.c', 'a.b.c'], ['BEARER A_-.b9.C', 'A_-.b9.C'], ['  Bearer a.b.c  ', 'a.b.c']];
  for (const [v, t] of accepted) assert.equal(bearerToken(h(v)), t, v);
  const refused = [
    undefined, '', 'Bearer', 'Bearer ', 'Bearer  a.b.c', 'Bearer\ta.b.c', 'Basic a.b.c', 'Token a.b.c', 'Bearera.b.c',
    'Bearer a.b', 'Bearer a.b.c.d', 'Bearer a..c', 'Bearer .b.c', 'Bearer a.b.', 'Bearer a.b=.c', 'Bearer a+b.c.d', 'Bearer a/b.c.d',
    'Bearer a.b.c;x=1', 'Bearer a.b.c x', 'Bearer a.b.c, Bearer d.e.f', 'Bearer a.b.c,Bearer d.e.f', 'Bearer "a.b.c"', 'Bearer a.b.cé',
  ];
  for (const v of refused) assert.equal(bearerToken(h(v)), null, String(v));
  // Two headers are one value joined by ", ", which is refused.
  const two = new Headers();
  two.append('authorization', 'Bearer a.b.c');
  two.append('authorization', 'Bearer d.e.f');
  assert.equal(bearerToken(two), null);
  // Against an independent reading of the same rule.
  const part = fc.stringMatching(/^[A-Za-z0-9_\-.=+/ ]{0,6}$/);
  const scheme = fc.constantFrom('Bearer', 'bearer', 'BeArEr', 'Basic', 'Bearer ', '');
  fc.assert(fc.property(scheme, fc.constantFrom(' ', '', '  ', '\t'), fc.array(part, { minLength: 1, maxLength: 4 }), (sc, sp, parts) => {
    const value = `${sc}${sp}${parts.join('.')}`;
    let headers;
    try { headers = h(value); } catch { return; }
    const v = headers.get('authorization');
    const at = v.indexOf(' ');
    const token = at < 0 ? '' : v.slice(at + 1);
    const pieces = token.split('.');
    const expected = at >= 0 && v.slice(0, at).toLowerCase() === 'bearer' && pieces.length === 3 && pieces.every((x) => /^[A-Za-z0-9_-]+$/.test(x)) ? token : null;
    assert.equal(bearerToken(headers), expected, JSON.stringify(value));
  }), params(500));
});

test('a valid token reaches the route with the principal the host resolved, and only the identity goes to resolve', async () => {
  const { gateway, calls } = fixture();
  const { base } = await start(gateway);
  const token = await sign(k1);
  for (const scheme of ['Bearer', 'bearer']) {
    const res = await fetch(`${base}/v1/me`, { headers: { authorization: `${scheme} ${token}` } });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { who: 'idp-a:svc-1' });
  }
  assert.equal(calls.verify, 2);
  assert.ok(calls.signals.every((x) => x instanceof AbortSignal), 'verify gets the request\'s signal (G1-01d)');
  assert.equal(calls.fetch, 1); // the JWKS is cached
  for (const r of calls.resolve) {
    assert.deepEqual(r.identity, { profileId: 'idp-a', issuer: ISSUER, subject: 'svc-1' });
    assert.equal(r.frozen, true);
    assert.equal(r.signal, true);
  }
});

test('a header in any other form is 401 before anything is verified', async () => {
  const { gateway, calls } = fixture();
  const { base, port } = await start(gateway);
  const token = await sign(k1);
  for (const value of [undefined, `Basic ${token}`, `Bearer  ${token}`, `Bearer ${token}.x`, `Token ${token}`, `Bearer ${token};x=1`]) {
    const res = await fetch(`${base}/v1/me`, { headers: value === undefined ? {} : { authorization: value } });
    assert.equal(res.status, 401, String(value));
    assert.equal(res.headers.get('www-authenticate'), 'Bearer');
    errorBody('unauthenticated')(await res.text());
  }
  // Two Authorization headers on the wire: the adapter keeps both (joined), and the pair is refused.
  const twice = await raw(port, `GET /v1/me HTTP/1.1\r\nHost: a\r\nAuthorization: Bearer ${token}\r\nAuthorization: Bearer ${token}\r\nConnection: close`);
  assert.equal(twice.status, 401);
  assert.equal(calls.verify, 0);
  assert.equal(calls.now, 0);
  assert.equal(calls.resolve.length, 0);
});

test('a token the verifier rejects is 401, an unavailable verifier 503; neither reaches resolve', async () => {
  const { gateway, calls } = fixture();
  const { base } = await start(gateway);
  const cases = [
    await sign(k1, { exp: S - 1 }), // expired
    await sign(k1, { iss: 'https://idp.example.test/other' }), // unknown issuer
    await sign(k1, { aud: 'https://elsewhere.example.test' }), // another audience
    await sign(stranger), // signed by another key
    await sign(k1, {}, { typ: 'JWT' }), // not an access token
    await sign(k1, {}, { alg: 'HS256' }), // a symmetric algorithm
  ];
  for (const [i, token] of cases.entries()) {
    const res = await fetch(`${base}/v1/me`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 401, `case ${i}`);
    errorBody('unauthenticated')(await res.text());
  }
  assert.equal(calls.verify, cases.length);
  assert.equal(calls.resolve.length, 0);

  const down = fixture({ jwks: 'down' });
  const d = await start(down.gateway);
  const res = await fetch(`${d.base}/v1/me`, { headers: { authorization: `Bearer ${await sign(k1)}` } });
  assert.equal(res.status, 503);
  errorBody('unavailable')(await res.text());
  assert.equal(down.calls.resolve.length, 0);
});

test('the host\'s resolve decides: rejected is 401, unavailable 503, a throw or a bad result 500', async () => {
  const token = await sign(k1);
  const cases = [
    [() => ({ status: 'rejected' }), 401, 'unauthenticated'],
    [() => ({ status: 'unavailable' }), 503, 'unavailable'],
    [() => { throw new Error('secret-detail'); }, 500, 'internal_error'],
    [() => ({ status: 'authenticated' }), 500, 'internal_error'],
    [() => ({ status: 'authenticated', principal: { id: 'x' }, role: 'admin' }), 500, 'internal_error'],
  ];
  for (const [resolveWith, status, code] of cases) {
    const { gateway, events } = fixture({ resolveWith });
    const res = await gateway.fetch(new Request('http://h/v1/me', { headers: { authorization: `Bearer ${token}` } }));
    assert.equal(res.status, status, code);
    const text = await res.text();
    errorBody(code)(text);
    assert.equal(text.includes('secret'), false);
    assert.deepEqual(events.map((e) => e.kind), status === 500 ? ['authenticate_error'] : []);
  }
});

test('a verifier or clock that breaks its contract is 500, never an allow', async () => {
  const token = await sign(k1);
  const routes = [{ method: 'GET', path: '/v1/me', handle: async () => ({ status: 200, body: {} }) }];
  const resolve = async () => ({ status: 'authenticated', principal: 'p' });
  const now = () => new Date(T0);
  const broken = [
    { verify: async () => ({ status: 'verified', profileId: 'idp-a', issuer: ISSUER }), now, resolve },
    { verify: async () => ({ status: 'ok' }), now, resolve },
    { verify: async () => ({ status: 'pending', profileId: 'idp-a', issuer: ISSUER, subject: 'svc-1' }), now, resolve },
    { verify: async () => null, now, resolve },
    { verify: async () => { throw new TypeError('wrong call'); }, now, resolve },
    { verify: async () => ({ status: 'verified', profileId: 'idp-a', issuer: ISSUER, subject: 'svc-1' }), now: () => new Date(Number.NaN), resolve },
    { verify: async () => ({ status: 'verified', profileId: 'idp-a', issuer: ISSUER, subject: 'svc-1' }), now: () => T0, resolve },
  ];
  for (const [i, options] of broken.entries()) {
    const gateway = createGateway({ routes, authenticate: createBearerAuthenticator(options) });
    const res = await gateway.fetch(new Request('http://h/v1/me', { headers: { authorization: `Bearer ${token}` } }));
    assert.equal(res.status, 500, `case ${i}`);
  }
  for (const bad of [undefined, null, {}, { verify: 1, now, resolve }, { verify: async () => {}, now: 1, resolve }, { verify: async () => {}, now, resolve: 'r' }]) {
    assert.throws(() => createBearerAuthenticator(bad), TypeError);
  }
});

test('past the deadline, a wait for the IdP\'s keys is 503 and the place comes back at once; the fetch goes on (G1-01d)', async () => {
  const { gateway, calls } = fixture({ jwks: 'hang', limits: { deadlineMs: 200, maxConcurrent: 1 } });
  const { base } = await start(gateway);
  const token = await sign(k1);
  const started = performance.now();
  const res = await fetch(`${base}/v1/me`, { headers: { authorization: `Bearer ${token}` } });
  const took = performance.now() - started;
  assert.equal(res.status, 503);
  errorBody('unavailable')(await res.text());
  assert.ok(took >= 150 && took < 2_000, `took ${took} ms`);
  // The one place is free again: a request with no token gets its 401, not the 503 of a full gateway.
  const next = await fetch(`${base}/v1/me`);
  assert.equal(next.status, 401);
  errorBody('unauthenticated')(await next.text());
  // The JWKS fetch, shared with other requests, was not stopped by the request's deadline.
  assert.equal(calls.fetch, 1);
  assert.equal(calls.jwksSignals[0].aborted, false);
  assert.equal(calls.resolve.length, 0);
});
