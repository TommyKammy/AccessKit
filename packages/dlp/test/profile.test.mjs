// D2-01 (04 §3 policy; ADR-049 §2): the DLP profile is checked as plain JSON and compiled; a scanner
// takes only a compiled profile and exactly the detectors it names, with the same versions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { params } from '../../../test/support/runs.mjs';
import { compileDlpProfile, createScanner, DLP_LIMITS } from '@accesskit-js/dlp';
import { profileDoc, profile, detector, finds } from './support.mjs';

test('a valid profile compiles into a frozen profile; its classifications have their effects and nothing else', () => {
  const r = compileDlpProfile(profileDoc({ detectors: [['secrets', true], ['phone', false]] }));
  assert.equal(r.status, 'ok');
  const p = r.profile;
  assert.ok(Object.isFrozen(r) && Object.isFrozen(p) && Object.isFrozen(p.detectors) && p.detectors.every(Object.isFrozen));
  assert.deepEqual([p.profileId, p.revision, p.direction, p.mask], ['test-profile', 1, 'output', '[REDACTED]']);
  assert.deepEqual(p.detectors.map((d) => ({ ...d })), [{ id: 'secrets', version: '1', required: true }, { id: 'phone', version: '1', required: false }]);
  assert.deepEqual(['secret.key', 'contact.phone', 'public.code', 'unknown.kind', 'toString', '__proto__'].map((c) => p.effectOf(c)), ['block', 'redact', 'allow', undefined, undefined, undefined]);
  assert.deepEqual({ ...DLP_LIMITS }, { textBytes: 65536, findings: 512, detectors: 4, concurrency: 2, classifications: 64, maskLength: 32 });
});

test('an invalid profile is refused with the path of the first problem; nothing is partly compiled', () => {
  const base = () => profileDoc({ detectors: [['d1', true]] });
  const getter = base();
  Object.defineProperty(getter, 'mask', { get: () => 'x', enumerable: true });
  class Doc {}
  const cases = [
    [null, ''],
    [[], ''],
    [Object.assign(new Doc(), base()), ''],
    [{ ...base(), extra: 1 }, ''],
    [(() => { const d = base(); delete d.mask; return d; })(), ''],
    [{ ...base(), profileId: '' }, '/profileId'],
    [{ ...base(), profileId: 'a b' }, '/profileId'],
    [{ ...base(), revision: 0 }, '/revision'],
    [{ ...base(), revision: 1.5 }, '/revision'],
    [{ ...base(), revision: '1' }, '/revision'],
    [{ ...base(), direction: 'both' }, '/direction'],
    [{ ...base(), detectors: [] }, '/detectors'],
    [{ ...base(), detectors: Array.from({ length: 5 }, (_, i) => ({ id: `d${i}`, version: '1', required: true })) }, '/detectors'],
    [{ ...base(), detectors: [{ id: 'd1', version: '1', required: true }, { id: 'd1', version: '2', required: false }] }, '/detectors/1/id'],
    [{ ...base(), detectors: [{ id: 'd1', version: '1' }] }, '/detectors/0'],
    [{ ...base(), detectors: [{ id: 'd1', version: '1', required: 'yes' }] }, '/detectors/0/required'],
    [{ ...base(), detectors: [{ id: 'd1', version: '', required: true }] }, '/detectors/0/version'],
    [{ ...base(), classifications: {} }, '/classifications'],
    [{ ...base(), classifications: { 'Secret.Key': 'block' } }, '/classifications'],
    [{ ...base(), classifications: { 'secret.key': 'review' } }, '/classifications/secret.key'],
    [{ ...base(), classifications: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`c${i}`, 'block'])) }, '/classifications'],
    [{ ...base(), mask: 'x'.repeat(33) }, '/mask'],
    [{ ...base(), mask: '■' }, '/mask'],
    [{ ...base(), mask: 'a\nb' }, '/mask'],
    [getter, '/mask'],
  ];
  for (const [doc, path] of cases) {
    const r = compileDlpProfile(doc);
    assert.deepEqual({ ...r }, { status: 'error', code: 'INVALID_PROFILE', path }, JSON.stringify(doc));
  }
  // The mask is never empty (a redaction stays visible); 4 detectors and 64 classifications are allowed.
  assert.deepEqual({ ...compileDlpProfile({ ...base(), mask: '' }) }, { status: 'error', code: 'INVALID_PROFILE', path: '/mask' });
  assert.equal(compileDlpProfile({ ...base(), detectors: Array.from({ length: 4 }, (_, i) => ({ id: `d${i}`, version: '1', required: true })) }).status, 'ok');
  assert.equal(compileDlpProfile({ ...base(), classifications: Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`c${i}`, 'allow'])) }).status, 'ok');
});

test('compileDlpProfile never throws, whatever it is given', () => {
  fc.assert(fc.property(fc.anything({ withNullPrototype: true, withObjectString: true }), (v) => ['ok', 'error'].includes(compileDlpProfile(v).status)), params(100));
  const hostile = new Proxy({}, { ownKeys() { throw new Error('boom'); }, getPrototypeOf: () => Object.prototype });
  assert.equal(compileDlpProfile(hostile).status, 'error');
});

test('a scanner takes only a compiled profile and exactly its detectors, each with the same ID and version', () => {
  const p = profile({ detectors: [['d1', true], ['d2', false]] });
  const d1 = detector('d1', finds('d1'));
  const d2 = detector('d2', finds('d2'));
  assert.doesNotThrow(() => createScanner(p, [d2, d1]));
  const doc = profileDoc({ detectors: [['d1', true], ['d2', false]] });
  const bad = [
    () => createScanner(doc, [d1, d2]), // not compiled
    () => createScanner({ ...p }, [d1, d2]), // a copy is not the compiled profile
    () => createScanner(p, [d1]), // missing
    () => createScanner(p, [d1, d2, detector('d3', finds('d3'))]), // extra
    () => createScanner(p, [d1, detector('d2', finds('d2'), '2')]), // other version
    () => createScanner(p, [d1, { id: 'd2', version: '1', port: {} }]), // no detect
    () => createScanner(p, [d1, d2], { metrics: {} }),
  ];
  for (const f of bad) assert.throws(f, TypeError);
});
