// Tests for scripts/check-boundaries.mjs: the real workspace passes, and each kind of
// violation is reported on a synthetic package.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOUNDARIES, MARK_IMPORTERS, checkMarkImports, checkPackage } from '../../scripts/check-boundaries.mjs';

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

test('V2-14 only the definition package may depend on TypeBox and no runtime uses the generator', () => {
  for (const [name, rule] of Object.entries(BOUNDARIES)) {
    assert.equal(rule.allowedDependencies.includes('@sinclair/typebox'), name === 'contract', name);
    assert.equal(rule.allowedDependencies.includes('@accesskit-js/contract'), false, name);
  }
  assert.deepEqual(BOUNDARIES.contract.allowedDependencies, ['@sinclair/typebox']);
  assert.deepEqual(BOUNDARIES.contract.rootOnly, ['@sinclair/typebox']);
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

test('ADR-070: only selected Gateway sources and tests may import the route mark', () => {
  assert.deepEqual([...MARK_IMPORTERS], [
    'packages/gateway/src/index.ts', 'packages/gateway/src/facade/fixed.ts', 'packages/gateway/src/facade/response.ts',
    'packages/gateway/test/mark.test.mjs', 'packages/gateway/test/http.mjs',
  ]);
  assert.deepEqual(checkMarkImports(), [], 'the repository');
  // The fixtures' import lines are built here, so this file itself holds no such import.
  const from = (names, spec) => `import { ${names} } from '${spec}';\n`;
  const dyn = (spec) => `const m = await import('${spec}');\n`;
  const again = (spec) => `export * from '${spec}';\n`;
  const MARK = ['@accesskit-js', 'gateway', 'route'].join('/');
  const base = mkdtempSync(join(tmpdir(), 'ak-mark-'));
  try {
    const put = (rel, text) => { mkdirSync(dirname(join(base, rel)), { recursive: true }); writeFileSync(join(base, rel), text); };
    put('packages/gateway/src/facade/fixed.ts', from('markRoute', '../mark.js'));
    put('packages/gateway/test/mark.test.mjs', from('markRoute', '../dist/mark.js'));
    put('packages/gateway/src/index.ts', from('isMarked', './mark.js'));
    put('packages/other/src/a.ts', `${from('createGateway', '@accesskit-js/gateway')}${from('createUpstream', '@accesskit-js/gateway/upstream')}// ${MARK} in a comment\n`);
    put('examples/host/src/mark.mjs', 'export const local = 1;\n');
    put('examples/host/src/b.mjs', from('local', './mark.mjs'));
    assert.deepEqual(checkMarkImports(base, ['packages', 'examples']), []);
    put('examples/host/src/c.mjs', from('markRoute', MARK));
    put('examples/host/test/d.mjs', dyn('../../../packages/gateway/dist/mark.js'));
    put('packages/enforcement/src/e.ts', again('@accesskit-js/gateway/dist/mark.js'));
    put('test/f.mjs', from('markRoute', '../packages/gateway/src/mark.ts'));
    put('packages/gateway/src/facade/read.ts', from('markRoute', '../mark.js'));
    const v = checkMarkImports(base, ['packages', 'examples', 'test']);
    assert.deepEqual(v.map((l) => l.split(':')[0]).sort(), ['examples/host/src/c.mjs', 'examples/host/test/d.mjs', 'packages/enforcement/src/e.ts', 'packages/gateway/src/facade/read.ts', 'test/f.mjs']);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('ADR-070: keep authorization out of the router and Hono out of composition', () => {
  const dir = fakePackage({ src: {
    'index.ts': "import { authorize } from '@accesskit-js/core';",
    'json.ts': "export * from './facade/index.js';",
    'facade/read.ts': "import { Hono } from 'hono';",
  } });
  try {
    const errors = checkPackage(dir, BOUNDARIES.gateway);
    assert.equal(errors.length, 3);
    for (const error of errors) assert.match(error, /Gateway\/Facade boundary/);
  } finally { rmSync(dir, { recursive: true }); }
});

test('V2-24 includes type cycles, multiline imports and computed module loads', () => {
  const cycle = { 'a.ts': "export type { T } from './b.js';", 'b.ts': "import type { T } from './a.js';" };
  assert.match(violations({ src: cycle })[0], /circular/);
  for (const line of ["import /* type */ 'node:fs';", "type T = import(/* type */ 'foreign').T;", "import(name);"]) {
    assert.equal(violations({ src: { 'index.ts': line } }).length, 1, line);
  }
});

test('REL-14 R-25: Facade runtime shares only the mark, type links stay erased', () => {
  const dir = fakePackage({ src: {
    'facade/read.ts': "import type { A } from '../index.js'; import type { B } from '../upstream.js'; import { markRoute } from '../mark.js';",
    'facade/write.ts': "import { createGateway } from '../index.js'; export * from '@accesskit-js/identity-jose/jwks'; import('../upstream.js');",
  } });
  try {
    const errors = checkPackage(dir, BOUNDARIES.gateway);
    assert.equal(errors.length, 3, errors.join('\n'));
    for (const error of errors) assert.match(error, /write.ts: .*Gateway\/Facade boundary/);
  } finally { rmSync(dir, { recursive: true }); }
});

test('DEL R-03: core/internal is pure and may reach core only through the public root', () => {
  const dir = fakePackage({ src: { 'index.ts': 'export const value = 1;' } });
  try {
    const internal = join(dir, 'internal');
    mkdirSync(internal);
    const check = code => {
      writeFileSync(join(internal, 'decision.ts'), code);
      return checkPackage(dir, BOUNDARIES.core);
    };
    assert.deepEqual(check("import { authorize } from '@accesskit-js/core';"), []);
    for (const [code, expected] of [
      ['Date.now()', /clock/], ['Math.random()', /randomness/], ['crypto.randomUUID()', /randomness/],
      ["import 'node:fs'", /outside/], ["import '@accesskit-js/core/private'", /outside/],
      ["import type { X } from '@accesskit-js/core/dist/index.js'", /outside/],
      ["import '../src/index.js'", /leaves internal/], ["import '../test/fixture.js'", /leaves internal/],
    ]) assert.match(check(code).join('\n'), expected, code);
    writeFileSync(join(dir, 'src/index.ts'), "import '@accesskit-js/core'; import '../internal/decision.js';");
    assert.equal(check("import '@accesskit-js/core'").length, 2);
  } finally { rmSync(dir, { recursive: true }); }
});
