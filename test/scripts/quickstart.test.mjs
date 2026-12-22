import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { createReader } from '../../examples/quickstart/contact.ts';

const launch = (...args) => spawnSync(process.execPath, ['run.mjs', ...args], {
  cwd: new URL('../../examples/quickstart/', import.meta.url), encoding: 'utf8',
});

test('REL-03: the sample returns only protected bytes and no data across tenants', () => {
  const read = createReader(['email']);
  assert.deepEqual(read('org-a'), new TextEncoder().encode('{"email":"a***@example.test"}'));
  assert.equal(read('org-b'), undefined);
  assert.throws(() => createReader(['unknownField']), /POLICY_SETUP_FAILED/);
});

test('REL-03: invalid configuration and unsupported options stop without a response', () => {
  const invalid = launch('--invalid-policy');
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
  assert.equal(invalid.stderr, 'POLICY_SETUP_FAILED\n');
  const unknown = launch('--unrecognized');
  assert.equal(unknown.status, 2);
  assert.equal(unknown.stdout, '');
  assert.match(unknown.stderr, /^Usage:/);
});
