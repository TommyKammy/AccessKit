// G1-03b: @accesskit-js/gateway/upstream (ADR-060 §4; 05 §1; G05 "許可先のみ", part of G04). Calls go to
// loopback node:http servers through Node's own fetch: what the server receives is what was sent, and
// what it answers is what fetch gives back (gzip decoded by fetch, redirects not followed). A few tests
// inject a fetch to reach what a real server cannot show (a peer that ignores the abort, a stream of
// many chunks, a fetch that throws).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { setTimeout as sleep } from 'node:timers/promises';
import { createUpstream, UPSTREAM_LIMITS, UNAVAILABLE_REASONS, USER_AGENT } from '@accesskit-js/gateway/upstream';

const servers = [];
after(() => { for (const s of servers) s.close(); });

/** A loopback server; `handle(req, res)` answers, and every request is recorded. */
async function server(handle) {
  const seen = [];
  const s = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.rawHeaders });
    handle(req, res);
  });
  servers.push(s);
  s.listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  return { origin: `http://127.0.0.1:${s.address().port}`, seen };
}

/** The call's result, or 'hung' if it has none in `ms` (so a call that waits forever fails, not times out). */
const within = (call, ms = 2000) => Promise.race([call, sleep(ms).then(() => 'hung')]);

const json = (res, value, headers = {}) => {
  const body = typeof value === 'string' ? value : JSON.stringify(value);
  res.writeHead(200, { 'content-type': 'application/json', ...headers });
  res.end(body);
};

/** One endpoint "article" at `origin` (internal http), with overrides. */
function upstream(origin, { endpoint = {}, ...options } = {}) {
  const events = [];
  const u = createUpstream({
    endpoints: {
      article: { origin, internal: true, path: '/api/articles/:id', contentType: 'application/json', statuses: { 200: 'ok', 404: 'not_found' }, ...endpoint },
    },
    fetch: globalThis.fetch,
    observe: (e) => events.push(e.outcome),
    ...options,
  });
  return { u, events };
}

test('the request is the registered one: GET, the pattern\'s path, the fixed headers, the host\'s Authorization, nothing else', async () => {
  const srv = await server((req, res) => json(res, { id: 'a-1', title: 'synthetic' }));
  const names = [];
  const { u, events } = upstream(srv.origin, { credentials: (name) => { names.push(name); return 'Bearer synthetic-token'; } });
  const r = await u.call('article', { id: 'a-1' });
  assert.deepEqual(r, { status: 'ok', value: { id: 'a-1', title: 'synthetic' } });
  assert.ok(Object.isFrozen(r));
  assert.deepEqual(events, ['ok']);
  assert.deepEqual(names, ['article']);
  assert.equal(srv.seen.length, 1);
  const { method, url, headers } = srv.seen[0];
  assert.equal(method, 'GET');
  assert.equal(url, '/api/articles/a-1');
  const h = {};
  for (let i = 0; i < headers.length; i += 2) h[headers[i].toLowerCase()] = headers[i + 1];
  assert.equal(h.accept, 'application/json');
  assert.equal(h['accept-encoding'], 'identity');
  assert.equal(h['user-agent'], USER_AGENT);
  assert.equal(h.authorization, 'Bearer synthetic-token');
  // The rest is what fetch itself always adds (G1-03a §3); no cookie, forwarding or caller header.
  assert.deepEqual(Object.keys(h).sort(), ['accept', 'accept-encoding', 'accept-language', 'authorization', 'connection', 'host', 'sec-fetch-mode', 'user-agent']);
  assert.deepEqual(u.endpoints, ['article']);
});

test('without credentials no Authorization is sent; a credentials value that is not a header value, or a throw, makes no request', async () => {
  const srv = await server((req, res) => json(res, {}));
  const none = upstream(srv.origin, { credentials: () => undefined });
  assert.equal((await none.u.call('article', { id: 'a' })).status, 'ok');
  assert.ok(!srv.seen[0].headers.some((x) => x.toLowerCase() === 'authorization'));
  for (const credentials of [() => 'Bearer a\r\nx-injected: 1', () => '', () => ' Bearer a', () => 42, () => { throw new Error('vault down'); }, async () => { throw new Error('vault down'); }]) {
    const { u, events } = upstream(srv.origin, { credentials });
    assert.deepEqual(await u.call('article', { id: 'a' }), { status: 'unavailable', reason: 'credentials' });
    assert.deepEqual(events, ['credentials']);
  }
  assert.equal(srv.seen.length, 1);
});

test('a parameter that is not one canonical segment makes no request (not_found, observed as bad_param)', async () => {
  const srv = await server((req, res) => json(res, {}));
  const { u, events } = upstream(srv.origin);
  for (const id of ['', '.', '..', 'a/b', '%2e%2e', 'a?b', 'a#b', 'a b', 'ä', '@evil.example', 'x'.repeat(257)]) {
    assert.deepEqual(await u.call('article', { id }), { status: 'not_found' }, JSON.stringify(id));
  }
  assert.equal(srv.seen.length, 0);
  assert.ok(events.every((e) => e === 'bad_param'));
  assert.equal((await u.call('article', { id: 'A-z.0_~' })).status, 'ok');
  assert.equal((await u.call('article', { id: 'x'.repeat(256) })).status, 'ok');
  assert.deepEqual(srv.seen.map((s) => s.url), ['/api/articles/A-z.0_~', `/api/articles/${'x'.repeat(256)}`]);
});

test('a name or parameters the endpoint does not have are a TypeError (a mistake of the host code)', async () => {
  const srv = await server((req, res) => json(res, {}));
  const { u } = upstream(srv.origin);
  for (const [name, params] of [['other', { id: 'a' }], ['article', {}], ['article', { id: 'a', extra: 'b' }], ['article', { ID: 'a' }], ['article', { id: 1 }], ['article', null], ['article', ['a']]]) {
    await assert.rejects(u.call(name, params), TypeError);
  }
  await assert.rejects(u.call('article', { id: 'a' }, {}), TypeError);
  assert.equal(srv.seen.length, 0);
});

test('statuses: only the table\'s; a redirect is not followed and is bad_status; not_found is not read', async () => {
  const other = await server((req, res) => json(res, { stolen: true }));
  const srv = await server((req, res) => {
    const id = req.url.split('/').pop();
    if (id === 'gone') { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('no'); return; }
    if (id === 'moved') { res.writeHead(302, { location: `${other.origin}/api/articles/a` }); res.end(); return; }
    if (id === 'oops') { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{}'); return; }
    if (id === 'created') { res.writeHead(201, { 'content-type': 'application/json' }); res.end('{}'); return; }
    json(res, { id });
  });
  const { u, events } = upstream(srv.origin);
  assert.deepEqual(await u.call('article', { id: 'gone' }), { status: 'not_found' });
  assert.deepEqual(await u.call('article', { id: 'moved' }), { status: 'unavailable', reason: 'bad_status' });
  assert.deepEqual(await u.call('article', { id: 'oops' }), { status: 'unavailable', reason: 'bad_status' });
  assert.deepEqual(await u.call('article', { id: 'created' }), { status: 'unavailable', reason: 'bad_status' });
  assert.deepEqual(events, ['not_found', 'bad_status', 'bad_status', 'bad_status']);
  assert.equal(other.seen.length, 0);
  const more = upstream(srv.origin, { endpoint: { statuses: { 200: 'ok', 201: 'ok', 404: 'not_found' } } });
  assert.deepEqual(await more.u.call('article', { id: 'created' }), { status: 'ok', value: {} });
});

test('Content-Encoding other than identity is refused before the body is read, even though fetch would decode it', async () => {
  const big = gzipSync(Buffer.from(JSON.stringify({ pad: 'x'.repeat(100000) })));
  const srv = await server((req, res) => {
    const id = req.url.split('/').pop();
    if (id === 'identity') return json(res, { ok: 1 }, { 'content-encoding': 'identity' });
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': id === 'br' ? 'br' : 'gzip', 'content-length': big.length });
    res.end(big);
  });
  const { u, events } = upstream(srv.origin);
  let decoded = 0;
  const original = TextDecoder.prototype.decode;
  TextDecoder.prototype.decode = function (...a) { decoded++; return original.apply(this, a); };
  try {
    assert.deepEqual(await u.call('article', { id: 'gzip' }), { status: 'unavailable', reason: 'encoding' });
    assert.deepEqual(await u.call('article', { id: 'br' }), { status: 'unavailable', reason: 'encoding' });
  } finally {
    TextDecoder.prototype.decode = original;
  }
  assert.equal(decoded, 0);
  assert.deepEqual(await u.call('article', { id: 'identity' }), { status: 'ok', value: { ok: 1 } });
  assert.deepEqual(events, ['encoding', 'encoding', 'ok']);
});

test('the content type is the registered one, with at most a UTF-8 charset', async () => {
  // The server picks the Content-Type by a short key (a parameter is one unreserved segment).
  const types = { a: 'application/json', b: 'application/json;charset=utf-8', c: 'APPLICATION/JSON; charset="UTF-8"', d: 'text/html', e: 'application/json;charset=latin1', f: 'application/json;q=1', g: null, h: 'application/problem+json' };
  const srv = await server((req, res) => {
    const t = types[req.url.split('/').pop()];
    res.writeHead(200, t === null ? {} : { 'content-type': t });
    res.end('{}');
  });
  const { u } = upstream(srv.origin);
  for (const [k, want] of Object.entries({ a: 'ok', b: 'ok', c: 'ok', d: 'bad_type', e: 'bad_type', f: 'bad_type', g: 'bad_type', h: 'bad_type' })) {
    const r = await u.call('article', { id: k });
    assert.equal(r.status === 'ok' ? 'ok' : r.reason, want, k);
  }
  const problem = upstream(srv.origin, { endpoint: { contentType: 'application/problem+json' } }).u;
  assert.equal((await problem.call('article', { id: 'h' })).status, 'ok');
  assert.equal((await problem.call('article', { id: 'a' })).reason, 'bad_type');
});

test('size: a declared length past maxBytes is not read; read bytes past maxBytes cancel the reader', async () => {
  const limit = 1024;
  const fill = (n) => JSON.stringify('x'.repeat(n - 2));
  const srv = await server((req, res) => {
    const id = req.url.split('/').pop();
    if (id === 'declared') { res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(limit + 1) }); res.end(fill(limit + 1)); return; }
    if (id === 'exact') { res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(limit) }); res.end(fill(limit)); return; }
    if (id === 'bad-length') { res.writeHead(200, { 'content-type': 'application/json', 'content-length': '12' }); res.end(fill(12)); return; }
    // Chunked: no declared length, so only the count of read bytes can stop it.
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('"'); res.write('x'.repeat(limit)); res.end('"');
  });
  const { u, events } = upstream(srv.origin, { limits: { maxBytes: limit } });
  assert.deepEqual(await u.call('article', { id: 'declared' }), { status: 'unavailable', reason: 'too_large' });
  assert.deepEqual(await u.call('article', { id: 'chunked' }), { status: 'unavailable', reason: 'too_large' });
  assert.deepEqual(await u.call('article', { id: 'exact' }), { status: 'ok', value: 'x'.repeat(limit - 2) });
  assert.deepEqual(events, ['too_large', 'too_large', 'ok']);
});

test('a declared length past maxBytes is refused before a single read, and the body is cancelled', async () => {
  let pulls = 0;
  let cancelled = false;
  const fetch = async () => new Response(new ReadableStream({
    pull(c) { pulls++; c.enqueue(new TextEncoder().encode('{}')); c.close(); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 }), { headers: { 'content-type': 'application/json', 'content-length': '1025' } });
  const u = createUpstream({ endpoints: { article: { origin: 'https://articles.example', path: '/a/:id', contentType: 'application/json', statuses: { 200: 'ok' } } }, fetch, limits: { maxBytes: 1024 } });
  assert.deepEqual(await u.call('article', { id: 'a' }), { status: 'unavailable', reason: 'too_large' });
  assert.equal(pulls, 0);
  assert.equal(cancelled, true);
});

test('size after decoding: fetch decodes gzip, so a body marked identity is counted as read (an injected fetch shows a decoded stream)', async () => {
  // A fetch that answers with more bytes than any header says, in many chunks.
  const many = (chunks, size) => async () => new Response(new ReadableStream({
    pull(c) { if (chunks-- > 0) c.enqueue(new Uint8Array(size).fill(0x20)); else { c.enqueue(new TextEncoder().encode('{}')); c.close(); } },
  }), { headers: { 'content-type': 'application/json' } });
  const make = (fetch, limits) => createUpstream({ endpoints: { article: { origin: 'https://articles.example', path: '/a/:id', contentType: 'application/json', statuses: { 200: 'ok' } } }, fetch, limits });
  assert.deepEqual(await make(many(5, 300), { maxBytes: 1024 }).call('article', { id: 'a' }), { status: 'unavailable', reason: 'too_large' });
  assert.deepEqual(await make(many(10, 1), { maxChunks: 10 }).call('article', { id: 'a' }), { status: 'unavailable', reason: 'too_large' });
  assert.deepEqual(await make(many(9, 1), { maxChunks: 10 }).call('article', { id: 'a' }), { status: 'ok', value: {} });
});

test('the body must be strict JSON: fatal UTF-8, no duplicate key, depth and values within the limits', async () => {
  const bodies = {
    dup: Buffer.from('{"id":"a","id":"b"}'), utf8: Buffer.from([0x22, 0xff, 0x22]), bom: Buffer.from('\ufeff{}'), trunc: Buffer.from('{"a":'),
    deep: Buffer.from('['.repeat(5) + ']'.repeat(5)), wide: Buffer.from(JSON.stringify([1, 2, 3, 4, 5])), ok: Buffer.from('{"a":[1,2]}'),
  };
  const srv = await server((req, res) => {
    const b = bodies[req.url.split('/').pop()];
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': b.length });
    res.end(b);
  });
  const { u } = upstream(srv.origin, { limits: { maxDepth: 4, maxNodes: 5 } });
  for (const id of ['dup', 'utf8', 'bom', 'trunc', 'deep', 'wide']) assert.deepEqual(await u.call('article', { id }), { status: 'unavailable', reason: 'bad_json' }, id);
  assert.deepEqual(await u.call('article', { id: 'ok' }), { status: 'ok', value: { a: [1, 2] } });
});

test('the endpoint\'s deadline ends a call whose answer or body is late (deadline), and the late peer is not waited for', async () => {
  const srv = await server(async (req, res) => {
    const id = req.url.split('/').pop();
    if (id === 'late-head') { await sleep(1500); if (!res.destroyed) json(res, {}); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"a":');
    await sleep(1500);
    if (!res.destroyed) res.end('1}');
  });
  const { u, events } = upstream(srv.origin, { endpoint: { limits: { deadlineMs: 100 } } });
  for (const id of ['late-head', 'late-body']) {
    const t = performance.now();
    assert.deepEqual(await u.call('article', { id }), { status: 'deadline' });
    assert.ok(performance.now() - t < 1000, `${id} waited ${performance.now() - t} ms`);
  }
  assert.deepEqual(events, ['deadline', 'deadline']);
});

test('the caller\'s signal: aborted before makes no request; aborted during ends the call as aborted, and the peer\'s connection', async () => {
  const closedAt = [];
  const srv = await server(async (req, res) => {
    res.once('close', () => closedAt.push(performance.now()));
    await sleep(1500);
    if (!res.destroyed) json(res, {});
  });
  let asked = 0;
  const { u, events } = upstream(srv.origin, { credentials: () => { asked++; return undefined; } });
  assert.deepEqual(await u.call('article', { id: 'a' }, AbortSignal.abort()), { status: 'aborted' });
  assert.equal(srv.seen.length, 0);
  assert.equal(asked, 0);
  const c = new AbortController();
  const t = performance.now();
  const pending = u.call('article', { id: 'a' }, c.signal);
  await sleep(50);
  // Even a TimeoutError from the caller (the gateway's own deadline) is the caller's: aborted.
  c.abort(new DOMException('The request deadline passed', 'TimeoutError'));
  const abortedAt = performance.now();
  assert.deepEqual(await pending, { status: 'aborted' });
  assert.ok(performance.now() - t < 1000);
  assert.deepEqual(events, ['aborted', 'aborted']);
  // The abort reached fetch: the peer's connection closes now, not when it would have answered (G04).
  await sleep(200);
  assert.equal(closedAt.length, 1);
  assert.ok(closedAt[0] - abortedAt < 500, `closed ${closedAt[0] - abortedAt} ms after the abort`);
});

test('G04: a peer that ignores the abort is not waited for, and its late answer is cancelled unread', async () => {
  let cancelled = false;
  let resolveLate;
  const late = new Promise((r) => { resolveLate = r; });
  const fetch = () => late; // never looks at the signal
  const u = createUpstream({ endpoints: { article: { origin: 'https://articles.example', path: '/a/:id', contentType: 'application/json', statuses: { 200: 'ok' }, limits: { deadlineMs: 100 } } }, fetch });
  const t = performance.now();
  assert.deepEqual(await within(u.call('article', { id: 'a' })), { status: 'deadline' });
  assert.ok(performance.now() - t < 1000);
  resolveLate(new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: { 'content-type': 'application/json' } }));
  await sleep(10);
  assert.equal(cancelled, true);
});

test('a hanging credentials function is bounded by the deadline and the caller\'s signal too', async () => {
  const u = createUpstream({ endpoints: { article: { origin: 'https://articles.example', path: '/a/:id', contentType: 'application/json', statuses: { 200: 'ok' }, limits: { deadlineMs: 100 } } }, fetch: () => { throw new Error('not reached'); }, credentials: () => new Promise(() => {}) });
  assert.deepEqual(await within(u.call('article', { id: 'a' })), { status: 'deadline' });
  const c = new AbortController();
  setTimeout(() => c.abort(), 20);
  assert.deepEqual(await within(u.call('article', { id: 'a' }, c.signal)), { status: 'aborted' });
});

test('never throws for the network or the peer: refused connections, a throwing fetch, a non-Response, a failing observe', async () => {
  const closed = await server(() => {});
  const port = new URL(closed.origin).port;
  servers.pop().close();
  await sleep(20);
  const refused = upstream(`http://127.0.0.1:${port}`);
  assert.deepEqual(await refused.u.call('article', { id: 'a' }), { status: 'unavailable', reason: 'network' });
  const ep = { article: { origin: 'https://articles.example', path: '/a/:id', contentType: 'application/json', statuses: { 200: 'ok' } } };
  for (const fetch of [() => { throw new Error('sync'); }, async () => { throw new Error('async'); }, async () => ({ status: 200 }), async () => 'text']) {
    assert.deepEqual(await createUpstream({ endpoints: ep, fetch }).call('article', { id: 'a' }), { status: 'unavailable', reason: 'network' });
  }
  const srv = await server((req, res) => json(res, { a: 1 }));
  const loud = upstream(srv.origin, { observe: () => { throw new Error('metrics down'); } });
  assert.deepEqual(await loud.u.call('article', { id: 'a' }), { status: 'ok', value: { a: 1 } });
});

test('observe sees the endpoint\'s name and a closed outcome only', async () => {
  const srv = await server((req, res) => json(res, { secret: 'synthetic-value' }));
  const seen = [];
  const u = createUpstream({ endpoints: { article: { origin: srv.origin, internal: true, path: '/api/articles/:id', contentType: 'application/json', statuses: { 200: 'ok' } } }, fetch: globalThis.fetch, observe: (e) => seen.push(e) });
  await u.call('article', { id: 'synthetic-id' });
  assert.deepEqual(seen, [{ endpoint: 'article', outcome: 'ok' }]);
  assert.ok(Object.isFrozen(seen[0]));
  assert.deepEqual(UNAVAILABLE_REASONS, ['bad_status', 'encoding', 'bad_type', 'too_large', 'bad_json', 'network', 'credentials']);
});

test('no timer is left behind by calls that ended: the active timers come back to their count', async () => {
  const srv = await server((req, res) => json(res, {}));
  const { u } = upstream(srv.origin, { limits: { deadlineMs: 60000 } });
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  await u.call('article', { id: 'warm' });
  const before = timers();
  for (let i = 0; i < 20; i++) assert.equal((await u.call('article', { id: `a${i}` })).status, 'ok');
  assert.equal(timers(), before);
});

test('registration: only what ADR-060 §4 allows, or a TypeError', () => {
  const ok = { origin: 'https://articles.example', path: '/api/articles/:id', contentType: 'application/json', statuses: { 200: 'ok', 404: 'not_found' } };
  const make = (endpoint, extra = {}) => createUpstream({ endpoints: { article: endpoint }, fetch: globalThis.fetch, ...extra });
  assert.doesNotThrow(() => make(ok));
  assert.doesNotThrow(() => make({ ...ok, origin: 'https://articles.example:8443' }));
  assert.doesNotThrow(() => make({ ...ok, origin: 'http://articles.internal', internal: true }));
  assert.doesNotThrow(() => make({ ...ok, method: 'GET', statuses: { 200: 'ok', 203: 'ok', 410: 'not_found' } }));
  for (const bad of [
    { origin: 'http://articles.example' },                       // http without internal
    { origin: 'http://articles.example', internal: 'yes' },
    { origin: 'https://articles.example/' },                     // not as URL writes an origin
    { origin: 'https://articles.example/api' },
    { origin: 'https://user:pw@articles.example' },
    { origin: 'https://articles.example?x=1' },
    { origin: 'HTTPS://articles.example' },
    { origin: 'ftp://articles.example', internal: true },
    { origin: 'file:///etc', internal: true },
    { origin: 'not a url' },
    { method: 'POST' }, { method: 'get' },
    { path: 'api/articles' }, { path: '/api/articles?id=:id' }, { path: '/api/../admin' }, { path: '/api/:id/:id' }, { path: '/api//x' }, { path: '/api/%2e' },
    { contentType: 'text/html' }, { contentType: 'application/xml' }, { contentType: 'Application/Json' }, { contentType: 'application/json; charset=utf-8' },
    { statuses: {} }, { statuses: { 404: 'not_found' } }, { statuses: { 302: 'ok' } }, { statuses: { 204: 'ok' } }, { statuses: { 200: 'not_found' } },
    { statuses: { 500: 'ok' } }, { statuses: { 200: 'yes' } }, { statuses: { '2xx': 'ok' } }, { statuses: [] },
    { limits: { deadlineMs: 99 } }, { limits: { maxBytes: 16 * 1024 * 1024 + 1 } }, { limits: { retries: 3 } },
    { query: { a: 1 } }, { headers: { 'x-a': '1' } },
  ]) assert.throws(() => make({ ...ok, ...bad }), TypeError, JSON.stringify(bad));
  assert.throws(() => createUpstream({ endpoints: { 'Bad name': ok }, fetch: globalThis.fetch }), TypeError);
  assert.throws(() => createUpstream({ endpoints: {}, fetch: globalThis.fetch }), TypeError);
  assert.throws(() => createUpstream({ endpoints: { article: ok } }), TypeError);
  assert.throws(() => make(ok, { credentials: 'Bearer x' }), TypeError);
  assert.throws(() => make(ok, { observe: true }), TypeError);
  assert.throws(() => make(ok, { limits: { maxChunks: 0 } }), TypeError);
  assert.deepEqual(UPSTREAM_LIMITS, { deadlineMs: 5000, maxBytes: 1048576, maxChunks: 4096, maxDepth: 32, maxNodes: 100000 });
  assert.ok(Object.isFrozen(UPSTREAM_LIMITS));
});
