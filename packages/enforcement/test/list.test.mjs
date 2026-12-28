// listPresenterOf (I3-04d; DOC-11 (b), ADR-055 amendment): the presenter of a list page. Each row
// goes through the same protection, output DLP and seal as a single read (enforceRead) and gives the
// same bytes; one DLP budget per request (04 §5); shownFields leaves out what the profile removes,
// masks or blocks; a refusal carries a stage and a code only (INV-14). Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authorize, compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { compileProtectionProfile } from '@accesskit-js/protector-json';
import { compileDlpProfile, createScanner } from '@accesskit-js/dlp';
import { enforceRead, listPresenterOf } from '@accesskit-js/enforcement';
import { typedCatalog, typedCatalogRef, typedPolicy, typedPolicyRef } from '../../../test/support/typed-catalog.mjs';

const compiled = (() => {
  const r = compilePolicy(typedPolicy, typedPolicyRef, typedCatalog, typedCatalogRef, createCaslProvider());
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.compiled;
})();
const protectionOf = (rules = [], mask) => {
  const r = compileProtectionProfile(compiled, { profileId: 'ticket-read', revision: 1, resourceType: 'Ticket', action: 'read', rules, ...(mask === undefined ? {} : { mask }) });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.protection;
};
const protection = protectionOf();

const PHONE = '555-0100';
const SECRET = 'SYNTH-KEY-0000';
const principal = Object.freeze({ id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: Object.freeze(['agent']), accessEpoch: 'e1' });
const resourceOf = (id, version = '7') => ({ type: 'Ticket', id, tenantId: 'org-a', version, attributes: { ownerId: 'u-emp', restricted: false, status: 'open', priority: 2 } });
const valuesOf = (id, o = {}) => ({ id, title: 'Printer on fire', status: 'open', internalNote: `call ${PHONE} now`, priority: 2, escalated: false, ...o });
const decisionOf = (id, version = '7') => authorize(compiled, { principal, resource: resourceOf(id, version), action: 'read', expectedAccessEpoch: 'e1' });
const sourceOf = (id, values = valuesOf(id), version = '7') => ({ type: 'Ticket', id, tenantId: 'org-a', version, values });
const bytesOf = (response) => Buffer.from(response.copyBytes()).toString();

const CLASSES = { 'contact.phone': 'redact', 'secret.key': 'block' };
const finder = (id, needle, classification, seen = []) => ({
  id, version: '1', port: {
    detect: async (text) => {
      seen.push(text);
      const findings = [];
      for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
        findings.push({ detectorId: id, detectorVersion: '1', classification, start: at, end: at + needle.length });
      }
      return { status: 'ok', findings };
    },
  },
});
const scannerOf = (detectors) => {
  const r = compileDlpProfile({ profileId: 'ticket-output', revision: 1, direction: 'output', detectors: detectors.map((d) => ({ id: d.id, version: '1', required: true })), classifications: CLASSES, mask: '[REDACTED]' });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return createScanner(r.profile, detectors);
};
const live = () => new AbortController().signal;

test('listPresenterOf: a row presented gives the same sealed bytes as enforceRead on that row (with and without output DLP)', async () => {
  for (const dlp of [undefined, () => scannerOf([finder('d', PHONE, 'contact.phone')])]) {
    // Without DLP the note is masked; with it, the scan redacts the phone number in the note.
    const masked = dlp === undefined ? protectionOf([{ field: 'priority', effect: 'remove' }, { field: 'internalNote', effect: 'mask' }], '[masked]') : protectionOf([{ field: 'priority', effect: 'remove' }]);
    const presenter = listPresenterOf({ protection: masked, ...(dlp === undefined ? {} : { dlp: dlp(), signal: live() }) });
    const p = await presenter.present({ decision: decisionOf('t-1'), source: sourceOf('t-1') });
    assert.equal(p.status, 'deliver', JSON.stringify(p));
    assert.ok(Object.isFrozen(p));
    const r = await enforceRead({
      compiled, protection: masked, resourceId: 't-1', principal, expectedAccessEpoch: 'e1',
      ...(dlp === undefined ? {} : { dlp: dlp(), signal: live() }),
      load: async () => ({ resource: resourceOf('t-1'), values: valuesOf('t-1') }),
    });
    assert.equal(r.status, 'deliver');
    assert.equal(bytesOf(p.item), bytesOf(r.response));
    assert.deepEqual(p.item.evidence, r.response.evidence);
    if (dlp !== undefined) {
      assert.equal(JSON.parse(bytesOf(p.item)).internalNote, 'call [REDACTED] now');
      assert.deepEqual([p.dlp.outcome, p.dlp.redactedRanges], [r.evidence.dlp.outcome, r.evidence.dlp.redactedRanges]);
    } else {
      assert.ok(!('dlp' in p));
    }
  }
});

test('listPresenterOf: shownFields are the protected output schema\'s fields without a fixed value (removed, masked and blocked left out)', () => {
  assert.deepEqual([...listPresenterOf({ protection }).shownFields].sort(), ['escalated', 'id', 'internalNote', 'priority', 'status', 'title']);
  const p = listPresenterOf({ protection: protectionOf([{ field: 'internalNote', effect: 'mask' }, { field: 'priority', effect: 'remove' }, { field: 'escalated', effect: 'block' }], '[masked]') });
  assert.deepEqual([...p.shownFields].sort(), ['id', 'status', 'title']);
  assert.ok(Object.isFrozen(p) && Object.isFrozen(p.shownFields));
  assert.ok(!('signal' in p), 'no signal given, none shown');
  const signal = live();
  assert.equal(listPresenterOf({ protection, signal }).signal, signal);
});

test('listPresenterOf: refusals carry the stage and a code only (a decision of another row, a block finding, a blocked field)', async () => {
  const presenter = listPresenterOf({ protection, dlp: scannerOf([finder('d', SECRET, 'secret.key')]), signal: live() });
  // The decision was made for another row, or another version of it.
  assert.deepEqual(await presenter.present({ decision: decisionOf('t-2'), source: sourceOf('t-1') }), { status: 'refuse', stage: 'protect', reasonCode: 'BINDING_MISMATCH' });
  assert.deepEqual(await presenter.present({ decision: decisionOf('t-1', '8'), source: sourceOf('t-1') }), { status: 'refuse', stage: 'protect', reasonCode: 'BINDING_MISMATCH' });
  // A value of the wrong type.
  assert.equal((await presenter.present({ decision: decisionOf('t-1'), source: sourceOf('t-1', valuesOf('t-1', { priority: '2' })) })).reasonCode, 'INVALID_SOURCE');
  // A block finding: nothing of the text in the refusal.
  const b = await presenter.present({ decision: decisionOf('t-1'), source: sourceOf('t-1', valuesOf('t-1', { internalNote: `key ${SECRET}` })) });
  assert.deepEqual([b.status, b.stage, b.reasonCode, b.dlp.outcome], ['refuse', 'dlp_output', 'BLOCK_FINDING', 'blocked']);
  assert.ok(!JSON.stringify(b).includes(SECRET));
  // A field the profile blocks: the whole row is refused at protect.
  const blocking = listPresenterOf({ protection: protectionOf([{ field: 'escalated', effect: 'block' }]) });
  assert.equal((await blocking.present({ decision: decisionOf('t-1'), source: sourceOf('t-1') })).reasonCode, 'BLOCKED_FIELD');
  // Never throws: a malformed input is HOST_ERROR.
  for (const input of [undefined, null, { get decision() { throw new Error('getter'); } }]) {
    assert.deepEqual(await presenter.present(input), { status: 'refuse', stage: 'protect', reasonCode: 'HOST_ERROR' });
  }
});

test('listPresenterOf: one DLP budget per presenter (04 §5 per request): the rows of a page share 64 KiB of text', async () => {
  const seen = [];
  const presenter = listPresenterOf({ protection, dlp: scannerOf([finder('d', 'NOT-THERE', 'secret.key', seen)]), signal: live() });
  const long = 'x'.repeat(30 * 1024);
  const first = await presenter.present({ decision: decisionOf('t-1'), source: sourceOf('t-1', valuesOf('t-1', { internalNote: long })) });
  const second = await presenter.present({ decision: decisionOf('t-2'), source: sourceOf('t-2', valuesOf('t-2', { internalNote: long })) });
  assert.deepEqual([first.status, second.status], ['deliver', 'deliver']);
  const third = await presenter.present({ decision: decisionOf('t-3'), source: sourceOf('t-3', valuesOf('t-3', { internalNote: long })) });
  assert.deepEqual([third.status, third.stage, third.reasonCode], ['refuse', 'dlp_output', 'TEXT_TOO_LARGE']);
  assert.equal(seen.filter((t) => t === long).length, 2, 'the third long text never reached the detector');
  // A new presenter (a new request) has its own budget.
  const again = listPresenterOf({ protection, dlp: scannerOf([finder('d', 'NOT-THERE', 'secret.key')]), signal: live() });
  assert.equal((await again.present({ decision: decisionOf('t-3'), source: sourceOf('t-3', valuesOf('t-3', { internalNote: long })) })).status, 'deliver');
});

test('listPresenterOf: an aborted signal refuses (ABORTED, DEADLINE_EXCEEDED); a scan never answering is cut by the signal', async () => {
  const aborted = new AbortController();
  aborted.abort();
  const p = listPresenterOf({ protection, signal: aborted.signal });
  assert.deepEqual(await p.present({ decision: decisionOf('t-1'), source: sourceOf('t-1') }), { status: 'refuse', stage: 'protect', reasonCode: 'ABORTED' });
  const timeout = new AbortController();
  timeout.abort(new DOMException('deadline', 'TimeoutError'));
  const t = listPresenterOf({ protection, dlp: scannerOf([finder('d', PHONE, 'contact.phone')]), signal: timeout.signal });
  assert.deepEqual(await t.present({ decision: decisionOf('t-1'), source: sourceOf('t-1') }), { status: 'refuse', stage: 'dlp_output', reasonCode: 'DEADLINE_EXCEEDED' });
  const stuck = new AbortController();
  const never = { id: 'd', version: '1', port: { detect: () => new Promise(() => {}) } };
  const s = listPresenterOf({ protection, dlp: scannerOf([never]), signal: stuck.signal });
  const pending = s.present({ decision: decisionOf('t-1'), source: sourceOf('t-1') });
  setTimeout(() => stuck.abort(), 10);
  assert.deepEqual(await pending, { status: 'refuse', stage: 'dlp_output', reasonCode: 'ABORTED' });
});

test('listPresenterOf: a malformed plan is a TypeError (no protection, a scanner without a signal or of the input direction)', () => {
  for (const plan of [undefined, null, {}, { protection: {} }, { protection, signal: 'deadline' }, { protection, dlp: scannerOf([finder('d', PHONE, 'contact.phone')]) }, { protection, dlp: {}, signal: live() }]) {
    assert.throws(() => listPresenterOf(plan), TypeError, String(plan && Object.keys(plan)));
  }
  const input = compileDlpProfile({ profileId: 'in', revision: 1, direction: 'input', detectors: [{ id: 'd', version: '1', required: true }], classifications: CLASSES, mask: '[REDACTED]' });
  assert.throws(() => listPresenterOf({ protection, dlp: createScanner(input.profile, [finder('d', PHONE, 'contact.phone')]), signal: live() }), TypeError);
});
