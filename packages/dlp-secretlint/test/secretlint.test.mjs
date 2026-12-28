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
import { compileDlpProfile, createScanner } from '@accesskit-js/dlp';
import * as entry from '@accesskit-js/dlp-secretlint';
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
  assert.deepEqual([detector.id, detector.version], ['secretlint', '3+secretlint.14.1.0']);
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
      // RV-03: the text is linted too. The connection-string rule, on the text itself, runs on over the
      // letters after the URL (raw Secretlint does the same): that range is reported beside the copy's.
      const wants = name === 'database' ? [want, `${want}です`] : [want];
      assert.deepEqual(slices(text, await detect(text)), wants, `${name} after ${JSON.stringify(before)}`);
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

/** RV-03: connection strings with letters that are not ASCII letters inside them (user names and passwords). */
const NON_ASCII_INSIDE = Object.freeze([
  join('postgres', '://admin:', '秘密pass123', '@db.example.invalid:5432/app'),
  join('postgres', '://管理者:', 'Zq8vT2mLx9', '@db.example.invalid:5432/app'),
  join('postgres', '://admin:', 'sécret9Zq8v', '@db.example.invalid:5432/app'),
  join('mysql', '://사용자:', 'Zq8vT2mLx9', '@db.example.invalid:3306/app'),
  join('mongodb', '://admin:', 'ﾊﾟｽ9Zq8vT2', '@db.example.invalid:27017/app'),
]);
/** The [start, end) ranges raw Secretlint (the same rules, on the text itself) reports. */
const rawRanges = async (text) => {
  const r = await lintSource({
    source: { content: text, filePath: 'x.txt', contentType: 'text' },
    options: { config: { rules: SECRETLINT_RULE_IDS.map((id) => ({ id, rule: recommendedRules.find((x) => x.meta.id === id) })) }, maskSecrets: true, noPhysicFilePath: true },
  });
  return r.messages.map((m) => m.range);
};

test('RV-03 (DOC-17 R-03): a connection string with non-ASCII letters inside is reported, as raw Secretlint reports it', async () => {
  for (const c of NON_ASCII_INSIDE) {
    // The text alone (what raw Secretlint sees) and in Japanese prose after a space.
    for (const text of [c, `接続先は ${c} です`, `接続先:\n${c}\n`, `接続先は${c}`]) {
      const raw = await rawRanges(text);
      assert.ok(raw.length >= 1, `raw Secretlint finds ${JSON.stringify(text)}`);
      const r = await detect(text);
      assert.equal(r.status, 'ok', text);
      // Every range raw Secretlint reports is one of the detector's, and it covers the password.
      const got = r.findings.map((f) => [f.start, f.end]);
      for (const range of raw) assert.ok(got.some(([a, b]) => a === range[0] && b === range[1]), `${JSON.stringify(text)}: ${JSON.stringify(range)} in ${JSON.stringify(got)}`);
      const password = c.slice(c.indexOf(':', c.indexOf('://') + 3) + 1, c.indexOf('@'));
      const at = text.indexOf(password);
      assert.ok(got.some(([a, b]) => a <= at && at + password.length <= b), `${JSON.stringify(text)}: the password is covered`);
    }
  }
  // D2-02d's case still holds with the text linted too: a token glued after Japanese letters.
  assert.deepEqual(slices(`値は${SECRETS.github}`, await detect(`値は${SECRETS.github}`)), [SECRETS.github]);
});

test('RV-03 property (L03): nothing of a password with non-ASCII letters survives the redact, in Japanese prose', async () => {
  const scanner = scannerWith('redact');
  const before = fc.constantFrom('', '接続先は ', '接続先は', '本番:\n', '😀 ');
  const after = fc.constantFrom('', ' です', '。', '\n');
  const conn = fc.constantFrom(...NON_ASCII_INSIDE);
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(before, conn, after), { minLength: 1, maxLength: 3 }), async (parts) => {
    const text = parts.map(([a, c, b]) => `${a}${c}${b}\n`).join('');
    const r = await scanner.scan(text, { signal: live() });
    if (r.status !== 'redact') return false;
    return parts.every(([, c]) => {
      const password = c.slice(c.indexOf(':', c.indexOf('://') + 3) + 1, c.indexOf('@'));
      return !r.text.includes(password);
    });
  }), params(100));
});

test('RV-03: the port lints the text, then its copy if it differs; the findings are the union of both answers', async () => {
  const ids = ['@secretlint/secretlint-rule-github'];
  const linted = [];
  const answers = (list) => portOf(async (t) => { linted.push(t); return list[linted.length - 1]; }, ids, 'v');
  const finding = (start, end) => ({ detectorId: 'secretlint', detectorVersion: 'v', classification: 'secret.credential', start, end });
  const msg = (a, b) => ({ ruleId: ids[0], range: [a, b] });
  // A text with a non-ASCII letter: two lints, the text first; equal ranges once, in order.
  const text = 'ab 値 cd ef';
  linted.length = 0;
  assert.deepEqual(await answers([{ messages: [msg(6, 8), msg(0, 2)] }, { messages: [msg(0, 2), msg(3, 5)] }]).detect(text, ctx, live()), {
    status: 'ok', findings: [finding(0, 2), finding(3, 5), finding(6, 8)],
  });
  assert.deepEqual(linted, [text, lintCopyOf(text)]);
  // A text without one is its own copy: one lint.
  linted.length = 0;
  assert.deepEqual(await answers([{ messages: [msg(0, 2)] }]).detect('ab cd', ctx, live()), { status: 'ok', findings: [finding(0, 2)] });
  assert.deepEqual(linted, ['ab cd']);
  // A wrong second answer spoils the whole detection: no findings of the first.
  for (const [second, code] of [[undefined, 'LIBRARY_ERROR'], [{ messages: [msg(0, 99)] }, 'OFFSET_MISMATCH'], [{ messages: [{ ruleId: 'x', range: [0, 1] }] }, 'UNEXPECTED_RULE']]) {
    linted.length = 0;
    assert.deepEqual(await answers([{ messages: [msg(0, 2)] }, second]).detect(text, ctx, live()), { status: 'error', code }, JSON.stringify(second));
  }
  // A throw in the second lint, and an abort between the lints.
  linted.length = 0;
  const throwing = portOf(async (t) => { linted.push(t); if (linted.length === 2) throw new Error('boom'); return { messages: [msg(0, 2)] }; }, ids, 'v');
  assert.deepEqual(await throwing.detect(text, ctx, live()), { status: 'error', code: 'LIBRARY_ERROR' });
  const between = new AbortController();
  linted.length = 0;
  const aborting = portOf(async (t) => { linted.push(t); between.abort(); return { messages: [msg(0, 2)] }; }, ids, 'v');
  assert.deepEqual(await aborting.detect(text, ctx, between.signal), { status: 'timeout', code: 'ABORTED' });
  assert.deepEqual(linted, [text]);
  // RV-03's re-check (M-03): a wrong or throwing first answer ends the detection before the second lint.
  for (const first of [{ messages: [msg(0, 99)] }, undefined, 'throw']) {
    linted.length = 0;
    const port = portOf(async (t) => { linted.push(t); if (first === 'throw') throw new Error('boom'); return linted.length === 1 ? first : { messages: [msg(0, 2)] }; }, ids, 'v');
    const r = await port.detect(text, ctx, live());
    assert.equal(r.status, 'error', JSON.stringify(first));
    assert.deepEqual(linted, [text], JSON.stringify(first));
  }
  // An abort during the second lint discards the first answer's findings.
  const during = new AbortController();
  linted.length = 0;
  const late = portOf(async (t) => { linted.push(t); if (linted.length === 2) during.abort(); return { messages: [msg(0, 2)] }; }, ids, 'v');
  assert.deepEqual(await late.detect(text, ctx, during.signal), { status: 'timeout', code: 'ABORTED' });
  assert.equal(linted.length, 2);
  // The copy's ranges are checked against the text, not the copy: in 'a𠮷b' the copy is 'a  b', where
  // [1, 2] is a range; in the text it splits 𠮷.
  linted.length = 0;
  assert.deepEqual(await answers([{ messages: [] }, { messages: [msg(1, 2)] }]).detect('a𠮷b', ctx, live()), { status: 'error', code: 'OFFSET_MISMATCH' });
  assert.deepEqual(linted, ['a𠮷b', 'a  b']);
});

test('RV-03 (re-check M-02): a range of raw Secretlint that splits a surrogate pair is an error, and a required detector blocks', async () => {
  // The connection-string rule counts its length limits in UTF-16 units: after a long run of Japanese
  // letters glued to the URL, the text's range ends inside 𠮷. The adapter does not mend it.
  const text = `${SECRETS.database}${'あ'.repeat(96)}𠮷です`;
  assert.deepEqual(await detect(text), { status: 'error', code: 'OFFSET_MISMATCH' });
  const r = await scannerWith('redact').scan(text, { signal: live() });
  assert.deepEqual([r.status, r.reasonCode], ['blocked', 'DETECTOR_FAILED']);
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
    // RV-03: texts with non-ASCII letters are linted twice (the text and its copy).
    fill('値'), fill(`値は${SECRETS.github} `), fill('postgres://管理者:秘密@'), fill(`${NON_ASCII_INSIDE[0]} です\n`), fill('ｶﾅ:ｶﾅ@ '),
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
    detectors: [{ id: 'secretlint', version: '3+secretlint.14.1.0', required: true }],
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
