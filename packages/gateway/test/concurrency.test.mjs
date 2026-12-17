// G1-02c (ADR-059 §4): the limit on concurrent requests. Past it the answer is 503 at once and no
// host function runs; a request holds its place until the host functions it started settle, so a
// handler that ignores its signal still counts after its 503. Unrouted requests (404, 405) take no place.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import fc from 'fast-check';
import { params } from '../../../test/support/runs.mjs';
import { createGateway } from '../dist/index.js';
import { errorBody, start } from './http.mjs';

const AUTH = { authorization: 'Bearer good' };

/** A gate the test opens; `waiting` counts the functions held at it. */
function gate() {
  let open;
  const g = { waiting: 0, entered: 0, most: 0 };
  g.promise = new Promise((r) => { open = r; });
  g.open = () => open();
  g.pass = async () => {
    g.entered++;
    g.waiting++;
    g.most = Math.max(g.most, g.waiting);
    try { await g.promise; } finally { g.waiting--; }
  };
  return g;
}

function fixture({ maxConcurrent, deadlineMs = 5000, handlerGate, authGate }) {
  const calls = { auth: 0, handle: 0 };
  const gateway = createGateway({
    routes: [
      { method: 'GET', path: '/v1/slow', handle: async () => { calls.handle++; if (handlerGate) await handlerGate.pass(); return { status: 200, body: { ok: true } }; } },
      { method: 'GET', path: '/v1/fast', handle: async () => { calls.handle++; return { status: 200, body: { ok: true } }; } },
    ],
    async authenticate() {
      calls.auth++;
      if (authGate) await authGate.pass();
      return { status: 'authenticated', principal: 'p-1' };
    },
    limits: { maxConcurrent, deadlineMs },
  });
  const get = (path, init = {}) => gateway.fetch(new Request(`http://h${path}`, { headers: AUTH, ...init }));
  return { gateway, calls, get };
}

const until = async (f) => { for (let i = 0; i < 200 && !f(); i++) await sleep(5); assert.ok(f()); };

test('past the limit the answer is 503 at once and nothing runs; 404 and 405 take no place', async () => {
  const g = gate();
  const { calls, get } = fixture({ maxConcurrent: 2, handlerGate: g });
  const first = [get('/v1/slow'), get('/v1/slow')];
  await until(() => g.waiting === 2);
  const before = { ...calls };
  const over = await get('/v1/fast');
  assert.equal(over.status, 503);
  errorBody('unavailable')(await over.text());
  assert.deepEqual(calls, before); // neither authenticate nor a handler ran
  assert.equal((await get('/v1/none')).status, 404);
  assert.equal((await get('/v1/fast', { method: 'POST' })).status, 405);
  g.open();
  for (const r of await Promise.all(first)) assert.equal(r.status, 200);
  // The places are free again: two at once pass.
  const again = await Promise.all([get('/v1/fast'), get('/v1/fast')]);
  assert.deepEqual(again.map((r) => r.status), [200, 200]);
});

test('a request whose host functions have settled gives its place back before its answer resolves', async () => {
  // One place, requests one after another: none may see the place of the one before it.
  const answers = { ok: { status: 200, body: {} }, bad: { status: 422, body: {} } };
  const gateway = createGateway({
    routes: [
      { method: 'GET', path: '/v1/a/:kind', handle: async (i) => { if (i.params.kind === 'throw') throw new Error('x'); return answers[i.params.kind] ?? { status: 302 }; } },
      { method: 'POST', path: '/v1/b', body: 'json', handle: async () => answers.ok },
    ],
    authenticate: async (headers) => (headers.get('authorization') === 'Bearer good' ? { status: 'authenticated', principal: 'p' } : { status: 'rejected' }),
    limits: { maxConcurrent: 1 },
  });
  const call = (path, init = {}) => gateway.fetch(new Request(`http://h${path}`, { headers: AUTH, ...init }));
  const seen = [];
  for (const [path, init] of [
    ['/v1/a/ok'], ['/v1/a/ok'], ['/v1/a/bad'], ['/v1/a/throw'], ['/v1/a/odd'], ['/v1/a/ok', { headers: {} }],
    ['/v1/b', { method: 'POST', headers: { ...AUTH, 'content-type': 'application/json' }, body: '{' }],
    ['/v1/b', { method: 'POST', headers: { ...AUTH, 'content-type': 'text/plain' }, body: '{}' }],
    ['/v1/a/ok?x=1'], ['/v1/a/ok'],
  ]) seen.push((await call(path, init)).status);
  assert.deepEqual(seen, [200, 200, 422, 500, 500, 401, 400, 415, 400, 200]);
});

test('a handler that ignores its signal keeps its place after its 503, until it settles', async () => {
  const g = gate();
  const { get } = fixture({ maxConcurrent: 1, deadlineMs: 100, handlerGate: g });
  const started = performance.now();
  const late = await get('/v1/slow');
  assert.equal(late.status, 503); // the deadline
  assert.ok(performance.now() - started < 1000);
  assert.equal(g.waiting, 1); // the handler still runs
  await sleep(10); // a released place would be back by now
  assert.equal((await get('/v1/fast')).status, 503); // and holds the one place
  g.open();
  await until(() => g.waiting === 0);
  assert.equal((await get('/v1/fast')).status, 200);
});

test('a slow authentication holds its place too, and so does one the client gave up on', async () => {
  const g = gate();
  const { get, calls } = fixture({ maxConcurrent: 1, authGate: g });
  const client = new AbortController();
  const gone = get('/v1/fast', { signal: client.signal });
  await until(() => g.waiting === 1);
  client.abort();
  assert.equal((await gone).status, 503); // the client went away
  await sleep(10); // a released place would be back by now
  assert.equal((await get('/v1/fast')).status, 503); // authenticate has not settled
  assert.equal(calls.auth, 1);
  g.open();
  await until(() => g.waiting === 0);
  assert.equal((await get('/v1/fast')).status, 200);
});

test('under any mix of requests, no more than the limit run at once, and every place comes back', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 6 }), fc.array(fc.constantFrom('/v1/slow', '/v1/fast', '/v1/none'), { minLength: 1, maxLength: 24 }), async (limit, paths) => {
    const g = gate();
    const { get, calls } = fixture({ maxConcurrent: limit, handlerGate: g });
    const pending = paths.map((p) => get(p));
    await sleep(5);
    g.open();
    const statuses = (await Promise.all(pending)).map((r) => r.status);
    const routed = paths.filter((p) => p !== '/v1/none').length;
    const ok = statuses.filter((s) => s === 200).length;
    const busy = statuses.filter((s) => s === 503).length;
    assert.equal(statuses.filter((s) => s === 404).length, paths.length - routed);
    assert.equal(ok + busy, routed);
    assert.ok(g.most <= limit, `${g.most} > ${limit}`);
    assert.equal(calls.auth, ok); // a request turned away ran nothing
    // All the requests were sent before any finished: exactly the first `limit` routed ones got in.
    assert.equal(ok, Math.min(limit, routed));
    const after = (await Promise.all(Array.from({ length: limit + 1 }, () => get('/v1/fast')))).map((r) => r.status);
    assert.deepEqual(after, [...Array(limit).fill(200), 503], 'every place came back, and no more');
  }), params(100));
});

test('over HTTP: a refused body gives its place back, and a waiting handler holds it', async () => {
  const g = gate();
  const gateway = createGateway({
    routes: [
      { method: 'POST', path: '/v1/echo', body: 'json', handle: async (i) => ({ status: 200, body: i.body }) },
      { method: 'GET', path: '/v1/slow', handle: async () => { await g.pass(); return { status: 200, body: {} }; } },
    ],
    authenticate: async () => ({ status: 'authenticated', principal: 'p' }),
    limits: { maxConcurrent: 1, maxBodyBytes: 1024 },
  });
  const { base } = await start(gateway);
  const big = await fetch(`${base}/v1/echo`, { method: 'POST', headers: { ...AUTH, 'content-type': 'application/json' }, body: `"${'x'.repeat(2000)}"` });
  assert.equal(big.status, 413);
  const slow = fetch(`${base}/v1/slow`, { headers: AUTH });
  await until(() => g.waiting === 1);
  const busy = await fetch(`${base}/v1/echo`, { method: 'POST', headers: { ...AUTH, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(busy.status, 503);
  g.open();
  assert.equal((await slow).status, 200);
  const ok = await fetch(`${base}/v1/echo`, { method: 'POST', headers: { ...AUTH, 'content-type': 'application/json' }, body: '{"a":1}' });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { a: 1 });
});
