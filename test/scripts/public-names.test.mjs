import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lookup, publicNames } from '../../scripts/check-public-names.mjs';
import { PRODUCT_VERSION } from '../../scripts/product-packages.mjs';

test('REL-06: public registry results distinguish existing names, versions and unknowns offline', async () => {
  assert.equal(publicNames().length, 13);
  const name = '@accesskit-js/core';
  const run = (status, body) => lookup(name, async (url, options) => {
    assert.equal(url, 'https://registry.npmjs.org/@accesskit-js%2fcore');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    return Response.json(body, { status });
  });
  assert.equal(await run(200, { name, versions: { [PRODUCT_VERSION]: {} } }), 'version-exists');
  assert.equal(await run(200, { name, versions: { '0.0.1': {} } }), 'name-exists');
  assert.equal(await run(404, { error: 'Not found' }), 'no-public-record');
  for (const status of [200, 403, 404, 429, 503]) assert.equal(await run(status, {}), 'unknown');
  assert.equal(await lookup(name, async () => { throw new Error(); }), 'unknown');
  assert.equal(await lookup(name, async () => new Response('invalid', { status: 404 })), 'unknown');
});
