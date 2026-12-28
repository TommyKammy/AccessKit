// D2-01 (04 §3; contracts/11 §3; ADR-008, ADR-049; INV-16; acceptance L01, L02; S09, S11): the
// scanner runs a profile's detectors and combines their results. Nothing found is not a failure
// (L01); a required detector that fails blocks, an optional one is skipped and recorded; block >
// redact > allow, and no unchecked or partly checked text is returned (L02). Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { params } from '../../../test/support/runs.mjs';
import { createScanner, DLP_LIMITS } from '@accesskit-js/dlp';
import { profile, detector, finds, answers, never, recorder, live } from './support.mjs';

const SECRET = 'SYNTH-SECRET-0000';
const scan = (p, detectors, text, o = {}) => createScanner(p, detectors, o).scan(text, { signal: o.signal ?? live() });

test('L01: nothing found is `ok` and allows the text as it is; the evidence says each detector ran and found nothing', async () => {
  const r = await scan(profile({ detectors: [['d1', true], ['d2', true]] }), [detector('d1', finds('d1')), detector('d2', finds('d2'))], `hello ${SECRET}`);
  assert.equal(r.status, 'allow');
  assert.equal(r.text, `hello ${SECRET}`);
  assert.deepEqual(r.evidence.detectors.map((d) => [d.id, d.status, d.findingCount]), [['d1', 'ok', 0], ['d2', 'ok', 0]]);
  assert.deepEqual([r.evidence.outcome, r.evidence.findingCount, [...r.evidence.detectorVersions], [...r.evidence.skipped]], ['allow', 0, ['d1@1', 'd2@1'], []]);
});

test('L01: a required detector that errs, times out, is unsupported, throws, rejects or answers outside the port blocks (DETECTOR_FAILED), never "nothing found"', async () => {
  const failures = [
    ['error', answers({ status: 'error', code: 'E' })],
    ['timeout', answers({ status: 'timeout', code: 'T' })],
    ['unsupported', answers({ status: 'unsupported', code: 'U' })],
    ['error', () => { throw new Error(SECRET); }],
    ['error', async () => { throw new Error(SECRET); }],
    ['invalid', answers(undefined)],
    ['invalid', answers({ status: 'ok' })],
    ['invalid', answers({ status: 'ok', findings: 'none' })],
    ['invalid', answers({ status: 'ok', findings: [], extra: 1 })],
    ['invalid', answers({ status: 'error' })],
    ['invalid', answers({ status: 'error', code: 1 })],
    ['invalid', answers({ status: 'maybe', code: 'x' })],
    ['invalid', answers(Object.assign(Object.create({ status: 'ok' }), { findings: [] }))],
  ];
  for (const [status, fn] of failures) {
    const r = await scan(profile({ detectors: [['ok', true], ['bad', true]] }), [detector('ok', finds('ok')), detector('bad', fn)], SECRET);
    assert.deepEqual([r.status, r.reasonCode, r.text], ['blocked', 'DETECTOR_FAILED', undefined], status);
    assert.deepEqual(r.evidence.detectors.map((d) => d.status), ['ok', status]);
    assert.ok(!JSON.stringify(r).includes(SECRET));
  }
});

test('L01: an optional detector that fails is skipped; the scan goes on with the others, and the skip is in the evidence and the metrics', async () => {
  const m = recorder();
  const r = await scan(profile({ detectors: [['req', true], ['opt', false]] }),
    [detector('req', finds('req', (t) => [['contact.phone', 0, 3]])), detector('opt', answers({ status: 'timeout', code: 'slow' }))], 'abc-def', { metrics: m.port });
  assert.deepEqual([r.status, r.text], ['redact', '[REDACTED]-def']);
  assert.deepEqual([...r.evidence.skipped], ['opt']);
  assert.deepEqual([...r.evidence.detectorVersions], ['req@1']);
  assert.deepEqual(m.events, [
    ['dlp_result', { detectorId: 'req', outcome: 'ok', profileId: 'test-profile' }],
    ['dlp_result', { detectorId: 'opt', outcome: 'timeout', profileId: 'test-profile' }],
  ]);
  // An optional detector's findings count when it answers.
  const b = await scan(profile({ detectors: [['req', true], ['opt', false]] }), [detector('req', finds('req')), detector('opt', finds('opt', () => [['secret.key', 0, 1]]))], 'abc');
  assert.deepEqual([b.status, b.reasonCode], ['blocked', 'BLOCK_FINDING']);
});

test('L01 property: the scan blocks with DETECTOR_FAILED exactly when a required detector does not answer ok; failures of optional ones only skip', async () => {
  const statuses = ['ok', 'error', 'timeout', 'unsupported', 'throw', 'invalid'];
  const fnOf = (id, s) => (s === 'ok' ? finds(id) : s === 'throw' ? async () => { throw new Error('x'); } : s === 'invalid' ? answers({ status: 'ok', findings: [{}] }) : answers({ status: s, code: 'c' }));
  await fc.assert(fc.asyncProperty(fc.array(fc.record({ required: fc.boolean(), s: fc.constantFrom(...statuses) }), { minLength: 1, maxLength: 4 }), async (ds) => {
    const ids = ds.map((_, i) => `d${i}`);
    const r = await scan(profile({ detectors: ds.map((d, i) => [ids[i], d.required]) }), ds.map((d, i) => detector(ids[i], fnOf(ids[i], d.s))), 'text');
    const failedRequired = ds.some((d) => d.required && d.s !== 'ok');
    assert.equal(r.status, failedRequired ? 'blocked' : 'allow');
    if (failedRequired) assert.equal(r.reasonCode, 'DETECTOR_FAILED');
    else assert.deepEqual([...r.evidence.skipped], ids.filter((_, i) => ds[i].s !== 'ok'));
  }), params(300));
});

test('L02: block wins over redact and allow, for the whole text; an unknown classification blocks; no text is returned when blocked', async () => {
  const p = profile({ detectors: [['a', true], ['b', true]] });
  const text = `call 090-0000-0000 key ${SECRET}`;
  const cases = [
    [[['contact.phone', 5, 18]], [['secret.key', 23, 23 + SECRET.length]], 'blocked', 'BLOCK_FINDING'],
    [[['contact.phone', 5, 18]], [['unknown.kind', 0, 1]], 'blocked', 'UNKNOWN_CLASSIFICATION'],
    [[['public.code', 0, 4]], [['Not-A-Code', 0, 1]], 'blocked', 'UNKNOWN_CLASSIFICATION'],
    [[['public.code', 0, 4]], [], 'allow', undefined],
    [[['contact.phone', 5, 18]], [['public.code', 0, 4]], 'redact', undefined],
  ];
  for (const [fa, fb, status, reasonCode] of cases) {
    const r = await scan(p, [detector('a', finds('a', () => fa)), detector('b', finds('b', () => fb))], text);
    assert.deepEqual([r.status, r.reasonCode], [status, reasonCode]);
    if (status === 'blocked') assert.ok(!('text' in r) && !JSON.stringify(r).includes(SECRET) && !JSON.stringify(r).includes('unknown.kind') && !JSON.stringify(r).includes('Not-A-Code'));
  }
});

test('L02: redact ranges are merged (overlapping and touching ranges, from several detectors, become one) and replaced by the mask; the original is not returned', async () => {
  const p = profile({ detectors: [['a', true], ['b', true]] });
  const text = '0123456789abcdef';
  const r = await scan(p, [
    detector('a', finds('a', () => [['contact.phone', 2, 5], ['contact.email', 10, 12]])),
    detector('b', finds('b', () => [['contact.email', 4, 7], ['contact.phone', 7, 8], ['public.code', 0, 16], ['contact.phone', 14, 16]])),
  ], text);
  assert.equal(r.status, 'redact');
  assert.equal(r.text, '01[REDACTED]89[REDACTED]cd[REDACTED]');
  assert.deepEqual([r.evidence.redactedRanges, r.evidence.findingCount, { ...r.evidence.effects }], [3, 6, { block: 0, redact: 5, allow: 1 }]);
});

/** The reference combination: the effects in precedence order, and redaction by marking code units. */
function expected(text, findings, effectOf) {
  const effects = findings.map((f) => effectOf[f[0]]);
  if (effects.some((e) => e === undefined)) return { status: 'blocked', reasonCode: 'UNKNOWN_CLASSIFICATION' };
  if (effects.includes('block')) return { status: 'blocked', reasonCode: 'BLOCK_FINDING' };
  if (!effects.includes('redact')) return { status: 'allow', text };
  const marked = new Array(text.length).fill(false);
  findings.forEach((f, i) => { if (effects[i] === 'redact') for (let k = f[1]; k < f[2]; k++) marked[k] = true; });
  let out = '';
  for (let k = 0; k < text.length; k++) {
    if (!marked[k]) out += text[k];
    else if (k === 0 || !marked[k - 1]) out += '#';
  }
  return { status: 'redact', text: out };
}

test('L02 property: for any findings, the result follows block > unknown > redact > allow, a redaction equals the reference, and a blocked scan returns no text', async () => {
  const effectOf = { 'secret.key': 'block', 'contact.phone': 'redact', 'contact.email': 'redact', 'public.code': 'allow' };
  const arb = fc.string({ minLength: 1, maxLength: 40, unit: fc.constantFrom('a', 'b', '-', ' ', 'あ', '9') }).chain((text) => fc.tuple(
    fc.constant(text),
    fc.array(fc.tuple(fc.constantFrom('secret.key', 'contact.phone', 'contact.email', 'public.code', 'other.kind'), fc.nat(text.length - 1), fc.integer({ min: 1, max: text.length }))
      .map(([c, a, len]) => [c, Math.min(a, text.length - 1), Math.min(text.length, Math.min(a, text.length - 1) + len)]), { maxLength: 8 }),
    fc.nat(8),
  ));
  await fc.assert(fc.asyncProperty(arb, async ([text, findings, cut]) => {
    const p = profile({ detectors: [['a', true], ['b', false]], mask: '#' });
    const fa = findings.slice(0, cut);
    const fb = findings.slice(cut);
    const r = await scan(p, [detector('a', finds('a', () => fa)), detector('b', finds('b', () => fb))], text);
    const want = expected(text, findings, effectOf);
    assert.equal(r.status, want.status);
    if (want.status === 'blocked') {
      assert.equal(r.reasonCode, want.reasonCode);
      assert.ok(!('text' in r));
    } else {
      assert.equal(r.text, want.text);
    }
  }), params(500));
});

test('S11: a finding outside the text, empty, reversed, inside a surrogate pair, or not this detector\'s is the detector\'s failure (invalid), never a range to use', async () => {
  const text = 'a😀b'; // the emoji is two UTF-16 code units, 1..3
  const f = (o) => ({ detectorId: 'd1', detectorVersion: '1', classification: 'contact.phone', start: 0, end: 1, ...o });
  const bad = [
    f({ start: -1 }), f({ end: 5 }), f({ start: 2, end: 2 }), f({ start: 3, end: 1 }), f({ start: 0.5 }), f({ end: Number.NaN }),
    f({ start: 2, end: 4 }), f({ start: 0, end: 2 }), f({ detectorId: 'd2' }), f({ detectorVersion: '2' }), f({ score: Number.POSITIVE_INFINITY }),
    f({ classification: 7 }), f({ classification: 'x'.repeat(65) }), { ...f(), text: 'a' }, 'finding', null,
  ];
  for (const finding of bad) {
    for (const required of [true, false]) {
      const r = await scan(profile({ detectors: [['d1', required]] }), [detector('d1', answers({ status: 'ok', findings: [finding] }))], text);
      if (required) assert.deepEqual([r.status, r.reasonCode, r.evidence.detectors[0].status], ['blocked', 'DETECTOR_FAILED', 'invalid'], JSON.stringify(finding));
      else assert.deepEqual([r.status, r.text, [...r.evidence.skipped]], ['allow', text, ['d1']], JSON.stringify(finding));
    }
  }
  // A null-prototype finding is plain data and is accepted; a pair kept whole is redacted whole.
  const ok = await scan(profile({ detectors: [['d1', true]], mask: '#' }), [detector('d1', answers({ status: 'ok', findings: [Object.assign(Object.create(null), f({ start: 1, end: 3, score: 0.5 }))] }))], text);
  assert.deepEqual([ok.status, ok.text], ['redact', 'a#b']);
  // A finding whose property is a getter is refused without calling it.
  let called = false;
  const g = f();
  Object.defineProperty(g, 'start', { get: () => { called = true; return 0; }, enumerable: true });
  const gr = await scan(profile({ detectors: [['d1', true]] }), [detector('d1', answers({ status: 'ok', findings: [g] }))], text);
  assert.deepEqual([gr.status, called], ['blocked', false]);
});

test('a redact result carries its merged ranges of the scanned text (never in the evidence); the scanner exposes its compiled profile', async () => {
  const p = profile({ detectors: [['a', true], ['b', true]] });
  const s = createScanner(p, [detector('a', finds('a', () => [['contact.phone', 2, 5], ['contact.email', 9, 11]])), detector('b', finds('b', () => [['contact.phone', 4, 7]]))]);
  assert.equal(s.profile, p);
  const r = await s.scan('0123456789abc', { signal: live() });
  assert.equal(r.status, 'redact');
  assert.deepEqual(r.ranges.map((x) => [...x]), [[2, 7], [9, 11]]);
  assert.ok(Object.isFrozen(r.ranges) && r.ranges.every(Object.isFrozen));
  assert.equal(r.text, '01[REDACTED]78[REDACTED]bc');
  assert.ok(!('ranges' in r.evidence));
  const allow = await s.scan('abc', { signal: live() });
  assert.ok(!('ranges' in allow));
});

test('limits: the text is at most 64 KiB of UTF-8 and well-formed, or the scan is blocked before any detector runs; findings over 512 block', async () => {
  let calls = 0;
  const d = detector('d1', async (t) => { calls++; return { status: 'ok', findings: [] }; });
  const p = profile({ detectors: [['d1', true]] });
  assert.equal((await scan(p, [d], 'a'.repeat(DLP_LIMITS.textBytes))).status, 'allow');
  assert.equal((await scan(p, [d], 'あ'.repeat(DLP_LIMITS.textBytes / 4) + '😀'.repeat(DLP_LIMITS.textBytes / 16))).status, 'allow'); // 3 bytes × 1/4 + 4 bytes × 1/16 of the limit
  assert.equal(calls, 2);
  for (const [text, reasonCode] of [
    ['a'.repeat(DLP_LIMITS.textBytes + 1), 'TEXT_TOO_LARGE'],
    ['a'.repeat(DLP_LIMITS.textBytes - 2) + 'あ', 'TEXT_TOO_LARGE'],
    ['a\uD800b', 'INVALID_TEXT'],
    ['a\uDC00', 'INVALID_TEXT'],
    ['a'.repeat(DLP_LIMITS.textBytes + 10) + '\uD800', 'TEXT_TOO_LARGE'], // the check stops at the limit; what follows is not read
    ['a'.repeat(DLP_LIMITS.textBytes - 1) + '\uD800', 'INVALID_TEXT'],
    [42, 'INVALID_TEXT'],
    [undefined, 'INVALID_TEXT'],
  ]) {
    const r = await scan(p, [d], text);
    assert.deepEqual([r.status, r.reasonCode, r.evidence.detectors[0].status], ['blocked', reasonCode, 'not_run']);
  }
  assert.equal(calls, 2, 'no detector ran');
  const many = (n) => finds('d1', () => Array.from({ length: n }, () => ['public.code', 0, 1]));
  assert.equal((await scan(p, [detector('d1', many(512))], 'abc')).status, 'allow');
  const over = await scan(p, [detector('d1', many(513))], 'abc');
  assert.deepEqual([over.status, over.reasonCode, over.evidence.findingCount], ['blocked', 'TOO_MANY_FINDINGS', 513]);
  // Over the limit across two detectors.
  const two = profile({ detectors: [['d1', true], ['d2', true]] });
  const split = await scan(two, [detector('d1', many(300)), detector('d2', finds('d2', () => Array.from({ length: 213 }, () => ['public.code', 0, 1])))], 'abc');
  assert.deepEqual([split.status, split.reasonCode], ['blocked', 'TOO_MANY_FINDINGS']);
});

test('at most two detectors run at a time; each gets the exact text and a frozen context without tenant, principal or resource', async () => {
  let running = 0;
  let max = 0;
  const seen = [];
  const slow = (id) => async (text, context, signal) => {
    running++;
    max = Math.max(max, running);
    seen.push([text, context, Object.isFrozen(context), typeof signal.addEventListener]);
    await new Promise((r) => setTimeout(r, 10));
    running--;
    return { status: 'ok', findings: [] };
  };
  const ids = ['d1', 'd2', 'd3', 'd4'];
  const r = await scan(profile({ detectors: ids.map((id) => [id, true]), direction: 'input' }), ids.map((id) => detector(id, slow(id))), 'x y');
  assert.equal(r.status, 'allow');
  assert.equal(max, 2);
  assert.deepEqual(seen.map(([t, c, frozen, l]) => [t, { ...c }, frozen, l]), ids.map(() => ['x y', { direction: 'input', profileId: 'test-profile' }, true, 'function']));
});

test('the deadline: a required detector still running when the host\'s signal times out blocks (timeout); an optional one is skipped; later detectors are not started; a late answer is discarded', async () => {
  const late = async () => { await new Promise((r) => setTimeout(r, 80)); return { status: 'ok', findings: [{ detectorId: 'opt', detectorVersion: '1', classification: 'secret.key', start: 0, end: 1 }] }; };
  let started = 0;
  const count = (fn) => (...a) => { started++; return fn(...a); };
  const req = await scan(profile({ detectors: [['a', true], ['b', true], ['c', true]] }), [detector('a', count(never)), detector('b', count(never)), detector('c', count(finds('c')))], 'abc', { signal: AbortSignal.timeout(30) });
  assert.deepEqual([req.status, req.reasonCode, req.evidence.detectors.map((d) => d.status)], ['blocked', 'DETECTOR_FAILED', ['timeout', 'timeout', 'timeout']]);
  assert.equal(started, 2, 'the third was never started');
  const opt = await scan(profile({ detectors: [['req', true], ['opt', false]] }), [detector('req', finds('req')), detector('opt', late)], 'abc', { signal: AbortSignal.timeout(30) });
  assert.deepEqual([opt.status, opt.text, [...opt.evidence.skipped], opt.evidence.detectors[1].status], ['allow', 'abc', ['opt'], 'timeout']);
  await new Promise((r) => setTimeout(r, 100)); // the late block finding arrives now and changes nothing
  assert.equal(opt.status, 'allow');
});

test('an answer that settles once the signal is aborted is discarded, even if the abort listener has not run', async () => {
  // A signal that turns aborted (a deadline) without calling its listeners yet.
  const signal = { aborted: false, reason: undefined, addEventListener() {}, removeEventListener() {} };
  const blockLate = async () => {
    await new Promise((r) => setTimeout(r, 5)); // after the scan waits on this answer
    signal.aborted = true;
    signal.reason = Object.assign(new Error('deadline'), { name: 'TimeoutError' });
    return { status: 'ok', findings: [] };
  };
  const r = await createScanner(profile({ detectors: [['d1', true]] }), [detector('d1', blockLate)]).scan('abc', { signal });
  assert.deepEqual([r.status, r.reasonCode, r.evidence.detectors[0].status], ['blocked', 'DETECTOR_FAILED', 'timeout']);
});

test('a cancel (an abort that is not a deadline) gives `aborted`: no text, whatever the detectors found', async () => {
  const ac = new AbortController();
  const p = createScanner(profile({ detectors: [['a', true]] }), [detector('a', never)]).scan('abc', { signal: ac.signal });
  ac.abort(new Error('client went away'));
  const r = await p;
  assert.deepEqual([r.status, r.reasonCode, 'text' in r, r.evidence.outcome, r.evidence.detectors[0].status], ['aborted', 'ABORTED', false, 'aborted', 'not_run']);
  const pre = new AbortController();
  pre.abort();
  let called = false;
  const r2 = await createScanner(profile({ detectors: [['a', true]] }), [detector('a', () => { called = true; return never(); })]).scan('abc', { signal: pre.signal });
  assert.deepEqual([r2.status, called], ['aborted', false]);
});

test('a cancel from the metrics port (host code) after the detectors answered still gives `aborted`: no text', async () => {
  for (const [found, before] of [[[], 'allow'], [[['contact.phone', 0, 3]], 'redact']]) {
    const ac = new AbortController();
    const events = [];
    const metrics = { increment(name, labels) { events.push(name); ac.abort(new Error('client went away')); } };
    const r = await createScanner(profile({ detectors: [['d1', true]] }), [detector('d1', finds('d1', () => found))], { metrics }).scan('abc-def', { signal: ac.signal });
    assert.deepEqual([r.status, r.reasonCode, 'text' in r, r.evidence.outcome, r.evidence.detectors[0].status], ['aborted', 'ABORTED', false, 'aborted', 'ok'], before);
    assert.deepEqual(events, ['dlp_result']);
  }
  // A block stays blocked (it returns no text either way).
  const ac = new AbortController();
  const metrics = { increment() { ac.abort(new Error('client went away')); } };
  const b = await createScanner(profile({ detectors: [['d1', true]] }), [detector('d1', finds('d1', () => [['secret.key', 0, 3]]))], { metrics }).scan('abc', { signal: ac.signal });
  assert.deepEqual([b.status, b.reasonCode, 'text' in b], ['blocked', 'BLOCK_FINDING', false]);
});

test('every abort listener the scan adds is removed when its detector settles', async () => {
  const added = [];
  let removed = 0;
  const signal = { aborted: false, reason: undefined, addEventListener: (t, l) => added.push(l), removeEventListener: () => { removed++; } };
  const ids = ['d1', 'd2', 'd3'];
  const r = await createScanner(profile({ detectors: ids.map((id) => [id, true]) }), ids.map((id) => detector(id, finds(id)))).scan('abc', { signal });
  assert.equal(r.status, 'allow');
  assert.equal(added.length, 3);
  assert.equal(removed, 3);
});

test('the scan requires the host\'s signal', async () => {
  const s = createScanner(profile(), [detector('d1', finds('d1'))]);
  await assert.rejects(s.scan('abc'), TypeError);
  await assert.rejects(s.scan('abc', { signal: {} }), TypeError);
});

test('metrics: a dlp_result per detector that ran and a protection_blocked per block, with fixed codes and the profile ID only; a port that throws or rejects changes nothing', async () => {
  const p = profile({ detectors: [['a', true], ['b', false]] });
  const ds = [detector('a', finds('a', () => [['secret.key', 0, 3]])), detector('b', answers({ status: 'error', code: SECRET }))];
  const m = recorder();
  const r = await scan(p, ds, `${SECRET} tail`, { metrics: m.port });
  assert.deepEqual([r.status, r.reasonCode], ['blocked', 'BLOCK_FINDING']);
  assert.deepEqual(m.events, [
    ['dlp_result', { detectorId: 'a', outcome: 'ok', profileId: 'test-profile' }],
    ['dlp_result', { detectorId: 'b', outcome: 'error', profileId: 'test-profile' }],
    ['protection_blocked', { reasonCode: 'BLOCK_FINDING', profileId: 'test-profile' }],
  ]);
  for (const o of [{ throws: true }, { rejects: true }]) {
    const f = recorder(o);
    const x = await scan(p, ds, `${SECRET} tail`, { metrics: f.port });
    assert.deepEqual([x.status, x.reasonCode], ['blocked', 'BLOCK_FINDING']);
    assert.equal(x.evidence.metricsErrors, o.throws ? 3 : 0);
  }
  assert.ok(!JSON.stringify(m.events).includes(SECRET));
});

test('results and evidence are frozen and hold no text, range, unknown classification or detector code', async () => {
  const r = await scan(profile({ detectors: [['a', true], ['b', false]] }),
    [detector('a', finds('a', (t) => [['contact.phone', 0, 4]])), detector('b', answers({ status: 'unsupported', code: SECRET }))], `${SECRET}!`);
  assert.equal(r.status, 'redact');
  assert.ok(Object.isFrozen(r) && Object.isFrozen(r.evidence) && Object.isFrozen(r.evidence.detectors) && Object.isFrozen(r.evidence.effects));
  const e = JSON.stringify(r.evidence);
  assert.ok(!e.includes(SECRET) && !e.includes('SYNT') && !/"start"|"end"/.test(e));
  assert.deepEqual(Object.keys(r.evidence).sort(), ['detectorVersions', 'detectors', 'direction', 'effects', 'findingCount', 'metricsErrors', 'outcome', 'profileId', 'redactedRanges', 'revision', 'skipped']);
});
