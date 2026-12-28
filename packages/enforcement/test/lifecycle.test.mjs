// E1-02: the request's signal and the final check on the decision's epoch and version (acceptance
// E02, E04; 04 §4 ライフサイクル; 03 §2; INV-11; S05, S23). Unit cases over the write test catalog:
// an abort before, during and after each host callback; a deadline; a callback that ignores the
// abort and settles late; the listener never left behind; 'stale' at the final check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { compileProtectionProfile } from '@accesskit-js/protector-json';
import { enforceRead, enforceWrite } from '@accesskit-js/enforcement';
import { writeCatalog, writeCatalogRef, writePolicy, writePolicyRef } from '../../../test/support/write-catalog.mjs';

/** A result without its evidence (E1-03), for comparing the E1-01/E1-02 shape. */
const bare = ({ evidence, ...rest }) => rest;

// A run that never ends (waiting for a callback that ignores the abort) fails the test, not hangs it.
const T = { timeout: 10_000 };

const r0 = compilePolicy(writePolicy, writePolicyRef, writeCatalog, writeCatalogRef, createCaslProvider());
assert.equal(r0.status, 'ok', JSON.stringify(r0));
const compiled = r0.compiled;
const p0 = compileProtectionProfile(compiled, { profileId: 'ticket-read', revision: 1, resourceType: 'Ticket', action: 'read', rules: [{ field: 'internalNote', effect: 'remove' }] });
assert.equal(p0.status, 'ok', JSON.stringify(p0));
const protection = p0.protection;

const principal = (epoch = 'e1') => ({ id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'], accessEpoch: epoch });
const RESOURCE = Object.freeze({ type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', attributes: { ownerId: 'u-emp', restricted: false, status: 'open', priority: 2 } });
const VALUES = Object.freeze({ id: 't-1', title: 'Printer on fire', status: 'open', internalNote: 'NOTE-SECRET', priority: 2, escalated: false, secretKey: 'KEY-SECRET' });
const rowOf = (version = '7', title = VALUES.title) => ({ resource: { ...RESOURCE, version }, values: { ...VALUES, title } });
const bodyOf = (response) => JSON.parse(Buffer.from(response.copyBytes()).toString());

const tick = () => new Promise((resolve) => setImmediate(resolve));
/** Waits (a bounded number of turns) until `ready()`: a run that never gets there fails, not spins. */
async function until(ready, what) {
  for (let k = 0; !ready(); k++) {
    assert.ok(k < 1000, `never reached: ${what}`);
    await tick();
  }
}
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** An AbortSignal stand-in that counts the listeners attached to it. */
function countingSignal() {
  const listeners = new Set();
  let aborted = false;
  let reason;
  return {
    get aborted() { return aborted; },
    get reason() { return reason; },
    addEventListener(type, listener) { assert.equal(type, 'abort'); listeners.add(listener); },
    removeEventListener(type, listener) { listeners.delete(listener); },
    abort(r = Object.assign(new Error('aborted'), { name: 'AbortError' })) {
      if (aborted) return;
      aborted = true;
      reason = r;
      for (const l of [...listeners]) l();
    },
    get listeners() { return listeners.size; },
  };
}

/** Records rejections nobody handled while `run` and a few turns after it ran. */
async function unhandledDuring(run) {
  const seen = [];
  const onUnhandled = (e) => seen.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    await run();
    await tick();
    await tick();
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  return seen;
}

function readPlan(o = {}) {
  const calls = [];
  const plan = {
    compiled, protection, resourceId: 't-1', principal: principal(), expectedAccessEpoch: 'e1',
    load: async () => { calls.push('load'); return rowOf(); },
    finalCheck: async () => { calls.push('finalCheck'); return true; },
    ...o,
  };
  return { plan, calls };
}

function writePlan(o = {}) {
  const calls = [];
  const plan = {
    compiled, resourceType: 'Ticket', action: 'update', resourceId: 't-1', principal: principal(), expectedAccessEpoch: 'e1',
    input: { status: 'closed' },
    load: async () => { calls.push('load'); return structuredClone(RESOURCE); },
    commit: async () => { calls.push('commit'); return { status: 'committed', after: rowOf('8') }; },
    respond: { protection, finalCheck: async () => { calls.push('finalCheck'); return true; } },
    ...o,
  };
  return { plan, calls };
}

test('E04: an aborted signal before the start: no host callback is called', T, async () => {
  const signal = countingSignal();
  signal.abort();
  const read = readPlan({ signal });
  assert.deepEqual(bare(await enforceRead(read.plan)), { status: 'refused', stage: 'load', reasonCode: 'ABORTED', staleRetry: false });
  assert.deepEqual(read.calls, []);
  const write = writePlan({ signal });
  assert.deepEqual(bare(await enforceWrite(write.plan)), { status: 'refused', stage: 'load', reasonCode: 'ABORTED', staleRetry: false });
  assert.deepEqual(write.calls, []);
  assert.equal(signal.listeners, 0);
});

test('E04: an abort during a read callback that ignores it: the read stops waiting, and its late result is discarded', T, async () => {
  for (const at of ['load', 'refresh', 'finalCheck']) {
    for (const late of ['resolve', 'reject']) {
      const signal = countingSignal();
      const pending = deferred();
      const calls = [];
      const wait = (name, value) => { calls.push(name); return pending.promise.then(() => value); };
      const plan = {
        compiled, protection, resourceId: 't-1', signal,
        // For the refresh case, a stale principal leads to the refresh.
        principal: principal(at === 'refresh' ? 'e0' : 'e1'), expectedAccessEpoch: 'e1',
        load: (c) => { assert.equal(c.signal, signal); return at === 'load' ? wait('load', rowOf()) : (calls.push('load'), rowOf()); },
        refreshPrincipal: (c) => { assert.equal(c.signal, signal); return wait('refresh', { principal: principal(), expectedAccessEpoch: 'e1' }); },
        finalCheck: (c) => { assert.equal(c.signal, signal); return at === 'finalCheck' ? wait('finalCheck', true) : (calls.push('finalCheck'), true); },
      };
      let r;
      const unhandled = await unhandledDuring(async () => {
        const running = enforceRead(plan);
        await until(() => calls.includes(at), at);
        assert.equal(signal.listeners, 1, `${at}: one listener while waiting`);
        signal.abort();
        r = await running;
        if (late === 'resolve') pending.resolve();
        else pending.reject(new Error('late'));
      });
      const stage = at === 'load' ? 'load' : at === 'refresh' ? 'authorize' : 'final_check';
      // A refresh that did not finish is no retry (as a refresh that throws, E1-01).
      assert.deepEqual(bare(r), { status: 'refused', stage, reasonCode: 'ABORTED', staleRetry: false }, `${at} ${late}`);
      assert.equal(calls.at(-1), at, `${at}: nothing is called after the abort`);
      assert.equal(signal.listeners, 0, `${at}: the listener is removed`);
      assert.deepEqual(unhandled, [], `${at} ${late}: a late rejection is not left unhandled`);
    }
  }
});

test('E04: a deadline (a reason named TimeoutError) is DEADLINE_EXCEEDED; any other reason is ABORTED', T, async () => {
  // A real AbortSignal.timeout, and a load slower than it that ignores it.
  const slow = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms));
  const timed = readPlan({ signal: AbortSignal.timeout(5), load: () => slow(200, rowOf()) });
  const started = Date.now();
  assert.deepEqual(bare(await enforceRead(timed.plan)), { status: 'refused', stage: 'load', reasonCode: 'DEADLINE_EXCEEDED', staleRetry: false });
  assert.ok(Date.now() - started < 150, 'the read does not wait for the slow load');
  // A real AbortController, aborted while the final check waits.
  const controller = new AbortController();
  const cancelled = readPlan({ signal: controller.signal, finalCheck: () => { setTimeout(() => controller.abort(), 1); return slow(200, true); } });
  assert.deepEqual(bare(await enforceRead(cancelled.plan)), { status: 'refused', stage: 'final_check', reasonCode: 'ABORTED', staleRetry: false });
  for (const [name, reason, code] of [
    ['an object named TimeoutError', { name: 'TimeoutError' }, 'DEADLINE_EXCEEDED'],
    ['a DOMException TimeoutError', new DOMException('t', 'TimeoutError'), 'DEADLINE_EXCEEDED'],
    ['the string TimeoutError', 'TimeoutError', 'ABORTED'],
    ['no reason', undefined, 'ABORTED'],
    ['a name getter that throws', Object.defineProperty({}, 'name', { get: () => { throw new Error('x'); } }), 'ABORTED'],
  ]) {
    const signal = countingSignal();
    signal.abort(reason);
    assert.equal((await enforceRead(readPlan({ signal }).plan)).reasonCode, code, name);
  }
});

test('E04: an abort inside a synchronous callback or while sealing: nothing is delivered', T, async () => {
  // The load aborts the request and still returns the row.
  const s1 = countingSignal();
  const r1 = readPlan({ signal: s1, load: () => { s1.abort(); return rowOf(); } });
  assert.deepEqual(bare(await enforceRead(r1.plan)), { status: 'refused', stage: 'load', reasonCode: 'ABORTED', staleRetry: false });
  assert.deepEqual(r1.calls, []);
  // The loaded object's `values` getter aborts after the load returned (protectRead itself refuses
  // accessor field values); without a final check, the abort is still seen before delivery.
  const s2 = countingSignal();
  const row = rowOf();
  const loaded = Object.defineProperty({ resource: row.resource }, 'values', { enumerable: true, get: () => { s2.abort(); return row.values; } });
  const r2 = readPlan({ signal: s2, load: () => loaded, finalCheck: undefined });
  assert.deepEqual(bare(await enforceRead(r2.plan)), { status: 'refused', stage: 'final_check', reasonCode: 'ABORTED', staleRetry: false });
  // Not a signal: the plan is refused, never run without its cancellation.
  for (const signal of ['abort', 1, null, {}, { addEventListener() {} }]) {
    const { plan, calls } = readPlan({ signal });
    assert.deepEqual(bare(await enforceRead(plan)), { status: 'refused', stage: 'load', reasonCode: 'HOST_ERROR', staleRetry: false }, String(signal));
    assert.deepEqual(calls, []);
  }
});

test('E04: the write: no commit after an abort; an abort during the commit is commit_unknown; after it, the commit stands', T, async () => {
  // Aborted while the decision and validation ran (the plan's `input` getter; validateWrite itself
  // refuses accessor inputs): the commit was next, and is never called.
  const s1 = countingSignal();
  const w1 = writePlan({ signal: s1 });
  Object.defineProperty(w1.plan, 'input', { get: () => { s1.abort(); return { status: 'closed' }; } });
  assert.deepEqual(bare(await enforceWrite(w1.plan)), { status: 'refused', stage: 'commit', reasonCode: 'ABORTED', staleRetry: false });
  assert.deepEqual(w1.calls, ['load']);

  // Aborted (deadline) while the commit runs and ignores it: unknown, and the late outcome is discarded.
  for (const reason of [undefined, { name: 'TimeoutError' }]) {
    const s2 = countingSignal();
    const pending = deferred();
    const w2 = writePlan({ signal: s2, commit: (command, c) => { assert.equal(c.signal, s2); w2.calls.push('commit'); return pending.promise; } });
    const running = enforceWrite(w2.plan);
    await until(() => w2.calls.includes('commit'), 'commit');
    s2.abort(reason);
    const r = await running;
    pending.resolve({ status: 'committed', after: rowOf('8') });
    await tick();
    assert.deepEqual(bare(r), { status: 'commit_unknown', reasonCode: reason ? 'DEADLINE_EXCEEDED' : 'ABORTED', staleRetry: false });
    assert.deepEqual(w2.calls, ['load', 'commit']);
    assert.equal(s2.listeners, 0);
  }

  // A commit that finished before it saw the abort: committed, and only the response is withheld.
  const s3 = countingSignal();
  const w3 = writePlan({ signal: s3, commit: () => { w3.calls.push('commit'); s3.abort(); return { status: 'committed', after: rowOf('8') }; } });
  assert.deepEqual(bare(JSON.parse(JSON.stringify(await enforceWrite(w3.plan)))), { status: 'committed', staleRetry: false, responseRefused: { stage: 'load', reasonCode: 'ABORTED' } });
  // A rejection that finished before it saw the abort is still a rejection.
  const s4 = countingSignal();
  const w4 = writePlan({ signal: s4, commit: () => { s4.abort(); return { status: 'rejected' }; } });
  assert.deepEqual(bare(await enforceWrite(w4.plan)), { status: 'rejected', staleRetry: false });

  // Aborted while the response's final check waits.
  const s5 = countingSignal();
  const w5 = writePlan({ signal: s5, respond: { protection, finalCheck: () => { s5.abort(); return deferred().promise; } } });
  assert.deepEqual(bare(JSON.parse(JSON.stringify(await enforceWrite(w5.plan)))), { status: 'committed', staleRetry: false, responseRefused: { stage: 'final_check', reasonCode: 'ABORTED' } });
  for (const s of [s1, s3, s4, s5]) assert.equal(s.listeners, 0);
});

test('E02: the final check gets the policy ref, epoch and version the bytes were decided on', T, async () => {
  const signal = countingSignal();
  const seen = [];
  const { plan } = readPlan({ signal, finalCheck: (c) => { seen.push(c); return true; } });
  const r = await enforceRead(plan);
  assert.equal(r.status, 'deliver');
  const [c] = seen;
  assert.ok(Object.isFrozen(c) && Object.isFrozen(c.policyRef));
  assert.deepEqual(Object.keys(c).sort(), ['accessEpoch', 'policyRef', 'resourceVersion', 'signal']);
  assert.deepEqual({ ...c.policyRef }, { ...writePolicyRef });
  assert.equal(c.accessEpoch, 'e1');
  assert.equal(c.resourceVersion, '7');
  assert.equal(c.signal, signal);
  // The write's response: the committed version.
  const wseen = [];
  const w = writePlan({ respond: { protection, finalCheck: (c2) => { wseen.push(c2); return true; } } });
  assert.equal((await enforceWrite(w.plan)).status, 'committed');
  assert.equal(wseen[0].resourceVersion, '8');
  assert.equal(wseen[0].signal, undefined);
});

test("E02: 'stale' at the final check discards the bytes and reads once more on a new snapshot; then refuses", T, async () => {
  // The row changed (version 8) between the load and the final check.
  let loads = 0;
  const contexts = [];
  const calls = [];
  const plan = {
    compiled, protection, resourceId: 't-1', principal: principal(), expectedAccessEpoch: 'e1',
    load: () => { calls.push('load'); loads++; return loads === 1 ? rowOf('7', 'OLD-TITLE') : rowOf('8', 'NEW-TITLE'); },
    refreshPrincipal: () => { calls.push('refresh'); return { principal: principal('e2'), expectedAccessEpoch: 'e2' }; },
    finalCheck: (c) => { calls.push('finalCheck'); contexts.push(c); return c.resourceVersion === '8' && c.accessEpoch === 'e2' ? true : 'stale'; },
  };
  const r = await enforceRead(plan);
  assert.equal(r.status, 'deliver', JSON.stringify(r));
  assert.equal(r.staleRetry, true);
  assert.equal(bodyOf(r.response).title, 'NEW-TITLE');
  assert.deepEqual(calls, ['load', 'finalCheck', 'refresh', 'load', 'finalCheck']);
  assert.deepEqual(contexts.map((c) => [c.accessEpoch, c.resourceVersion]), [['e1', '7'], ['e2', '8']]);

  // Still stale after the retry: refused, no third load.
  // (A third load would mean a second retry: it fails instead of looping.)
  const always = readPlan({ finalCheck: () => 'stale' });
  always.plan.load = () => { always.calls.push('load'); if (always.calls.length > 2) throw new Error('a second retry'); return rowOf(); };
  assert.deepEqual(bare(await enforceRead(always.plan)), { status: 'refused', stage: 'final_check', reasonCode: 'STALE_CONTEXT', staleRetry: true });
  assert.deepEqual(always.calls, ['load', 'load']);
  // Without a refresh callback: the same principal, a new snapshot.
  let n = 0;
  const noRefresh = readPlan({ load: () => rowOf(String(7 + n++)), finalCheck: (c) => (c.resourceVersion === '8' ? true : 'stale') });
  const r2 = await enforceRead(noRefresh.plan);
  assert.equal(r2.status, 'deliver');
  assert.equal(r2.staleRetry, true);
  // The one retry was used by STALE_CONTEXT at the decision: 'stale' at the final check refuses.
  const used = readPlan({
    principal: principal('e0'),
    refreshPrincipal: () => ({ principal: principal(), expectedAccessEpoch: 'e1' }),
    finalCheck: () => 'stale',
  });
  assert.deepEqual(bare(await enforceRead(used.plan)), { status: 'refused', stage: 'final_check', reasonCode: 'STALE_CONTEXT', staleRetry: true });
  // The refresh after a stale final check throws, or is aborted: refused at authorize.
  const thrown = readPlan({ refreshPrincipal: () => { throw new Error('x'); }, finalCheck: () => 'stale' });
  assert.deepEqual(bare(await enforceRead(thrown.plan)), { status: 'refused', stage: 'authorize', reasonCode: 'HOST_ERROR', staleRetry: false });
  const signal = countingSignal();
  const aborted = readPlan({ signal, refreshPrincipal: () => { signal.abort(); }, finalCheck: () => 'stale' });
  assert.deepEqual(bare(await enforceRead(aborted.plan)), { status: 'refused', stage: 'authorize', reasonCode: 'ABORTED', staleRetry: false });
  const ended = readPlan({ refreshPrincipal: () => undefined, finalCheck: () => 'stale' });
  assert.deepEqual(bare(await enforceRead(ended.plan)), { status: 'refused', stage: 'final_check', reasonCode: 'STALE_CONTEXT', staleRetry: true });
  // The write's response is never retried (the commit is not repeated): withheld.
  const w = writePlan({ respond: { protection, finalCheck: () => 'stale' } });
  assert.deepEqual(bare(JSON.parse(JSON.stringify(await enforceWrite(w.plan)))), { status: 'committed', staleRetry: false, responseRefused: { stage: 'final_check', reasonCode: 'STALE_CONTEXT' } });
  assert.deepEqual(w.calls, ['load', 'commit']);
});

test('E04: an abort queued by a synchronous final check, landing in the awaits after it: nothing is delivered', T, async () => {
  const s1 = countingSignal();
  const r1 = readPlan({ signal: s1, finalCheck: () => { queueMicrotask(() => s1.abort()); return true; } });
  assert.deepEqual(bare(await enforceRead(r1.plan)), { status: 'refused', stage: 'final_check', reasonCode: 'ABORTED', staleRetry: false });
  // Without a final check: a load that queues the abort.
  const s2 = countingSignal();
  const r2 = readPlan({ signal: s2, finalCheck: undefined, load: () => { queueMicrotask(() => s2.abort()); return rowOf(); } });
  assert.equal((await enforceRead(r2.plan)).status, 'refused');
  // The write's response: withheld, the commit stands.
  const s3 = countingSignal();
  const w = writePlan({ signal: s3, respond: { protection, finalCheck: () => { queueMicrotask(() => s3.abort()); return true; } } });
  assert.deepEqual(bare(JSON.parse(JSON.stringify(await enforceWrite(w.plan)))), { status: 'committed', staleRetry: false, responseRefused: { stage: 'final_check', reasonCode: 'ABORTED' } });
  for (const s of [s1, s2, s3]) assert.equal(s.listeners, 0);
});

test("E02: after a 'stale' final check, a refresh that gives no principal refuses; the stale one is never used", T, async () => {
  let loads = 0;
  const { plan, calls } = readPlan({
    load: () => { calls.push('load'); loads++; return rowOf(String(6 + loads)); },
    refreshPrincipal: () => { calls.push('refresh'); return undefined; },
    // The second check would accept the new version: the read must not get there.
    finalCheck: (c) => { calls.push('finalCheck'); return c.resourceVersion === '8' ? true : 'stale'; },
  });
  assert.deepEqual(bare(await enforceRead(plan)), { status: 'refused', stage: 'final_check', reasonCode: 'STALE_CONTEXT', staleRetry: true });
  assert.deepEqual(calls, ['load', 'finalCheck', 'refresh']);
});
