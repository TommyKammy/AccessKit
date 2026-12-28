import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkPreview, previewManifest, archiveName } from '../../scripts/preview.mjs';
import { PACKAGES } from '../../scripts/product-packages.mjs';
import { checkProductManifest } from '../../scripts/product-manifest.mjs';

const read = path => JSON.parse(readFileSync(new URL('../../' + path + '/package.json', import.meta.url)));

test('REL-07: the preview is an explicit dependency-first set with no development packages', () => {
  const plan = checkPreview();
  for (const dir of ['.', 'examples/reference-host', 'poc/g0']) {
    const pkg = read(dir);
    assert.equal(pkg.private, true);
    assert.throws(() => previewManifest(pkg), /outside preview/);
  }
  for (const change of [
    p => p.packages.pop(),
    p => p.packages.push('@accesskit-js/adapter-mcp'),
    p => { p.packages[2] = p.packages[0]; },
    p => { p.packages[1] = '@accesskit-js/reference-host'; },
    p => p.packages.reverse(),
    p => { p.version = '1.0.0'; },
    p => { p.registry = 'https://invalid.test/'; },
    p => { p.tag = 'latest'; },
    p => { p.access = 'restricted'; },
    p => { p.extra = true; },
  ]) {
    const candidate = structuredClone(plan);
    change(candidate);
    assert.throws(() => checkPreview(candidate));
  }
});

test('REL-07: only visibility and the fixed destination change on packed products', () => {
  for (const [dir, spec] of Object.entries(PACKAGES)) {
    const packed = JSON.parse(JSON.stringify(read('packages/' + dir)).replaceAll('workspace:*', '0.1.0'));
    const candidate = previewManifest(packed);
    assert.equal(packed.private, true);
    assert.deepEqual(candidate, { ...packed, private: false, publishConfig: {
      registry: 'https://registry.npmjs.org/', access: 'public', tag: 'preview',
    } });
    assert.equal(archiveName(spec.name), 'accesskit-js-' + dir + '-0.1.0.tgz');
    assert.ok(checkProductManifest(candidate, spec).length);
    for (const change of [
      { private: false }, { publishConfig: { directory: 'test' } }, { scripts: { prepack: 'exit 1' } },
      { name: '@accesskit-js/other' }, { dependencies: { extra: '1.0.0' } }, { files: ['src'] },
    ]) assert.throws(() => previewManifest({ ...packed, ...change }));
  }
});
