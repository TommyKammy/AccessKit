// E1-02: the async model of enforcement (acceptance E02, E04; 08 §1 "Async model": context/epoch
// change, cancel, abort ignored, callback re-entry, parallel completions in any order, under a
// test scheduler; INV-11; S05, S23). fast-check's scheduler decides when each host callback
// settles and when each new run starts, so the completions of parallel runs come in every order.
//
// Reproduce a failure with the seed and path that fast-check prints, or with AK_SEED / AK_RUNS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { compileProtectionProfile } from '@accesskit-js/protector-json';
import { createOwner, enforceRead, enforceWrite } from '@accesskit-js/enforcement';
import { SEED, RUNS } from '../support/fixtures.mjs';
import { writeCatalog, writeCatalogRef, writePolicy, writePolicyRef } from '../support/write-catalog.mjs';
import { checkEvidence, checkMetrics, recordingPort } from '../support/evidence-check.mjs';

/** A result without its evidence (E1-03), for comparing the E1-01/E1-02 shape. */
const bare = ({ evidence, ...rest }) => rest;

// The scheduler runs are slower than the other properties; a tenth of AK_RUNS, at least 100.
const params = { seed: SEED, numRuns: Math.max(100, Math.floor(RUNS / 10)) };
// A run that never ends fails the test, not hangs it.
const T = { timeout: 60_000 };
const r0 = compilePolicy(writePolicy, writePolicyRef, writeCatalog, writeCatalogRef, createCaslProvider());
assert.equal(r0.status, 'ok');
const compiled = r0.compiled;
const protection = compileProtectionProfile(compiled, { profileId: 'ticket-read', revision: 1, resourceType: 'Ticket', action: 'read', rules: [{ field: 'internalNote', effect: 'remove' }] }).protection;
const principal = { id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'], accessEpoch: 'e1' };
const RESOURCE = Object.freeze({ type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', attributes: { ownerId: 'u-emp', restricted: false, status: 'open', priority: 2 } });
const rowOf = (version, title) => ({ resource: { ...RESOURCE, version }, values: { id: 't-1', title, status: 'open', internalNote: 'NOTE-SECRET', priority: 2, escalated: false } });
const bodyOf = (response) => JSON.parse(Buffer.from(response.copyBytes()).toString());

function countingSignal() {
  const listeners = new Set();
  let aborted = false;
  let reason;
  return {
    get aborted() { return aborted; },
    get reason() { return reason; },
    addEventListener(type, listener) { listeners.add(listener); },
    removeEventListener(type, listener) { listeners.delete(listener); },
    abort(r) {
      if (aborted) return;
      aborted = true;
      reason = r;
      for (const l of [...listeners]) l();
    },
    get listeners() { return listeners.size; },
  };
}

async function withUnhandledCheck(run) {
  const seen = [];
  const onUnhandled = (e) => seen.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    await run();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(seen, [], 'no rejection is left unhandled');
}

/** A read's host behaviour: its load, and what its final check answers. */
const readHost = fc.record({
  load: fc.constantFrom('row', 'row', 'row', 'throw'),
  final: fc.constantFrom(true, true, false, 'stale-once', 'stale-always'),
});

/** The read's result if nothing aborts it (the model; the run's i-th load returns title `T<run>-<i>`). */
function expectedRead(run, h) {
  if (h.load === 'throw') return { status: 'refused', stage: 'load', reasonCode: 'HOST_ERROR', staleRetry: false };
  if (h.final === true) return { status: 'deliver', title: `T${run}-1`, staleRetry: false };
  if (h.final === false) return { status: 'refused', stage: 'final_check', reasonCode: 'FINAL_CHECK_FAILED', staleRetry: false };
  if (h.final === 'stale-once') return { status: 'deliver', title: `T${run}-2`, staleRetry: true };
  return { status: 'refused', stage: 'final_check', reasonCode: 'STALE_CONTEXT', staleRetry: true };
}
const shapeOf = (r) => (r.status === 'deliver' ? { status: 'deliver', title: bodyOf(r.response).title, staleRetry: r.staleRetry } : bare(r));

test(`E02/E04: parallel reads in any completion order: only the latest claim's result stays, nothing late is used (seed ${SEED})`, T, async () => {
  const counts = { aborted: 0, completedEarly: 0, staleRetried: 0 };
  await fc.assert(
    fc.asyncProperty(fc.scheduler(), fc.array(readHost, { minLength: 2, maxLength: 4 }), async (s, hosts) => {
      await withUnhandledCheck(async () => {
        const owner = createOwner();
        const claimOrder = [];
        const applied = [];
        const results = [];
        const done = [];
        const signals = [];
        const ports = [];
        const sentAtEnd = [];
        const late = [];
        const start = (i) => {
          const h = hosts[i];
          const signal = countingSignal();
          signals[i] = signal;
          claimOrder.push(i);
          const claim = owner.claim(() => signal.abort());
          let loads = 0;
          const called = (name) => { if (done[i]) late.push(`${name} of run ${i} after it ended`); };
          // The scheduler decides when the value is released; the throw comes after that, from the
          // host's own promise (a rejection held inside the scheduler would look unhandled).
          const scheduledLoad = s.scheduleFunction(async function load() {
            loads++;
            return h.load === 'throw' ? undefined : rowOf(`${i}.${loads}`, `T${i}-${loads}`);
          });
          let started = 0;
          const load = async (c) => {
            // A third load would be a second retry: it fails instead of looping.
            if (++started > 2) throw new Error('a second retry');
            const row = await scheduledLoad(c);
            if (h.load === 'throw') throw new Error('db');
            return row;
          };
          const finalCheck = s.scheduleFunction(async function finalCheck(c) {
            if (h.final === 'stale-once') return c.resourceVersion === `${i}.1` ? 'stale' : true;
            return h.final === 'stale-always' ? 'stale' : h.final;
          });
          ports[i] = recordingPort();
          const plan = {
            compiled, protection, resourceId: 't-1', principal, expectedAccessEpoch: 'e1', signal, metrics: ports[i].port,
            load: (c) => { called('load'); return load(c); },
            finalCheck: (c) => { called('finalCheck'); return finalCheck(c); },
          };
          return enforceRead(plan).then((r) => {
            done[i] = true;
            results[i] = r;
            sentAtEnd[i] = ports[i].events.length;
            owner.settle(claim, () => applied.push(i));
          });
        };
        const runs = hosts.map((_, i) => s.schedule(Promise.resolve(i), `start ${i}`).then(start));
        // Release scheduled tasks (starts, loads, final checks) until every run has ended.
        await s.waitFor(Promise.all(runs));

        const last = claimOrder.at(-1);
        const rank = (i) => claimOrder.indexOf(i);
        assert.deepEqual(late, [], 'no host callback is called after its run ended');
        for (const [i, r] of results.entries()) {
          assert.ok(Object.isFrozen(r));
          // E03, E05: the evidence agrees with the result; the counters were all sent when the run ended.
          checkEvidence(r, { failures: 0 });
          checkMetrics(ports[i].events, r);
          assert.ok(sentAtEnd[i] > 0);
          assert.equal(ports[i].events.length, sentAtEnd[i], `run ${i}: no counter after the run ended`);
          assert.equal(signals[i].listeners, 0, `run ${i}: no listener left`);
          if (r.status === 'refused' && r.reasonCode === 'ABORTED') {
            // Only a superseded run is aborted, and an aborted run never delivers.
            assert.notEqual(i, last);
            counts.aborted++;
          } else {
            assert.deepEqual(shapeOf(r), expectedRead(i, hosts[i]), `run ${i}`);
            if (i !== last) counts.completedEarly++;
            if (r.staleRetry && r.status === 'deliver') counts.staleRetried++;
          }
        }
        // The latest claim is never aborted and always applied, last; an older result never
        // overwrites a newer one.
        assert.deepEqual(shapeOf(results[last]), expectedRead(last, hosts[last]));
        assert.equal(applied.at(-1), last);
        for (let k = 1; k < applied.length; k++) assert.ok(rank(applied[k - 1]) < rank(applied[k]), JSON.stringify({ applied, claimOrder }));
      });
    }),
    params,
  );
  for (const k of Object.keys(counts)) assert.ok(counts[k] > params.numRuns / 20, JSON.stringify(counts));
});

/** Where the write's signal aborts, and how a callback that ignores it settles later. */
const writeCase = fc.record({
  abortAt: fc.constantFrom('none', 'before', 'load', 'validate', 'commit', 'commit-sync', 'final'),
  deadline: fc.boolean(),
  respond: fc.boolean(),
  settle: fc.constantFrom('resolve', 'reject', 'never'),
  outcome: fc.constantFrom('committed', 'committed', 'rejected'),
});

function expectedWrite(w) {
  const code = w.deadline ? 'DEADLINE_EXCEEDED' : 'ABORTED';
  const ok = w.outcome === 'committed';
  switch (w.abortAt) {
    case 'before':
    case 'load':
      return { result: { status: 'refused', stage: 'load', reasonCode: code, staleRetry: false }, commits: 0 };
    case 'validate':
      return { result: { status: 'refused', stage: 'commit', reasonCode: code, staleRetry: false }, commits: 0 };
    case 'commit':
      return { result: { status: 'commit_unknown', reasonCode: code, staleRetry: false }, commits: 1 };
    case 'commit-sync':
      if (!ok) return { result: { status: 'rejected', staleRetry: false }, commits: 1 };
      return { result: w.respond ? { status: 'committed', staleRetry: false, responseRefused: { stage: 'load', reasonCode: code } } : { status: 'committed', staleRetry: false }, commits: 1 };
    case 'final':
      if (!ok) return { result: { status: 'rejected', staleRetry: false }, commits: 1 };
      // Without a response, there is no final check to abort in.
      return { result: w.respond ? { status: 'committed', staleRetry: false, responseRefused: { stage: 'final_check', reasonCode: code } } : { status: 'committed', staleRetry: false }, commits: 1 };
    default:
      if (!ok) return { result: { status: 'rejected', staleRetry: false }, commits: 1 };
      return { result: { status: 'committed', staleRetry: false }, response: w.respond, commits: 1 };
  }
}

test(`E04: the write under an abort at every step: never a commit after it, never a result taken from after it (seed ${SEED})`, T, async () => {
  const counts = {};
  await fc.assert(
    fc.asyncProperty(writeCase, async (w) => {
      await withUnhandledCheck(async () => {
        const signal = countingSignal();
        const abort = () => signal.abort(w.deadline ? Object.assign(new Error('deadline'), { name: 'TimeoutError' }) : undefined);
        if (w.abortAt === 'before') abort();
        let ended = false;
        const calls = [];
        const late = [];
        const call = (name) => { if (ended) late.push(name); calls.push(name); };
        let settleLate;
        // A callback that ignores the abort: it settles only when the test says so, after the run.
        const ignoring = (value) => new Promise((resolve, reject) => {
          settleLate = () => (w.settle === 'resolve' ? resolve(value) : w.settle === 'reject' ? reject(new Error('late')) : undefined);
          abort();
        });
        const outcome = () => (w.outcome === 'committed' ? { status: 'committed', after: rowOf('8', 'after') } : { status: 'rejected' });
        const metered = recordingPort();
        const plan = {
          compiled, resourceType: 'Ticket', action: 'update', resourceId: 't-1', principal, expectedAccessEpoch: 'e1', signal, metrics: metered.port,
          load: () => { call('load'); return w.abortAt === 'load' ? ignoring(structuredClone(RESOURCE)) : structuredClone(RESOURCE); },
          get input() { if (w.abortAt === 'validate') abort(); return { status: 'closed' }; },
          commit: (command) => {
            call('commit');
            assert.deepEqual(JSON.parse(JSON.stringify(command.changes)), { status: 'closed' });
            if (w.abortAt === 'commit') return ignoring(outcome());
            if (w.abortAt === 'commit-sync') abort();
            return outcome();
          },
          ...(w.respond ? { respond: { protection, finalCheck: () => { call('finalCheck'); return w.abortAt === 'final' ? ignoring(true) : true; } } } : {}),
        };
        const r = await enforceWrite(plan);
        ended = true;
        const sent = metered.events.length;
        settleLate?.();
        await new Promise((resolve) => setImmediate(resolve));
        // E03, E05: the evidence agrees with the result; nothing is counted after the result, even
        // when a late commit outcome arrives.
        checkEvidence(r, { failures: 0 });
        checkMetrics(metered.events, r);
        assert.equal(metered.events.length, sent);
        const want = expectedWrite(w);
        assert.ok(Object.isFrozen(r));
        assert.equal(calls.filter((c) => c === 'commit').length, want.commits, JSON.stringify(calls));
        if (want.response) {
          assert.equal(r.status, 'committed');
          assert.equal(bodyOf(r.response).title, 'after');
        } else {
          assert.deepEqual(bare(JSON.parse(JSON.stringify(r))), want.result);
          assert.ok(!('response' in r));
        }
        assert.deepEqual(late, []);
        assert.equal(signal.listeners, 0);
        const key = `${w.abortAt}:${r.status}`;
        counts[key] = (counts[key] ?? 0) + 1;
      });
    }),
    params,
  );
  for (const at of ['none', 'before', 'load', 'validate', 'commit', 'commit-sync', 'final']) {
    assert.ok(Object.keys(counts).some((k) => k.startsWith(`${at}:`)), JSON.stringify(counts));
  }
});
