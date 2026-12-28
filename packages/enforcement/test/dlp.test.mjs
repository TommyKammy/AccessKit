// DLP in the enforcement composition (D2-01b; 04 §4 D and G; ADR-008, ADR-049, ADR-050; INV-16;
// acceptance L01, L02 on the read path, the write's input and the write's response). The three
// paths of ADR-008: no DLP (unchanged), optional detectors (a failure is skipped and recorded) and
// required detectors (a failure refuses). Output DLP redacts only the draft's own copy; input DLP
// never changes what the commit gets. Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { params } from '../../../test/support/runs.mjs';
import { compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { compileProtectionProfile } from '@accesskit-js/protector-json';
import { compileDlpProfile, createScanner } from '@accesskit-js/dlp';
import { enforceRead, enforceWrite } from '@accesskit-js/enforcement';
import { typedCatalog, typedCatalogRef, typedPolicy, typedPolicyRef } from '../../../test/support/typed-catalog.mjs';
import { writeCatalog, writeCatalogRef, writePolicy, writePolicyRef } from '../../../test/support/write-catalog.mjs';

const bare = ({ evidence, ...rest }) => rest;
const compileOk = (policy, policyRef, catalog, catalogRef) => {
  const r = compilePolicy(policy, policyRef, catalog, catalogRef, createCaslProvider());
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.compiled;
};
const protectOk = (compiled, rules = []) => {
  const r = compileProtectionProfile(compiled, { profileId: 'ticket-read', revision: 1, resourceType: 'Ticket', action: 'read', rules });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.protection;
};
const compiled = compileOk(typedPolicy, typedPolicyRef, typedCatalog, typedCatalogRef);
const protection = protectOk(compiled);

const PHONE = '555-0100';
const SECRET = 'SYNTH-KEY-0000';
const principal = (id, roles, epoch = 'e1') => ({ id, kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles, accessEpoch: epoch });
const RESOURCE = Object.freeze({ type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', attributes: { ownerId: 'u-emp', restricted: false, status: 'open', priority: 2 } });
const VALUES = Object.freeze({ id: 't-1', title: 'Printer on fire', status: 'open', internalNote: `call ${PHONE} now`, priority: 2, escalated: false, secretKey: 'KEY-SECRET' });

// --- DLP profiles and detectors -------------------------------------------------------------
const CLASSES = { 'contact.phone': 'redact', 'secret.key': 'block', 'public.code': 'allow' };
const dlpProfile = (detectors, direction = 'output') => {
  const r = compileDlpProfile({ profileId: `ticket-${direction}`, revision: 1, direction, detectors: detectors.map(([id, required]) => ({ id, version: '1', required })), classifications: CLASSES, mask: '[REDACTED]' });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.profile;
};
/** A detector that finds `needle` in a text as `classification`, and records the texts it got. */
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
const failing = (id, status = 'error') => ({ id, version: '1', port: { detect: async () => ({ status, code: 'synthetic failure' }) } });
const scannerOf = (detectors, required, o = {}) => createScanner(dlpProfile(detectors.map((d, i) => [d.id, required[i]]), o.direction), detectors, o.metrics ? { metrics: o.metrics } : {});
const live = () => new AbortController().signal;

function readPlan(o = {}) {
  const calls = [];
  const row = { resource: structuredClone(RESOURCE), values: { ...VALUES } };
  const plan = {
    compiled, protection, resourceId: 't-1', principal: principal('u-agent', ['agent']), expectedAccessEpoch: 'e1', signal: live(),
    load: async () => { calls.push('load'); return row; },
    finalCheck: async () => { calls.push('finalCheck'); return true; },
    ...o,
  };
  return { plan, calls, row };
}
const bodyOf = (response) => JSON.parse(Buffer.from(response.copyBytes()).toString());
const noText = (r, needles) => {
  const text = JSON.stringify(r, (k, v) => (k === 'response' ? '[sealed]' : v));
  for (const s of needles) assert.ok(!text.includes(s), s);
};

// --- read --------------------------------------------------------------------------------------

test('no DLP (ADR-008 path "none"): the read is as before, with no DLP evidence', async () => {
  const r = await enforceRead(readPlan({ signal: undefined }).plan);
  assert.equal(r.status, 'deliver');
  assert.ok(!('dlp' in r.evidence));
  assert.deepEqual({ ...r.evidence.protection, detectorVersions: [...r.evidence.protection.detectorVersions] }, { outcome: 'allow', profileId: 'ticket-read', revision: 1, detectorVersions: [], findingCount: 0 });
});

test('L01 (read): nothing found delivers the draft unchanged; each string field was scanned in the action\'s order, numbers and booleans never', async () => {
  const seen = [];
  const { plan, calls } = readPlan({ dlp: scannerOf([finder('req', 'NOT-THERE', 'secret.key', seen)], [true]) });
  const r = await enforceRead(plan);
  assert.equal(r.status, 'deliver', JSON.stringify(r));
  assert.deepEqual(seen, ['t-1', 'Printer on fire', 'open', `call ${PHONE} now`]);
  assert.deepEqual(bodyOf(r.response), { id: 't-1', title: 'Printer on fire', status: 'open', internalNote: `call ${PHONE} now`, priority: 2, escalated: false });
  assert.deepEqual(calls, ['load', 'finalCheck']);
  const d = r.evidence.dlp;
  assert.ok(Object.isFrozen(d));
  assert.deepEqual({ ...d, detectorVersions: [...d.detectorVersions], skipped: [...d.skipped] }, {
    direction: 'output', profileId: 'ticket-output', revision: 1, outcome: 'allow', scanned: 4, findingCount: 0, redactedRanges: 0, detectorVersions: ['req@1'], skipped: [],
  });
  assert.deepEqual([...r.evidence.protection.detectorVersions], ['req@1']);
});

test('L01 (read): a required detector that fails refuses at dlp_output (DETECTOR_FAILED); the final check is never called', async () => {
  for (const status of ['error', 'timeout', 'unsupported']) {
    const { plan, calls } = readPlan({ dlp: scannerOf([failing('req', status), finder('opt', PHONE, 'contact.phone')], [true, false]) });
    const r = await enforceRead(plan);
    assert.deepEqual(bare(r), { status: 'refused', stage: 'dlp_output', reasonCode: 'DETECTOR_FAILED', staleRetry: false }, status);
    assert.deepEqual(calls, ['load']);
    assert.deepEqual([r.evidence.dlp.outcome, r.evidence.dlp.reasonCode, r.evidence.dlp.scanned], ['blocked', 'DETECTOR_FAILED', 1]);
    assert.ok(!('protection' in r.evidence), 'no seal');
  }
});

test('L01 (read, ADR-008 path "optional"): an optional detector that fails is skipped and recorded; the required one decides', async () => {
  const r = await enforceRead(readPlan({ dlp: scannerOf([finder('req', 'NOT-THERE', 'secret.key'), failing('opt', 'timeout')], [true, false]) }).plan);
  assert.equal(r.status, 'deliver');
  assert.deepEqual([...r.evidence.dlp.skipped], ['opt']);
  assert.deepEqual([...r.evidence.dlp.detectorVersions], ['req@1']);
});

test('L02 (read): a block finding or an unknown classification refuses the whole response; nothing of the text is in the result', async () => {
  const blockRow = { ...VALUES, internalNote: `key ${SECRET}` };
  const b = await enforceRead(readPlan({ load: async () => ({ resource: structuredClone(RESOURCE), values: blockRow }), dlp: scannerOf([finder('d', SECRET, 'secret.key')], [true]) }).plan);
  assert.deepEqual(bare(b), { status: 'refused', stage: 'dlp_output', reasonCode: 'BLOCK_FINDING', staleRetry: false });
  noText(b, [SECRET, 'Printer on fire']);
  const u = await enforceRead(readPlan({ dlp: scannerOf([finder('d', PHONE, 'contact.unlisted')], [true]) }).plan);
  assert.deepEqual(bare(u), { status: 'refused', stage: 'dlp_output', reasonCode: 'UNKNOWN_CLASSIFICATION', staleRetry: false });
});

test('L02 (read): a redact finding replaces only its range of the draft\'s copy by the mask; the evidence says redact and counts it', async () => {
  const { plan, row } = readPlan({ dlp: scannerOf([finder('d', PHONE, 'contact.phone')], [true]) });
  plan.finalCheck = async () => { row.values.internalNote = `changed ${PHONE}`; return true; };
  const r = await enforceRead(plan);
  assert.equal(r.status, 'deliver', JSON.stringify(r));
  const body = bodyOf(r.response);
  assert.equal(body.internalNote, 'call [REDACTED] now');
  assert.ok(!Buffer.from(r.response.copyBytes()).toString().includes(PHONE));
  assert.deepEqual([r.response.evidence.outcome, r.response.evidence.findingCount, [...r.response.evidence.detectorVersions]], ['redact', 1, ['d@1']]);
  assert.deepEqual([r.evidence.dlp.outcome, r.evidence.dlp.redactedRanges, r.evidence.protection.outcome], ['redact', 1, 'redact']);
  noText(r, [PHONE]);
});

test('a redaction in a field a write action accepts blocks the response (protect, REDACT_WRITABLE)', async () => {
  const r = await enforceRead(readPlan({ dlp: scannerOf([finder('d', 'Printer', 'contact.phone')], [true]) }).plan);
  assert.deepEqual(bare(r), { status: 'refused', stage: 'protect', reasonCode: 'REDACT_WRITABLE', staleRetry: false });
  assert.deepEqual([r.evidence.protection.outcome, r.evidence.protection.reasonCode, r.evidence.dlp.outcome], ['blocked', 'REDACT_WRITABLE', 'redact']);
});

test('a plan with DLP needs a signal and an output scanner: otherwise it refuses before the load (HOST_ERROR)', async () => {
  const out = scannerOf([finder('d', PHONE, 'contact.phone')], [true]);
  const input = scannerOf([finder('d', PHONE, 'contact.phone')], [true], { direction: 'input' });
  for (const [name, o] of [
    ['no signal', { dlp: out, signal: undefined }],
    ['an input scanner', { dlp: input }],
    ['not a scanner', { dlp: { scan: async () => ({}) } }],
    ['null', { dlp: null }],
  ]) {
    const { plan, calls } = readPlan(o);
    assert.deepEqual(bare(await enforceRead(plan)), { status: 'refused', stage: 'load', reasonCode: 'HOST_ERROR', staleRetry: false }, name);
    assert.deepEqual(calls, [], name);
  }
});

test('the run\'s signal stops the scans: a cancel is ABORTED, a deadline DEADLINE_EXCEEDED, at dlp_output; a late answer is discarded', async () => {
  const hang = { id: 'h', version: '1', port: { detect: () => new Promise(() => {}) } };
  const ac = new AbortController();
  const p = enforceRead(readPlan({ signal: ac.signal, dlp: scannerOf([hang], [true]) }).plan);
  setTimeout(() => ac.abort(new Error('client went away')), 5);
  assert.deepEqual(bare(await p), { status: 'refused', stage: 'dlp_output', reasonCode: 'ABORTED', staleRetry: false });
  const d = await enforceRead(readPlan({ signal: AbortSignal.timeout(10), dlp: scannerOf([hang], [false]) }).plan);
  assert.deepEqual(bare(d), { status: 'refused', stage: 'dlp_output', reasonCode: 'DEADLINE_EXCEEDED', staleRetry: false });
});

test('a final check that says stale reads again: the second attempt is scanned again, and its evidence is the one kept', async () => {
  const seen = [];
  let checks = 0;
  const { plan } = readPlan({
    dlp: scannerOf([finder('d', PHONE, 'contact.phone', seen)], [true]),
    finalCheck: async () => (++checks === 1 ? 'stale' : true),
    refreshPrincipal: async () => ({ principal: principal('u-agent', ['agent'], 'e2'), expectedAccessEpoch: 'e2' }),
  });
  const r = await enforceRead(plan);
  assert.equal(r.status, 'deliver');
  assert.equal(r.staleRetry, true);
  assert.equal(seen.length, 8);
  assert.equal(r.evidence.dlp.scanned, 4);
});

test('a scanner that answers outside its contract is HOST_ERROR at dlp_output; ranges it invents are refused by the seal (INVALID_DETECTION)', async () => {
  const profile = dlpProfile([['d', true]]);
  const fake = (result) => ({ profile, scan: async () => result });
  const ev = { detectorVersions: ['d@1'], skipped: [], findingCount: 0, redactedRanges: 0 };
  for (const [name, result] of [
    ['not an object', 'allow'], ['no evidence', { status: 'allow' }], ['unknown status', { status: 'maybe', evidence: ev }],
    ['aborted on a live signal', { status: 'aborted', reasonCode: 'ABORTED', evidence: ev }], ['unknown block reason', { status: 'blocked', reasonCode: 'NOPE', evidence: ev }],
    ['a version of no detector', { status: 'allow', evidence: { ...ev, detectorVersions: ['x@1'] } }], ['a bad count', { status: 'allow', evidence: { ...ev, findingCount: -1 } }],
    ['redact without ranges', { status: 'redact', text: '', evidence: { ...ev, redactedRanges: 1 } }],
  ]) {
    assert.deepEqual(bare(await enforceRead(readPlan({ dlp: fake(result) }).plan)), { status: 'refused', stage: 'dlp_output', reasonCode: 'HOST_ERROR', staleRetry: false }, name);
  }
  const throwing = { profile, scan: () => { throw new Error('scanner down'); } };
  assert.deepEqual(bare(await enforceRead(readPlan({ dlp: throwing }).plan)), { status: 'refused', stage: 'dlp_output', reasonCode: 'HOST_ERROR', staleRetry: false });
  const invented = fake({ status: 'redact', text: 'x', ranges: [[0, 999]], evidence: { ...ev, findingCount: 1, redactedRanges: 1 } });
  assert.deepEqual(bare(await enforceRead(readPlan({ dlp: invented }).plan)), { status: 'refused', stage: 'protect', reasonCode: 'INVALID_DETECTION', staleRetry: false });
});

test('metrics: the run counts its refusal at dlp_output; the detectors\' dlp_result go to the scanner\'s own port', async () => {
  const runEvents = [];
  const scanEvents = [];
  const port = (events) => ({ increment: (name, labels) => { events.push([name, { ...labels }]); } });
  const r = await enforceRead(readPlan({ metrics: port(runEvents), dlp: scannerOf([failing('req')], [true], { metrics: port(scanEvents) }) }).plan);
  assert.equal(r.status, 'refused');
  assert.deepEqual(runEvents.at(-1), ['enforcement_result', { operation: 'read', outcome: 'refused', stage: 'dlp_output', reasonCode: 'DETECTOR_FAILED' }]);
  assert.deepEqual(scanEvents, [
    ['dlp_result', { detectorId: 'req', outcome: 'error', profileId: 'ticket-output' }],
    ['protection_blocked', { reasonCode: 'DETECTOR_FAILED', profileId: 'ticket-output' }],
  ]);
});

test('property (L01, L02 on the read path): delivered only if every required detector answered ok and nothing blocks; then exactly the phone ranges are masked', async () => {
  const statuses = fc.constantFrom('ok', 'error', 'timeout', 'unsupported');
  const kind = fc.constantFrom('contact.phone', 'secret.key', 'public.code', 'contact.unlisted', null);
  await fc.assert(fc.asyncProperty(
    fc.array(fc.record({ required: fc.boolean(), status: statuses, kind }), { minLength: 1, maxLength: 4 }),
    async (specs) => {
      const detectors = specs.map((s, i) => (s.status === 'ok'
        ? (s.kind === null ? finder(`d${i}`, 'NOT-THERE', 'public.code') : finder(`d${i}`, PHONE, s.kind))
        : failing(`d${i}`, s.status)));
      const r = await enforceRead(readPlan({ dlp: scannerOf(detectors, specs.map((s) => s.required)) }).plan);
      const used = specs.filter((s) => s.status === 'ok');
      const requiredFailed = specs.some((s) => s.required && s.status !== 'ok');
      const blocks = used.some((s) => s.kind === 'secret.key' || s.kind === 'contact.unlisted');
      const redacts = used.some((s) => s.kind === 'contact.phone');
      if (requiredFailed || blocks) {
        const expected = requiredFailed ? 'DETECTOR_FAILED' : used.some((s) => s.kind === 'contact.unlisted') ? 'UNKNOWN_CLASSIFICATION' : 'BLOCK_FINDING';
        return r.status === 'refused' && r.stage === 'dlp_output' && !('response' in r) && r.reasonCode === expected;
      }
      if (r.status !== 'deliver') return false;
      const note = bodyOf(r.response).internalNote;
      return note === (redacts ? 'call [REDACTED] now' : `call ${PHONE} now`)
        && [...r.evidence.dlp.skipped].length === specs.filter((s) => !s.required && s.status !== 'ok').length;
    },
  ), params(200));
});

// --- write -------------------------------------------------------------------------------------

const wcompiled = compileOk(writePolicy, writePolicyRef, writeCatalog, writeCatalogRef);
const wprotection = protectOk(wcompiled);
const AFTER = Object.freeze({ id: 't-1', title: 'Printer on fire', status: 'closed', internalNote: `call ${PHONE} now`, priority: 2, escalated: false, secretKey: 'KEY-SECRET' });

function writePlan(o = {}, respond = {}) {
  const calls = [];
  const commands = [];
  const plan = {
    compiled: wcompiled, resourceType: 'Ticket', action: 'update', resourceId: 't-1', principal: principal('u-agent', ['agent']), expectedAccessEpoch: 'e1', signal: live(),
    input: { status: 'closed', title: 'New title', priority: 3 },
    load: async () => { calls.push('load'); return structuredClone(RESOURCE); },
    commit: async (command) => {
      calls.push('commit');
      commands.push(command);
      return { status: 'committed', after: { resource: { ...RESOURCE, version: '8' }, values: { ...AFTER } } };
    },
    respond: { protection: wprotection, finalCheck: async () => { calls.push('finalCheck'); return true; }, ...respond },
    ...o,
  };
  return { plan, calls, commands };
}

test('input DLP: the commit gets the validated changes unchanged after a clean scan of their string values only', async () => {
  const seen = [];
  const { plan, calls, commands } = writePlan({ inputDlp: scannerOf([finder('in', SECRET, 'secret.key', seen)], [true], { direction: 'input' }) });
  const r = await enforceWrite(plan);
  assert.equal(r.status, 'committed', JSON.stringify(r));
  assert.deepEqual(seen.sort(), ['New title', 'closed']);
  assert.deepEqual({ ...commands[0].changes }, { status: 'closed', title: 'New title', priority: 3 });
  assert.deepEqual(calls, ['load', 'commit', 'finalCheck']);
  assert.deepEqual([r.evidence.dlp.direction, r.evidence.dlp.outcome, r.evidence.dlp.scanned], ['input', 'allow', 2]);
});

test('input DLP refuses before the commit: a block, a required failure, and a redact (the commit never gets changed input: REDACT_IN_INPUT)', async () => {
  for (const [name, detectors, required, input, reasonCode] of [
    ['block', [finder('in', SECRET, 'secret.key')], [true], { title: `key ${SECRET}` }, 'BLOCK_FINDING'],
    ['required failure', [failing('in')], [true], { title: 'x' }, 'DETECTOR_FAILED'],
    ['redact', [finder('in', PHONE, 'contact.phone')], [true], { title: `call ${PHONE}` }, 'REDACT_IN_INPUT'],
  ]) {
    const { plan, calls, commands } = writePlan({ input, inputDlp: scannerOf(detectors, required, { direction: 'input' }) });
    const r = await enforceWrite(plan);
    assert.deepEqual(bare(r), { status: 'refused', stage: 'dlp_input', reasonCode, staleRetry: false }, name);
    assert.deepEqual([calls, commands.length], [['load'], 0], name);
    assert.deepEqual([r.evidence.dlp.outcome, r.evidence.dlp.reasonCode], ['blocked', reasonCode], name);
    noText(r, [SECRET, PHONE]);
  }
  // An optional failure is skipped: the write goes on.
  const skip = await enforceWrite(writePlan({ inputDlp: scannerOf([failing('in')], [false], { direction: 'input' }) }).plan);
  assert.deepEqual([skip.status, [...skip.evidence.dlp.skipped]], ['committed', ['in']]);
});

test('input DLP: a misconfigured scanner refuses before the load; an abort during the scan refuses at dlp_input; nothing is committed', async () => {
  const out = scannerOf([finder('in', SECRET, 'secret.key')], [true]);
  for (const o of [{ inputDlp: out }, { inputDlp: scannerOf([finder('in', SECRET, 'secret.key')], [true], { direction: 'input' }), signal: undefined }]) {
    const { plan, calls } = writePlan(o);
    assert.deepEqual(bare(await enforceWrite(plan)), { status: 'refused', stage: 'load', reasonCode: 'HOST_ERROR', staleRetry: false });
    assert.deepEqual(calls, []);
  }
  const hang = { id: 'in', version: '1', port: { detect: () => new Promise(() => {}) } };
  const ac = new AbortController();
  const { plan, commands } = writePlan({ signal: ac.signal, inputDlp: scannerOf([hang], [true], { direction: 'input' }) });
  const p = enforceWrite(plan);
  setTimeout(() => ac.abort(new Error('client went away')), 5);
  assert.deepEqual(bare(await p), { status: 'refused', stage: 'dlp_input', reasonCode: 'ABORTED', staleRetry: false });
  assert.equal(commands.length, 0);
});

test('the response\'s output DLP: a redact is applied to the response; a block or a misconfigured scanner withholds it, and the commit stands', async () => {
  const red = await enforceWrite(writePlan({}, { dlp: scannerOf([finder('out', PHONE, 'contact.phone')], [true]) }).plan);
  assert.equal(red.status, 'committed');
  assert.equal(bodyOf(red.response).internalNote, 'call [REDACTED] now');
  assert.deepEqual([red.evidence.response.dlp.outcome, red.evidence.response.protection.outcome], ['redact', 'redact']);

  const blocked = await enforceWrite(writePlan({}, { dlp: scannerOf([failing('out')], [true]) }).plan);
  assert.deepEqual(bare(blocked), { status: 'committed', staleRetry: false, responseRefused: { stage: 'dlp_output', reasonCode: 'DETECTOR_FAILED' } });
  assert.deepEqual([blocked.evidence.outcome, blocked.evidence.response.outcome, blocked.evidence.response.dlp.reasonCode], ['committed', 'withheld', 'DETECTOR_FAILED']);

  const input = scannerOf([finder('out', PHONE, 'contact.phone')], [true], { direction: 'input' });
  const mis = await enforceWrite(writePlan({}, { dlp: input }).plan);
  assert.deepEqual(bare(mis), { status: 'committed', staleRetry: false, responseRefused: { stage: 'load', reasonCode: 'HOST_ERROR' } });
});

// --- limits per request (04 §5) ------------------------------------------------------------------

const KIB64 = 64 * 1024;
/** A read row whose four string fields total `bytes` UTF-8 bytes (id 3, status 4, title 40,000, the rest in internalNote). */
const rowOf = (bytes) => ({ resource: structuredClone(RESOURCE), values: { ...VALUES, title: 'a'.repeat(40000), internalNote: 'b'.repeat(bytes - 3 - 4 - 40000) } });

test('04 §5: the text of all scans of one read is at most 64 KiB; the scan that would exceed it is refused before any detector sees it', async () => {
  const exact = await enforceRead(readPlan({ load: async () => rowOf(KIB64), dlp: scannerOf([finder('d', 'NOT-THERE', 'secret.key')], [true]) }).plan);
  assert.equal(exact.status, 'deliver', JSON.stringify(exact));
  const seen = [];
  const over = await enforceRead(readPlan({ load: async () => rowOf(KIB64 + 1), dlp: scannerOf([finder('d', 'NOT-THERE', 'secret.key', seen)], [true]) }).plan);
  assert.deepEqual(bare(over), { status: 'refused', stage: 'dlp_output', reasonCode: 'TEXT_TOO_LARGE', staleRetry: false });
  assert.deepEqual([seen.length, over.evidence.dlp.scanned, over.evidence.dlp.reasonCode], [3, 3, 'TEXT_TOO_LARGE']);
  // Multibyte: 4-byte characters count 4.
  const emoji = { resource: structuredClone(RESOURCE), values: { ...VALUES, title: '😀'.repeat(10000), internalNote: 'b'.repeat(KIB64 - 3 - 4 - 40000) } };
  assert.equal((await enforceRead(readPlan({ load: async () => emoji, dlp: scannerOf([finder('d', 'NOT-THERE', 'secret.key')], [true]) }).plan)).status, 'deliver');
  emoji.values.internalNote += 'b';
  assert.equal((await enforceRead(readPlan({ load: async () => emoji, dlp: scannerOf([finder('d', 'NOT-THERE', 'secret.key')], [true]) }).plan)).reasonCode, 'TEXT_TOO_LARGE');
});

test('04 §5: the findings of all scans of one read are at most 512; over that, the read is refused and none of them is used', async () => {
  const many = (n) => ({ id: 'd', version: '1', port: { detect: async () => ({ status: 'ok', findings: Array.from({ length: n }, () => ({ detectorId: 'd', detectorVersion: '1', classification: 'public.code', start: 0, end: 1 })) }) } });
  const ok = await enforceRead(readPlan({ dlp: scannerOf([many(128)], [true]) }).plan); // 4 fields × 128
  assert.deepEqual([ok.status, ok.evidence.dlp.findingCount], ['deliver', 512]);
  const over = await enforceRead(readPlan({ dlp: scannerOf([many(300)], [true]) }).plan); // each scan alone is under the scanner's limit
  assert.deepEqual(bare(over), { status: 'refused', stage: 'dlp_output', reasonCode: 'TOO_MANY_FINDINGS', staleRetry: false });
  assert.equal(over.evidence.dlp.scanned, 2);
});

test('04 §5: the budget is per request: a stale retry\'s scans count with the first attempt\'s, and a write\'s input with its response', async () => {
  let checks = 0;
  const retry = await enforceRead(readPlan({
    load: async () => rowOf(40010),
    dlp: scannerOf([finder('d', 'NOT-THERE', 'secret.key')], [true]),
    finalCheck: async () => (++checks === 1 ? 'stale' : true),
    refreshPrincipal: async () => ({ principal: principal('u-agent', ['agent'], 'e2'), expectedAccessEpoch: 'e2' }),
  }).plan);
  assert.deepEqual(bare(retry), { status: 'refused', stage: 'dlp_output', reasonCode: 'TEXT_TOO_LARGE', staleRetry: true });

  const input = { title: 'a'.repeat(KIB64 - 6 - 40), status: 'closed' }; // the input leaves 40 bytes; the response has 41
  const inScanner = scannerOf([finder('in', SECRET, 'secret.key')], [true], { direction: 'input' });
  const alone = await enforceWrite(writePlan({ input, inputDlp: inScanner }).plan);
  assert.equal(alone.status, 'committed');
  assert.ok('response' in alone, 'without response DLP the response is sealed');
  const shared = await enforceWrite(writePlan({ input, inputDlp: inScanner }, { dlp: scannerOf([finder('out', PHONE, 'contact.phone')], [true]) }).plan);
  assert.deepEqual(bare(shared), { status: 'committed', staleRetry: false, responseRefused: { stage: 'dlp_output', reasonCode: 'TEXT_TOO_LARGE' } });
});

test('a detector ID and version of the scanner\'s maximum length (128 each) give a 257-character evidence entry the seal accepts', async () => {
  const id = 'd'.repeat(128);
  const version = 'v'.repeat(128);
  const r0 = compileDlpProfile({ profileId: 'long', revision: 1, direction: 'output', detectors: [{ id, version, required: true }], classifications: CLASSES, mask: '[REDACTED]' });
  assert.equal(r0.status, 'ok');
  const det = { id, version, port: { detect: async () => ({ status: 'ok', findings: [] }) } };
  const r = await enforceRead(readPlan({ dlp: createScanner(r0.profile, [det]) }).plan);
  assert.equal(r.status, 'deliver', JSON.stringify(r));
  assert.deepEqual([...r.response.evidence.detectorVersions], [`${id}@${version}`]);
  assert.equal(r.response.evidence.detectorVersions[0].length, 257);
});

test('V2-18: transactional protection scans each projected field once and releases only after confirmation', async () => {
  const seen = [];
  const { plan, calls } = writePlan({}, { dlp: scannerOf([finder('out', PHONE, 'contact.phone', seen)], [true]) });
  const after = { resource: { ...RESOURCE, version: '8' }, values: AFTER };
  let verdict, late;
  plan.commit = async (_command, _context, prepare) => {
    late = prepare;
    verdict = await prepare(after);
    calls.push('commit');
    return { status: 'committed', after, prepared: verdict };
  };
  const r = await enforceWrite(plan);
  assert.deepEqual(verdict, { status: 'ready' });
  assert.deepEqual(calls, ['load', 'commit', 'finalCheck']);
  assert.equal(bodyOf(r.response).internalNote, 'call [REDACTED] now');
  assert.equal((await late(after)).status, 'refused');
  assert.deepEqual(seen.sort(), [AFTER.id, AFTER.title, AFTER.status, AFTER.internalNote].sort());
  assert.equal(r.evidence.response.dlp.scanned, seen.length);
});

test('V2-18: output failure or exhausted input + output budget refuses inside the transaction', async () => {
  for (const budget of [true, false]) {
    const { plan, calls } = writePlan(budget ? {
      input: { title: 'a'.repeat(KIB64 - 46), status: 'closed' },
      inputDlp: scannerOf([finder('in', SECRET, 'secret.key')], [true], { direction: 'input' }),
    } : {}, { dlp: scannerOf([budget ? finder('out', PHONE, 'contact.phone') : failing('out')], [true]) });
    let verdict;
    plan.commit = async (_command, _context, prepare) => {
      verdict = await prepare({ resource: { ...RESOURCE, version: '8' }, values: AFTER });
      return { status: 'rejected' };
    };
    const r = await enforceWrite(plan);
    assert.deepEqual(verdict, { status: 'refused', stage: 'dlp_output', reasonCode: budget ? 'TEXT_TOO_LARGE' : 'DETECTOR_FAILED' });
    assert.equal(r.status, 'rejected');
    assert.equal(r.response, undefined);
    assert.deepEqual(calls, ['load']);
  }
});

test('REL-13 R-11: an unsatisfied mandatory profile consumes no shared budget', async () => {
  const { runDlp } = await import('../dist/dlp.js');
  const seen = [];
  const scanner = scannerOf([finder('opt', PHONE, 'contact.phone', seen)], [false]);
  const budget = { textBytes: 10, findings: 1 };
  const result = await runDlp(scanner, undefined, [{ field: 'body', text: PHONE }], budget, true);
  assert.equal(result.reasonCode, 'DETECTOR_FAILED');
  assert.deepEqual(budget, { textBytes: 10, findings: 1 });
  assert.deepEqual(seen, []);
});
