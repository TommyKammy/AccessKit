// ADR-071. Compare both private checks against boundaries found by iterating code points.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fc from 'fast-check';
import { isRangeOf as phone } from '../../packages/dlp-detectors/dist/fold.js';
import { isRangeOf as secretlint } from '../../packages/dlp-secretlint/dist/range.js';
import { params } from '../support/runs.mjs';

function compare(text, start, end) {
  const boundaries = new Set([0]);
  let offset = 0;
  for (const char of text) boundaries.add(offset += char.length);
  const expected = boundaries.has(start) && boundaries.has(end) && start < end;
  assert.equal(phone(text, start, end), expected);
  assert.equal(secretlint(text, start, end), expected);
}

test('ADR-071: both detectors reject empty, malformed, out-of-range and split UTF-16 ranges', () => {
  const text = 'あ😀b𠮷';
  const ends = [-1, 0, 1, 2, 3, 4, 5, 6, 7, 0.5, NaN, Infinity, 2 ** 53, '1', null, undefined, {}, 1n];
  for (const start of ends) for (const end of ends) compare(text, start, end);
  compare('', 0, 1);
});

test('ADR-071: both detectors agree with code point boundaries including unpaired surrogates', () => {
  const part = fc.constantFrom('a', 'ア', '😀', '𠮷', '\ud800', '\udfff', '\u0301');
  fc.assert(fc.property(fc.array(part, { maxLength: 16 }), parts => {
    const text = parts.join('');
    for (let i = 0; i < text.length; i++) {
      compare(text, i, i + 1);
      compare(text, i, text.length);
      compare(text, 0, i + 1);
    }
  }), params(2000));
});
