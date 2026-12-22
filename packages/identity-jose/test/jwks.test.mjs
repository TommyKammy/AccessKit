// G1-01c (ADR-058 §5, acceptance G02): fetching and caching the JWKS over real loopback HTTP
// (node:http on 127.0.0.1), with synthetic keys and tokens made here and the host's time passed in.
// G1-01d: the caller's signal, and giving up a body (an injected fetch, to see the stream).
// G1-01e (DOC-14 option A): Accept-Encoding: identity, and no Content-Encoding but identity.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { getEventListeners } from 'node:events';
import { CompactSign, exportJWK, generateKeyPair } from 'jose';
import { compileTokenProfiles } from '../dist/index.js';
import { JWKS_DEFAULTS, JWKS_OUTCOMES, createJwksVerifier } from '../dist/jwks.js';

const T0 = Date.parse('2026-12-17T00:00:00Z');
const at = (ms) => new Date(T0 + ms);
const S = Math.floor(T0 / 1000);
const ISSUER = 'https://idp.example.test/a';
const ISSUER_B = 'https://idp.example.test/b';
const AUDIENCE = 'https://api.example.test';
const { refreshAfterMs: REFRESH, cooldownMs: COOLDOWN, maxStaleMs: STALE } = JWKS_DEFAULTS;

async function pair(kid) {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  return { kid, privateKey, jwk: { ...(await exportJWK(publicKey)), kid } };
}
const k1 = await pair('k-1');
const k2 = await pair('k-2');
const kb = await pair('b-1');
const sign = (k, claims = {}, header = {}) => new CompactSign(new TextEncoder().encode(JSON.stringify({ iss: ISSUER, sub: 'svc-1', aud: AUDIENCE, exp: S + 365 * 86400, ...claims })))
  .setProtectedHeader({ alg: 'ES256', kid: k.kid, typ: 'at+jwt', ...header }).sign(k.privateKey);
const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

/** A loopback JWKS server whose answer the test sets; it counts and records requests. */
async function server(initial) {
  const s = { handler: initial, requests: [] };
  s.http = createServer((req, res) => {
    s.requests.push({ method: req.method, url: req.url, headers: req.headers });
    s.handler(req, res);
  });
  await new Promise((r) => s.http.listen(0, '127.0.0.1', r));
  s.url = `http://127.0.0.1:${s.http.address().port}/jwks`;
  s.close = () => new Promise((r) => { s.http.closeAllConnections(); s.http.close(r); });
  after(s.close);
  return s;
}
const json = (body, type = 'application/json') => (req, res) => {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(200, { 'content-type': type, 'content-length': Buffer.byteLength(text) });
  res.end(text);
};
const jwks = (...keys) => json({ keys: keys.map((k) => k.jwk) });

function profilesFor(...defs) {
  const r = compileTokenProfiles(defs.map(([id, issuer, url]) => ({ id, issuer, audience: [AUDIENCE], algorithms: ['ES256'], tokenType: { typ: 'at+jwt' }, jwks: { url } })), { allowLoopbackHttp: true });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.profiles;
}
function verifier(s, options = {}) {
  const events = [];
  const v = createJwksVerifier({ profiles: profilesFor(['idp-a', ISSUER, s.url]), fetch: globalThis.fetch, observe: (e) => events.push(e), ...options });
  return { v, events };
}
const OK = { status: 'verified', profileId: 'idp-a', issuer: ISSUER, subject: 'svc-1' };

test('the first verification fetches; the fresh keys are then used with no request', async () => {
  const s = await server(jwks(k1));
  const { v, events } = verifier(s);
  assert.deepEqual(await v.verify(await sign(k1), at(0)), OK);
  for (let i = 1; i <= 50; i++) assert.deepEqual(await v.verify(await sign(k1), at(i * 1000)), OK);
  assert.equal(s.requests.length, 1);
  const [r] = s.requests;
  assert.equal(r.method, 'GET');
  assert.equal(r.url, '/jwks');
  assert.equal(r.headers.accept, 'application/jwk-set+json, application/json');
  assert.ok(!('authorization' in r.headers) && !('cookie' in r.headers));
  assert.deepEqual(events, [{ profileId: 'idp-a', outcome: 'ok' }]);
});

test('a token that fails before its keys are needed never makes a request', async () => {
  const s = await server(jwks(k1));
  const { v } = verifier(s);
  const body = enc({ iss: ISSUER, sub: 'x', aud: AUDIENCE, exp: S + 60 });
  const tokens = [
    'not-a-token',
    await sign(k1, { iss: 'https://attacker.example.test' }),
    await sign(k1, {}, { jku: 'https://attacker.example.test/jwks' }),
    `${enc({ alg: 'HS256', kid: 'k-1', typ: 'at+jwt' })}.${body}.AAAA`,
    await sign(k1, {}, { kid: undefined }),
  ];
  for (const t of tokens) assert.equal((await v.verify(t, at(0))).status, 'rejected');
  assert.equal(s.requests.length, 0);
});

test('concurrent verifications share one fetch', async () => {
  const s = await server(jwks(k1));
  const { v } = verifier(s);
  const t = await sign(k1);
  const results = await Promise.all(Array.from({ length: 20 }, () => v.verify(t, at(0))));
  assert.ok(results.every((r) => r.status === 'verified'));
  assert.equal(s.requests.length, 1);
});

test('due keys are refetched; a rotated key is found by one refetch, with a cooldown', async () => {
  const s = await server(jwks(k1));
  const { v } = verifier(s);
  assert.deepEqual(await v.verify(await sign(k1), at(0)), OK);
  assert.deepEqual(await v.verify(await sign(k1), at(REFRESH)), OK);
  assert.equal(s.requests.length, 2, 'refetched once the keys were due');

  s.handler = jwks(k2); // the IdP rotates: k-2 in, k-1 out
  assert.deepEqual(await v.verify(await sign(k2), at(REFRESH + COOLDOWN)), OK, 'an unknown kid refetches');
  assert.equal(s.requests.length, 3);
  assert.equal((await v.verify(await sign(k1), at(REFRESH + COOLDOWN + 1))).reason, 'unknown_key', 'the removed key is refused');
  const nope = await sign({ ...k1, kid: 'nope' });
  assert.equal((await v.verify(nope, at(REFRESH + COOLDOWN + 2))).reason, 'unknown_key');
  assert.equal((await v.verify(nope, at(REFRESH + 2 * COOLDOWN - 1))).reason, 'unknown_key');
  assert.equal(s.requests.length, 3, 'no refetch within the cooldown');
  assert.equal((await v.verify(nope, at(REFRESH + 2 * COOLDOWN))).reason, 'unknown_key');
  assert.equal(s.requests.length, 4, 'one refetch after the cooldown');
});

test('a failed refetch keeps the last keys for maxStaleMs, then the profile is unavailable until a success', async () => {
  const s = await server(jwks(k1));
  const { v, events } = verifier(s);
  const t = await sign(k1);
  assert.deepEqual(await v.verify(t, at(0)), OK);
  s.handler = (req, res) => { res.writeHead(500); res.end(); };
  assert.deepEqual(await v.verify(t, at(REFRESH)), OK, 'stale but within the window');
  assert.deepEqual(await v.verify(t, at(REFRESH + 1)), OK);
  assert.equal(s.requests.length, 2, 'no attempt within the cooldown');
  assert.deepEqual(await v.verify(t, at(REFRESH + STALE - 1)), OK);
  assert.equal(s.requests.length, 3);
  assert.deepEqual(await v.verify(t, at(REFRESH + STALE)), { status: 'unavailable', profileId: 'idp-a' });
  s.handler = jwks(k1);
  assert.deepEqual(await v.verify(t, at(REFRESH + STALE + 1)), { status: 'unavailable', profileId: 'idp-a' }, 'the cooldown holds after a failure');
  assert.deepEqual(await v.verify(t, at(REFRESH + STALE - 1 + COOLDOWN)), OK, 'a success makes it fresh again');
  assert.deepEqual(events.map((e) => e.outcome), ['ok', 'bad_status', 'bad_status', 'ok']);
});

test('maxStaleMs 0: no key is used after a failed refetch', async () => {
  const s = await server(jwks(k1));
  const { v } = verifier(s, { maxStaleMs: 0 });
  const t = await sign(k1);
  assert.deepEqual(await v.verify(t, at(0)), OK);
  s.handler = (req, res) => { res.writeHead(503); res.end(); };
  assert.deepEqual(await v.verify(t, at(REFRESH)), { status: 'unavailable', profileId: 'idp-a' });
});

test('every bad answer is a closed outcome and no key', async () => {
  const other = await server(jwks(k1));
  const big = (n) => JSON.stringify({ keys: [k1.jwk] }) + ' '.repeat(n - Buffer.byteLength(JSON.stringify({ keys: [k1.jwk] })));
  const privateJwk = { ...(await exportJWK(k1.privateKey)), kid: 'k-1' };
  const cases = [
    ['bad_status', (req, res) => { res.writeHead(302, { location: other.url }); res.end(); }],
    ['bad_status', (req, res) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ keys: [k1.jwk] })); }],
    ['bad_status', (req, res) => { res.writeHead(204); res.end(); }],
    ['bad_type', json({ keys: [k1.jwk] }, 'text/html')],
    ['bad_type', json({ keys: [k1.jwk] }, 'application/json; charset=iso-8859-1')],
    ['bad_type', json({ keys: [k1.jwk] }, 'application/javascript')],
    ['bad_type', (req, res) => { res.writeHead(200); res.end(JSON.stringify({ keys: [k1.jwk] })); }],
    ['too_large', (req, res) => { res.writeHead(200, { 'content-type': 'application/json', 'content-length': 65_537 }); res.end(big(65_537)); }],
    ['too_large', (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write(big(40_000)); res.end(' '.repeat(25_537)); }],
    ['bad_json', json('{"keys": [')],
    ['bad_json', (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(Buffer.concat([Buffer.from(`{"keys":[${JSON.stringify(k1.jwk)}],"x":"`), Buffer.from([0xff]), Buffer.from('"}')])); }],
    ['bad_json', json('')],
    ['bad_key', json({ keys: [privateJwk] })],
    ['bad_key', json({ keys: [] })],
    ['bad_key', json({ keys: [k1.jwk, { ...k2.jwk, kid: 'k-1' }] })],
  ];
  const t = await sign(k1);
  for (const [outcome, handler] of cases) {
    const s = await server(handler);
    const { v, events } = verifier(s);
    assert.deepEqual(await v.verify(t, at(0)), { status: 'unavailable', profileId: 'idp-a' }, outcome);
    assert.deepEqual(events, [{ profileId: 'idp-a', outcome }], `${outcome}: ${events.map((e) => e.outcome)}`);
    await s.close();
  }
  assert.equal(other.requests.length, 0, 'a redirect is never followed');
});

test('the limits: exactly maxBytes is accepted; the accepted content types', async () => {
  const body = JSON.stringify({ keys: [k1.jwk] });
  const t = await sign(k1);
  for (const handler of [
    json(body + ' '.repeat(65_536 - Buffer.byteLength(body))),
    (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(body + ' '.repeat(65_536 - Buffer.byteLength(body))); },
    json(body, 'application/jwk-set+json'),
    json(body, 'application/json; charset=utf-8'),
    json(body, 'Application/JSON;Charset="UTF-8"'),
  ]) {
    const s = await server(handler);
    assert.deepEqual(await verifier(s).v.verify(t, at(0)), OK);
    await s.close();
  }
});

test('a deadline: a server that does not answer, or stops sending, is a timeout', async () => {
  const t = await sign(k1);
  for (const handler of [
    () => {},
    (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"keys": ['); },
  ]) {
    const s = await server(handler);
    const { v, events } = verifier(s, { timeoutMs: 200 });
    const started = performance.now();
    assert.deepEqual(await v.verify(t, at(0)), { status: 'unavailable', profileId: 'idp-a' });
    const took = performance.now() - started;
    assert.ok(took >= 150 && took < 2_000, `took ${took} ms`);
    assert.deepEqual(events, [{ profileId: 'idp-a', outcome: 'timeout' }]);
    await s.close();
  }
});

test('a caller\'s signal ends its own wait only; the fetch goes on for the others (G1-01d)', async () => {
  let answer;
  const s = await server((req, res) => { answer = () => jwks(k1)(req, res); });
  const { v, events } = verifier(s);
  const t = await sign(k1);
  const ac = new AbortController();
  const a = v.verify(t, at(0), ac.signal);
  const b = v.verify(t, at(0));
  const kept = new AbortController().signal;
  const c = v.verify(t, at(0), kept);
  for (let i = 0; i < 200 && answer === undefined; i++) await new Promise((r) => setTimeout(r, 5));
  const started = performance.now();
  ac.abort();
  assert.deepEqual(await a, { status: 'unavailable', profileId: 'idp-a' });
  assert.ok(performance.now() - started < 100, 'the aborted caller does not wait for the answer');
  answer();
  assert.deepEqual(await b, OK, 'a caller with no signal gets the keys');
  assert.deepEqual(await c, OK, 'a caller whose signal did not abort gets the keys');
  assert.equal(getEventListeners(kept, 'abort').length, 0, 'the listener is removed once the wait ends');
  assert.equal(s.requests.length, 1);
  assert.deepEqual(events, [{ profileId: 'idp-a', outcome: 'ok' }]);
  assert.deepEqual(await v.verify(t, at(1), AbortSignal.abort()), OK, 'fresh keys need no wait: an aborted signal does not matter');
  assert.equal(s.requests.length, 1);
});

test('an aborted caller starts no fetch and spends no cooldown (G1-01d)', async () => {
  const s = await server(jwks(k1));
  let fetches = 0; // counted when fetch is called, before any request reaches the server
  const { v } = verifier(s, { fetch: (url, init) => { fetches++; return globalThis.fetch(url, init); } });
  const t = await sign(k1);
  assert.deepEqual(await v.verify(t, at(0), AbortSignal.abort()), { status: 'unavailable', profileId: 'idp-a' });
  assert.equal(fetches, 0);
  assert.deepEqual(await v.verify(t, at(1)), OK, 'the next caller fetches at once');
  assert.equal(fetches, 1);
  assert.equal(s.requests.length, 1);
  // A token that fails before its keys are needed is still rejected, whatever the signal.
  assert.equal((await v.verify('not-a-token', at(2), AbortSignal.abort())).status, 'rejected');
});

test('a body given up is cancelled and its reader released (G1-01d)', async () => {
  const body = JSON.stringify({ keys: [k1.jwk] });
  const t = await sign(k1);
  const cases = [
    // Past maxBytes (64 KiB), with more to come (128 KiB in all: without the limit it ends as bad_json).
    ['too_large', () => { let n = 0; return { pull(c) { if (n++ < 8) c.enqueue(new TextEncoder().encode(' '.repeat(16_384))); else c.close(); } }; }, true],
    // A chunk that is not bytes (given up while the stream is still open; it would error at the deadline).
    ['network', (signal) => ({ start(c) { c.enqueue(body.slice(0, 10)); signal.addEventListener('abort', () => c.error(signal.reason)); } }), true],
    // The deadline, partway through the body (the stream errors).
    ['timeout', (signal) => ({ start(c) { c.enqueue(new TextEncoder().encode(body.slice(0, 10))); signal.addEventListener('abort', () => c.error(signal.reason)); } }), false],
  ];
  for (const [outcome, source, cancels] of cases) {
    let res;
    let cancelled = 0;
    const fetch = async (url, init) => {
      const src = source(init.signal);
      res = new Response(new ReadableStream({ ...src, cancel() { cancelled++; } }), { headers: { 'content-type': 'application/json' } });
      return res;
    };
    const events = [];
    const v = createJwksVerifier({ profiles: profilesFor(['idp-a', ISSUER, 'http://127.0.0.1:9/jwks']), fetch, observe: (e) => events.push(e), timeoutMs: 100 });
    assert.deepEqual(await v.verify(t, at(0)), { status: 'unavailable', profileId: 'idp-a' }, outcome);
    assert.deepEqual(events, [{ profileId: 'idp-a', outcome }], outcome);
    assert.equal(res.body.locked, false, `${outcome}: the reader is released`);
    if (cancels) assert.equal(cancelled, 1, `${outcome}: the stream is cancelled`);
  }
});

test('RV-07 (DOC-17 R-13): a body read is bounded by a count of reads (4096) and by the deadline, even when the injected stream ignores the signal', async () => {
  const t = await sign(k1);
  const within = (p, ms) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms).unref())]);
  const cases = [
    // Empty chunks without end: they add no bytes, so only the count of reads ends the body.
    ['too_large', () => ({ pull(c) { c.enqueue(new Uint8Array(0)); } })],
    // A stream that never answers a read and never listens to the signal.
    ['timeout', () => ({ start(c) { c.enqueue(new TextEncoder().encode('{"keys":')); } })],
  ];
  for (const [outcome, source] of cases) {
    let res;
    let cancelled = 0;
    const fetch = async () => {
      res = new Response(new ReadableStream({ ...source(), cancel() { cancelled++; } }), { headers: { 'content-type': 'application/json' } });
      return res;
    };
    const events = [];
    const v = createJwksVerifier({ profiles: profilesFor(['idp-a', ISSUER, 'http://127.0.0.1:9/jwks']), fetch, observe: (e) => events.push(e), timeoutMs: 200 });
    const started = performance.now();
    assert.deepEqual(await within(v.verify(t, at(0)), 5_000), { status: 'unavailable', profileId: 'idp-a' }, outcome);
    const took = performance.now() - started;
    assert.deepEqual(events, [{ profileId: 'idp-a', outcome }], outcome);
    assert.equal(res.body.locked, false, `${outcome}: the reader is released`);
    assert.equal(cancelled, 1, `${outcome}: the stream is cancelled`);
    if (outcome === 'timeout') assert.ok(took >= 150 && took < 2_000, `took ${took} ms`);
  }
});

test('G1-01e: the request asks for identity; an answer in any other Content-Encoding is refused before its body is read (DOC-14 option A)', async () => {
  const body = JSON.stringify({ keys: [k1.jwk] });
  const t = await sign(k1);
  const coded = (encoding, bytes) => (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': encoding, 'content-length': bytes.length });
    res.end(bytes);
  };
  // Encodings fetch decodes by itself (gzip, x-gzip, deflate, br, two of them) and ones it passes on
  // as they are (compress, an unknown name): each is refused, whatever the bytes.
  for (const [what, handler] of [
    ['gzip', coded('gzip', gzipSync(body))],
    ['x-gzip', coded('x-gzip', gzipSync(body))],
    ['deflate', coded('deflate', deflateSync(body))],
    ['br', coded('br', brotliCompressSync(body))],
    ['gzip twice', coded('gzip, gzip', gzipSync(gzipSync(body)))],
    ['identity, gzip', coded('identity, gzip', gzipSync(body))],
    ['compress (the plain JSON)', coded('compress', Buffer.from(body))],
    ['an unknown name (the plain JSON)', coded('foo', Buffer.from(body))],
    ['empty', coded('', Buffer.from(body))],
  ]) {
    const s = await server(handler);
    const { v, events } = verifier(s);
    assert.deepEqual(await v.verify(t, at(0)), { status: 'unavailable', profileId: 'idp-a' }, what);
    assert.deepEqual(events, [{ profileId: 'idp-a', outcome: 'encoding' }], what);
    assert.equal(s.requests[0].headers['accept-encoding'], 'identity', what);
    await s.close();
  }
  // No Content-Encoding, or identity (any case, padded): the keys are used.
  for (const encoding of [undefined, 'identity', ' Identity ']) {
    const s = await server((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', ...(encoding === undefined ? {} : { 'content-encoding': encoding }) });
      res.end(body);
    });
    assert.deepEqual(await verifier(s).v.verify(t, at(0)), OK, String(encoding));
    await s.close();
  }
  // A server that compresses only when asked: asked for identity, it answers identity.
  const polite = await server((req, res) => {
    if (/gzip/.test(req.headers['accept-encoding'] ?? '')) return coded('gzip', gzipSync(body))(req, res);
    return json(body)(req, res);
  });
  assert.deepEqual(await verifier(polite).v.verify(t, at(0)), OK);
  assert.deepEqual(polite.requests.map((r) => r.headers['accept-encoding']), ['identity']);
  // The body is not read: it is cancelled before the first chunk is pulled (an injected fetch).
  let pulled = 0;
  let cancelled = 0;
  let res;
  const fetch = async (url, init) => {
    assert.deepEqual({ ...init.headers }, { accept: 'application/jwk-set+json, application/json', 'accept-encoding': 'identity' });
    res = new Response(new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(16_384)); }, cancel() { cancelled++; } }, { highWaterMark: 0 }), { headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' } });
    return res;
  };
  const events = [];
  const v = createJwksVerifier({ profiles: profilesFor(['idp-a', ISSUER, 'http://127.0.0.1:9/jwks']), fetch, observe: (e) => events.push(e) });
  assert.deepEqual(await v.verify(t, at(0)), { status: 'unavailable', profileId: 'idp-a' });
  assert.deepEqual(events, [{ profileId: 'idp-a', outcome: 'encoding' }]);
  assert.deepEqual([pulled, cancelled, res.body.locked], [0, 1, false]);
});

test('a refused connection is a network failure', async () => {
  const s = await server(jwks(k1));
  await s.close();
  const { v, events } = verifier(s);
  assert.deepEqual(await v.verify(await sign(k1), at(0)), { status: 'unavailable', profileId: 'idp-a' });
  assert.deepEqual(events, [{ profileId: 'idp-a', outcome: 'network' }]);
});

test('each profile fetches its own URL only', async () => {
  const a = await server(jwks(k1));
  const b = await server(jwks(kb));
  const v = createJwksVerifier({ profiles: profilesFor(['idp-a', ISSUER, a.url], ['idp-b', ISSUER_B, b.url]), fetch: globalThis.fetch });
  assert.deepEqual(await v.verify(await sign(kb, { iss: ISSUER_B }), at(0)), { status: 'verified', profileId: 'idp-b', issuer: ISSUER_B, subject: 'svc-1' });
  assert.deepEqual([a.requests.length, b.requests.length], [0, 1]);
  assert.equal((await v.verify(await sign(kb), at(1))).reason, 'unknown_key', 'B\'s key is not A\'s');
  assert.deepEqual([a.requests.length, b.requests.length], [1, 1]);
});

test('observe gets the profile and a closed outcome only, and cannot break a verification', async () => {
  const s = await server(jwks(k1));
  const seen = [];
  const v = createJwksVerifier({ profiles: profilesFor(['idp-a', ISSUER, s.url]), fetch: globalThis.fetch, observe: (e) => { seen.push(e); throw new Error('metrics down'); } });
  assert.deepEqual(await v.verify(await sign(k1), at(0)), OK);
  assert.deepEqual(seen, [{ profileId: 'idp-a', outcome: 'ok' }]);
  assert.ok(JWKS_OUTCOMES.includes(seen[0].outcome));
});

test('wrong options and calls are TypeErrors', async () => {
  const s = await server(jwks(k1));
  const profiles = profilesFor(['idp-a', ISSUER, s.url]);
  const make = (o) => () => createJwksVerifier({ profiles, fetch: globalThis.fetch, ...o });
  for (const o of [{ profiles: { profiles: [] } }, { fetch: undefined }, { observe: 1 }, { timeoutMs: 99 }, { timeoutMs: 30_001 }, { maxBytes: 1_023 }, { refreshAfterMs: 999 },
    { cooldownMs: -1 }, { maxStaleMs: 86_400_001 }, { maxStaleMs: 1.5 }]) assert.throws(make(o), TypeError, JSON.stringify(o));
  assert.doesNotThrow(make({ maxStaleMs: 86_400_000, cooldownMs: 0 }));
  await assert.rejects(make({})().verify(await sign(k1), Date.now()), TypeError);
  for (const signal of [{}, null, 'abort', { aborted: true }]) await assert.rejects(make({})().verify(await sign(k1), at(0), signal), TypeError, String(signal));
});

test('R-29: headers that ignore abort release the pending slot; late bodies are discarded', async () => {
  const within = async (work, ms) => {
    let timer;
    try {
      return await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('no answer')), ms); })]);
    } finally { clearTimeout(timer); }
  };
  const delayed = Promise.withResolvers();
  const events = [];
  let calls = 0;
  let cancelled = 0;
  const v = createJwksVerifier({
    profiles: profilesFor(['idp-a', ISSUER, 'http://127.0.0.1:9/jwks']),
    fetch: async () => ++calls === 1 ? delayed.promise :
      new Response(JSON.stringify({ keys: [k1.jwk] }), { headers: { 'content-type': 'application/json' } }),
    observe: e => events.push(e), timeoutMs: 200,
  });
  const token = await sign(k1);
  assert.deepEqual(await within(v.verify(token, at(0)), 5000), { status: 'unavailable', profileId: 'idp-a' });
  assert.deepEqual(events, [{ profileId: 'idp-a', outcome: 'timeout' }]);
  assert.deepEqual(await within(v.verify(token, at(COOLDOWN + 1)), 5000), OK);
  delayed.resolve(new Response(new ReadableStream({ cancel() { cancelled++; } })));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancelled, 1);
  assert.deepEqual(await v.verify(token, at(COOLDOWN + 2)), OK);
  assert.equal(calls, 2);
  assert.equal(events.length, 2);
});
