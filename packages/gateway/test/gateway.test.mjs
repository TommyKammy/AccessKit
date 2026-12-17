// G1-02b: @accesskit/gateway over real loopback HTTP (@hono/node-server 2.1.11, tests only; ADR-059
// decision 2). G03: real chunks, limits at their boundaries, fatal UTF-8, the deadline. G06: no
// stream, attachment or unknown form in or out. Raw sockets send exact request targets and chunks.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import fc from 'fast-check';
import { serve } from '@hono/node-server';
import { ANSWER_STATUSES, ERROR_CODES, GATEWAY_EVENT_KINDS, GATEWAY_LIMITS, METHODS, createGateway } from '../dist/index.js';

const servers = [];
after(() => { for (const s of servers) s.close(); });

const enc = (s) => new TextEncoder().encode(s);
const MiB = 1024 * 1024;
const NODE_HEADERS = new Set(['date', 'connection', 'keep-alive', 'transfer-encoding']);

/** A gateway with fixed routes; `calls` records authentication, handlers and the host's log. */
function fixture({ limits, answers = {} } = {}) {
  const calls = { auth: 0, handle: 0, inputs: [], events: [], headers: [] };
  const record = (i) => { calls.handle++; calls.inputs.push(i); };
  const gateway = createGateway({
    routes: [
      { method: 'GET', path: '/v1/tickets/:id', query: { view: { maxLength: 8 } }, handle: async (i) => { record(i); return { status: 200, body: { id: i.params.id, view: i.query.view ?? null, who: i.principal } }; } },
      { method: 'PATCH', path: '/v1/tickets/:id', body: 'json', handle: async (i) => { record(i); return { status: 200, body: { id: i.params.id, got: i.body } }; } },
      { method: 'POST', path: '/v1/echo', body: 'json', handle: async (i) => { record(i); return { status: 201, body: { size: JSON.stringify(i.body).length } }; } },
      { method: 'GET', path: '/v1/answer/:kind', handle: async (i) => { record(i); return answers[i.params.kind](i); } },
    ],
    async authenticate(headers) {
      calls.auth++;
      calls.headers.push(headers);
      const a = headers.get('authorization');
      if (a === 'Bearer good') return { status: 'authenticated', principal: 'p-1' };
      if (a === 'Bearer down') return { status: 'unavailable' };
      if (a === 'Bearer throw') throw new Error('secret-detail');
      if (a === 'Bearer odd') return { status: 'authenticated' };
      return { status: 'rejected' };
    },
    log: (e) => calls.events.push(e),
    limits,
  });
  return { gateway, calls };
}

async function start(gateway) {
  const server = serve({ fetch: gateway.fetch, hostname: '127.0.0.1', port: 0 });
  servers.push(server);
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  const { port } = server.address();
  return { port, base: `http://127.0.0.1:${port}` };
}

const AUTH = { authorization: 'Bearer good' };
const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };

/**
 * Sends `head` (the request line and headers, without the blank line) and then each part, `gapMs`
 * apart, on one connection; resolves with the response once the server closes it or answers.
 */
function raw(port, head, parts = [], { gapMs = 0, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const socket = connect(port, '127.0.0.1');
    const chunks = [];
    let done = false;
    // A server that never answers fails the test here instead of holding it open (Node's own request
    // timeout is minutes).
    const timer = setTimeout(() => finish(), timeoutMs);
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      const text = Buffer.concat(chunks).toString('latin1');
      const at = text.indexOf('\r\n\r\n');
      if (at < 0) return reject(new Error(`no response: ${JSON.stringify(text)}`));
      const [line, ...lines] = text.slice(0, at).split('\r\n');
      const headers = Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
      const body = text.slice(at + 4);
      resolve({ status: Number(line.split(' ')[1]), headers, body, ms: performance.now() - started });
    };
    socket.on('data', (d) => {
      chunks.push(d);
      const text = Buffer.concat(chunks).toString('latin1');
      const at = text.indexOf('\r\n\r\n');
      const length = /\r\ncontent-length: *(\d+)/i.exec(text.slice(0, at));
      if (at >= 0 && length !== null && text.length - at - 4 >= Number(length[1])) finish();
    });
    socket.on('error', () => {}); // a reset after an early answer
    socket.on('close', finish);
    socket.on('connect', async () => {
      socket.write(`${head}\r\n\r\n`);
      for (const p of parts) {
        if (gapMs > 0) await sleep(gapMs);
        if (done || socket.destroyed) return;
        socket.write(p);
      }
    });
  });
}

const chunked = (pieces) => [...pieces.map((p) => `${Buffer.byteLength(p).toString(16)}\r\n${p}\r\n`), '0\r\n\r\n'];
const errorBody = (code) => (b) => {
  const v = JSON.parse(b);
  assert.deepEqual(Object.keys(v).sort(), ['code', 'correlationId']);
  assert.equal(v.code, code);
  assert.match(v.correlationId, /^[A-Za-z0-9_-]{22}$/);
};

test('a registered route answers with the gateway\'s own headers only', async () => {
  const { gateway, calls } = fixture();
  const { base } = await start(gateway);
  const res = await fetch(`${base}/v1/tickets/t-1?view=full`, { headers: AUTH });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.deepEqual(JSON.parse(text), { id: 't-1', view: 'full', who: 'p-1' });
  const names = [...res.headers.keys()].filter((n) => !NODE_HEADERS.has(n)).sort();
  assert.deepEqual(names, ['cache-control', 'content-length', 'content-type', 'x-content-type-options']);
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(res.headers.get('content-length'), String(Buffer.byteLength(text)));
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const [input] = calls.inputs;
  assert.equal(Object.isFrozen(input), true);
  assert.deepEqual(Object.keys(input).sort(), ['body', 'correlationId', 'params', 'principal', 'query', 'signal']);
  assert.equal(input.body, undefined);
  assert.ok(input.signal instanceof AbortSignal);
  assert.match(input.correlationId, /^[A-Za-z0-9_-]{22}$/);
  assert.ok(calls.headers[0] instanceof Headers);
  assert.deepEqual(calls.events, []);
});

test('unregistered paths are 404 and other methods 405 with Allow, HEAD and OPTIONS included; nothing runs', async () => {
  const { gateway, calls } = fixture();
  const { base } = await start(gateway);
  const cases = [
    ['GET', '/v1/nothing', 404, undefined],
    ['GET', '/v1', 404, undefined],
    ['GET', '/v1/tickets', 404, undefined],
    ['GET', '/v1/tickets/t-1/more', 404, undefined],
    ['DELETE', '/v1/tickets/t-1', 405, 'GET, PATCH'],
    ['POST', '/v1/tickets/t-1', 405, 'GET, PATCH'],
    ['PUT', '/v1/tickets/t-1', 405, 'GET, PATCH'],
    ['HEAD', '/v1/tickets/t-1', 405, 'GET, PATCH'],
    ['OPTIONS', '/v1/tickets/t-1', 405, 'GET, PATCH'],
    ['GET', '/v1/echo', 405, 'POST'],
  ];
  for (const [method, path, status, allow] of cases) {
    const res = await fetch(`${base}${path}`, { method, headers: AUTH });
    assert.equal(res.status, status, `${method} ${path}`);
    assert.equal(res.headers.get('allow') ?? undefined, allow, `${method} ${path}`);
    if (method !== 'HEAD') errorBody(status === 404 ? 'not_found' : 'method_not_allowed')(await res.text());
  }
  // A lowercase method ("patch") never reaches the gateway over HTTP/1.1: Node's parser answers 400.
  // Through fetch(Request) it is 405 like any other unregistered method (the property test below).
  assert.equal(calls.auth, 0);
  assert.equal(calls.handle, 0);
});

test('request targets that are not canonical are refused before any route is looked up', async () => {
  const { gateway, calls } = fixture();
  const { port } = await start(gateway);
  const get = (target, extra = '') => raw(port, `GET ${target} HTTP/1.1\r\nHost: a\r\nAuthorization: Bearer good\r\nConnection: close${extra}`);
  for (const target of [
    '/v1/tickets/t-1/', '/v1/tickets/', '//v1/tickets/t-1', '/v1//tickets/t-1', '/v1//t-1', '/v1/tickets/%74-1', '/v1/tickets/t%2F1',
    '/v1/tickets/t-1;x', '/v1/tickets/t-1%00', '/V1/tickets/t-1', '/v1/tickets/%C3%A9', '/v1/tickets/t:1',
    '/v1/tickets/t-1@x', '/v1/tickets/%2e%2e',
  ]) {
    const r = await get(target);
    assert.equal(r.status, 404, target);
    errorBody('not_found')(r.body);
  }
  // A fragment is not part of a request target.
  assert.equal((await get('/v1/tickets/t-1#x')).status, 400);
  // The adapter (node-server) resolves dot segments with the URL parser before the gateway sees the
  // URL, and refuses a backslash itself: what reaches the gateway is the resolved path.
  const dots = await get('/v1/tickets/../tickets/t-1');
  assert.equal(dots.status, 200);
  assert.equal(JSON.parse(dots.body).id, 't-1');
  assert.equal((await get('/v1/tickets\\t-1')).status, 400);
  const handled = calls.handle;
  assert.equal(handled, 1); // only the resolved dot-segment request
  // 2,048 bytes of path and query pass; one more is 414.
  const at = '/v1/tickets/';
  assert.equal((await get(at + 'a'.repeat(2048 - at.length))).status, 200);
  const long = await get(at + 'a'.repeat(2049 - at.length));
  assert.equal(long.status, 414);
  errorBody('uri_too_long')(long.body);
  assert.equal((await get(`${at}a?view=${'b'.repeat(2048 - at.length - 7)}`)).status, 400); // routed: the query is too long for "view"
  assert.equal((await get(`${at}a?view=${'b'.repeat(2049 - at.length - 7)}`)).status, 414);
});

test('every route authenticates first, with the headers only', async () => {
  const { gateway, calls } = fixture();
  const { base } = await start(gateway);
  const none = await fetch(`${base}/v1/tickets/t-1`);
  assert.equal(none.status, 401);
  assert.equal(none.headers.get('www-authenticate'), 'Bearer');
  errorBody('unauthorized')(await none.text());
  const down = await fetch(`${base}/v1/tickets/t-1`, { headers: { authorization: 'Bearer down' } });
  assert.equal(down.status, 503);
  errorBody('unavailable')(await down.text());
  for (const a of ['Bearer throw', 'Bearer odd']) {
    const res = await fetch(`${base}/v1/tickets/t-1`, { headers: { authorization: a } });
    assert.equal(res.status, 500);
    const text = await res.text();
    errorBody('internal')(text);
    assert.equal(text.includes('secret'), false);
  }
  assert.deepEqual(calls.events, [
    { kind: 'authenticate_error', route: 'GET /v1/tickets/:id' },
    { kind: 'authenticate_error', route: 'GET /v1/tickets/:id' },
  ]);
  // A refused caller's body is never parsed: an invalid body still gets 401, not 400.
  const patch = await fetch(`${base}/v1/tickets/t-1`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{bad' });
  assert.equal(patch.status, 401);
  assert.equal(calls.handle, 0);
});

test('the query: declared keys once each, strictly decoded, within their length', async () => {
  const { gateway, calls } = fixture();
  const { base } = await start(gateway);
  const view = async (q) => {
    const res = await fetch(`${base}/v1/tickets/t-1${q}`, { headers: AUTH });
    return res.status === 200 ? JSON.parse(await res.text()).view : res.status;
  };
  assert.equal(await view(''), null);
  assert.equal(await view('?'), null);
  assert.equal(await view('?view=full'), 'full');
  assert.equal(await view('?view=a+b'), 'a+b');
  assert.equal(await view('?view=%E3%81%82'), 'あ');
  assert.equal(await view('?view=12345678'), '12345678');
  for (const q of ['?view=123456789', '?other=1', '?view=a&view=b', '?view=%zz', '?view=%E3%81', '?view=', '?view', '?view=a&', '?=a', '?View=a']) {
    assert.equal(await view(q), 400, q);
  }
  assert.equal(calls.handle, 6);
});

test('request bodies: only JSON in UTF-8, no content encoding, none where a route takes none (G06)', async () => {
  const { gateway, calls } = fixture();
  const { base, port } = await start(gateway);
  const patch = (headers, body = '{"a":1}') => fetch(`${base}/v1/tickets/t-1`, { method: 'PATCH', headers: { ...AUTH, ...headers }, body });
  for (const type of ['application/json', 'APPLICATION/JSON', 'application/json; charset=utf-8', 'application/json;charset=UTF-8']) {
    const res = await patch({ 'content-type': type });
    assert.equal(res.status, 200, type);
    assert.deepEqual(JSON.parse(await res.text()).got, { a: 1 });
  }
  for (const type of ['text/plain', 'application/json; charset=iso-8859-1', 'multipart/form-data; boundary=x', 'application/x-www-form-urlencoded', 'application/octet-stream', 'application/jsonx', 'application/json; x=1', '']) {
    const res = await patch(type === '' ? {} : { 'content-type': type });
    assert.equal(res.status, 415, type);
    errorBody('unsupported_media_type')(await res.text());
  }
  for (const encoding of ['gzip', 'identity', 'br']) {
    assert.equal((await patch({ 'content-type': 'application/json', 'content-encoding': encoding })).status, 415, encoding);
  }
  // A GET with a body, declared or chunked.
  const withBody = await raw(port, 'GET /v1/tickets/t-1 HTTP/1.1\r\nHost: a\r\nAuthorization: Bearer good\r\nConnection: close\r\nContent-Length: 2', ['{}']);
  assert.equal(withBody.status, 400);
  const withChunks = await raw(port, 'GET /v1/tickets/t-1 HTTP/1.1\r\nHost: a\r\nAuthorization: Bearer good\r\nConnection: close\r\nTransfer-Encoding: chunked', chunked(['{}']));
  assert.equal(withChunks.status, 400);
  assert.equal(calls.handle, 4);
});

test('a route without a body refuses one the headers do not declare, through fetch(Request) too', async () => {
  let handled = 0;
  const gateway = createGateway({
    routes: [
      { method: 'DELETE', path: '/v1/tickets/:id', handle: async () => { handled++; return { status: 200, body: {} }; } },
      { method: 'POST', path: '/v1/close', handle: async () => { handled++; return { status: 200, body: {} }; } },
    ],
    authenticate: async () => ({ status: 'authenticated', principal: 'p-1' }),
    limits: { deadlineMs: 300 },
  });
  const call = (method, path, init = {}) => gateway.fetch(new Request(`http://h${path}`, { method, headers: AUTH, ...init }));
  const stream = (pieces, { stall = false } = {}) => new ReadableStream({
    start(c) { for (const p of pieces) c.enqueue(enc(p)); if (!stall) c.close(); },
  });
  // A Request built with a body has neither Content-Length nor Transfer-Encoding in its headers.
  const built = new Request('http://h/v1/tickets/t-1', { method: 'DELETE', headers: AUTH, body: '{}' });
  assert.equal(built.headers.get('content-length'), null);
  assert.equal(built.headers.get('transfer-encoding'), null);
  const refused = [
    ['DELETE', '/v1/tickets/t-1', { body: '{}' }],
    ['DELETE', '/v1/tickets/t-1', { body: stream(['{}']), duplex: 'half' }],
    ['POST', '/v1/close', { body: stream(['', 'x']), duplex: 'half' }],
    ['POST', '/v1/close', { body: new Uint8Array([0]) }],
  ];
  for (const [method, path, init] of refused) {
    const res = await call(method, path, init);
    assert.equal(res.status, 400, `${method} ${path}`);
    errorBody('bad_request')(await res.text());
  }
  // No body, or an empty one (as an adapter gives a POST with Content-Length: 0), is fine.
  assert.equal((await call('DELETE', '/v1/tickets/t-1')).status, 200);
  assert.equal((await call('POST', '/v1/close', { body: stream([]), duplex: 'half' })).status, 200);
  assert.equal((await call('POST', '/v1/close', { body: '' })).status, 200);
  // A body that never ends meets the deadline (a gateway that kept waiting fails here, not hangs).
  const started = performance.now();
  const stalled = await Promise.race([
    call('POST', '/v1/close', { body: stream([], { stall: true }), duplex: 'half' }),
    sleep(2000).then(() => 'still waiting after 2 s'),
  ]);
  assert.equal(stalled?.status, 503, String(stalled));
  assert.ok(performance.now() - started < 2000);
  assert.equal(handled, 3);
  // Over HTTP, through the adapter.
  const { base, port } = await start(gateway);
  assert.equal((await fetch(`${base}/v1/close`, { method: 'POST', headers: AUTH })).status, 200);
  const zero = await raw(port, 'POST /v1/close HTTP/1.1\r\nHost: a\r\nAuthorization: Bearer good\r\nConnection: close\r\nContent-Length: 0');
  assert.equal(zero.status, 200);
  assert.equal(handled, 5);
});

test('request bodies: declared and read bytes, chunks, fatal UTF-8 and strict JSON (G03)', async () => {
  const { gateway, calls } = fixture();
  const { base, port } = await start(gateway);
  const head = (extra) => `POST /v1/echo HTTP/1.1\r\nHost: a\r\nAuthorization: Bearer good\r\nContent-Type: application/json\r\nConnection: close\r\n${extra}`;
  // Declared over the limit: answered before any body byte is sent.
  const declared = await raw(port, head(`Content-Length: ${MiB + 1}`));
  assert.equal(declared.status, 413);
  errorBody('payload_too_large')(declared.body);
  // Undeclared (chunked), 64 KiB at a time, one byte over: the reader stops there.
  const over = '"' + 'a'.repeat(MiB - 1) + '"';
  const pieces = [];
  for (let i = 0; i < over.length; i += 65536) pieces.push(over.slice(i, i + 65536));
  assert.equal((await raw(port, head('Transfer-Encoding: chunked'), chunked(pieces))).status, 413);
  // Exactly 1 MiB passes, declared or not.
  const exact = '"' + 'a'.repeat(MiB - 2) + '"';
  const ok = await fetch(`${base}/v1/echo`, { method: 'POST', headers: JSON_HEADERS, body: exact });
  assert.equal(ok.status, 201);
  assert.deepEqual(JSON.parse(await ok.text()), { size: MiB });
  const exactPieces = [];
  for (let i = 0; i < exact.length; i += 65536) exactPieces.push(exact.slice(i, i + 65536));
  assert.equal((await raw(port, head('Transfer-Encoding: chunked'), chunked(exactPieces))).status, 201);
  // Bytes that are not strict JSON.
  const bad = [
    Buffer.from([0x22, 0xff, 0x22]), Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]), Buffer.from(''), Buffer.from('{"a":1,"a":2}'),
    Buffer.from('{"a":1,"\\u0061":2}'), Buffer.from('['.repeat(17) + ']'.repeat(17)), Buffer.from(`[${Array(10000).fill(0).join(',')}]`),
    Buffer.from('{"a":1}x'), Buffer.from('{"a":NaN}'),
  ];
  for (const body of bad) {
    const res = await fetch(`${base}/v1/echo`, { method: 'POST', headers: JSON_HEADERS, body });
    assert.equal(res.status, 400, body.toString('hex').slice(0, 40));
    errorBody('bad_request')(await res.text());
  }
  assert.equal(calls.handle, 2);
});

test('request bodies: the chunk limit counts real chunks, and the deadline ends a stalled body (G03)', async () => {
  const { gateway, calls } = fixture({ limits: { maxBodyChunks: 8, deadlineMs: 300 } });
  const { port } = await start(gateway);
  const head = (extra) => `POST /v1/echo HTTP/1.1\r\nHost: a\r\nAuthorization: Bearer good\r\nContent-Type: application/json\r\nConnection: close\r\n${extra}`;
  // 12 one-byte chunks, 15 ms apart, arrive as separate reads: the ninth is refused.
  const twelve = await raw(port, head('Transfer-Encoding: chunked'), chunked(['[', '1', ',', '2', ',', '3', ',', '4', ',', '5', ']', ' ']), { gapMs: 15 });
  assert.equal(twelve.status, 413);
  // The same bytes at once are one chunk.
  assert.equal((await raw(port, head('Content-Length: 12'), ['[1,2,3,4,5] '])).status, 201);
  // A body that stops: the deadline (300 ms) answers 503 and the reader is released.
  const stalled = await raw(port, head('Content-Length: 10'), ['[1,']);
  assert.equal(stalled.status, 503);
  errorBody('unavailable')(stalled.body);
  assert.ok(stalled.ms >= 250 && stalled.ms < 2000, `${stalled.ms} ms`);
  assert.equal(calls.handle, 1);
});

test('answers are buffered and closed: no stream, header, unknown status or value leaves (G06)', async () => {
  const cycle = {};
  cycle.self = cycle;
  const late = { aborted: null };
  const answers = {
    bytes: () => ({ status: 200, bytes: enc('{"sealed":true}') }),
    notfound: () => ({ status: 404, body: { code: 'not_found' } }),
    stream: () => ({ status: 200, body: new ReadableStream() }),
    response: () => new Response('{}'),
    headers: () => ({ status: 200, body: {}, headers: { 'set-cookie': 'a=1' } }),
    redirect: () => ({ status: 302, body: {} }),
    empty: () => ({ status: 204, body: null }),
    nan: () => ({ status: 200, body: { n: Number.NaN } }),
    date: () => ({ status: 200, body: { d: new Date(0) } }),
    map: () => ({ status: 200, body: new Map() }),
    undef: () => ({ status: 200, body: undefined }),
    cycle: () => ({ status: 200, body: cycle }),
    big: () => ({ status: 200, body: 'x'.repeat(MiB) }),
    badjson: () => ({ status: 200, bytes: enc('{') }),
    badutf8: () => ({ status: 200, bytes: new Uint8Array([0x22, 0xff, 0x22]) }),
    blob: () => ({ status: 200, bytes: new Blob(['{}']) }),
    arrayhook: () => ({ status: 200, body: Object.assign([1, 2], { toJSON: () => undefined }) }),
    nestedhook: () => ({ status: 200, body: { list: Object.assign([1], { toJSON: () => 'replaced' }) } }),
    subarray: () => ({ status: 200, body: new (class extends Array {})() }),
    throws: () => { throw new Error('secret-detail'); },
    rejects: async () => { throw new Error('secret-detail'); },
    slow: async (i) => { await sleep(1000); late.aborted = i.signal.aborted; return { status: 200, body: { late: true } }; },
  };
  const { gateway, calls } = fixture({ answers, limits: { deadlineMs: 300 } });
  const { base } = await start(gateway);
  const get = (kind) => fetch(`${base}/v1/answer/${kind}`, { headers: AUTH });
  const sealed = await get('bytes');
  assert.equal(sealed.status, 200);
  assert.equal(await sealed.text(), '{"sealed":true}');
  const nf = await get('notfound');
  assert.equal(nf.status, 404);
  assert.deepEqual(JSON.parse(await nf.text()), { code: 'not_found' });
  const invalid = ['stream', 'response', 'headers', 'redirect', 'empty', 'nan', 'date', 'map', 'undef', 'cycle', 'big', 'badjson', 'badutf8', 'blob', 'arrayhook', 'nestedhook', 'subarray'];
  for (const kind of invalid) {
    const res = await get(kind);
    assert.equal(res.status, 500, kind);
    assert.equal(res.headers.get('set-cookie'), null);
    errorBody('internal')(await res.text());
  }
  for (const kind of ['throws', 'rejects']) {
    const res = await get(kind);
    assert.equal(res.status, 500);
    const text = await res.text();
    errorBody('internal')(text);
    assert.equal(text.includes('secret'), false);
  }
  const slow = await get('slow');
  assert.equal(slow.status, 503);
  errorBody('unavailable')(await slow.text());
  await sleep(900);
  assert.equal(late.aborted, true); // the handler saw its signal abort; its answer was discarded
  assert.deepEqual(calls.events.map((e) => e.kind), [...invalid.map(() => 'answer_invalid'), 'handler_error', 'handler_error']);
  assert.ok(calls.events.every((e) => e.route === 'GET /v1/answer/:kind' && Object.keys(e).length === 2));
});

test('a host log that throws changes no answer, nor its correlation ID', async () => {
  const seen = [];
  const gateway = createGateway({
    routes: [
      { method: 'GET', path: '/a', handle: async (i) => { seen.push(i.correlationId); return { status: 200, body: new Date(0) }; } },
      { method: 'GET', path: '/b', handle: async () => { throw new Error('x'); } },
    ],
    authenticate: async (headers) => (headers.get('authorization') === 'Bearer good' ? { status: 'authenticated', principal: 'p' } : { status: 'odd' }),
    log() { throw new Error('the log is down'); },
  });
  for (const [path, headers] of [['/a', AUTH], ['/b', AUTH], ['/a', {}]]) {
    const res = await gateway.fetch(new Request(`http://h${path}`, { headers }));
    assert.equal(res.status, 500, path);
    const text = await res.text();
    errorBody('internal')(text);
    if (path === '/a' && headers === AUTH) assert.equal(JSON.parse(text).correlationId, seen[0]); // the handler's own
  }
});

test('the gateway and Hono agree on every path: no request reaches Hono that Hono routes elsewhere', async () => {
  const { gateway, calls } = fixture();
  const segment = fc.constantFrom('v1', 'tickets', 't-1', 'echo', 'answer', 'x', '', '.', '%41', ':id');
  const method = fc.constantFrom('GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'patch');
  await fc.assert(fc.asyncProperty(fc.array(segment, { minLength: 1, maxLength: 4 }), method, async (segments, m) => {
    const path = '/' + segments.join('/');
    const res = await gateway.fetch(new Request(`http://h${path}`, { method: m, headers: AUTH }));
    // The independent answer: the resolved path (the URL parser drops "." segments), then the table.
    const resolved = new URL(`http://h${path}`).pathname.slice(1).split('/');
    const canonical = resolved.every((s) => /^[A-Za-z0-9._~-]+$/.test(s) && s !== '.' && s !== '..');
    const methods = !canonical ? [] : resolved.length === 3 && resolved[0] === 'v1' && resolved[1] === 'tickets' ? ['GET', 'PATCH']
      : resolved.length === 2 && resolved[0] === 'v1' && resolved[1] === 'echo' ? ['POST']
        : resolved.length === 3 && resolved[0] === 'v1' && resolved[1] === 'answer' ? ['GET'] : [];
    const expected = methods.length === 0 ? 404 : !methods.includes(m) ? 405
      : m === 'GET' && resolved[1] === 'answer' ? 500 /* no such answer kind: the handler throws */ : m === 'GET' ? 200 : 415;
    assert.equal(res.status, expected, `${m} ${path}`);
  }), { numRuns: 400 });
  assert.equal(calls.events.some((e) => e.kind === 'routing_mismatch'), false);
});

test('options are checked when the gateway is made', () => {
  const handle = async () => ({ status: 200, body: {} });
  const authenticate = async () => ({ status: 'rejected' });
  const make = (routes, extra = {}) => createGateway({ routes, authenticate, ...extra });
  const bad = [
    () => make([]),
    () => make([{ method: 'HEAD', path: '/a', handle }]),
    () => make([{ method: 'get', path: '/a', handle }]),
    () => make([{ method: 'GET', path: 'a', handle }]),
    () => make([{ method: 'GET', path: '/a/', handle }]),
    () => make([{ method: 'GET', path: '/a/../b', handle }]),
    () => make([{ method: 'GET', path: '/a/*', handle }]),
    () => make([{ method: 'GET', path: '/a/:id/:id', handle }]),
    () => make([{ method: 'GET', path: '/a/:Id', handle }]),
    () => make([{ method: 'GET', path: '/a', body: 'json', handle }]),
    () => make([{ method: 'DELETE', path: '/a', body: 'json', handle }]),
    () => make([{ method: 'POST', path: '/a', body: 'form', handle }]),
    () => make([{ method: 'GET', path: '/a' }]),
    () => make([{ method: 'GET', path: '/a', handle }, { method: 'GET', path: '/a', handle }]),
    () => make([{ method: 'GET', path: '/a/:id', handle }, { method: 'POST', path: '/a/b', handle }]),
    () => make([{ method: 'GET', path: '/a/:x/c', handle }, { method: 'GET', path: '/a/b/:y', handle }]),
    () => make([{ method: 'GET', path: '/a/:id', handle }, { method: 'GET', path: '/a/:name', handle }]),
    () => make([{ method: 'GET', path: '/a/:id', handle }, { method: 'PATCH', path: '/a/:name', body: 'json', handle }]),
    () => make([{ method: 'GET', path: '/a', query: { 'bad key': { maxLength: 1 } }, handle }]),
    () => make([{ method: 'GET', path: '/a', query: { __proto__: null, _x: { maxLength: 1 } }, handle }]),
    () => make([{ method: 'GET', path: '/a', query: { k: { maxLength: 0 } }, handle }]),
    () => make([{ method: 'GET', path: '/a', query: { k: { maxLength: 8193 } }, handle }]),
    () => make([{ method: 'GET', path: '/a', query: { k: { maxLength: 1, pattern: /x/ } }, handle }]),
    () => createGateway({ routes: [{ method: 'GET', path: '/a', handle }] }),
    () => make([{ method: 'GET', path: '/a', handle }], { log: 'yes' }),
    () => make([{ method: 'GET', path: '/a', handle }], { limits: { maxBodyBytes: 1023 } }),
    () => make([{ method: 'GET', path: '/a', handle }], { limits: { deadlineMs: 60001 } }),
    () => make([{ method: 'GET', path: '/a', handle }], { limits: { maxDepth: 1.5 } }),
    () => make([{ method: 'GET', path: '/a', handle }], { limits: { maxSockets: 1 } }),
  ];
  for (const [i, f] of bad.entries()) assert.throws(f, TypeError, `case ${i}`);
  // The same pattern with two methods, and a fixed path beside a parameter of another length, are fine.
  make([{ method: 'GET', path: '/a/:id', handle }, { method: 'PATCH', path: '/a/:id', body: 'json', handle }, { method: 'GET', path: '/a', handle }],
    { limits: { maxBodyBytes: 16 * MiB, deadlineMs: 100, maxBodyChunks: 1 } });
});

test('the public surface: closed constants, and no Hono type in the declarations', () => {
  assert.deepEqual([...METHODS], ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
  assert.deepEqual([...ANSWER_STATUSES], [200, 201, 400, 403, 404, 409, 412, 422, 428, 503]);
  assert.deepEqual([...GATEWAY_EVENT_KINDS], ['authenticate_error', 'handler_error', 'answer_invalid', 'routing_mismatch']);
  assert.deepEqual(Object.values(ERROR_CODES), ['bad_request', 'unauthorized', 'not_found', 'method_not_allowed', 'payload_too_large', 'uri_too_long', 'unsupported_media_type', 'internal', 'unavailable']);
  assert.deepEqual({ ...GATEWAY_LIMITS }, { maxUrlBytes: 2048, maxBodyBytes: MiB, maxBodyChunks: 4096, maxResponseBytes: MiB, deadlineMs: 5000, maxDepth: 16, maxNodes: 10000 });
  for (const c of [METHODS, ANSWER_STATUSES, GATEWAY_EVENT_KINDS, ERROR_CODES, GATEWAY_LIMITS]) assert.equal(Object.isFrozen(c), true);
  const dts = ['index', 'route', 'json', 'body'].map((f) => readFileSync(new URL(`../dist/${f}.d.ts`, import.meta.url), 'utf8')).join('\n');
  assert.equal(/hono/i.test(dts), false);
});
