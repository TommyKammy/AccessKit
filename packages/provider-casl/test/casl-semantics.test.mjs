// CASL 7.1.3 behaviours that the provider guards against or relies on (03 §3, ADR-001, ADR-017).
// Each test pins the observed upstream behaviour. A failure here means CASL changed: re-review
// src/provider.ts before updating the pin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMongoAbility, subject } from '@casl/ability';
import { CASL_VERSION, PACKAGE_VERSION, PROVIDER_VERSION } from '@accesskit-js/provider-casl';

const here = dirname(fileURLToPath(import.meta.url));
const can = (conditions, attrs) => createMongoAbility([{ action: 'm', subject: 'S', ...(conditions ? { conditions } : {}) }]).can('m', subject('S', { ...attrs }));

test('the pinned versions match the installed CASL and this package', () => {
  // @casl/ability does not export its package.json; resolve the entry and walk up to it.
  const entry = createRequire(import.meta.url).resolve('@casl/ability');
  const casl = JSON.parse(readFileSync(join(dirname(entry), '../../package.json'), 'utf8'));
  assert.equal(casl.name, '@casl/ability');
  assert.equal(casl.version, CASL_VERSION);
  const own = JSON.parse(readFileSync(join(here, '../package.json'), 'utf8'));
  assert.equal(own.version, PACKAGE_VERSION);
  assert.equal(own.dependencies['@casl/ability'], CASL_VERSION, 'exact pin (ADR-019)');
  assert.equal(PROVIDER_VERSION, `@accesskit-js/provider-casl@${PACKAGE_VERSION}+@casl/ability@${CASL_VERSION}`);
});

test('S02: abilities are ordered - a later allow overrides an earlier inverted rule (so: one ability per rule)', () => {
  const ab = createMongoAbility([
    { action: 'read', subject: 'Ticket', inverted: true, conditions: { restricted: true } },
    { action: 'read', subject: 'Ticket' },
  ]);
  assert.equal(ab.can('read', subject('Ticket', { restricted: true })), true);
});

test('S03/A06: a type-only check is true when any conditional rule exists (so: always an instance)', () => {
  const ab = createMongoAbility([{ action: 'read', subject: 'Ticket', conditions: { ownerId: 'user-a' } }]);
  assert.equal(ab.can('read', 'Ticket'), true);
  assert.equal(ab.can('read', subject('Ticket', { ownerId: 'other' })), false);
});

test('A07: a missing attribute silently does not match, even for a deny (so: presence is checked first)', () => {
  assert.equal(can({ ownerId: { $eq: 'user-a' } }, {}), false);
  assert.equal(can({ restricted: { $eq: true } }, {}), false);
});

test('$eq and $in are strict on type; an array attribute matches by element (so: scalars only)', () => {
  assert.equal(can({ priority: { $eq: 1 }, status: { $in: ['open'] } }, { priority: 1, status: 'open' }), true);
  assert.equal(can({ priority: { $eq: 1 } }, { priority: '1' }), false);
  assert.equal(can({ restricted: { $eq: false } }, { restricted: 0 }), false);
  assert.equal(can({ priority: { $in: [1] } }, { priority: true }), false);
  assert.equal(can({ status: { $in: ['open'] } }, { status: ['open'] }), true);
});

test('two operators in one field object are ANDed (used for two conditions on one field)', () => {
  assert.equal(can({ a: { $eq: 1, $in: [1, 2] } }, { a: 1 }), true);
  assert.equal(can({ a: { $eq: 1, $in: [2] } }, { a: 1 }), false);
  assert.equal(can({ a: { $eq: 2, $in: [1, 2] } }, { a: 1 }), false);
});

test('$and evaluates to false even when every part matches (so: never generated)', () => {
  assert.equal(can({ $and: [{ a: { $eq: 1 } }, { a: { $in: [1, 2] } }] }, { a: 1 }), false);
});

test('no conditions matches every instance; an empty object of conditions too', () => {
  assert.equal(can(undefined, {}), true);
  assert.equal(can({}, { a: 1 }), true);
});

test('dotted keys are nested paths, and operators beyond $eq/$in exist (so: identifiers only, $eq/$in only)', () => {
  assert.equal(can({ 'a.b': { $eq: 1 } }, { a: { b: 1 } }), true);
  assert.equal(can({ title: { $regex: '^a' } }, { title: 'abc' }), true);
  assert.throws(() => can({ ['__proto__']: { $eq: 1 } }, {}));
});

test('subject() writes a type tag into the object, and throws on a frozen one (so: a fresh copy)', () => {
  const attrs = { ownerId: 'x' };
  subject('T', attrs);
  assert.equal(Object.getOwnPropertyDescriptor(attrs, '__caslSubjectType__')?.value, 'T');
  assert.throws(() => subject('T', Object.freeze({ ownerId: 'x' })), TypeError);
});
