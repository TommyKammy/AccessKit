// Internal building blocks of the sealed response (D1-02), tested directly from the build output:
// the final schema check (defence in depth: protectRead never builds a non-conforming object) and
// the UTF-8 encoder and the size count that runs before serializing. Not part of the public API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { params } from '../../../test/support/runs.mjs';
import { conforms } from '../dist/schema.js';
import { encodeUtf8, jsonUtf8Length } from '../dist/utf8.js';

const SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', additionalProperties: false, required: ['id'],
  properties: {
    id: { type: 'string' }, note: { type: 'string', const: '***' }, done: { type: 'boolean' }, n: { type: 'integer', minimum: -5, maximum: 5 },
  },
});

test('conforms: listed properties only, each of its type, constant and range; required present', () => {
  assert.equal(conforms(SCHEMA, { id: 'a', note: '***', done: true, n: -5 }), true);
  assert.equal(conforms(SCHEMA, { id: 'a', n: 5 }), true);
  for (const bad of [
    {}, { note: '***' }, { id: 1 }, { id: 'a', note: 'x' }, { id: 'a', done: 'true' }, { id: 'a', n: 6 }, { id: 'a', n: -6 }, { id: 'a', n: 1.5 },
    { id: 'a', extra: 'x' }, { id: 'a', toString: 'x' }, { id: 'a', constructor: 'x' }, JSON.parse('{"id":"a","__proto__":"x"}'),
  ]) {
    assert.equal(conforms(SCHEMA, bad), false, JSON.stringify(bad));
  }
});

test('encodeUtf8 equals the platform encoder for any well-formed string; lone surrogates and the limit refuse', () => {
  const str = fc.string({ unit: 'binary', maxLength: 32 }).filter((s) => !/[\uD800-\uDFFF]/u.test(s));
  fc.assert(fc.property(str, (s) => assert.deepEqual(Buffer.from(encodeUtf8(s, 1 << 20)), Buffer.from(s, 'utf8'))), params(5000));
  for (const s of ['\u007f', '\u0080', '߿', 'ࠀ', '￿', '\u{10000}', '\u{10FFFF}']) {
    assert.deepEqual(Buffer.from(encodeUtf8(s, 8)), Buffer.from(s, 'utf8'), s.codePointAt(0).toString(16));
  }
  for (const s of ['\uD800', '\uDC00', 'a\uD800b', '\uDBFF\uDBFF', 'x\uDFFF']) assert.equal(encodeUtf8(s, 100), undefined);
  assert.equal(encodeUtf8('é\u{1F600}', 6).length, 6);
  assert.equal(encodeUtf8('é\u{1F600}', 5), undefined);
  assert.equal(encodeUtf8('abc', 2), undefined);
  assert.equal(encodeUtf8('', 1).length, 0);
});

test('jsonUtf8Length equals the UTF-8 length of JSON.stringify for any flat record; undefined exactly above it', () => {
  const anyString = fc.oneof(
    fc.string({ unit: 'binary', maxLength: 24 }), // lone surrogates included: JSON.stringify escapes them
    fc.string({ unit: fc.constantFrom('"', '\\', '\uD800', '\uDFFF', '\b', '\t', '\n', '\f', '\r', '\u0000', '\u001f', '\u007f', 'é', '\u{1F600}'), maxLength: 12 }),
  );
  const value = fc.oneof(anyString, fc.maxSafeInteger(), fc.integer(), fc.constant(-0), fc.boolean());
  const record = fc.dictionary(anyString, value, { maxKeys: 6 }).map((r) => Object.assign(Object.create(null), r));
  fc.assert(
    fc.property(record, fc.integer({ min: -3, max: 3 }), (r, delta) => {
      const n = Buffer.byteLength(JSON.stringify(r), 'utf8');
      assert.equal(jsonUtf8Length(r, 1 << 20), n);
      const max = n + delta;
      assert.equal(jsonUtf8Length(r, max), delta >= 0 ? n : undefined);
    }),
    params(5000),
  );
  assert.equal(jsonUtf8Length(Object.create(null), 2), 2);
  assert.equal(jsonUtf8Length(Object.create(null), 1), undefined);
  assert.equal(jsonUtf8Length({ a: 'x'.repeat(1 << 24) }, 1 << 20), undefined); // rejected without walking the string
});
