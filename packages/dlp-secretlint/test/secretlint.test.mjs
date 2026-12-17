// D2-02b: the Secretlint adapter (ADR-052; 04 §3; ADR-049). Exact UTF-16 ranges of synthetic
// secrets, the fixed rule list (no in-band `secretlint-disable`), every wrong answer of the library
// as an `error`, the deadline, bounded work on 64 KiB of hostile text, and L03 through the scanner.
//
// Every secret here is synthetic and is assembled at run time from pieces, so that no literal in the
// repository has the shape of a credential.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import fc from 'fast-check';
import { params } from '../../../test/support/runs.mjs';
import { compileDlpProfile, createScanner } from '@accesskit/dlp';
import * as entry from '@accesskit/dlp-secretlint';
import { lintSource } from '@secretlint/core';
import { presetRecommend, recommendedRules } from '@secretlint/core/builtin';
import { lintCopyOf, portOf } from '../dist/port.js';

const { secretlintDetector, SECRETLINT_RULE_IDS, SECRETLINT_DETECTOR_VERSION } = entry;
const K64 = 64 * 1024;
const ctx = { direction: 'output', profileId: 'p' };
const live = () => new AbortController().signal;
const join = (...parts) => parts.join('');
const tail = 'Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2Yz3';

/** Synthetic secrets, one per rule family the tests cover. */
const SECRETS = Object.freeze({
  github: join('gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'),
  slack: join('xo', 'xb-', '123456789012-1234567890123-', 'AbCdEfGhIjKlMnOpQrStUvWx'),
  privatekey: join('-----BEGIN ', 'RSA PRIVATE KEY-----\n', 'MIIEow', 'IBAAKCAQEA'.repeat(12), '\n-----END ', 'RSA PRIVATE KEY-----'),
  aws: join('aws_secret_', 'access_key = ', tail, 'A'),
  basicauth: join('https://', 'synthetic-user:', 'Zq8vT2mLx9', '@example.test/path'),
  database: join('postgres', '://synthetic:', 'Zq8vT2mLx9', '@db.example.invalid:5432/app'),
  openai: join('sk-', 'Ab1Cd2Ef3Gh4Ij5Kl6Mn', 'T3Blbk', 'FJ', 'Ab1Cd2Ef3Gh4Ij5Kl6Mn'),
  anthropic: join('sk-', 'ant-api03-', tail, tail, 'Ab1Cd2Ef3Gh4Ij5K-', 'AbCdEfAA'),
  npm: join('np', 'm_', tail.slice(0, 36)),
  stripe: join('sk', '_live_', tail.slice(0, 24)),
});
/** The part of each sample the rule reports: the AWS rule reports the value, not the key name; basicauth stops at the host. */
const reported = (name, s) => (name === 'aws' ? s.slice(s.indexOf('= ') + 2) : name === 'basicauth' ? s.slice(0, s.indexOf('/path')) : s);

const detector = secretlintDetector();
const detect = (text, signal = live()) => detector.port.detect(text, ctx, signal);
const slices = (text, r) => (r.status === 'ok' ? r.findings.map((f) => text.slice(f.start, f.end)) : r);

test('entry: the detector, its version, and the fixed rules (the recommended rules without filter-comments)', () => {
  assert.deepEqual(Object.keys(entry).sort(), ['SECRETLINT_CLASSIFICATION', 'SECRETLINT_DETECTOR_ID', 'SECRETLINT_DETECTOR_VERSION', 'SECRETLINT_RULE_IDS', 'secretlintDetector']);
  assert.ok(Object.isFrozen(detector) && Object.isFrozen(detector.port) && Object.isFrozen(SECRETLINT_RULE_IDS));
  assert.deepEqual([detector.id, detector.version], ['secretlint', '2+secretlint.14.1.0']);
  // The version names the library version that is installed.
  const lib = createRequire(import.meta.url)('@secretlint/core/package.json');
  assert.equal(SECRETLINT_DETECTOR_VERSION.split('+secretlint.')[1], lib.version);
  const recommended = recommendedRules.map((r) => r.meta.id);
  assert.deepEqual(SECRETLINT_RULE_IDS, recommended.filter((id) => id !== '@secretlint/secretlint-rule-filter-comments'));
  assert.equal(SECRETLINT_RULE_IDS.length, 27);
});

test('exact UTF-16 ranges of synthetic secrets after emoji, Japanese and full-width text', async () => {
  for (const [name, s] of Object.entries(SECRETS)) {
    for (const before of ['', '😀😀 ', '連絡先：', 'ｔｏｋｅｎ＝', '𠮷\n']) {
      const text = `${before}${s} 以上`;
      assert.deepEqual(slices(text, await detect(text)), [reported(name, s)], `${name} after ${JSON.stringify(before)}`);
    }
  }
  assert.deepEqual(slices('nothing secret here 090-1234-5678', await detect('nothing secret here 090-1234-5678')), []);
  // Several secrets in one text, in order.
  const text = Object.values(SECRETS).join('\n');
  assert.equal((await detect(text)).findings.length, Object.keys(SECRETS).length);
});

/** D2-02d: secrets of the rules that start with `(?<!\p{L})`, beyond SECRETS. */
const GLUED = Object.freeze({
  gitlab: join('gl', 'pat-', tail.slice(0, 20)),
  huggingface: join('h', 'f_', 'AbCdEfGhIjKlMnOpQrStUvWxYzAbCdEfGh'),
  grafana: join('gl', 'sa_', tail.slice(0, 32), '_', 'a1b2c3d4'),
});
/** Letters that are not ASCII letters, as a text puts them directly before a token. */
const LETTERS_BEFORE = Object.freeze(['トークンは', '値は', '本番鍵', '新しい', 'ｶﾅ', '𠮷', '토큰', 'Ａ', 'é', '\u{1D400}']);

test('D2-02d: the lint copy has the text\'s length, keeps ASCII and every non-letter, and makes each other letter spaces (one per UTF-16 unit)', () => {
  assert.equal(lintCopyOf('トークンは ghp_x 😀：１\n𠮷é abc'), `${' '.repeat(5)} ghp_x 😀：１\n${' '.repeat(3)} abc`);
  for (const s of ['', 'plain ASCII 123 _-@:/', '😀😀', '：＝「」。、', '１２３', '́']) assert.equal(lintCopyOf(s), s, JSON.stringify(s));
  fc.assert(fc.property(fc.string({ unit: 'binary' }), (s) => {
    const c = lintCopyOf(s);
    // Same length; each UTF-16 unit kept or made a space; no letter left but ASCII letters.
    return c.length === s.length && [...Array(s.length).keys()].every((i) => c[i] === s[i] || c[i] === ' ') && !/(?![A-Za-z])\p{L}/u.test(c);
  }), params(300));
});

test('D2-02d: a token directly after a non-ASCII letter (kana, kanji, hangul, full-width, accented) is reported at its exact range (D2-03a §4)', async () => {
  for (const [name, s] of [...Object.entries(SECRETS), ...Object.entries(GLUED)]) {
    for (const before of LETTERS_BEFORE) {
      const text = `${before}${s}です`;
      const want = name in GLUED ? s : reported(name, s);
      assert.deepEqual(slices(text, await detect(text)), [want], `${name} after ${JSON.stringify(before)}`);
    }
  }
  // An ASCII letter before a token still keeps it from being one (the rules' own guard, unchanged).
  for (const s of [SECRETS.github, SECRETS.npm, GLUED.gitlab]) assert.deepEqual(slices(`abc${s}`, await detect(`abc${s}`)), [], s);
});

test('D2-02d property (L03): a secret glued between Japanese letters is redacted, and nothing of it survives', async () => {
  const scanner = scannerWith('redact');
  const before = fc.constantFrom(...LETTERS_BEFORE, 'お問い合わせは', '𠮷野家の');
  const after = fc.constantFrom('', 'です', '。', '\n', '😀', 'を失効');
  const secret = fc.constantFrom(...Object.entries(SECRETS).map(([name, s]) => [s, reported(name, s)]), ...Object.values(GLUED).map((s) => [s, s]));
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(before, secret, after), { minLength: 1, maxLength: 3 }), async (parts) => {
    const text = parts.map(([a, [s], b]) => `${a}${s}${b}\n`).join('');
    const r = await scanner.scan(text, { signal: live() });
    if (r.status !== 'redact') return false;
    return parts.every(([, [, value]]) => !r.text.includes(value) && !r.text.includes(value.slice(-8)));
  }), params(200));
});

test('the scanned text cannot switch its own check off: secretlint-disable comments are ignored (filter-comments is not run)', async () => {
  const s = SECRETS.github;
  const texts = [
    `// secretlint-disable\n${s}\n// secretlint-enable`,
    `# secretlint-disable @secretlint/secretlint-rule-github\n${s}`,
  ];
  for (const text of texts) {
    // The library's recommended preset (filter-comments included) drops the finding ...
    const withPreset = await lintSource({
      source: { content: text, filePath: 'x.txt', contentType: 'text' },
      options: { config: { rules: [{ id: '@secretlint/secretlint-rule-preset-recommend', rule: presetRecommend }] }, maskSecrets: true, noPhysicFilePath: true },
    });
    assert.equal(withPreset.messages.length, 0, text);
    // ... the adapter keeps it.
    assert.deepEqual(slices(text, await detect(text)), [s], text);
  }
});

test('only rule IDs and ranges leave the adapter: a finding has no text, message or data', async () => {
  const r = await detect(`key ${SECRETS.slack}`);
  assert.equal(r.status, 'ok');
  for (const f of r.findings) assert.deepEqual(Object.keys(f).sort(), ['classification', 'detectorId', 'detectorVersion', 'end', 'start']);
  assert.ok(!JSON.stringify(r).includes('xoxb'));
  assert.equal(r.findings[0].classification, 'secret.credential');
});

test('every wrong answer of the library is an error of the detector, never findings (04 §3)', async () => {
  const ids = ['@secretlint/secretlint-rule-github'];
  const text = 'a😀b secret';
  const portWith = (answer) => portOf(async () => (typeof answer === 'function' ? answer() : answer), ids, 'v');
  const cases = [
    [() => { throw new Error('boom'); }, 'LIBRARY_ERROR'],
    [undefined, 'LIBRARY_ERROR'],
    [{}, 'LIBRARY_ERROR'],
    [{ messages: 'x' }, 'LIBRARY_ERROR'],
    [{ messages: [null] }, 'UNEXPECTED_RULE'],
    [{ messages: [{ ruleId: '@secretlint/secretlint-rule-filter-comments', range: [0, 1] }] }, 'UNEXPECTED_RULE'],
    [{ messages: [{ ruleId: ids[0] }] }, 'OFFSET_MISMATCH'],
    [{ messages: [{ ruleId: ids[0], range: [0] }] }, 'OFFSET_MISMATCH'],
    [{ messages: [{ ruleId: ids[0], range: [0, 1, 2] }] }, 'OFFSET_MISMATCH'],
    [{ messages: [{ ruleId: ids[0], range: [2, 4] }] }, 'OFFSET_MISMATCH'], // splits the emoji
    [{ messages: [{ ruleId: ids[0], range: [1, 2] }] }, 'OFFSET_MISMATCH'], // splits the emoji
    [{ messages: [{ ruleId: ids[0], range: [0, text.length + 1] }] }, 'OFFSET_MISMATCH'],
    [{ messages: [{ ruleId: ids[0], range: [3, 3] }] }, 'OFFSET_MISMATCH'],
    [{ messages: [{ ruleId: ids[0], range: [0.5, 3] }] }, 'OFFSET_MISMATCH'],
    [{ messages: [{ ruleId: ids[0], range: ['0', 3] }] }, 'OFFSET_MISMATCH'],
    // One bad message spoils the whole answer: no partial findings.
    [{ messages: [{ ruleId: ids[0], range: [0, 1] }, { ruleId: ids[0], range: [0, 99] }] }, 'OFFSET_MISMATCH'],
  ];
  for (const [answer, code] of cases) {
    assert.deepEqual(await portWith(answer).detect(text, ctx, live()), { status: 'error', code }, JSON.stringify(answer));
  }
  assert.deepEqual(await portWith({ messages: [{ ruleId: ids[0], range: [0, 3] }] }).detect(text, ctx, live()), {
    status: 'ok', findings: [{ detectorId: 'secretlint', detectorVersion: 'v', classification: 'secret.credential', start: 0, end: 3 }],
  });
});

test('the deadline: an aborted signal before or during the lint is a timeout; not text is unsupported', async () => {
  const before = new AbortController();
  before.abort();
  let called = false;
  const port = portOf(async () => { called = true; return { messages: [] }; }, [], 'v');
  assert.deepEqual(await port.detect('x', ctx, before.signal), { status: 'timeout', code: 'ABORTED' });
  assert.equal(called, false);
  const during = new AbortController();
  const slow = portOf(async () => { during.abort(); return { messages: [] }; }, [], 'v');
  assert.deepEqual(await slow.detect('x', ctx, during.signal), { status: 'timeout', code: 'ABORTED' });
  assert.deepEqual(await detector.port.detect(42, ctx, live()), { status: 'unsupported', code: 'NOT_TEXT' });
});

test('bounded work (04 §5): 64 KiB of hostile text is linted well within a detector deadline', async () => {
  const fill = (unit) => unit.repeat(Math.floor(K64 / unit.length));
  const hostile = [
    'a'.repeat(K64), fill('ghp_'), fill('xoxb-1-'), fill('sk-ant-api03-'), fill('T3BlbkFJ'), fill('https://a:'), fill('postgres://a:b@'),
    fill('aws_secret_access_key='), fill('-----BEGIN PRIVATE KEY-----\n'), `-----BEGIN PRIVATE KEY-----\n${'A'.repeat(K64 - 40)}`,
    fill('-----BEGIN PRIVATE KEY-----\n' + 'A'.repeat(200) + '\n'), fill('a:b@c '), fill(`${SECRETS.github} `),
  ];
  for (const text of hostile) {
    const t0 = process.hrtime.bigint();
    const r = await detect(text);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.notEqual(r.status, 'error', JSON.stringify(text.slice(0, 12)));
    assert.ok(ms < 2000, `${JSON.stringify(text.slice(0, 12))}… took ${ms} ms`);
  }
});

// --- through the scanner -------------------------------------------------------------------------

const scannerWith = (effect) => {
  const r = compileDlpProfile({
    profileId: 'secrets', revision: 1, direction: 'output',
    detectors: [{ id: 'secretlint', version: '2+secretlint.14.1.0', required: true }],
    classifications: { 'secret.credential': effect }, mask: '[REDACTED]',
  });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return createScanner(r.profile, [secretlintDetector()]);
};

test('through the scanner: block withholds the whole text, redact masks exactly the secret (L02, L03)', async () => {
  const text = `😀 鍵: ${SECRETS.github} / ${SECRETS.slack}`;
  const blocked = await scannerWith('block').scan(text, { signal: live() });
  assert.equal(blocked.status, 'blocked');
  assert.ok(!JSON.stringify(blocked).includes('ghp_'));
  const redacted = await scannerWith('redact').scan(text, { signal: live() });
  assert.deepEqual([redacted.status, redacted.text], ['redact', '😀 鍵: [REDACTED] / [REDACTED]']);
  assert.deepEqual(redacted.evidence.detectors.map((d) => [d.id, d.status, d.findingCount]), [['secretlint', 'ok', 2]]);
});

test('property (L03): nothing of an inserted secret survives the redact, around Japanese, full-width, emoji and line breaks', async () => {
  const scanner = scannerWith('redact');
  const filler = fc.constantFrom('', ' ', '\n', '\r\n', '、', 'お問い合わせは', '😀', '𠮷野家', 'note: ', '（', '）', '：', 'ID-', 'abc', 'ｔｏｋｅｎ＝');
  const secret = fc.constantFrom(...Object.entries(SECRETS).map(([name, s]) => [s, reported(name, s)]));
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(filler, secret, filler), { minLength: 1, maxLength: 4 }), async (parts) => {
    const text = parts.map(([a, [s], b]) => `${a} ${s} ${b}`).join('');
    const r = await scanner.scan(text, { signal: live() });
    if (r.status !== 'redact') return false;
    return parts.every(([, [, value]]) => !r.text.includes(value) && !r.text.includes(value.slice(-8)));
  }), params(200));
});
