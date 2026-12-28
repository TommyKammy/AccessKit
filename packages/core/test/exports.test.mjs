// Runtime surface of @accesskit-js/core (A1-01): resolved through the package's own `exports`
// (self-reference to the built dist), so this is what a consumer imports.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as core from '@accesskit-js/core';
import { CONTRACT_PATH, extractSection1 } from '../../../scripts/extract-contract-types.mjs';

const contract = extractSection1(readFileSync(CONTRACT_PATH, 'utf8'));
// String literals of a union type alias in contracts/11 §1, in source order.
const unionOf = (name) => {
  const m = new RegExp(`export type ${name} =([^;]+);`).exec(contract);
  assert.ok(m, `${name} not found in contracts/11 §1`);
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
};

test('runtime exports are exactly the constants, compilePolicy, authorize, describeAction and planAccess (A1-03, D1-01, I1-02)', () => {
  assert.deepEqual(Object.keys(core).sort(), [
    'ATTRIBUTE_TYPES', 'CATALOG_VERSION', 'CONDITION_OPS', 'PRINCIPAL_KINDS', 'REASON_CODES', 'SCHEMA_VERSION', 'SEMANTICS_VERSION',
    'authorize', 'compilePolicy', 'describeAction', 'planAccess',
  ]);
  assert.equal(typeof core.planAccess, 'function');
  assert.equal(core.planAccess.length, 5);
  assert.equal(typeof core.describeAction, 'function');
  assert.equal(core.describeAction.length, 3);
  assert.equal(typeof core.compilePolicy, 'function');
  assert.equal(core.compilePolicy.length, 5);
  assert.equal(typeof core.authorize, 'function');
  assert.equal(core.authorize.length, 2);
});

test('closed value sets match contracts/11 §1 exactly', () => {
  assert.deepEqual(core.REASON_CODES, unionOf('ReasonCode'));
  assert.deepEqual(core.PRINCIPAL_KINDS, unionOf('PrincipalKind'));
  assert.deepEqual(core.ATTRIBUTE_TYPES, unionOf('AttributeType'));
  const ops = [...contract.matchAll(/op: '([^']+)'/g)].map((x) => x[1]);
  assert.deepEqual(core.CONDITION_OPS, ops);
});

test('versions match the contract literals', () => {
  assert.equal(core.SCHEMA_VERSION, 1);
  assert.equal(core.CATALOG_VERSION, 1);
  assert.equal(core.SEMANTICS_VERSION, 'strict/1');
  assert.match(contract, /schemaVersion: 1;/);
  assert.match(contract, /catalogVersion: 1;/);
  assert.match(contract, /semanticsVersion: 'strict\/1';/);
});

test('exported lists are frozen', () => {
  for (const k of ['REASON_CODES', 'PRINCIPAL_KINDS', 'CONDITION_OPS', 'ATTRIBUTE_TYPES']) {
    assert.ok(Object.isFrozen(core[k]), k);
    assert.throws(() => core[k].push('x'), TypeError, k);
  }
});

test('only the declared entry points are exported', async () => {
  for (const internal of ['dist/constants.js', 'dist/compiled-registry.js', 'dist/authorize.js', 'dist/describe.js', 'dist/generated/schema-validators.js']) {
    await assert.rejects(import(`@accesskit-js/core/${internal}`), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }, internal);
  }
  const pkg = (await import('@accesskit-js/core/package.json', { with: { type: 'json' } })).default;
  assert.deepEqual(Object.keys(pkg.exports), ['.', './package.json']);
  assert.deepEqual(pkg.files, ['dist']);
});
