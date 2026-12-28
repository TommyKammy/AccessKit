// G1-03c (ADR-060 §2, §6): createGateway takes marked routes only, and counts every answer on the
// optional metrics port (gateway_answer { route, status }).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { UNMATCHED_ROUTE, createGateway } from '../dist/index.js';
import { markRoute } from '../dist/mark.js';

const ok = async () => ({ status: 200, body: { ok: true } });
const authenticate = async (headers) => (headers.get('authorization') === 'Bearer t'
  ? { status: 'authenticated', principal: 'p' } : { status: 'rejected' });
const AUTH = { authorization: 'Bearer t' };
const req = (path, init = {}) => new Request(`http://gateway.test${path}`, { headers: AUTH, ...init });

test('an unmarked route is a TypeError at construction; a marked one is registered', async () => {
  const route = { method: 'GET', path: '/a', handle: ok };
  assert.throws(() => createGateway({ routes: [route], authenticate }), /built by @accesskit-js\/gateway\/facade/);
  // One unmarked route among marked ones is enough to refuse.
  assert.throws(() => createGateway({ routes: [markRoute(route), { method: 'GET', path: '/b', handle: ok }], authenticate }), TypeError);
  // A copy of a marked route (spread, structuredClone of its fields) is not marked.
  assert.throws(() => createGateway({ routes: [{ ...markRoute(route) }], authenticate }), TypeError);
  const gateway = createGateway({ routes: [markRoute(route)], authenticate });
  assert.equal((await gateway.fetch(req('/a'))).status, 200);
});

test('markRoute returns a frozen copy of the route\'s own fields; later changes to the original do nothing', async () => {
  const route = { method: 'GET', path: '/a', handle: ok };
  const marked = markRoute(route);
  assert.notEqual(marked, route);
  assert.equal(Object.isFrozen(marked), true);
  assert.deepEqual(Object.keys(marked), ['method', 'path', 'handle']);
  route.handle = async () => ({ status: 200, body: { swapped: true } });
  route.path = '/b';
  assert.throws(() => { marked.handle = route.handle; }, TypeError);
  const gateway = createGateway({ routes: [marked], authenticate });
  const r = await gateway.fetch(req('/a'));
  assert.deepEqual(await r.json(), { ok: true });
  // Marking twice gives another marked copy; both are accepted.
  const again = markRoute(marked);
  assert.notEqual(again, marked);
  createGateway({ routes: [again], authenticate });
});

test('markRoute checks the shape only: a plain object of route fields with a handle function', () => {
  const bad = [
    undefined, null, 'GET /a', [], Object.create({ method: 'GET', path: '/a', handle: ok }),
    new (class Route { constructor() { this.method = 'GET'; this.path = '/a'; this.handle = ok; } })(),
    { method: 'GET', path: '/a' },
    { method: 'GET', path: '/a', handle: 'ok' },
    { method: 'GET', path: '/a', handle: ok, etag: 'x' },
    { method: 'GET', path: '/a', handle: ok, unsafe: true },
  ];
  for (const [i, r] of bad.entries()) assert.throws(() => markRoute(r), TypeError, `case ${i}`);
  // Field values are the gateway's to check, when it is made.
  const odd = markRoute({ method: 'HEAD', path: 'a', handle: ok });
  assert.throws(() => createGateway({ routes: [odd], authenticate }), TypeError);
});

test('ADR-063: an unregistered copy still undergoes JSON validation, and lengths are checked before copying', async () => {
  const lengths = new WeakMap();
  const original = Object.freeze({ status: 200, bytes: new TextEncoder().encode('{}') });
  lengths.set(original, 2);
  let answer = Object.freeze({ ...original, bytes: new TextEncoder().encode('xx') });
  const route = markRoute({ method: 'GET', path: '/a', handle: async () => answer }, lengths);
  const gateway = createGateway({ routes: [route], authenticate, limits: { maxResponseBytes: 1024 } });
  assert.equal((await gateway.fetch(req('/a'))).status, 500);
  let copies = 0;
  answer = Object.freeze({ status: 200, get bytes() { copies++; return new Uint8Array(1025); } });
  lengths.set(answer, 1025);
  assert.equal((await gateway.fetch(req('/a'))).status, 500);
  assert.equal(copies, 0);
  assert.equal(lengths.has(answer), false);
  answer = original;
  assert.equal((await gateway.fetch(req('/a'))).status, 200);
  assert.equal(lengths.has(answer), false);
});

test('gateway_answer: one counter per answer, after it is made, with the registered pattern or "unmatched"', async () => {
  const seen = [];
  let release;
  const held = new Promise((r) => { release = r; });
  const gateway = createGateway({
    routes: [
      markRoute({ method: 'GET', path: '/v1/items/:id', handle: async ({ params }) => ({ status: params.id === 'gone' ? 404 : 200, body: {} }) }),
      markRoute({ method: 'GET', path: '/v1/slow', handle: async () => { await held; return { status: 200, body: {} }; } }),
      markRoute({ method: 'GET', path: '/v1/broken', handle: async () => { throw new Error('secret-detail'); } }),
    ],
    authenticate,
    limits: { maxConcurrent: 1 },
    metrics: { increment: (name, labels) => seen.push([name, labels]) },
  });
  const statuses = [];
  for (const [path, init] of [
    ['/v1/items/i-1', {}],
    ['/v1/items/gone', {}],
    ['/v1/items/i-1', { headers: {} }], // 401
    ['/v1/items/i-1', { method: 'POST' }], // 405: no route for the method
    ['/v1/nothing', {}], // 404 before any route
    ['/v1/items/%2e%2e', {}], // not canonical
    [`/v1/items/${'x'.repeat(3000)}`, {}], // 414
    ['/v1/broken', {}], // 500
  ]) statuses.push((await gateway.fetch(req(path, init))).status);
  assert.deepEqual(statuses, [200, 404, 401, 405, 404, 404, 414, 500]);
  // The concurrency limit's 503 is counted under the route it was for.
  const slow = gateway.fetch(req('/v1/slow'));
  assert.equal((await gateway.fetch(req('/v1/items/i-1'))).status, 503);
  release();
  assert.equal((await slow).status, 200);
  const route = 'GET /v1/items/:id';
  assert.deepEqual(seen, [
    ['gateway_answer', { route, status: '200' }],
    ['gateway_answer', { route, status: '404' }],
    ['gateway_answer', { route, status: '401' }],
    ['gateway_answer', { route: UNMATCHED_ROUTE, status: '405' }],
    ['gateway_answer', { route: UNMATCHED_ROUTE, status: '404' }],
    ['gateway_answer', { route: UNMATCHED_ROUTE, status: '404' }],
    ['gateway_answer', { route: UNMATCHED_ROUTE, status: '414' }],
    ['gateway_answer', { route: 'GET /v1/broken', status: '500' }],
    ['gateway_answer', { route, status: '503' }],
    ['gateway_answer', { route: 'GET /v1/slow', status: '200' }],
  ]);
  for (const [, labels] of seen) {
    assert.equal(Object.isFrozen(labels), true);
    assert.deepEqual(Object.keys(labels), ['route', 'status']);
  }
  assert.equal(UNMATCHED_ROUTE, 'unmatched');
});

test('a metrics port that throws or rejects never changes an answer', async () => {
  for (const increment of [
    () => { throw new Error('port down'); },
    () => Promise.reject(new Error('port down')),
    () => ({ then: () => { throw new Error('odd thenable'); } }),
  ]) {
    const gateway = createGateway({ routes: [markRoute({ method: 'GET', path: '/a', handle: ok })], authenticate, metrics: { increment } });
    const r = await gateway.fetch(req('/a'));
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true });
  }
  // Without a port nothing is counted, and a bad port is a TypeError at construction.
  for (const metrics of [null, 'yes', {}, { increment: 'x' }]) {
    assert.throws(() => createGateway({ routes: [markRoute({ method: 'GET', path: '/a', handle: ok })], authenticate, metrics }), TypeError);
  }
});

test('the private route registry loads neither Hono nor the root entry', () => {
  const js = readFileSync(new URL('../dist/mark.js', import.meta.url), 'utf8');
  assert.equal(/\bfrom\s+['"]/.test(js), false, 'mark.js imports nothing at run time');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(Object.hasOwn(pkg.exports, './route'), false);
  assert.deepEqual(pkg.exports['./facade'], { types: './dist/facade/index.d.ts', default: './dist/facade/index.js' });
});
