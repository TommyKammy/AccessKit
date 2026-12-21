import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localPresidio, loopback } from '../../scripts/fixture-services.js';
import { openDisposablePool } from '../../scripts/disposable-db.js';

test('reject missing or ambiguous DB targets before connecting and without echoing the URL', async (t) => {
  const password = crypto.randomUUID();
  const previous = process.env.POSTGRES_PASSWORD;
  t.after(() => {
    if (previous === undefined) delete process.env.POSTGRES_PASSWORD;
    else process.env.POSTGRES_PASSWORD = previous;
  });
  process.env.POSTGRES_PASSWORD = password;
  const local = 'postgresql://accesskit:' + password + '@127.0.0.1:49152/accesskit_mvp';
  for (const url of [
    undefined, '', local.replace('127.0.0.1', 'example.org'), local.replace(':49152', ''),
    local.replace('49152', '65536'), local.replace('accesskit_mvp', 'shared'),
    local.replace(password, crypto.randomUUID()), local.replace('accesskit:', 'other:'),
    local + '?host=example.org', local + '#extra',
  ]) {
    await assert.rejects(openDisposablePool(url, 1), {
      message: 'Set DATABASE_URL explicitly to the local disposable AccessKit Compose database',
    });
  }
});

test('only local Compose Presidio endpoints are eligible for measurements', () => {
  assert.throws(() => localPresidio({}), /local AccessKit Compose/);
  assert.equal(loopback('127.0.0.1:49152'), '127.0.0.1:49152');
  for (const value of ['0.0.0.0:1', 'localhost:1', '127.0.0.1:0', '127.0.0.1:65536', '127.0.0.1:1/extra']) {
    assert.throws(() => loopback(value), /local AccessKit Compose/);
  }
  for (const key of ['PRESIDIO_ANALYZER_URL', 'PRESIDIO_ANONYMIZER_URL']) {
    assert.throws(() => localPresidio({ [key]: 'https://example.org' }), /local AccessKit Compose/);
  }
});
