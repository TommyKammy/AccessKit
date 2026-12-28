// draftRead and sealDraft (D2-01b; 04 §4 F-H; ADR-026, ADR-050; INV-09, INV-10; S11): the read in two
// steps so that output DLP can redact string fields between them. The draft holds a copy taken with
// the decision; the seal applies only checked ranges of the draft's own string fields, replaced by a
// fixed mask, and never a range in a field a write action accepts. Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { draftRead, sealDraft } from '../dist/protect.js';
import fc from 'fast-check';
import { params } from '../../../test/support/runs.mjs';
import { authorize, compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { compileProtectionProfile, MAX_DETECTOR_VERSIONS, protectRead } from '@accesskit-js/protector-json';
import { typedCatalog, typedCatalogRef, typedPolicy, typedPolicyRef } from '../../../test/support/typed-catalog.mjs';

const compiled = (() => {
  const r = compilePolicy(typedPolicy, typedPolicyRef, typedCatalog, typedCatalogRef, createCaslProvider());
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.compiled;
})();
const principal = (id, roles) => ({ id, kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles, accessEpoch: 'e1' });
const RESOURCE = Object.freeze({ type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', attributes: { ownerId: 'u-emp', restricted: false, status: 'open', priority: 2 } });
const agent = authorize(compiled, { principal: principal('u-agent', ['agent']), resource: RESOURCE, action: 'read', expectedAccessEpoch: 'e1' });
const VALUES = Object.freeze({ id: 't-1', title: 'Printer on fire', status: 'open', internalNote: 'call 555-0100 now', priority: 2, escalated: false, secretKey: 'KEY-SECRET' });
const source = (values = VALUES) => ({ type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', values: { ...values } });
const protect = (rules = [], mask) => {
  const r = compileProtectionProfile(compiled, { profileId: 'ticket-read', revision: 3, resourceType: 'Ticket', action: 'read', ...(mask ? { mask } : {}), rules });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.protection;
};
const protection = protect();
const bodyOf = (r) => {
  assert.equal(r.status, 'protected', JSON.stringify(r));
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(r.response.copyBytes()));
};
const draftOf = (p = protection, values = VALUES) => {
  const r = draftRead(p, agent, source(values));
  assert.equal(r.status, 'draft', JSON.stringify(r));
  return r;
};
const detection = (redactions = [], o = {}) => ({ mask: '[REDACTED]', redactions, detectorVersions: ['phone@1'], findingCount: redactions.length, ...o });

test('a draft lists the string fields output DLP may scan (values after the profile; masked and removed fields are not there) and which are writable', () => {
  const { draft, fields } = draftOf(protect([{ field: 'internalNote', effect: 'remove' }, { field: 'status', effect: 'remove' }]));
  assert.ok(Object.isFrozen(draft) && Object.isFrozen(fields) && fields.every(Object.isFrozen));
  assert.deepEqual({ ...draft }, { profileId: 'ticket-read', revision: 3 });
  assert.deepEqual(fields.map((f) => ({ ...f })), [{ field: 'id', text: 't-1', writable: false }, { field: 'title', text: 'Printer on fire', writable: true }]);
  // A field the profile masks holds the fixed mask: nothing to scan.
  const masked = draftOf(protect([{ field: 'internalNote', effect: 'mask' }], '***'));
  assert.ok(!masked.fields.some((f) => f.field === 'internalNote'));
  // Numbers and booleans are never scanned.
  assert.ok(!draftOf().fields.some((f) => ['priority', 'escalated'].includes(f.field)));
});

test('the draft is a copy taken with the decision: a later change of the row does not reach the seal', () => {
  const values = { ...VALUES };
  const r = draftRead(protection, agent, { type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', values });
  values.internalNote = 'changed after the draft';
  assert.equal(bodyOf(sealDraft(r.draft)).internalNote, 'call 555-0100 now');
});

test('protectRead is draftRead then sealDraft with no detection: the same bytes and evidence', () => {
  const p = protect([{ field: 'internalNote', effect: 'mask' }], '***');
  const a = protectRead(p, agent, source());
  const b = sealDraft(draftOf(p).draft);
  assert.deepEqual(Buffer.from(a.response.copyBytes()), Buffer.from(b.response.copyBytes()));
  assert.deepEqual({ ...a.response.evidence }, { ...b.response.evidence });
});

test('sealDraft replaces each checked range of a non-writable string field by the mask; the evidence has the detectors and the count, and says redact', () => {
  const { draft } = draftOf();
  const r = sealDraft(draft, detection([{ field: 'internalNote', ranges: [[5, 13]] }], { detectorVersions: ['phone@1', 'secrets@2'], findingCount: 3 }));
  const body = bodyOf(r);
  assert.equal(body.internalNote, 'call [REDACTED] now');
  assert.equal(body.title, 'Printer on fire');
  assert.deepEqual({ ...r.response.evidence, detectorVersions: [...r.response.evidence.detectorVersions] },
    { profileId: 'ticket-read', revision: 3, outcome: 'redact', detectorVersions: ['phone@1', 'secrets@2'], findingCount: 3 });
  assert.ok(Object.isFrozen(r.response.evidence.detectorVersions));
  // Several ranges (touching ones too), in order.
  assert.equal(bodyOf(sealDraft(draft, detection([{ field: 'internalNote', ranges: [[0, 4], [4, 5], [14, 17]] }]))).internalNote, '[REDACTED][REDACTED]555-0100 [REDACTED]');
  // A detection with nothing to redact: allow, with the detectors that ran.
  const clean = sealDraft(draft, detection([], { findingCount: 0 }));
  assert.deepEqual([clean.response.evidence.outcome, [...clean.response.evidence.detectorVersions]], ['allow', ['phone@1']]);
});

test('a redaction in a field a write action accepts blocks the whole response (REDACT_WRITABLE), as a profile mask may not apply there', () => {
  const { draft } = draftOf();
  assert.deepEqual({ ...sealDraft(draft, detection([{ field: 'internalNote', ranges: [[0, 1]] }, { field: 'title', ranges: [[0, 7]] }])) }, { status: 'blocked', reasonCode: 'REDACT_WRITABLE' });
});

test('S11: a detection that is not plain data naming the draft\'s string fields with valid ranges is INVALID_DETECTION; nothing is partly applied', () => {
  const p = protect([{ field: 'id', effect: 'mask' }], '***');
  const { draft } = draftOf(p, { ...VALUES, internalNote: 'a😀b' });
  const note = (ranges) => detection([{ field: 'internalNote', ranges }]);
  const getter = detection();
  Object.defineProperty(getter, 'mask', { get: () => '[X]', enumerable: true });
  class D {}
  const cases = [
    null, 'x', [], Object.assign(new D(), detection()), getter,
    { ...detection(), extra: 1 }, (() => { const d = detection(); delete d.findingCount; return d; })(),
    detection([], { mask: '' }), detection([], { mask: 'x'.repeat(65) }), detection([], { mask: '\uD800' }), detection([], { mask: 1 }),
    detection([], { findingCount: -1 }), detection([], { findingCount: 1.5 }), detection([], { findingCount: '1' }),
    detection([], { detectorVersions: 'phone@1' }), detection([], { detectorVersions: [''] }), detection([], { detectorVersions: [1] }),
    detection([], { detectorVersions: Array.from({ length: MAX_DETECTOR_VERSIONS + 1 }, (_, i) => `d${i}@1`) }),
    detection([], { redactions: {} }),
    detection([{ field: 'nope', ranges: [[0, 1]] }]), // not a field of the draft
    detection([{ field: 'priority', ranges: [[0, 1]] }]), // not a string
    detection([{ field: 'id', ranges: [[0, 1]] }]), // the profile masks it
    detection([{ field: 'secretKey', ranges: [[0, 1]] }]), // never disclosed (hard-prohibited)
    detection([{ field: 'internalNote', ranges: [[0, 1]] }, { field: 'internalNote', ranges: [[2, 3]] }]), // twice
    detection([{ field: 'internalNote', ranges: [[0, 1]], extra: 1 }]),
    detection([{ field: 'internalNote' }]),
    note([]), note([[0]]), note([[0, 1, 2]]), note([[1, 1]]), note([[2, 1]]), note([[-1, 1]]), note([[0, 5]]), note([[0, 1.5]]), note([['0', 1]]),
    note([[2, 3], [0, 1]]), // not sorted
    note([[0, 3], [2, 4]]), // overlapping
    note([[0, 2]]), note([[2, 4]]), // inside the surrogate pair of 😀 (offsets 1-3)
    note({ 0: [0, 1], length: 1 }),
  ];
  for (const c of cases) assert.deepEqual({ ...sealDraft(draft, c) }, { status: 'error', reasonCode: 'INVALID_DETECTION' }, JSON.stringify(c));
  // A whole pair is fine.
  assert.equal(bodyOf(sealDraft(draft, note([[1, 3]]))).internalNote, 'a[REDACTED]b');
  // A detector version entry is at most `<128>@<128>` (257 characters).
  const longest = `${'d'.repeat(128)}@${'v'.repeat(128)}`;
  assert.equal(sealDraft(draft, detection([], { detectorVersions: [longest] })).status, 'protected');
  assert.deepEqual({ ...sealDraft(draft, detection([], { detectorVersions: [`${longest}v`] })) }, { status: 'error', reasonCode: 'INVALID_DETECTION' });
  // A hostile object never makes sealDraft throw.
  const hostile = new Proxy({}, { ownKeys() { throw new Error('boom'); }, getPrototypeOf: () => Object.prototype });
  assert.deepEqual({ ...sealDraft(draft, hostile) }, { status: 'error', reasonCode: 'INVALID_DETECTION' });
});

test('sealDraft takes only a draft of draftRead, and keeps the byte limit after redaction', () => {
  for (const d of [undefined, null, {}, { profileId: 'ticket-read', revision: 3 }]) assert.deepEqual({ ...sealDraft(d) }, { status: 'error', reasonCode: 'INVALID_DRAFT' });
  const r = compileProtectionProfile(compiled, { profileId: 'ticket-read', revision: 3, resourceType: 'Ticket', action: 'read', rules: [] }, { maxOutputBytes: 160 });
  const small = r.protection;
  const { draft } = draftOf(small, { ...VALUES, internalNote: 'x'.repeat(30) });
  assert.equal(sealDraft(draft).status, 'protected');
  // A longer mask in many ranges pushes it over: refused, nothing truncated.
  const ranges = Array.from({ length: 15 }, (_, i) => [i * 2, i * 2 + 1]);
  assert.deepEqual({ ...sealDraft(draft, detection([{ field: 'internalNote', ranges }])) }, { status: 'error', reasonCode: 'LIMIT_EXCEEDED' });
});

test('property: the sealed text of a field is its draft text with exactly the given ranges replaced by the mask', () => {
  fc.assert(fc.property(
    fc.string({ unit: 'grapheme', minLength: 1, maxLength: 40 }),
    fc.array(fc.tuple(fc.nat(), fc.nat()), { maxLength: 6 }),
    (text, raw) => {
      // Ranges on code point boundaries, sorted and not overlapping.
      const cuts = [...new Set(raw.flat().map((n) => n % (text.length + 1)))].sort((a, b) => a - b)
        .filter((i) => !(i > 0 && i < text.length && /[\uDC00-\uDFFF]/.test(text[i]) && /[\uD800-\uDBFF]/.test(text[i - 1])));
      const ranges = [];
      for (let i = 0; i + 1 < cuts.length; i += 2) ranges.push([cuts[i], cuts[i + 1]]);
      const { draft } = draftOf(protection, { ...VALUES, internalNote: text });
      const r = sealDraft(draft, detection(ranges.length === 0 ? [] : [{ field: 'internalNote', ranges }]));
      let expected = '';
      let at = 0;
      for (const [s, e] of ranges) {
        expected += text.slice(at, s) + '[REDACTED]';
        at = e;
      }
      expected += text.slice(at);
      return bodyOf(r).internalNote === expected && r.response.evidence.outcome === (ranges.length === 0 ? 'allow' : 'redact');
    },
  ), params(300));
});

test('inspection sees frozen projected strings only and seals a single snapshot', async () => {
  const row = source();
  const pending = protectRead(protect([{ field: 'status', effect: 'remove' }]), agent, row, async (fields) => {
    assert.ok(Object.isFrozen(fields));
    for (const f of fields) {
      assert.ok(Object.isFrozen(f));
      assert.deepEqual(Object.keys(f), ['field', 'text']);
      assert.equal(typeof f.text, 'string');
      assert.ok(!['status', 'secretKey'].includes(f.field));
    }
    await Promise.resolve();
    assert.equal(fields.find(f => f.field === 'internalNote').text, VALUES.internalNote);
    return detection([{ field: 'internalNote', ranges: [[5, 13]] }]);
  });
  row.values.internalNote = 'changed';
  row.values.title = 'changed';
  const result = await pending;
  const body = bodyOf(result);
  assert.equal(body.internalNote, 'call [REDACTED] now');
  assert.equal(body.title, VALUES.title);
  assert.ok(!('status' in body));
  const bytes = result.response.copyBytes();
  bytes.fill(0);
  assert.deepEqual(bodyOf(result), body);
});

test('inspection failure never issues bytes or accepts a rewritten payload', async () => {
  for (const inspect of [
    undefined, null, async () => undefined, async () => { throw new Error('unavailable'); },
    async () => detection([], { body: 'replacement' }),
    async () => detection([{ field: 'secretKey', ranges: [[0, 1]] }]),
    async () => detection([{ field: 'internalNote', ranges: [[0, 500]] }]),
  ]) {
    const result = await protectRead(protection, agent, source(), inspect);
    assert.deepEqual(result, { status: 'error', reasonCode: 'INVALID_DETECTION' });
  }
  const blocked = await protectRead(protection, agent, source(), async () =>
    detection([{ field: 'title', ranges: [[0, 1]] }]));
  assert.deepEqual(blocked, { status: 'blocked', reasonCode: 'REDACT_WRITABLE' });
  let calls = 0;
  const invalid = await protectRead(protection, agent, { ...source(), id: 'other' }, async () => { calls++; return detection(); });
  assert.equal(invalid.status, 'error');
  assert.equal(calls, 0);
});
