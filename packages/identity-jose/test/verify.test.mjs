// G1-01b (ADR-058, acceptance G01): the verification of access tokens with synthetic keys and
// tokens made here. Every token is signed in the test; no real IdP, key or token is used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, createPublicKey, generateKeyPairSync } from 'node:crypto';
import fc from 'fast-check';
import { params } from '../../../test/support/runs.mjs';
import { CompactSign, exportJWK, generateKeyPair } from 'jose';
import {
  MAX_TOKEN_LENGTH, REJECT_REASONS, compileTokenProfiles, createKeySet, isTokenProfiles, verifyAccessToken,
} from '../dist/index.js';

const NOW = new Date('2026-12-17T00:00:00Z');
const T = Math.floor(NOW.getTime() / 1000);
const ISSUER = 'https://idp.example.test/tenant-a';
const OTHER_ISSUER = 'https://idp.example.test/tenant-b';
const AUDIENCE = 'https://api.example.test';

const enc = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

/** Key pairs with their public JWKs, by algorithm. */
async function pair(alg, kid, options = {}) {
  const { publicKey, privateKey } = await generateKeyPair(alg, { extractable: true, ...options });
  const jwk = { ...(await exportJWK(publicKey)), kid };
  return { alg, kid, publicKey, privateKey, jwk };
}
const keysRS = await pair('RS256', 'rs-1');
const keysRS2 = await pair('RS256', 'rs-2');
const keysPS = await pair('PS256', 'ps-1');
const keysES = await pair('ES256', 'es-1');
const keysED = await pair('EdDSA', 'ed-1', { crv: 'Ed25519' });
const keysB = await pair('RS256', 'b-1');

const profileDef = (over = {}) => ({
  id: 'idp-a',
  issuer: ISSUER,
  audience: [AUDIENCE],
  algorithms: ['RS256', 'PS256', 'ES256', 'EdDSA'],
  tokenType: { typ: 'at+jwt' },
  jwks: { url: 'https://idp.example.test/tenant-a/jwks' },
  ...over,
});

function compile(defs, options) {
  const r = compileTokenProfiles(defs, options);
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.profiles;
}
function keySetOf(profile, keys) {
  const r = createKeySet({ keys }, profile);
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.keySet;
}

const profiles = compile([profileDef()]);
const [profileA] = profiles.profiles;
const keySetA = keySetOf(profileA, [keysRS.jwk, keysPS.jwk, keysES.jwk, keysED.jwk]);
const keys = new Map([['idp-a', keySetA]]);
const verify = (token, over = {}) => verifyAccessToken(token, { profiles, keys, now: NOW, ...over });

const claims = (over = {}) => ({ iss: ISSUER, sub: 'svc-123', aud: AUDIENCE, exp: T + 300, iat: T - 10, ...over });
/** A token signed by jose with any header and any payload (unchecked claims). */
async function sign(k, payload = claims(), header = {}) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return new CompactSign(new TextEncoder().encode(body)).setProtectedHeader({ alg: k.alg, kid: k.kid, typ: 'at+jwt', ...header }).sign(k.privateKey);
}
/** A token signed with Web Crypto over any header (jose refuses some headers when signing). */
async function signRaw(k, header, payload = claims()) {
  const input = `${enc(header)}.${enc(payload)}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', k.privateKey, new TextEncoder().encode(input));
  return `${input}.${Buffer.from(sig).toString('base64url')}`;
}
const reasonOf = async (token, over) => {
  const r = await verify(token, over);
  assert.equal(r.status, 'rejected', JSON.stringify(r));
  return r.reason;
};

// ---------------------------------------------------------------------------------------------
// Profiles.

test('profiles: a definition compiles to a frozen profile with its defaults', () => {
  assert.ok(isTokenProfiles(profiles));
  assert.ok(!isTokenProfiles({ ...profiles }));
  assert.ok(Object.isFrozen(profileA));
  assert.deepEqual({ ...profileA, audience: [...profileA.audience], algorithms: [...profileA.algorithms], tokenType: { ...profileA.tokenType }, jwks: { ...profileA.jwks } }, {
    id: 'idp-a', issuer: ISSUER, audience: [AUDIENCE], algorithms: ['RS256', 'PS256', 'ES256', 'EdDSA'], tokenType: { typ: 'at+jwt' },
    clockToleranceSeconds: 0, maxTokenAgeSeconds: undefined, jwks: { url: 'https://idp.example.test/tenant-a/jwks' },
  });
  assert.equal(profiles.byIssuer(ISSUER), profileA);
  assert.equal(profiles.byIssuer(`${ISSUER}/`), undefined);
});

test('profiles: what may not be configured is refused, with the path', () => {
  const accessor = profileDef();
  Object.defineProperty(accessor, 'issuer', { get: () => ISSUER, enumerable: true });
  const cases = [
    [[], ''],
    [{}, ''],
    [Array.from({ length: 17 }, (_, i) => profileDef({ id: `p-${i}`, issuer: `${ISSUER}/${i}` })), ''],
    [[profileDef({ algorithms: ['HS256'] })], '/0/algorithms/0'],
    [[profileDef({ algorithms: ['none'] })], '/0/algorithms/0'],
    [[profileDef({ algorithms: ['RS256', 'RS256'] })], '/0/algorithms'],
    [[profileDef({ algorithms: [] })], '/0/algorithms'],
    [[profileDef({ audience: [] })], '/0/audience'],
    [[profileDef({ audience: [''] })], '/0/audience/0'],
    [[profileDef({ issuer: 'a\nb' })], '/0/issuer'],
    [[profileDef({ id: 'IdP A' })], '/0/id'],
    [[profileDef({ tokenType: { typ: 'JWT' } })], '/0/tokenType/typ'],
    [[profileDef({ tokenType: { typ: 'at+jwt', claim: 'token_use', equals: 'access' } })], '/0/tokenType/claim'],
    [[profileDef({ tokenType: {} })], '/0/tokenType/claim'],
    [[profileDef({ tokenType: { claim: 'sub', equals: 'x' } })], '/0/tokenType/claim'],
    [[profileDef({ tokenType: { claim: 'token_use', equals: '' } })], '/0/tokenType/equals'],
    [[profileDef({ tokenType: undefined })], '/0/tokenType'],
    [[profileDef({ clockToleranceSeconds: 61 })], '/0/clockToleranceSeconds'],
    [[profileDef({ clockToleranceSeconds: 1.5 })], '/0/clockToleranceSeconds'],
    [[profileDef({ maxTokenAgeSeconds: 0 })], '/0/maxTokenAgeSeconds'],
    [[profileDef({ jwks: { url: 'http://idp.example.test/jwks' } })], '/0/jwks/url'],
    [[profileDef({ jwks: { url: 'http://127.0.0.1:8080/jwks' } })], '/0/jwks/url'],
    [[profileDef({ jwks: { url: 'https://user:pw@idp.example.test/jwks' } })], '/0/jwks/url'],
    [[profileDef({ jwks: { url: 'https://idp.example.test/jwks#k' } })], '/0/jwks/url'],
    [[profileDef({ jwks: { url: 'HTTPS://idp.example.test/jwks' } })], '/0/jwks/url'],
    [[profileDef({ jwks: { url: 'https://idp.example.test/jwks', headers: {} } })], '/0/jwks/headers'],
    [[profileDef({ roles: ['admin'] })], '/0/roles'],
    [[accessor], '/0/issuer'],
    [[profileDef(), profileDef({ issuer: OTHER_ISSUER })], '/id'],
    [[profileDef(), profileDef({ id: 'idp-b' })], '/issuer'],
  ];
  for (const [defs, path] of cases) assert.deepEqual(compileTokenProfiles(defs), { status: 'error', code: 'INVALID_PROFILE', path }, JSON.stringify(defs));
  assert.equal(compileTokenProfiles([profileDef({ jwks: { url: 'http://127.0.0.1:8080/jwks' } })], { allowLoopbackHttp: true }).status, 'ok');
  assert.equal(compileTokenProfiles([profileDef({ jwks: { url: 'http://idp.example.test/jwks' } })], { allowLoopbackHttp: true }).status, 'error');
});

// ---------------------------------------------------------------------------------------------
// Key sets.

test('key sets: only public, usable keys with a unique kid are kept', async () => {
  const ok = keySetOf(profileA, [keysRS.jwk, { ...keysES.jwk, use: 'sig', alg: 'ES256', key_ops: ['verify'], x5t: 'ignored' }]);
  assert.deepEqual([...ok.kids], ['rs-1', 'es-1']);
  assert.ok(Object.isFrozen(ok));

  const rsaOnly = compile([profileDef({ algorithms: ['RS256'] })]).profiles[0];
  const weak = { jwk: { ...generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ format: 'jwk' }), kid: 'weak' } };
  const left = createKeySet({ keys: [keysRS.jwk, keysES.jwk, keysED.jwk, weak.jwk, { ...keysRS2.jwk, use: 'enc' }, { ...keysPS.jwk, alg: 'PS256' }, { ...keysB.jwk, key_ops: ['sign'] }, { kty: 'oct', kid: 'k-1' }, { kty: 'toString', kid: 'unknown' }] }, rsaOnly);
  assert.equal(left.status, 'ok');
  assert.deepEqual([...left.keySet.kids], ['rs-1'], 'other types, weak RSA, enc keys, other algs and sign-only keys are left out');

  const invalid = [
    [null, 'malformed'],
    [{ keys: {} }, 'malformed'],
    [{ keys: [1] }, 'malformed'],
    [{ keys: Array.from({ length: 33 }, (_, i) => ({ ...keysRS.jwk, kid: `k-${i}` })) }, 'too_many_keys'],
    [{ keys: [{ ...keysRS.jwk, kid: undefined }] }, 'kid'],
    [{ keys: [{ ...keysRS.jwk, kid: '' }] }, 'kid'],
    [{ keys: [keysRS.jwk, { ...keysES.jwk, kid: 'rs-1' }] }, 'kid'],
    [{ keys: [{ ...keysRS.jwk, n: 'not base64url!' }] }, 'malformed'],
    [{ keys: [{ ...keysES.jwk, x: 'AAAA' }] }, 'malformed'],
    [{ keys: [{ ...keysRS.jwk, alg: 1 }] }, 'malformed'],
    [{ keys: [{ ...keysRS.jwk, d: 'AAAA' }] }, 'private_key'],
    [{ keys: [{ kty: 'oct', kid: 'h', k: 'c2VjcmV0' }] }, 'private_key'],
    [{ keys: [] }, 'no_usable_key'],
    [{ keys: [{ ...keysRS.jwk, use: 'enc' }] }, 'no_usable_key'],
  ];
  for (const [jwks, reason] of invalid) assert.deepEqual(createKeySet(jwks, profileA), { status: 'invalid', reason }, JSON.stringify(jwks)?.slice(0, 120));
  const privateJwk = { ...(await exportJWK(keysRS.privateKey)), kid: 'rs-1' };
  assert.deepEqual(createKeySet({ keys: [privateJwk] }, profileA), { status: 'invalid', reason: 'private_key' });
});

// ---------------------------------------------------------------------------------------------
// Verification.

test('RV-07 (DOC-17 R-10): an RSA modulus is counted from its first non-zero bit; leading zero octets do not make a weak key 2048 bits', async () => {
  const rsaOnly = compile([profileDef({ algorithms: ['RS256'] })]).profiles[0];
  const pad = (n, zeros) => Buffer.concat([Buffer.alloc(zeros), Buffer.from(n, 'base64url')]).toString('base64url');
  const weak = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ format: 'jwk' });
  const near = generateKeyPairSync('rsa', { modulusLength: 2040 }).publicKey.export({ format: 'jwk' });
  // 1024 bits padded to 256 octets, and 2040 bits padded to 256 octets: both read 2048 when counting octets.
  for (const [kid, n] of [['weak-1024', pad(weak.n, 128)], ['weak-2040', pad(near.n, 1)], ['weak-1024-more', pad(weak.n, 600)]]) {
    const r = createKeySet({ keys: [keysRS.jwk, { kty: 'RSA', e: 'AQAB', n, kid }] }, rsaOnly);
    assert.equal(r.status, 'ok', kid);
    assert.deepEqual([...r.keySet.kids], ['rs-1'], `${kid} is left out`);
    assert.deepEqual(createKeySet({ keys: [{ kty: 'RSA', e: 'AQAB', n, kid }] }, rsaOnly), { status: 'invalid', reason: 'no_usable_key' }, kid);
  }
  // A 2048-bit key with one leading zero octet (as some libraries export it) is still 2048 bits, and
  // verifies; an all-zero modulus is no key.
  const padded = { ...keysRS.jwk, kid: 'rs-padded', n: pad(keysRS.jwk.n, 1) };
  const set = keySetOf(rsaOnly, [padded]);
  assert.deepEqual([...set.kids], ['rs-padded']);
  const r = await verifyAccessToken(await sign({ ...keysRS, kid: 'rs-padded' }), { profiles: compile([profileDef({ algorithms: ['RS256'] })]), keys: new Map([['idp-a', set]]), now: NOW });
  assert.equal(r.status, 'verified', JSON.stringify(r));
  assert.deepEqual(createKeySet({ keys: [{ kty: 'RSA', e: 'AQAB', n: 'A'.repeat(342), kid: 'zero' }] }, rsaOnly), { status: 'invalid', reason: 'no_usable_key' });
  // The exact bit length: a 2047-bit modulus (256 octets, its top bit clear) is left out, as it is or
  // padded; 2048 and 4096-bit keys as exported are kept.
  const short = generateKeyPairSync('rsa', { modulusLength: 2047 }).publicKey.export({ format: 'jwk' });
  assert.equal(Buffer.from(short.n, 'base64url').length, 256);
  for (const n of [short.n, pad(short.n, 1), pad(short.n, 2)]) {
    assert.deepEqual(createKeySet({ keys: [{ kty: 'RSA', e: 'AQAB', n, kid: 'short' }] }, rsaOnly), { status: 'invalid', reason: 'no_usable_key' }, `2047 bits in ${Buffer.from(n, 'base64url').length} octets`);
  }
  assert.deepEqual([...keySetOf(rsaOnly, [keysRS.jwk]).kids], ['rs-1']);
  const big = generateKeyPairSync('rsa', { modulusLength: 4096 }).publicKey.export({ format: 'jwk' });
  assert.deepEqual([...keySetOf(rsaOnly, [{ ...big, kid: 'big', n: pad(big.n, 600) }]).kids], ['big'], 'padding does not push a 4096-bit key past 8192');
});

test('verified: each accepted algorithm, and only the profile, the issuer and the subject come out', async () => {
  for (const k of [keysRS, keysPS, keysES, keysED]) {
    const r = await verify(await sign(k, claims({ roles: ['admin'], tenant: 't-9', scope: 'all', email: 'x@example.test' })));
    assert.deepEqual(r, { status: 'verified', profileId: 'idp-a', issuer: ISSUER, subject: 'svc-123' }, k.alg);
    assert.ok(Object.isFrozen(r));
  }
  assert.equal((await verify(await sign(keysRS, claims({ aud: ['https://other.example.test', AUDIENCE] })))).status, 'verified');
});

test('the time is the host\'s: no clock is read', async () => {
  const old = await sign(keysRS, claims({ iat: 946684800, exp: 946688400 }));
  assert.equal(await reasonOf(old), 'expired');
  assert.equal((await verify(old, { now: new Date(946686000 * 1000) })).status, 'verified');
  await assert.rejects(verify(old, { now: Date.now() }), TypeError);
  await assert.rejects(verify(old, { now: new Date(NaN) }), TypeError);
});

test('malformed: bounded and checked before decoding', async () => {
  const good = await sign(keysRS);
  const [h, p] = good.split('.');
  for (const t of [undefined, 1, '', 'a.b', 'a.b.c.d', `${good}.`, ` ${good}`, good.replace('.', '..'), `${h}.${p}.`, `${h}.${enc('not json')}.AAAA`, `${enc('[]')}.${p}.AAAA`, `${h}.${enc('[1]')}.AAAA`]) {
    assert.equal(await reasonOf(t), 'malformed', String(t).slice(0, 40));
  }
  const long = await sign(keysRS, claims({ pad: 'x'.repeat(MAX_TOKEN_LENGTH) }));
  assert.ok(long.length > MAX_TOKEN_LENGTH);
  assert.equal(await reasonOf(long), 'malformed');
});

test('forbidden_header: the key location is never taken from the token, and no crit extension is recognized', async () => {
  const embedded = { kty: keysB.jwk.kty, n: keysB.jwk.n, e: keysB.jwk.e };
  for (const header of [{ jku: 'https://attacker.example.test/jwks' }, { x5u: 'https://attacker.example.test/cert' }, { jwk: embedded }, { x5c: ['AAAA'] }, { crit: ['x-unknown'], 'x-unknown': 1 }, { crit: ['b64'], b64: true }]) {
    const t = await signRaw(keysB, { alg: 'RS256', kid: 'rs-1', typ: 'at+jwt', ...header });
    assert.equal(await reasonOf(t), 'forbidden_header', Object.keys(header)[0]);
  }
});

test('unknown_issuer: the unverified issuer only selects a fixed profile', async () => {
  for (const iss of [OTHER_ISSUER, `${ISSUER}/`, ISSUER.toUpperCase(), undefined, 1, [ISSUER]]) {
    assert.equal(await reasonOf(await sign(keysRS, claims({ iss }))), 'unknown_issuer', String(iss));
  }
});

test('algorithm: only the asymmetric algorithms of the profile', async () => {
  const header = enc({ alg: 'HS256', kid: 'rs-1', typ: 'at+jwt' });
  const body = enc(claims());
  const pem = createPublicKey({ key: keysRS.jwk, format: 'jwk' }).export({ type: 'spki', format: 'pem' });
  const confused = `${header}.${body}.${createHmac('sha256', pem).update(`${header}.${body}`).digest('base64url')}`;
  assert.equal(await reasonOf(confused), 'algorithm', 'HS256 with the public key as the secret');
  assert.equal(await reasonOf(`${enc({ alg: 'none', kid: 'rs-1', typ: 'at+jwt' })}.${body}.AAAA`), 'algorithm');
  assert.equal(await reasonOf(await signRaw(keysRS, { kid: 'rs-1', typ: 'at+jwt' })), 'algorithm');

  const rsOnly = compile([profileDef({ algorithms: ['RS256'] })]);
  const rsKeys = new Map([['idp-a', keySetOf(rsOnly.profiles[0], [keysRS.jwk])]]);
  assert.equal((await verify(await sign(keysES), { profiles: rsOnly, keys: rsKeys })).reason, 'algorithm');
  assert.equal((await verify(await sign(keysPS), { profiles: rsOnly, keys: rsKeys })).reason, 'algorithm');
  assert.equal((await verify(await sign(keysRS), { profiles: rsOnly, keys: rsKeys })).status, 'verified');
});

test('unknown_key: a kid is required and must name a key of the profile', async () => {
  assert.equal(await reasonOf(await sign(keysRS, claims(), { kid: undefined })), 'unknown_key');
  assert.equal(await reasonOf(await sign(keysRS, claims(), { kid: '' })), 'unknown_key');
  assert.equal(await reasonOf(await sign(keysRS2)), 'unknown_key');
  assert.equal(await reasonOf(await sign(keysRS, claims(), { kid: 'es-1' })), 'unknown_key', 'the kid of a key of another type');
});

test('signature: a changed token or another key under a known kid', async () => {
  const good = await sign(keysRS);
  const [h, , s] = good.split('.');
  assert.equal(await reasonOf(`${h}.${enc(claims({ sub: 'admin' }))}.${s}`), 'signature');
  assert.equal(await reasonOf(await sign({ ...keysRS2, kid: 'rs-1' })), 'signature');
});

test('claims: audience, required claims and the subject', async () => {
  const cases = [
    claims({ aud: 'https://other.example.test' }),
    claims({ aud: [] }),
    claims({ aud: undefined }),
    claims({ exp: undefined }),
    claims({ exp: '9999999999' }),
    claims({ sub: undefined }),
    claims({ sub: '' }),
    claims({ sub: 1 }),
    claims({ sub: 's'.repeat(257) }),
  ];
  for (const c of cases) assert.equal(await reasonOf(await sign(keysRS, c)), 'claims', JSON.stringify(c).slice(0, 80));
  assert.equal((await verify(await sign(keysRS, claims({ sub: 's'.repeat(256) })))).status, 'verified');
});

test('expired and not_yet_valid: exp, nbf, the tolerance and the maximum age', async () => {
  assert.equal(await reasonOf(await sign(keysRS, claims({ exp: T }))), 'expired');
  assert.equal(await reasonOf(await sign(keysRS, claims({ exp: T - 1 }))), 'expired');
  assert.equal(await reasonOf(await sign(keysRS, claims({ nbf: T + 1 }))), 'not_yet_valid');
  assert.equal((await verify(await sign(keysRS, claims({ nbf: T })))).status, 'verified');

  const tolerant = compile([profileDef({ clockToleranceSeconds: 30, maxTokenAgeSeconds: 600 })]);
  const tolerantKeys = new Map([['idp-a', keySetOf(tolerant.profiles[0], [keysRS.jwk])]]);
  const v = (c) => verify(c, { profiles: tolerant, keys: tolerantKeys });
  assert.equal((await v(await sign(keysRS, claims({ exp: T - 29 })))).status, 'verified');
  assert.equal((await v(await sign(keysRS, claims({ exp: T - 30 })))).reason, 'expired', 'exp is the first second the token is no longer valid');
  assert.equal((await v(await sign(keysRS, claims({ nbf: T + 30 })))).status, 'verified');
  assert.equal((await v(await sign(keysRS, claims({ nbf: T + 31 })))).reason, 'not_yet_valid');
  assert.equal((await v(await sign(keysRS, claims({ iat: T - 631 })))).reason, 'expired', 'older than the maximum age');
  assert.equal((await v(await sign(keysRS, claims({ iat: undefined })))).reason, 'claims', 'iat is required with a maximum age');
});

test('token_type: an ID token is not an access token', async () => {
  const idToken = claims({ aud: AUDIENCE, nonce: 'n-1', auth_time: T - 60 });
  for (const typ of ['JWT', undefined, 'application/jwt', 'id+jwt']) {
    assert.equal(await reasonOf(await sign(keysRS, idToken, { typ })), 'token_type', String(typ));
  }
  assert.equal((await verify(await sign(keysRS, claims(), { typ: 'application/at+jwt' }))).status, 'verified', 'RFC 9068 allows the media type form');

  const byClaim = compile([profileDef({ tokenType: { claim: 'token_use', equals: 'access' } })]);
  const claimKeys = new Map([['idp-a', keySetOf(byClaim.profiles[0], [keysRS.jwk])]]);
  const v = (c) => verify(c, { profiles: byClaim, keys: claimKeys });
  assert.equal((await v(await sign(keysRS, claims({ token_use: 'access' }), { typ: 'JWT' }))).status, 'verified');
  for (const token_use of ['id', undefined, ['access'], 'Access']) {
    assert.equal((await v(await sign(keysRS, claims({ token_use }), { typ: 'JWT' }))).reason, 'token_type', String(token_use));
  }
});

test('several issuers: each token is verified with its own profile and keys only (option A)', async () => {
  const two = compile([profileDef(), profileDef({ id: 'idp-b', issuer: OTHER_ISSUER, audience: ['https://api-b.example.test'], algorithms: ['RS256'], jwks: { url: 'https://idp.example.test/tenant-b/jwks' } })]);
  const [a, b] = two.profiles;
  const both = new Map([['idp-a', keySetOf(a, [keysRS.jwk])], ['idp-b', keySetOf(b, [keysB.jwk])]]);
  const v = (t) => verifyAccessToken(t, { profiles: two, keys: both, now: NOW });
  assert.deepEqual(await v(await sign(keysB, claims({ iss: OTHER_ISSUER, aud: 'https://api-b.example.test' }))), { status: 'verified', profileId: 'idp-b', issuer: OTHER_ISSUER, subject: 'svc-123' });
  assert.equal((await v(await sign(keysB, claims()))).reason, 'unknown_key', 'B\'s key cannot sign for A');
  assert.equal((await v(await sign({ ...keysB, kid: 'rs-1' }, claims()))).reason, 'signature');
  assert.equal((await v(await sign(keysB, claims({ iss: OTHER_ISSUER })))).reason, 'claims', 'A\'s audience is not B\'s');
  assert.equal((await v(await sign(keysRS, claims({ iss: OTHER_ISSUER, aud: 'https://api-b.example.test' })))).reason, 'unknown_key', 'A\'s key cannot sign for B');
});

test('unavailable without a key set; wrong calls throw', async () => {
  const t = await sign(keysRS);
  assert.deepEqual(await verify(t, { keys: new Map() }), { status: 'unavailable', profileId: 'idp-a' });
  await assert.rejects(verify(t, { profiles: { profiles: [profileA], byIssuer: () => profileA } }), TypeError);
  await assert.rejects(verify(t, { keys: new Map([['idp-a', { profileId: 'idp-a', kids: ['rs-1'] }]]) }), TypeError);
  const other = compile([profileDef({ id: 'idp-x' })]).profiles[0];
  await assert.rejects(verify(t, { keys: new Map([['idp-a', keySetOf(other, [keysRS.jwk])]]) }), TypeError);
});

test('every result is closed: no token, no claim value, no jose message', async () => {
  const secret = 'claim-value-0123456789';
  const tokens = [await sign(keysRS, claims({ note: secret })), await sign(keysRS, claims({ note: secret, exp: T - 5 })), await sign(keysRS2, claims({ note: secret }))];
  for (const t of tokens) {
    const r = await verify(t);
    const text = JSON.stringify(r);
    assert.ok(!text.includes(secret) && !text.includes(t.split('.')[2]), text);
    if (r.status === 'rejected') assert.ok(REJECT_REASONS.includes(r.reason));
    assert.deepEqual(Object.keys(r).sort(), r.status === 'rejected' ? ['profileId', 'reason', 'status'] : ['issuer', 'profileId', 'status', 'subject']);
  }
});

test('property: changing any one character of a valid token never verifies it', async () => {
  const good = await sign(keysES, claims());
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.';
  await fc.assert(fc.asyncProperty(fc.nat({ max: good.length - 1 }), fc.constantFrom(...alphabet), async (i, ch) => {
    fc.pre(good[i] !== ch);
    const changed = good.slice(0, i) + ch + good.slice(i + 1);
    const r = await verify(changed);
    // A change in the last character of a part can leave the decoded bytes the same (unused bits).
    if (r.status === 'verified') {
      const [a, b, c] = changed.split('.');
      const [x, y, z] = good.split('.');
      assert.ok(Buffer.from(a, 'base64url').equals(Buffer.from(x, 'base64url')) && Buffer.from(b, 'base64url').equals(Buffer.from(y, 'base64url')) && Buffer.from(c, 'base64url').equals(Buffer.from(z, 'base64url')), changed);
    }
  }), params(300));
});

test('property: whatever other claims a token carries, only the subject comes out', async () => {
  const reserved = new Set(['iss', 'sub', 'aud', 'exp', 'nbf', 'iat', '__proto__']);
  await fc.assert(fc.asyncProperty(fc.dictionary(fc.string({ maxLength: 12 }).filter((k) => !reserved.has(k)), fc.jsonValue({ maxDepth: 2 }), { maxKeys: 6 }), async (extra) => {
    const r = await verify(await sign(keysRS, { ...extra, ...claims() }));
    assert.deepEqual(r, { status: 'verified', profileId: 'idp-a', issuer: ISSUER, subject: 'svc-123' });
  }), params(100));
});
