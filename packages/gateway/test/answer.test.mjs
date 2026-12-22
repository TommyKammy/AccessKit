// G1-02e (DOC-09 H-2(2), M-2(1); DOC-10 (b), (d)): the request's deadline timer is cleared once the
// answer is made, an answer's size is checked before it is copied, encoded or decoded, and a 200 or 201
// may carry a closed etag. Through fetch(Request) directly: no server, no timing but the deadline's own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createGateway, errorBody } from './http.mjs';

const AUTH = { authorization: 'Bearer good' };
const BASE_HEADERS = ['cache-control', 'content-length', 'content-type', 'x-content-type-options'];

function fixture({ answer, limits }) {
  const seen = { signals: [], events: [] };
  const gateway = createGateway({
    routes: [{ method: 'GET', path: '/a', handle: async (i) => { seen.signals.push(i.signal); return answer(i); } }],
    async authenticate(headers, signal) {
      seen.signals.push(signal);
      return headers.get('authorization') === 'Bearer good' ? { status: 'authenticated', principal: 'p' } : { status: 'rejected' };
    },
    log: (e) => seen.events.push(e.kind),
    limits,
  });
  const get = (headers = AUTH) => gateway.fetch(new Request('http://h/a', { headers }));
  return { get, seen };
}

/** Calls of a prototype method while `run` runs, with their first argument's length. */
async function spying(proto, name, run) {
  const original = proto[name];
  const calls = [];
  proto[name] = function spy(...args) {
    calls.push(args[0]?.length ?? args[0]?.byteLength);
    return original.apply(this, args);
  };
  try {
    await run();
  } finally {
    proto[name] = original;
  }
  return calls;
}

test('a request that ends before its deadline leaves no timer: its signal never aborts afterwards', async () => {
  const { get, seen } = fixture({ answer: () => ({ status: 200, body: { ok: true } }), limits: { deadlineMs: 100 } });
  assert.equal((await get()).status, 200);
  assert.equal((await get({ authorization: 'Bearer bad' })).status, 401); // an early answer too
  assert.equal(seen.signals.length, 3); // authenticate and the handler, then authenticate alone
  await sleep(250); // past the deadline of every request above
  assert.deepEqual(seen.signals.map((s) => s.aborted), [false, false, false]);
});

test('the deadline still ends a request that does not answer in time (503), and its signal aborts', async t => {
  const timer = new AbortController();
  t.after(() => timer.abort());
  // The handler answers late (not never), so a gateway whose deadline does not fire fails here, not hangs.
  const { get, seen } = fixture({ answer: () => sleep(1500, undefined, { signal: timer.signal }).catch(() => {}).then(() => ({ status: 200, body: {} })), limits: { deadlineMs: 100 } });
  const res = await get();
  assert.equal(res.status, 503);
  errorBody('unavailable')(await res.text());
  assert.equal(seen.signals.at(-1).aborted, true);
});

test('no timer is left behind by requests that answered: the active timers come back to their count', async () => {
  const { get } = fixture({ answer: () => ({ status: 200, body: {} }), limits: { deadlineMs: 60000 } });
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const before = timers();
  for (let i = 0; i < 20; i++) assert.equal((await get()).status, 200);
  assert.equal(timers(), before);
});

test('bytes past maxResponseBytes are 500 before they are copied or decoded (M-2(1))', async () => {
  const big = new Uint8Array(1025).fill(0x20); // not JSON either: only the size may refuse it
  const { get, seen } = fixture({ answer: () => ({ status: 200, bytes: big }), limits: { maxResponseBytes: 1024 } });
  let res;
  const decoded = await spying(TextDecoder.prototype, 'decode', async () => { res = await get(); });
  assert.equal(res.status, 500);
  errorBody('internal_error')(await res.text());
  assert.deepEqual(decoded, []);
  assert.deepEqual(seen.events, ['answer_invalid']);

  // At the limit, the bytes are decoded and parsed (the spy sees them), and sent.
  const exact = new TextEncoder().encode(JSON.stringify('x'.repeat(1022)));
  assert.equal(exact.byteLength, 1024);
  const ok = fixture({ answer: () => ({ status: 200, bytes: exact }), limits: { maxResponseBytes: 1024 } });
  let sent;
  const seenOk = await spying(TextDecoder.prototype, 'decode', async () => { sent = await ok.get(); });
  assert.equal(sent.status, 200);
  assert.equal((await sent.text()).length, 1024);
  assert.deepEqual(seenOk, [1024]);
});

test('a body whose JSON text is longer than maxResponseBytes is 500 before it is encoded', async () => {
  const { get, seen } = fixture({ answer: () => ({ status: 200, body: 'x'.repeat(2000) }), limits: { maxResponseBytes: 1024 } });
  let res;
  const encoded = await spying(TextEncoder.prototype, 'encode', async () => { res = await get(); });
  assert.equal(res.status, 500);
  assert.ok(encoded.every((n) => n < 1024), JSON.stringify(encoded)); // only the error body was encoded
  assert.deepEqual(seen.events, ['answer_invalid']);
  // A text within the limit in code units but past it in bytes is still refused after encoding.
  const wide = fixture({ answer: () => ({ status: 200, body: 'é'.repeat(600) }), limits: { maxResponseBytes: 1024 } });
  assert.equal((await wide.get()).status, 500);
  const fits = fixture({ answer: () => ({ status: 200, body: 'é'.repeat(511) }), limits: { maxResponseBytes: 1024 } });
  assert.equal((await fits.get()).status, 200); // 2 + 511 × 2 = 1024 bytes
});

test('a 200 or 201 may carry an etag: it is sent as a strong ETag, and nothing else changes (DOC-10 (b))', async () => {
  const bytes = new TextEncoder().encode('{"sealed":true}');
  for (const [answer, status, etag] of [
    [{ status: 200, body: { v: 1 }, etag: 'v-1' }, 200, '"v-1"'],
    [{ status: 201, body: { v: 1 }, etag: 'W/x' }, 201, '"W/x"'],
    [{ status: 200, bytes, etag: '0123' }, 200, '"0123"'],
    [{ status: 200, body: {}, etag: '!'.repeat(256) }, 200, `"${'!'.repeat(256)}"`],
    [{ status: 200, body: {}, etag: '#~' }, 200, '"#~"'],
  ]) {
    const { get } = fixture({ answer: () => answer });
    const res = await get();
    assert.equal(res.status, status);
    assert.equal(res.headers.get('etag'), etag);
    assert.deepEqual([...res.headers.keys()].sort(), [...BASE_HEADERS, 'etag'].sort());
  }
  // Without the key, no ETag.
  const { get } = fixture({ answer: () => ({ status: 200, body: {} }) });
  assert.equal((await get()).headers.get('etag'), null);
});

test('an etag that is not closed, or on another status, is 500 (answer_invalid)', async () => {
  const cases = [
    { status: 404, body: {}, etag: 'v-1' },
    { status: 409, body: {}, etag: 'v-1' },
    { status: 200, body: {}, etag: '' },
    { status: 200, body: {}, etag: 'a"b' },
    { status: 200, body: {}, etag: '"v-1"' },
    { status: 200, body: {}, etag: 'a b' },
    { status: 200, body: {}, etag: 'é' },
    { status: 200, body: {}, etag: 'a\nb' },
    { status: 200, body: {}, etag: '\x7f' },
    { status: 200, body: {}, etag: 'x'.repeat(257) },
    { status: 200, body: {}, etag: undefined },
    { status: 200, body: {}, etag: 1 },
    { status: 200, body: {}, etag: new String('v') },
    { status: 200, body: {}, etag: 'v', extra: 1 },
    { status: 200, etag: 'v' },
  ];
  for (const answer of cases) {
    const { get, seen } = fixture({ answer: () => answer });
    const res = await get();
    assert.equal(res.status, 500, JSON.stringify(answer));
    assert.equal(res.headers.get('etag'), null);
    errorBody('internal_error')(await res.text());
    assert.deepEqual(seen.events, ['answer_invalid']);
  }
});

test('the gateway reads neither If-Match nor If-None-Match: no 304 or 412 of its own', async () => {
  const { get } = fixture({ answer: () => ({ status: 200, body: { v: 1 }, etag: 'v-1' }) });
  for (const header of ['if-none-match', 'if-match']) {
    for (const value of ['"v-1"', '"v-2"', '*']) {
      const res = await get({ ...AUTH, [header]: value });
      assert.equal(res.status, 200, `${header}: ${value}`);
      assert.equal(await res.text(), '{"v":1}');
    }
  }
});

test('401 is unauthenticated and 500 internal_error, as in the reference host (DOC-10 (d))', async () => {
  const { get } = fixture({ answer: () => { throw new Error('secret-detail'); } });
  const no = await get({});
  assert.equal(no.status, 401);
  assert.equal(no.headers.get('www-authenticate'), 'Bearer');
  errorBody('unauthenticated')(await no.text());
  const fail = await get();
  assert.equal(fail.status, 500);
  const text = await fail.text();
  errorBody('internal_error')(text);
  assert.equal(text.includes('secret'), false);
});
