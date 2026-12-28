// E1-01: property tests of enforceRead and enforceWrite (acceptance E01, with D03/D04 inside the
// composition; 04 §4) with fast-check (ADR-020). Random policies, profiles, row values and inputs,
// and random host behaviour at every callback: no row, another row, a throw, a stale principal
// and its refresh, a commit that rejects, throws or commits, a final check that fails, throws or
// changes the row. The expected result comes from an independent model of the order (load ->
// authorize, one stale retry -> protect / validate -> commit -> final check -> deliver).
//
// E1-03 (E03, E05): every run also gets a MetricsPort that records, throws or returns a rejecting
// promise (or none). The result must equal the model whatever the port does; its evidence must
// agree with it, hold the model's last decision as the ADR's record, and hold no value, ID or host
// error; its counters must agree with the evidence.
//
// Reproduce a failure with the seed and path that fast-check prints, or with AK_SEED / AK_RUNS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { authorize, compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { compileProtectionProfile, protectRead, validateWrite } from '@accesskit-js/protector-json';
import { enforceRead, enforceWrite } from '@accesskit-js/enforcement';
import { catalog, catalogRef, SEED, RUNS } from '../support/fixtures.mjs';
import { validPolicy, request, TICKET } from '../support/arbitraries.mjs';
import { writeCatalog, writeCatalogRef, writePolicy, writePolicyRef } from '../support/write-catalog.mjs';
import { checkEvidence, checkMetrics, expectedRecord, plain, recordingPort } from '../support/evidence-check.mjs';

/** A result without its evidence (E1-03), for comparing the E1-01/E1-02 shape. */
const bare = ({ evidence, ...rest }) => rest;

const params = { seed: SEED, numRuns: RUNS };
const FIELDS = TICKET.fields.map((f) => f.name);
const READ_FIELDS = TICKET.actions.find((a) => a.id === 'read').fields;
const WRITABLE = new Set(TICKET.actions.filter((a) => a.direction === 'write').flatMap((a) => a.fields));
const MARK = 'VALUE-'; // every generated value carries it, so a leak outside the sealed bytes is visible
const metricsMode = fc.constantFrom('absent', 'ok', 'ok', 'throw', 'reject');

const cache = new Map();
const compiledOf = (p) => {
  const key = JSON.stringify(p);
  if (!cache.has(key)) {
    const r = compilePolicy(p, { id: p.id, revision: p.revision, digest: 'sha256:test-policy', semanticsVersion: 'strict/1' }, catalog, catalogRef, createCaslProvider());
    assert.equal(r.status, 'ok', JSON.stringify(r));
    if (cache.size > 500) cache.clear();
    cache.set(key, r.compiled);
  }
  return cache.get(key);
};

const values = fc
  .tuple(...FIELDS.map(() => fc.option(fc.string({ maxLength: 6 }).map((s) => MARK + s), { freq: 6, nil: undefined })), fc.boolean())
  .map(([...vs]) => {
    const ill = vs.pop();
    const o = Object.fromEntries(FIELDS.map((f, i) => [f, vs[i]]).filter(([, v]) => v !== undefined));
    if (ill && FIELDS.some((f) => f in o)) o[Object.keys(o)[0]] = 1; // an ill-typed value now and then
    return o;
  });
const profile = fc
  .record({ effects: fc.tuple(...READ_FIELDS.map((f) => fc.constantFrom(...['none', 'none', 'remove', 'block', ...(WRITABLE.has(f) ? [] : ['mask'])]))) })
  .map(({ effects }) => ({
    profileId: 'ticket-read', revision: 1, resourceType: 'Ticket', action: 'read', mask: '[withheld]',
    rules: READ_FIELDS.map((field, i) => ({ field, effect: effects[i] })).filter((r) => r.effect !== 'none'),
  }));
const often = (common, ...rare) => fc.oneof({ weight: 3 * rare.length, arbitrary: fc.constant(common) }, ...rare.map((r) => ({ weight: 1, arbitrary: fc.constant(r) })));
const host = fc.record({
  load: often('row', 'none', 'throw', 'other'),
  stale: often(false, true),
  refresh: fc.constantFrom('fresh', 'fresh', 'still', 'undefined', 'throw', 'absent'),
  final: fc.constantFrom(true, true, 'mutate', false, 'throw', 'absent'),
  metrics: metricsMode,
});

const sourceOf = (res, vals) => ({ type: res.type, id: res.id, tenantId: res.tenantId, version: res.version, values: vals });
// The sealed bytes are the only place a value may be (the evidence's own `response` is checked).
const leaks = (r) => JSON.stringify({ ...r, response: undefined }).includes(MARK);
const SECRET = 'HOST-SECRET'; // in every host error's message: never in a result, evidence or label
/** The port of a mode, and the checks of its run (E03, E05). */
function metered(mode) {
  const rec = recordingPort(mode);
  return {
    plan: mode === 'absent' ? {} : { metrics: rec.port },
    check(r, forbidden) {
      checkEvidence(r, { forbidden, failures: mode === 'throw' ? rec.events.length : 0 });
      if (mode !== 'absent') checkMetrics(rec.events, r, { forbidden });
    },
  };
}
/** What the evidence must say of protectRead's result `p`. */
const protectionRecordOf = (p) => (p.status === 'protected'
  ? { outcome: p.response.evidence.outcome, profileId: 'ticket-read', revision: 1, detectorVersions: [], findingCount: 0 }
  : { outcome: p.status, reasonCode: p.reasonCode, profileId: 'ticket-read', revision: 1 });

/** A policy and request; mostly one whose read is allowed, so that the later steps are reached. */
const anyCase = fc.record({ p: validPolicy, rq: request });
const allowedCase = anyCase.filter(({ p, rq }) => authorize(compiledOf(p), { ...rq, action: 'read', expectedAccessEpoch: rq.principal.accessEpoch }).outcome === 'allow');
const readCase = fc.oneof({ weight: 1, arbitrary: anyCase }, { weight: 3, arbitrary: allowedCase });

/** The read as a model of 04 §4: the expected result, without the callbacks' side effects. */
function expectedRead(compiled, protection, req, vals, h, track = {}) {
  if (h.load === 'none') return { status: 'refused', stage: 'load', reasonCode: 'NOT_FOUND', staleRetry: false };
  if (h.load === 'throw') return { status: 'refused', stage: 'load', reasonCode: 'HOST_ERROR', staleRetry: false };
  if (h.load === 'other') return { status: 'refused', stage: 'load', reasonCode: 'RESOURCE_MISMATCH', staleRetry: false };
  const decideWith = (principal, epoch) => authorize(compiled, { principal, resource: req.resource, action: 'read', expectedAccessEpoch: epoch });
  let d = decideWith(req.principal, req.expectedAccessEpoch);
  track.decision = d;
  let staleRetry = false;
  if (d.outcome === 'deny' && d.reasonCode === 'STALE_CONTEXT' && h.refresh !== 'absent') {
    if (h.refresh === 'throw') return { status: 'refused', stage: 'authorize', reasonCode: 'HOST_ERROR', staleRetry: false };
    staleRetry = true;
    if (h.refresh === 'fresh') d = decideWith({ ...req.principal, accessEpoch: req.expectedAccessEpoch }, req.expectedAccessEpoch);
    if (h.refresh === 'still') d = decideWith(req.principal, req.expectedAccessEpoch);
    track.decision = d;
  }
  if (d.outcome !== 'allow') return { status: 'refused', stage: 'authorize', reasonCode: d.reasonCode, staleRetry };
  const p = protectRead(protection, d, sourceOf(req.resource, vals));
  track.protection = p;
  if (p.status !== 'protected') return { status: 'refused', stage: 'protect', reasonCode: p.reasonCode, staleRetry };
  if (h.final === false) return { status: 'refused', stage: 'final_check', reasonCode: 'FINAL_CHECK_FAILED', staleRetry };
  if (h.final === 'throw') return { status: 'refused', stage: 'final_check', reasonCode: 'HOST_ERROR', staleRetry };
  return { status: 'deliver', bytes: Buffer.from(p.response.copyBytes()), staleRetry };
}

test(`E01: enforceRead delivers exactly the sealed bytes of the same row and final decision, or nothing (seed ${SEED}, ${RUNS} runs)`, async () => {
  const counts = {};
  await fc.assert(
    fc.asyncProperty(readCase, values, profile, host, async ({ p, rq }, vals, prof, h) => {
      const compiled = compiledOf(p);
      const req = { ...rq, expectedAccessEpoch: h.stale ? 'e2' : rq.principal.accessEpoch };
      const c = compileProtectionProfile(compiled, prof);
      assert.equal(c.status, 'ok', JSON.stringify(c));
      const calls = [];
      const row = { resource: structuredClone(req.resource), values: { ...vals } };
      const m = metered(h.metrics);
      const plan = {
        ...m.plan,
        compiled, protection: c.protection, resourceId: req.resource.id, principal: req.principal, expectedAccessEpoch: req.expectedAccessEpoch,
        load: async () => {
          calls.push('load');
          if (h.load === 'throw') throw new Error(`${SECRET}-db`);
          return h.load === 'none' ? undefined : h.load === 'other' ? { ...row, resource: { ...row.resource, id: 'other' } } : row;
        },
        ...(h.refresh === 'absent' ? {} : {
          refreshPrincipal: async () => {
            calls.push('refresh');
            if (h.refresh === 'throw') throw new Error(`${SECRET}-directory`);
            if (h.refresh === 'undefined') return undefined;
            return h.refresh === 'fresh' ? { principal: { ...req.principal, accessEpoch: req.expectedAccessEpoch }, expectedAccessEpoch: req.expectedAccessEpoch } : { principal: req.principal, expectedAccessEpoch: req.expectedAccessEpoch };
          },
        }),
        ...(h.final === 'absent' ? {} : {
          finalCheck: async () => {
            calls.push('finalCheck');
            if (h.final === 'throw') throw new Error(`${SECRET}-epoch`);
            if (h.final === 'mutate') {
              for (const k of Object.keys(row.values)) row.values[k] = `${MARK}changed`;
              return true;
            }
            return h.final;
          },
        }),
      };
      const track = {};
      const want = expectedRead(compiled, c.protection, req, vals, h, track);
      const r = await enforceRead(plan);
      // E03, E05: the evidence and counters of the same result, and the model's last decision and protection.
      m.check(r, [req.principal.id, req.resource.id, req.principal.tenantId, req.resource.tenantId, MARK, SECRET, 'METRICS-SECRET']);
      assert.deepEqual(plain(r.evidence.decision), track.decision === undefined ? undefined : plain(expectedRecord(track.decision)));
      assert.deepEqual(plain(r.evidence.protection), track.protection === undefined ? undefined : protectionRecordOf(track.protection));
      assert.equal(r.evidence.confirmedBy, want.status !== 'deliver' ? undefined : h.final === 'absent' ? 'decision' : 'final_check');
      assert.ok(Object.isFrozen(r));
      counts[r.status === 'deliver' ? 'deliver' : r.stage] = (counts[r.status === 'deliver' ? 'deliver' : r.stage] ?? 0) + 1;
      assert.ok(!leaks(r), JSON.stringify(r));
      if (want.status === 'deliver') {
        assert.equal(r.status, 'deliver', JSON.stringify(r));
        assert.deepEqual(Object.keys(r).sort(), ['evidence', 'response', 'staleRetry', 'status']);
        assert.equal(r.staleRetry, want.staleRetry);
        assert.deepEqual(Buffer.from(r.response.copyBytes()), want.bytes);
      } else {
        assert.deepEqual(bare(r), want);
      }
      // The order: load once, first; a refresh only after a stale decision; the final check only on sealed bytes.
      assert.equal(calls[0], 'load');
      assert.equal(calls.filter((x) => x === 'load').length, 1);
      assert.ok(calls.filter((x) => x === 'refresh').length <= 1);
      if (calls.includes('finalCheck')) {
        assert.equal(calls.at(-1), 'finalCheck');
        assert.ok(want.status === 'deliver' || want.stage === 'final_check');
      } else assert.ok(h.final === 'absent' || (want.status === 'refused' && want.stage !== 'final_check'));
    }),
    params,
  );
  for (const k of ['deliver', 'load', 'authorize', 'protect', 'final_check']) assert.ok((counts[k] ?? 0) > RUNS / 50, JSON.stringify(counts));
});

// The write: the write test catalog and policy, random scenarios and inputs.
const wr = compilePolicy(writePolicy, writePolicyRef, writeCatalog, writeCatalogRef, createCaslProvider());
assert.equal(wr.status, 'ok');
const wcompiled = wr.compiled;
const wprotection = compileProtectionProfile(wcompiled, { profileId: 'ticket-read', revision: 1, resourceType: 'Ticket', action: 'read', rules: [] }).protection;
const WTYPES = new Map(writeCatalog.resourceTypes[0].fields.map((f) => [f.name, f.type]));
const typed = (name) => (WTYPES.get(name) === 'integer' ? fc.integer() : WTYPES.get(name) === 'boolean' ? fc.boolean() : fc.string({ maxLength: 6 }).map((s) => MARK + s));
const winput = fc
  .uniqueArray(fc.oneof({ weight: 8, arbitrary: fc.constantFrom('title', 'status', 'priority', 'escalated') }, { weight: 1, arbitrary: fc.constantFrom('secretKey', 'internalNote', 'bogus') }), { minLength: 0, maxLength: 3 })
  .chain((keys) => fc.tuple(...keys.map((k) => fc.oneof({ weight: 12, arbitrary: typed(k) }, { weight: 1, arbitrary: fc.constant(null) }))).map((vs) => Object.fromEntries(keys.map((k, i) => [k, vs[i]]))));
const wscenario = fc.record({
  who: fc.constantFrom(
    { id: 'u-agent', roles: ['agent'], action: 'update' }, { id: 'u-agent', roles: ['agent'], action: 'update' }, { id: 'u-agent', roles: ['agent'], action: 'update' },
    { id: 'u-emp', roles: ['employee'], action: 'update' }, { id: 'u-admin', roles: ['admin'], action: 'escalate' }, { id: 'u-other', roles: ['auditor'], action: 'update' }, { id: 'u-agent', roles: ['agent'], action: 'read' },
  ),
  load: often('row', 'none', 'throw', 'other'),
  stale: often(false, true),
  refresh: fc.constantFrom('fresh', 'fresh', 'still', 'throw', 'absent'),
  commit: fc.constantFrom('after', 'after', 'after', 'no-after', 'after-throws', 'rejected', 'throw'),
  respond: fc.boolean(),
  final: fc.constantFrom(true, true, false, 'throw'),
  metrics: metricsMode,
});
const WRES = Object.freeze({ type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', attributes: { ownerId: 'u-emp', restricted: false, status: 'open', priority: 2 } });
const WAFTER = { resource: { ...WRES, version: '8' }, values: { id: 't-1', title: `${MARK}after`, status: `${MARK}closed`, internalNote: `${MARK}note`, priority: 3, escalated: true } };

/** The write as a model: the expected result and the command the commit must receive (if any). */
function expectedWrite(s, input, track = {}) {
  const base = { staleRetry: false };
  if (s.load === 'none') return { result: { status: 'refused', stage: 'load', reasonCode: 'NOT_FOUND', ...base } };
  if (s.load === 'throw') return { result: { status: 'refused', stage: 'load', reasonCode: 'HOST_ERROR', ...base } };
  if (s.load === 'other') return { result: { status: 'refused', stage: 'load', reasonCode: 'RESOURCE_MISMATCH', ...base } };
  const principal = { id: s.who.id, kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: s.who.roles, accessEpoch: 'e1' };
  const expectedEpoch = s.stale ? 'e2' : 'e1';
  const decideWith = (pr, epoch, resource, action) => authorize(wcompiled, { principal: pr, resource, action, expectedAccessEpoch: epoch });
  let subject = { principal, epoch: expectedEpoch };
  let d = decideWith(principal, expectedEpoch, WRES, s.who.action);
  track.decision = d;
  let staleRetry = false;
  if (d.outcome === 'deny' && d.reasonCode === 'STALE_CONTEXT' && s.refresh !== 'absent') {
    if (s.refresh === 'throw') return { result: { status: 'refused', stage: 'authorize', reasonCode: 'HOST_ERROR', ...base } };
    staleRetry = true;
    if (s.refresh === 'fresh') subject = { principal: { ...principal, accessEpoch: expectedEpoch }, epoch: expectedEpoch };
    d = decideWith(subject.principal, subject.epoch, WRES, s.who.action);
    track.decision = d;
  }
  if (d.outcome !== 'allow') return { result: { status: 'refused', stage: 'authorize', reasonCode: d.reasonCode, staleRetry } };
  const target = { type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', action: s.who.action };
  const v = validateWrite(wcompiled, d, target, input);
  if (v.status !== 'ok') return { result: { status: 'refused', stage: 'validate', reasonCode: v.reasonCode, staleRetry } };
  const command = { target, changes: { ...v.changes }, accessEpoch: d.evidence.accessEpoch };
  if (s.commit === 'rejected') return { command, result: { status: 'rejected', staleRetry } };
  if (s.commit === 'throw') return { command, result: { status: 'commit_unknown', reasonCode: 'HOST_ERROR', staleRetry } };
  if (!s.respond) return { command, result: { status: 'committed', staleRetry } };
  const withheld = (stage, reasonCode) => ({ command, result: { status: 'committed', staleRetry, responseRefused: { stage, reasonCode } } });
  if (s.commit === 'no-after') return withheld('load', 'NOT_FOUND');
  // A committed outcome whose `after` throws stays committed: only the response is withheld.
  if (s.commit === 'after-throws') return withheld('load', 'HOST_ERROR');
  const rd = decideWith(subject.principal, subject.epoch, WAFTER.resource, 'read');
  track.response = rd;
  if (rd.outcome !== 'allow') return withheld('authorize', rd.reasonCode);
  const p = protectRead(wprotection, rd, sourceOf(WAFTER.resource, WAFTER.values));
  track.protection = p;
  if (p.status !== 'protected') return withheld('protect', p.reasonCode);
  if (s.final === false) return withheld('final_check', 'FINAL_CHECK_FAILED');
  if (s.final === 'throw') return withheld('final_check', 'HOST_ERROR');
  return { command, result: { status: 'committed', staleRetry }, bytes: Buffer.from(p.response.copyBytes()) };
}

test(`E01/D04: enforceWrite commits only validated changes, never after a refusal, and seals any response (seed ${SEED}, ${RUNS} runs)`, async () => {
  const counts = {};
  await fc.assert(
    fc.asyncProperty(wscenario, winput, async (s, input) => {
      const commands = [];
      const m = metered(s.metrics);
      const plan = {
        ...m.plan,
        compiled: wcompiled, resourceType: 'Ticket', action: s.who.action, resourceId: 't-1', input,
        principal: { id: s.who.id, kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: s.who.roles, accessEpoch: 'e1' },
        expectedAccessEpoch: s.stale ? 'e2' : 'e1',
        load: async () => {
          if (s.load === 'throw') throw new Error(`${SECRET}-db`);
          return s.load === 'none' ? undefined : s.load === 'other' ? { ...WRES, id: 't-2' } : structuredClone(WRES);
        },
        ...(s.refresh === 'absent' ? {} : {
          refreshPrincipal: () => {
            if (s.refresh === 'throw') throw new Error(`${SECRET}-directory`);
            const epoch = s.stale ? 'e2' : 'e1';
            return { principal: { id: s.who.id, kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: s.who.roles, accessEpoch: s.refresh === 'fresh' ? epoch : 'e1' }, expectedAccessEpoch: epoch };
          },
        }),
        commit: async (command) => {
          commands.push(command);
          if (s.commit === 'throw') throw new Error(`${SECRET}-deadlock`);
          if (s.commit === 'rejected') return { status: 'rejected' };
          if (s.commit === 'after-throws') return Object.defineProperty({ status: 'committed' }, 'after', { get: () => { throw new Error(`${SECRET}-after`); } });
          return s.commit === 'no-after' ? { status: 'committed' } : { status: 'committed', after: structuredClone(WAFTER) };
        },
        ...(s.respond ? { respond: { protection: wprotection, finalCheck: async () => { if (s.final === 'throw') throw new Error(`${SECRET}-x`); return s.final; } } } : {}),
      };
      const track = {};
      const want = expectedWrite(s, input, track);
      const r = await enforceWrite(plan);
      // E03, E05: no input value, ID or host error in the evidence or the counters.
      m.check(r, [s.who.id, 't-1', 'org-a', MARK, SECRET, 'METRICS-SECRET']);
      if (r.status !== 'refused' || r.stage !== 'load') assert.deepEqual(plain(r.evidence.decision), plain(expectedRecord(track.decision)));
      assert.deepEqual(plain(r.evidence.response?.decision), track.response === undefined ? undefined : plain(expectedRecord(track.response)));
      assert.deepEqual(plain(r.evidence.response?.protection), track.protection === undefined ? undefined : protectionRecordOf(track.protection));
      assert.ok(Object.isFrozen(r));
      const key = r.status === 'refused' ? `refused:${r.stage}` : r.status === 'committed' ? (r.response ? 'committed+response' : 'committed') : r.status;
      counts[key] = (counts[key] ?? 0) + 1;
      assert.ok(!leaks(r), JSON.stringify(r));
      // The commit: called once with exactly the validated changes and target, or never.
      if (want.command === undefined) assert.equal(commands.length, 0, JSON.stringify(r));
      else {
        assert.equal(commands.length, 1);
        assert.deepEqual({ target: { ...commands[0].target }, changes: { ...commands[0].changes }, accessEpoch: commands[0].accessEpoch }, want.command);
      }
      if (want.bytes) {
        assert.equal(r.status, 'committed');
        assert.deepEqual(Buffer.from(r.response.copyBytes()), want.bytes);
        assert.deepEqual(Object.keys(r).sort(), ['evidence', 'response', 'staleRetry', 'status']);
      } else {
        assert.deepEqual(bare(JSON.parse(JSON.stringify(r))), want.result);
        assert.ok(!('response' in r));
      }
    }),
    params,
  );
  for (const k of ['refused:load', 'refused:authorize', 'refused:validate', 'rejected', 'commit_unknown', 'committed', 'committed+response']) {
    assert.ok((counts[k] ?? 0) > RUNS / 100, JSON.stringify(counts));
  }
});
