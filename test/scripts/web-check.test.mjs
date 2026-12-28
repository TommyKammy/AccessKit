import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkWebInputs } from '../../scripts/web-check.mjs';

const packages = ['audit', 'core', 'dlp', 'dlp-detectors', 'enforcement', 'gateway', 'identity-jose', 'protector-json', 'provider-casl'];
const inputs = Object.fromEntries(packages.map(name => ['node_modules/.pnpm/example/node_modules/@accesskit-js/' + name + '/dist/index.js', {}]));

test('ADR-067 requires all nine Web packages in the real consumer', () => {
  assert.deepEqual(checkWebInputs(inputs), packages);
  for (const name of Object.keys(inputs)) {
    const partial = { ...inputs };
    delete partial[name];
    assert.throws(() => checkWebInputs(partial), /package set/);
  }
});

test('Web bundle excludes source links, generator, Node adapters and compatibility shims', () => {
  for (const file of ['../packages/core/dist/index.js', 'node_modules/../core.js', 'node:fs',
    'node_modules/@accesskit-js/contract/dist/index.js', 'node_modules/@accesskit-js/dlp-secretlint/dist/index.js',
    'node_modules/@accesskit-js/plan-kysely/dist/index.js', 'node_modules/@hono/node-server/index.js',
    'node_modules/buffer/index.js']) {
    assert.throws(() => checkWebInputs({ ...inputs, [file]: {} }), /Web/, file);
  }
});
