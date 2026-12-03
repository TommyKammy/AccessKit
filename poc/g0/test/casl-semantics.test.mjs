// G0-03: document CASL 7 behaviours that AccessKit must NOT rely on (03 §3, ADR-003, S02/S03).
// Each test asserts the observed upstream behaviour; a change here means re-review of the provider.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createMongoAbility, subject } from '@casl/ability';
import { CASL_VERSION } from '../src/provider-casl.mjs';

test('pinned CASL version matches installed package', () => {
  const entry = createRequire(import.meta.url).resolve('@casl/ability');
  const pkg = JSON.parse(readFileSync(join(dirname(entry), '../../package.json'), 'utf8'));
  assert.equal(pkg.version, CASL_VERSION);
});

test('S02: inverted rule order matters — a later allow overrides an earlier forbid', () => {
  const ab = createMongoAbility([
    { action: 'read', subject: 'Ticket', inverted: true, conditions: { restricted: true } },
    { action: 'read', subject: 'Ticket' },
  ]);
  assert.equal(ab.can('read', subject('Ticket', { restricted: true })), true,
    'CASL is order-dependent: mandatory deny must not be delegated to one ordered ability');
});

test('S03: type-only check is true when any conditional rule exists', () => {
  const ab = createMongoAbility([{ action: 'read', subject: 'Ticket', conditions: { ownerId: 'user-a' } }]);
  assert.equal(ab.can('read', 'Ticket'), true, 'type-level can() means "some instance", not this instance');
  assert.equal(ab.can('read', subject('Ticket', { ownerId: 'other' })), false);
});

test('A07: missing attribute silently evaluates to false (AccessKit must pre-validate and return error)', () => {
  const ab = createMongoAbility([{ action: 'read', subject: 'Ticket', conditions: { ownerId: { $eq: 'user-a' } } }]);
  assert.equal(ab.can('read', subject('Ticket', {})), false);
  const deny = createMongoAbility([{ action: 'read', subject: 'Ticket', conditions: { restricted: { $eq: true } } }]);
  assert.equal(deny.can('read', subject('Ticket', {})), false, 'a deny condition on a missing attribute would silently not match');
});

test('$eq/$in are strict on type (no "1" == 1 coercion)', () => {
  const ab = createMongoAbility([{ action: 'r', subject: 'T', conditions: { priority: { $eq: 1 }, status: { $in: ['open'] } } }]);
  assert.equal(ab.can('r', subject('T', { priority: 1, status: 'open' })), true);
  assert.equal(ab.can('r', subject('T', { priority: '1', status: 'open' })), false);
  assert.equal(ab.can('r', subject('T', { priority: 1, status: ['open'] })), true,
    'array attribute matches by element: AccessKit restricts attributes to scalars');
});

test('dotted condition keys are nested paths (AccessKit identifiers forbid ".")', () => {
  const ab = createMongoAbility([{ action: 'r', subject: 'T', conditions: { 'a.b': { $eq: 1 } } }]);
  assert.equal(ab.can('r', subject('T', { a: { b: 1 } })), true);
});

test('unrestricted operators exist in CASL ($regex, $ne...) — AccessKit never emits them', () => {
  const ab = createMongoAbility([{ action: 'r', subject: 'T', conditions: { title: { $regex: '^a' } } }]);
  assert.equal(ab.can('r', subject('T', { title: 'abc' })), true);
});

test('subject() tags the given object; provider must pass a copy', () => {
  const attrs = { ownerId: 'x' };
  subject('T', attrs);
  assert.ok(Object.keys(attrs).length >= 1);
  assert.equal(Object.getOwnPropertyDescriptor(attrs, '__caslSubjectType__')?.value, 'T', 'caller object was mutated');
});
