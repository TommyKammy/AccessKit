// The fixed detectors (D2-02; 04 §3, §5; ADR-008, ADR-049, ADR-051; acceptance L03: offsets,
// overlaps and Unicode: a wrong range blocks, only right ranges are replaced). Exact ranges of the
// email and phone detectors on ASCII, full-width, Japanese and emoji text; the 1:1 folds; the offset
// helpers for adapters; bounded work on hostile text; and, through the scanner, that nothing of an
// inserted address or number survives a redact. Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fc from 'fast-check';
import { params } from '../../../test/support/runs.mjs';
import { compileDlpProfile, createScanner } from '@accesskit/dlp';
import * as emailEntry from '@accesskit/dlp-detectors/email';
import * as phoneEntry from '@accesskit/dlp-detectors/phone';
import * as offsets from '@accesskit/dlp-detectors/offsets';

const { emailDetector, findEmails } = emailEntry;
const { phoneDetector, findPhones, phoneFold } = phoneEntry;
const { codePointRangeToUtf16, isRangeOf, widthFold } = offsets;
const slices = (text, ranges) => ranges.map(([s, e]) => text.slice(s, e));
const K64 = 64 * 1024;

test('entries: each detector on its own entry, with its fixed ID, version and classification; nothing else is exported', () => {
  assert.deepEqual(Object.keys(emailEntry).sort(), ['EMAIL_CLASSIFICATION', 'EMAIL_DETECTOR_ID', 'EMAIL_DETECTOR_VERSION', 'emailDetector', 'findEmails']);
  assert.deepEqual(Object.keys(phoneEntry).sort(), ['PHONE_CLASSIFICATION', 'PHONE_DETECTOR_ID', 'PHONE_DETECTOR_VERSION', 'findPhones', 'phoneDetector', 'phoneFold']);
  assert.deepEqual(Object.keys(offsets).sort(), ['codePointRangeToUtf16', 'isRangeOf', 'widthFold']);
  const e = emailDetector();
  const p = phoneDetector();
  assert.ok(Object.isFrozen(e) && Object.isFrozen(p));
  assert.deepEqual([e.id, e.version, p.id, p.version], ['email', '1', 'phone', '2+libphonenumber-js.1.13.17']);
  // The phone detector's version names the library version that is installed.
  const lib = createRequire(import.meta.url)('libphonenumber-js/package.json');
  assert.ok(p.version.endsWith(`.${lib.version}`), lib.version);
});

test('email: exact ranges of addresses in ASCII, full-width and Japanese text, after an emoji; non-addresses are not found', () => {
  const cases = [
    ['mail taro.yamada+dlp@example.co.jp now', ['taro.yamada+dlp@example.co.jp']],
    ['連絡先：ｔａｒｏ＠ｅｘａｍｐｌｅ．ｃｏｍまで', ['ｔａｒｏ＠ｅｘａｍｐｌｅ．ｃｏｍ']],
    ['😀a@b.jp😀', ['a@b.jp']],
    ['<A.B@Example.COM>, c_d@sub-1.example.org.', ['A.B@Example.COM', 'c_d@sub-1.example.org']],
    ['x@y.zz@w.example', ['x@y.zz']],
    ['.lead@example.com', ['lead@example.com']],
    ['a@b.c', []], // a one-letter top label
    ['a@b', []], ['a@-b.com', []], ['a@b-.com', []], ['a@b..com', []], ['a@b.c0m', []], ['a.@b.com', []], ['@b.com', []], ['a@', []], ['a @b.com', []],
    ['2026@12.06', []], ['user@localhost', []], ['@@@', []],
  ];
  for (const [text, expected] of cases) assert.deepEqual(slices(text, findEmails(text)), expected, text);
  // Limits: a 64-character local part and a 63-character label are addresses; one more is not.
  const l64 = 'a'.repeat(64);
  assert.deepEqual(slices(`${l64}@b.com`, findEmails(`${l64}@b.com`)), [`${l64}@b.com`]);
  assert.deepEqual(findEmails(`a${l64}@b.com`), []);
  const lab = 'b'.repeat(63);
  assert.deepEqual(slices(`a@${lab}.com`, findEmails(`a@${lab}.com`)), [`a@${lab}.com`]);
  assert.deepEqual(findEmails(`a@${lab}b.com`), []);
  const domain = Array.from({ length: 63 }, () => 'abc').join('.') + '.com'; // 255 characters
  assert.deepEqual(findEmails(`a@${domain}`), []);
  // A domain over 253 whose first 253 characters would pass on their own is not cut to fit.
  const over = Array.from({ length: 5 }, () => 'a'.repeat(49)).join('.') + '.abcdef'; // 256 characters
  assert.deepEqual(findEmails(`a@${over}`), []);
});

test('phone: exact ranges in Japanese formats, full-width, dash and tilde variants, after an emoji; a comma or semicolon never joins two numbers', () => {
  const cases = [
    ['電話は03-1234-5678です', ['03-1234-5678']],
    ['😀 call 090-1234-5678 now', ['090-1234-5678']],
    ['携帯：０９０－１２３４－５６７８', ['０９０－１２３４－５６７８']],
    ['090ー1234ー5678 / 090−1234−5678', ['090ー1234ー5678', '090−1234−5678']],
    ['090～1234～5678 または 090〜1234〜5678', ['090～1234～5678', '090〜1234〜5678']],
    ['+81 90 1234 5678 or (03)1234-5678', ['+81 90 1234 5678', '(03)1234-5678']],
    ['tel:09012345678,03-1234-5678', ['09012345678', '03-1234-5678']],
    ['03-1234-5678;03-9876-5432', ['03-1234-5678', '03-9876-5432']],
    // Found by the property below against the library's own text search (it missed or cut these).
    ['+81 90 1234 5678  090-1234-5678', ['+81 90 1234 5678', '090-1234-5678']],
    ['+81 90 1234 5678 090-1234-5678', ['+81 90 1234 5678', '090-1234-5678']],
    [' 090-1234-5678  090-1234-5678  (03)1234-5678 ', ['090-1234-5678', '090-1234-5678', '(03)1234-5678']],
    ['090-1234-5678 x 03-9876-5432', ['090-1234-5678', '03-9876-5432']],
    ['090-1234-5678 , 03-9876-5432', ['090-1234-5678', '03-9876-5432']],
    ['ID 12 090-1234-5678', ['090-1234-5678']],
    ['03 - 1234 - 5678', ['03 - 1234 - 5678']],
    ['US +1 650-253-0000', ['+1 650-253-0000']],
    // The longest valid candidate, not the first: a shorter prefix would leave a digit showing.
    ['0800-123-4567 / 0800-123-456-7', ['0800-123-4567', '0800-123-456-7']],
    // A finding is not searched again from its inner groups (no overlapping findings).
    ['+81 03-1234-5678 / +81 (0)3-1234-5678', ['+81 03-1234-5678', '+81 (0)3-1234-5678']],
    // Gaps of up to three separators join, spaces included; a line break does not.
    ['090  1234  5678', ['090  1234  5678']],
    ['090-1234\n5678', []],
    ['０３，１２３４', []],
    ['order 2026-12-06 id 1234567890', []],
    ['03-1234-567', []],
  ];
  for (const [text, expected] of cases) assert.deepEqual(slices(text, findPhones(text)), expected, text);
});

test('the folds replace one code unit by one: the length never changes, so a found range is a range of the scanned text', () => {
  assert.equal(widthFold('ＡＢＣ＠ｘ．ｊｐ　！～'), 'ABC@x.jp !~');
  assert.equal(phoneFold('０９０～1,2;3〜4ー5−6'), '090-1,2;3-4-5-6');
  fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 200 }), (s) => widthFold(s).length === s.length && phoneFold(s).length === s.length), params(100));
  // Code units outside the folded ranges are kept, lone surrogates included.
  assert.equal(widthFold('a\uD800b😀'), 'a\uD800b😀');
});

test('offsets for adapters: a code point range converts exactly to UTF-16; a range that is not one of the text is refused', () => {
  const text = 'a😀b𠮷c';
  assert.deepEqual(codePointRangeToUtf16(text, 1, 2), [1, 3]);
  assert.deepEqual(codePointRangeToUtf16(text, 3, 5), [4, 7]);
  for (const [s, e] of [[0, 0], [2, 1], [-1, 1], [0, 6], [0.5, 1], [Number.NaN, 1]]) assert.equal(codePointRangeToUtf16(text, s, e), undefined, `${s},${e}`);
  assert.ok(isRangeOf(text, 1, 3));
  for (const [s, e] of [[1, 2], [2, 3], [0, 0], [3, 2], [0, 8], ['0', 1], [0, 1.5]]) assert.ok(!isRangeOf(text, s, e), `${s},${e}`);
  fc.assert(fc.property(fc.string({ unit: 'grapheme', maxLength: 30 }), fc.nat(), fc.nat(), (s, a, b) => {
    const cps = Array.from(s);
    const [start, end] = [Math.min(a, b) % (cps.length + 1), Math.max(a, b) % (cps.length + 1)];
    const r = codePointRangeToUtf16(s, start, end);
    if (end <= start) return r === undefined;
    return r !== undefined && s.slice(r[0], r[1]) === cps.slice(start, end).join('') && isRangeOf(s, r[0], r[1]);
  }), params(300));
});

test('bounded work (04 §5): 64 KiB of hostile text is scanned well within a detector deadline', () => {
  const hostile = [
    '@'.repeat(K64), 'a@'.repeat(K64 / 2), 'a'.repeat(K64 - 1) + '@', '@' + 'a.'.repeat(K64 / 2 - 1), `${'a'.repeat(64)}@`.repeat(Math.floor(K64 / 65)),
    '1'.repeat(K64), '1-'.repeat(K64 / 2), '(0'.repeat(K64 / 2), '0 '.repeat(K64 / 2), '+1 '.repeat(Math.floor(K64 / 3)), '01-'.repeat(Math.floor(K64 / 3)),
  ];
  for (const text of hostile) {
    const t0 = process.hrtime.bigint();
    findEmails(text);
    findPhones(text);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 2000, `${JSON.stringify(text.slice(0, 8))}… took ${ms} ms`);
  }
});

// --- through the scanner -------------------------------------------------------------------------

const profileOf = () => {
  const r = compileDlpProfile({
    profileId: 'contacts', revision: 1, direction: 'output',
    detectors: [{ id: 'email', version: '1', required: true }, { id: 'phone', version: '2+libphonenumber-js.1.13.17', required: true }],
    classifications: { 'contact.email': 'redact', 'contact.phone': 'redact' }, mask: '[REDACTED]',
  });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.profile;
};
const scanner = createScanner(profileOf(), [emailDetector(), phoneDetector()]);
const scan = (text) => scanner.scan(text, { signal: new AbortController().signal });

test('L03 through the scanner: every finding of both detectors is accepted (no `invalid`); overlapping ranges become one mask', async () => {
  const r = await scan('😀 連絡: 090-1234-5678 / ｔａｒｏ＠ｅｘａｍｐｌｅ．ｃｏｍ');
  assert.equal(r.status, 'redact', JSON.stringify(r));
  assert.equal(r.text, '😀 連絡: [REDACTED] / [REDACTED]');
  assert.deepEqual(r.evidence.detectors.map((d) => [d.id, d.status, d.findingCount]), [['email', 'ok', 1], ['phone', 'ok', 1]]);
  // An address whose local part is a phone number: both detectors find it, one mask covers both.
  const both = await scan('to 09012345678@example.jp.');
  assert.equal(both.text, 'to [REDACTED].');
  assert.equal(both.evidence.redactedRanges, 1);
});

test('property (L03): nothing of an inserted address or number survives the redact, around Japanese, full-width, emoji and line breaks', async () => {
  const filler = fc.constantFrom('', ' ', '\n', '\r\n', '、', 'お問い合わせは', '😀', '𠮷野家', 'note: ', '（', '）', '：', 'ID-', 'abc');
  const phone = fc.constantFrom('090-1234-5678', '03-1234-5678', '０９０－１２３４－５６７８', '090ー1234ー5678', '(03)1234-5678', '+81 90 1234 5678', '0120-123-456', '09012345678', '0800-123-4567', '+81 03-1234-5678', '090  1234  5678');
  const email = fc.constantFrom('taro@example.jp', 'a.b+c@sub.example.com', 'ｔａｒｏ＠ｅｘａｍｐｌｅ．ｃｏｍ', 'X_Y@Example.ORG');
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(filler, fc.oneof(phone, email), filler), { minLength: 1, maxLength: 5 }), async (parts) => {
    const text = parts.map(([a, s, b]) => `${a} ${s} ${b}`).join('');
    const r = await scan(text);
    if (r.status !== 'redact') return false;
    return parts.every(([, s]) => !r.text.includes(s) && !r.text.includes(s.slice(-4)));
  }), params(300));
});

test('property: the ranges of both detectors are ranges of the text, in order and not overlapping', () => {
  const unit = fc.constantFrom('0', '9', '3', '1', '+', '(', ')', '-', ' ', '  ', '.', ',', '@', 'a', 'Z', '_', 'ー', '０', '＠', '😀', '\uD800', '\n');
  fc.assert(fc.property(fc.array(unit, { maxLength: 80 }), (units) => {
    const text = units.join('');
    for (const ranges of [findEmails(text), findPhones(text)]) {
      let last = 0;
      for (const [s, e] of ranges) {
        if (!isRangeOf(text, s, e) || s < last) return false;
        last = e;
      }
    }
    return true;
  }), params(1000));
});

test('the detectors answer `unsupported` for something that is not text, and never throw', async () => {
  for (const d of [emailDetector(), phoneDetector()]) {
    assert.deepEqual(await d.port.detect(42, { direction: 'output', profileId: 'p' }, new AbortController().signal), { status: 'unsupported', code: 'NOT_TEXT' });
  }
});
