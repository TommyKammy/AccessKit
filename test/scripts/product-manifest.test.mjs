import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PACKAGES } from '../../scripts/product-packages.mjs';
import { checkProductManifest, productExports } from '../../scripts/product-manifest.mjs';

const read = dir => JSON.parse(readFileSync(new URL('../../packages/' + dir + '/package.json', import.meta.url)));

test('REL-01: private preview archives have one version, exact product pins and 20 intended entries', () => {
  const entries = [], pending = [];
  assert.equal(Object.keys(PACKAGES).length, 13);
  for (const [dir, spec] of Object.entries(PACKAGES)) {
    const pkg = read(dir);
    assert.equal(pkg.version, '0.1.0');
    assert.equal(pkg.engines.node, '>=26.13.0 <27');
    assert.equal(pkg.private, true);
    assert.deepEqual(checkProductManifest(pkg, spec), []);
    for (const [name, version] of Object.entries({ ...spec.dependencies, ...spec.peerDependencies })) {
      if (name.startsWith('@accesskit/')) assert.equal(version, read(name.split('/')[1]).version);
      if (name === 'kysely') assert.equal(version, '0.29.9');
    }
    for (const key of Object.keys(productExports(spec))) {
      if (key === './package.json') continue;
      const name = dir + key.slice(1);
      (spec.pendingEntries?.includes(key.slice(2)) ? pending : entries).push(name);
    }
  }
  assert.deepEqual(pending.sort(), ['audit/retraced', 'dlp-detectors/offsets']);
  assert.deepEqual(entries.sort(), [
    'audit', 'audit-kysely', 'contract', 'core', 'dlp', 'dlp-detectors/email', 'dlp-detectors/phone',
    'dlp-secretlint', 'enforcement', 'gateway', 'gateway/facade', 'gateway/json', 'gateway/upstream',
    'identity-jose', 'identity-jose/jwks', 'plan-kysely', 'plan-kysely/cursor', 'plan-kysely/list',
    'protector-json', 'provider-casl',
  ]);
});

test('REL-01: reject version drift, publication, optional peer changes and unexpected type or runtime targets', () => {
  for (const change of [
    m => { m.version = '0.0.0'; },
    m => { m.private = false; },
    m => { m.engines.node = '>=26'; },
    m => { delete m.peerDependenciesMeta['@accesskit/core']; },
    m => { m.peerDependenciesMeta['@accesskit/identity-jose'] = { optional: true }; },
    m => { m.exports['./route'] = m.exports['.']; },
    m => { m.exports['./facade'].default = './dist/mark.js'; },
    m => { m.exports['./facade'].types = './dist/index.d.ts'; },
    m => { m.exports['.'] = { default: m.exports['.'].default, types: m.exports['.'].types }; },
    m => { delete m.exports['./json']; },
  ]) {
    const pkg = read('gateway');
    change(pkg);
    assert.ok(checkProductManifest(pkg, PACKAGES.gateway).length, String(change));
  }
  const pkg = read('dlp-detectors');
  pkg.exports['.'] = pkg.exports['./email'];
  assert.ok(checkProductManifest(pkg, PACKAGES['dlp-detectors']).length);
});
