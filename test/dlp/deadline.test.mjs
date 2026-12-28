// D2-03b: deadlines and listeners with real AbortSignals and the fixed detectors (L04; 04 §5;
// ADR-008, ADR-049). The scanner's own tests use stand-in signals; these use the platform's.
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { compileDlpProfile, createScanner } from '@accesskit-js/dlp';
import { referenceSetup } from './evaluate.mjs';

/** `p`, or an assertion failure after `ms` (a scan that ignores its deadline fails the test, never hangs it). */
const within = (p, ms) => {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new assert.AssertionError({ message: `no result within ${ms} ms` })), ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
};

const hung = (id, required) => ({
  spec: { id, version: '1', required },
  detector: Object.freeze({ id, version: '1', port: Object.freeze({ detect: () => new Promise(() => {}) }) }),
});
const profileWith = (extra) => {
  const r = compileDlpProfile({
    profileId: 'deadline-test', revision: 1, direction: 'output',
    detectors: [{ id: 'email', version: '1', required: true }, extra.spec],
    classifications: { 'contact.email': 'redact' }, mask: '[REDACTED]',
  });
  assert.equal(r.status, 'ok');
  return r.profile;
};

test('L04: a required detector that never answers is blocked (timeout) at the request deadline; no listener stays on the signal', async (t) => {
  const keep = setInterval(() => {}, 1000); // AbortSignal.timeout does not keep the process alive
  t.after(() => clearInterval(keep));
  const { detectors } = referenceSetup();
  const h = hung('hang', true);
  const scanner = createScanner(profileWith(h), [detectors.find((d) => d.id === 'email'), h.detector]);
  const signal = AbortSignal.timeout(50);
  const started = performance.now();
  const r = await within(scanner.scan('mail taro@example.com', { signal }), 2000);
  const ms = performance.now() - started;
  assert.deepEqual([r.status, r.reasonCode, r.evidence.detectors.map((d) => d.status)], ['blocked', 'DETECTOR_FAILED', ['ok', 'timeout']]);
  assert.ok(!('text' in r));
  assert.ok(ms >= 45 && ms < 1000, `${ms} ms`);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('L04: an optional detector that never answers is skipped at the deadline; the required one\'s redaction is delivered', async (t) => {
  const keep = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keep));
  const { detectors } = referenceSetup();
  const h = hung('slow', false);
  const scanner = createScanner(profileWith(h), [detectors.find((d) => d.id === 'email'), h.detector]);
  const signal = AbortSignal.timeout(50);
  const r = await within(scanner.scan('mail taro@example.com', { signal }), 2000);
  assert.deepEqual([r.status, r.text, [...r.evidence.skipped], r.evidence.detectors[1].status], ['redact', 'mail [REDACTED]', ['slow'], 'timeout']);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('L04: many scans under one request signal (a list page) leave no listener on it after each scan', async () => {
  const { scanner } = referenceSetup();
  const controller = new AbortController();
  const signal = controller.signal;
  const field = 'Contact taro.yamada@example.com or 03-1234-5678. '.repeat(40);
  for (let i = 0; i < 400; i++) {
    const r = await scanner.scan(field, { signal });
    assert.equal(r.status, 'redact');
    assert.equal(getEventListeners(signal, 'abort').length, 0);
  }
  assert.equal(signal.aborted, false);
});
