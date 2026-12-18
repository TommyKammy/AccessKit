// Tests for scripts/check-boundaries.mjs: the real workspace passes, and each kind of
// violation is reported on a synthetic package.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOUNDARIES, checkPackage } from '../../scripts/check-boundaries.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');

function fakePackage({ pkg = {}, tsconfig = { compilerOptions: { lib: ['es2023'], types: [] } }, src = {}, dist = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ak-boundary-'));
  const write = (p, s) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), s); };
  write('package.json', JSON.stringify({ name: 'fake', ...pkg }));
  if (tsconfig) write('tsconfig.json', JSON.stringify(tsconfig));
  for (const [p, s] of Object.entries(src)) write(join('src', p), s);
  for (const [p, s] of Object.entries(dist)) write(join('dist', p), s);
  return dir;
}
const violations = (opts) => { const dir = fakePackage(opts); try { return checkPackage(dir, { pure: true, allowedDependencies: [] }); } finally { rmSync(dir, { recursive: true }); } };

test('the workspace packages satisfy their boundaries', () => {
  for (const [name, rule] of Object.entries(BOUNDARIES)) assert.deepEqual(checkPackage(join(root, 'packages', name), rule), [], name);
});

test('a clean pure package has no violations', () => {
  assert.deepEqual(violations({ src: { 'index.ts': "export * from './a.js';\nimport type { X } from './b.js';\n" } }), []);
});

test('runtime dependencies are rejected', () => {
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    const v = violations({ pkg: { [field]: { ajv: '8.20.0' } } });
    assert.equal(v.length, 1); assert.match(v[0], new RegExp(`${field} "ajv"`));
  }
  assert.match(violations({ pkg: { bundleDependencies: ['x'] } })[0], /bundleDependencies "x"/);
});

test('DOM libs or ambient types are rejected', () => {
  assert.match(violations({ tsconfig: { compilerOptions: { lib: ['es2023', 'DOM'], types: [] } } })[0], /lib must be set and exclude DOM/);
  assert.match(violations({ tsconfig: { compilerOptions: { types: [] } } })[0], /lib must be set/);
  assert.match(violations({ tsconfig: { compilerOptions: { lib: ['es2023'], types: ['node'] } } })[0], /types must be \[\]/);
  assert.match(violations({ tsconfig: { compilerOptions: { lib: ['es2023'] } } })[0], /types must be \[\]/);
  assert.match(violations({ tsconfig: null })[0], /tsconfig.json missing/);
});

test('imports outside the package are rejected', () => {
  for (const line of ["import x from 'ajv';", "import { readFileSync } from 'node:fs';", "export * from '@casl/ability';",
    "const m = await import('node:crypto');", "const r = require('fs');", "import 'https://example.test/x.js';", "import y from '../../other/src/y.js';"]) {
    const v = violations({ src: { 'index.ts': line } });
    assert.equal(v.length, 1, line); assert.match(v[0], /outside the package|leaves src/, line);
  }
});

test('ambient escapes, clock and randomness are rejected in a pure package', () => {
  for (const [code, what] of [
    ['/// <reference types="node" />', /triple-slash/], ['declare global { var x: 1 }', /declare global/],
    ["declare module 'x' {}", /declare module/], ['const t = Date.now();', /clock/], ['const d = new Date();', /clock/],
    ['const p = performance.now();', /performance/], ['const r = Math.random();', /randomness/], ['crypto.randomUUID();', /randomness/],
  ]) assert.match(violations({ src: { 'a.ts': code } }).join('\n'), what, code);
});

test('secureRandomIn: the named source may use crypto.getRandomValues only; other files and other randomness stay refused (I3-04a)', () => {
  const check = (src) => { const dir = fakePackage({ src }); try { return checkPackage(dir, { pure: true, allowedDependencies: [], secureRandomIn: ['a.ts'] }); } finally { rmSync(dir, { recursive: true }); } };
  assert.deepEqual(check({ 'a.ts': 'crypto.getRandomValues(new Uint8Array(32));' }), []);
  assert.match(check({ 'b.ts': 'crypto.getRandomValues(new Uint8Array(32));' }).join('\n'), /b\.ts: randomness is not allowed/);
  for (const code of ['Math.random();', 'crypto.randomUUID();']) assert.match(check({ 'a.ts': code }).join('\n'), /randomness other than crypto\.getRandomValues/, code);
  assert.match(check({ 'a.ts': 'Date.now();' }).join('\n'), /clock/);
});

test('timers are rejected in a pure package; deadlineIn allows AbortSignal.timeout only, in the named source only (I3-04c)', () => {
  for (const code of ['setTimeout(f, 1);', 'setInterval(f, 1);', 'setImmediate(f);', 'AbortSignal.timeout(1000);', 'globalThis.setTimeout (f, 1);']) {
    assert.match(violations({ src: { 'a.ts': code } }).join('\n'), /timer is not allowed/, code);
  }
  // A mention in a comment is not a call.
  assert.deepEqual(violations({ src: { 'a.ts': '// the host passes its deadline (AbortSignal.timeout), or both' } }), []);
  const check = (src) => { const dir = fakePackage({ src }); try { return checkPackage(dir, { pure: true, allowedDependencies: [], deadlineIn: ['a.ts'] }); } finally { rmSync(dir, { recursive: true }); } };
  assert.deepEqual(check({ 'a.ts': 'AbortSignal.any([s, AbortSignal.timeout(1000)]);' }), []);
  assert.match(check({ 'b.ts': 'AbortSignal.timeout(1000);' }).join('\n'), /b\.ts: timer is not allowed/);
  for (const code of ['setTimeout(f, 1);', 'setInterval(f, 1);']) assert.match(check({ 'a.ts': code }).join('\n'), /timer other than AbortSignal\.timeout/, code);
  assert.match(check({ 'a.ts': 'Date.now();' }).join('\n'), /clock/);
});

test('clearedTimerIn: the named source may use setTimeout only, and must also call clearTimeout (G1-02e)', () => {
  const check = (src) => { const dir = fakePackage({ src }); try { return checkPackage(dir, { pure: true, allowedDependencies: [], clearedTimerIn: ['a.ts'] }); } finally { rmSync(dir, { recursive: true }); } };
  assert.deepEqual(check({ 'a.ts': 'const t = setTimeout(f, 1); clearTimeout(t);' }), []);
  assert.match(check({ 'a.ts': 'setTimeout(f, 1);' }).join('\n'), /a\.ts: setTimeout without clearTimeout/);
  assert.match(check({ 'b.ts': 'const t = setTimeout(f, 1); clearTimeout(t);' }).join('\n'), /b\.ts: timer is not allowed/);
  for (const code of ['setInterval(f, 1); clearTimeout(t);', 'setImmediate(f);', 'AbortSignal.timeout(1000);']) {
    assert.match(check({ 'a.ts': code }).join('\n'), /timer other than a cleared setTimeout/, code);
  }
  assert.match(check({ 'a.ts': 'Date.now();' }).join('\n'), /clock/);
});

test('rootOnly: an allowed dependency may be imported by its root entry only, never a subpath (G1-02b)', () => {
  const check = (line) => { const dir = fakePackage({ src: { 'a.ts': line } }); try { return checkPackage(dir, { pure: true, allowedDependencies: ['hono'], rootOnly: ['hono'] }); } finally { rmSync(dir, { recursive: true }); } };
  assert.deepEqual(check("import { Hono } from 'hono';"), []);
  for (const line of ["import { cors } from 'hono/cors';", "export * from 'hono/body-limit';", "const m = await import('hono/jsx');"]) {
    assert.match(check(line).join('\n'), /is a subpath of hono \(only its root entry is allowed\)/, line);
  }
  // Without rootOnly a subpath of an allowed dependency stays allowed.
  const dir = fakePackage({ src: { 'a.ts': "import { cors } from 'hono/cors';" } });
  try { assert.deepEqual(checkPackage(dir, { pure: true, allowedDependencies: ['hono'] }), []); } finally { rmSync(dir, { recursive: true }); }
});

test('emitted declarations must not reference external types', () => {
  assert.match(violations({ dist: { 'index.d.ts': '/// <reference types="node" />\nexport {};' } })[0], /emitted declaration/);
});
