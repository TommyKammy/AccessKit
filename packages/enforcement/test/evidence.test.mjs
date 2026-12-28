// E1-03: the evidence of every enforcement result and the operational counters (acceptance E03,
// E05; 03 §2; 04 §4 運用指標; 05 §3; ADR-018, ADR-030; INV-14; S16, S27). Unit cases: the exact
// evidence and counters of each way a read or write ends, nothing of a body, value, input, host
// error or ID in them, and a MetricsPort that fails in any way changing nothing in the result.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { compileProtectionProfile } from '@accesskit-js/protector-json';
import { enforceRead, enforceWrite, METRIC_NAMES } from '@accesskit-js/enforcement';
import { typedCatalog, typedCatalogRef, typedPolicy, typedPolicyRef } from '../../../test/support/typed-catalog.mjs';
import { writeCatalog, writeCatalogRef, writePolicy, writePolicyRef } from '../../../test/support/write-catalog.mjs';
import { checkEvidence, checkMetrics, plain, recordingPort } from '../../../test/support/evidence-check.mjs';

const bare = ({ evidence, ...rest }) => rest;
const bytesOf = (r) => (r.response === undefined ? undefined : Buffer.from(r.response.copyBytes()).toString());
const T = { timeout: 10_000 };

const compileWith = (policy, ref, catalog, cref, provider = createCaslProvider()) => {
  const r = compilePolicy(policy, ref, catalog, cref, provider);
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.compiled;
};
const compiled = compileWith(typedPolicy, typedPolicyRef, typedCatalog, typedCatalogRef);
const protect = (c, rules = []) => {
  const r = compileProtectionProfile(c, { profileId: 'ticket-read', revision: 1, resourceType: 'Ticket', action: 'read', mask: '[withheld]', rules });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.protection;
};
const protection = protect(compiled);

const principal = (id, roles, epoch = 'e1') => ({ id, kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles, accessEpoch: epoch });
const RESOURCE = Object.freeze({ type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', attributes: { ownerId: 'u-emp', restricted: false, status: 'open', priority: 2 } });
const VALUES = Object.freeze({ id: 't-1', title: 'TITLE-SECRET', status: 'open', internalNote: 'NOTE-SECRET', priority: 2, escalated: false, secretKey: 'KEY-SECRET' });
/** Nothing of these may be in evidence or labels: values, IDs of the tenant, principals and resource, host errors. */
const FORBIDDEN = ['TITLE-SECRET', 'NOTE-SECRET', 'KEY-SECRET', 'HOST-SECRET', 'METRICS-SECRET', 'INPUT-SECRET', 'u-agent', 'u-emp', 'u-other', 't-1', 'org-a'];
const rowOf = (version = '7') => ({ resource: { ...structuredClone(RESOURCE), version }, values: { ...VALUES } });

function readPlan(o = {}) {
  return { compiled, protection, resourceId: 't-1', principal: principal('u-agent', ['agent']), expectedAccessEpoch: 'e1', load: async () => rowOf(), finalCheck: async () => true, ...o };
}

/** Runs `plan` with a recording port and checks the evidence and counters (E03, E05). */
async function metered(run, plan, mode = 'ok') {
  const rec = recordingPort(mode);
  // The plan's own properties as they are (a getter stays a getter), and the port.
  const p = Object.defineProperties({}, Object.getOwnPropertyDescriptors(plan));
  p.metrics = rec.port;
  const r = await run(p);
  checkEvidence(r, { forbidden: FORBIDDEN, failures: mode === 'throw' ? rec.events.length : 0 });
  checkMetrics(rec.events, r, { forbidden: FORBIDDEN });
  return { r, events: rec.events.map(([n, l]) => [n, { ...l }]) };
}

const POLICY_REF = { ...typedPolicyRef };
const CATALOG_REF = { ...typedCatalogRef };

test('METRIC_NAMES: contracts/11 §3\'s five names and the composition\'s two, frozen', () => {
  assert.deepEqual(METRIC_NAMES, ['authz_decision', 'provider_error', 'stale_retry', 'dlp_result', 'protection_blocked', 'enforcement_result', 'response_withheld']);
  assert.ok(Object.isFrozen(METRIC_NAMES));
});

test('E03: a delivered read: the decision without IDs, the protection, and the final check as the confirmation point (03 §2)', async () => {
  const { r, events } = await metered(enforceRead, readPlan());
  assert.equal(r.status, 'deliver');
  const { decision, ...rest } = plain(r.evidence);
  assert.deepEqual(rest, {
    operation: 'read', outcome: 'deliver',
    protection: { outcome: 'allow', profileId: 'ticket-read', revision: 1, detectorVersions: [], findingCount: 0 },
    confirmedBy: 'final_check', metricsFailures: 0,
  });
  assert.deepEqual(Object.keys(decision), ['outcome', 'policyRef', 'catalogRef', 'providerVersion', 'principalKind', 'accessEpoch', 'resourceVersion', 'matchedRuleIds', 'ignoredRoleCount']);
  assert.deepEqual({ ...decision, providerVersion: undefined, matchedRuleIds: undefined }, {
    outcome: 'allow', policyRef: POLICY_REF, catalogRef: CATALOG_REF, providerVersion: undefined, principalKind: 'human', accessEpoch: 'e1', resourceVersion: '7', matchedRuleIds: undefined, ignoredRoleCount: 0,
  });
  assert.ok(decision.matchedRuleIds.length > 0);
  assert.deepEqual(events, [['authz_decision', { outcome: 'allow' }], ['enforcement_result', { operation: 'read', outcome: 'deliver' }]]);
  // Without a final check, the decision itself confirmed the bytes.
  const plain2 = await metered(enforceRead, readPlan({ finalCheck: undefined }));
  assert.equal(plain2.r.evidence.confirmedBy, 'decision');
});

test('E03: refusals: the stage and reason; a deny and an error told apart; no decision before one was made', async () => {
  const none = await metered(enforceRead, readPlan({ load: () => undefined }));
  assert.deepEqual(plain(none.r.evidence), { operation: 'read', outcome: 'refused', stage: 'load', reasonCode: 'NOT_FOUND', metricsFailures: 0 });
  assert.deepEqual(none.events, [['enforcement_result', { operation: 'read', outcome: 'refused', stage: 'load', reasonCode: 'NOT_FOUND' }]]);

  const deny = await metered(enforceRead, readPlan({ principal: principal('u-other', []) }));
  assert.equal(deny.r.evidence.decision.outcome, 'deny');
  assert.equal(deny.r.evidence.decision.reasonCode, 'NO_GRANT');
  assert.ok(!('protection' in deny.r.evidence));
  assert.deepEqual(deny.events, [
    ['authz_decision', { outcome: 'deny', reasonCode: 'NO_GRANT' }],
    ['enforcement_result', { operation: 'read', outcome: 'refused', stage: 'authorize', reasonCode: 'NO_GRANT' }],
  ]);

  // An attribute of the wrong type: an error with core's full evidence (rank 3).
  const bad = rowOf();
  bad.resource.attributes.priority = 'HOST-SECRET';
  const error = await metered(enforceRead, readPlan({ load: () => bad }));
  assert.deepEqual([error.r.evidence.decision.outcome, error.r.evidence.decision.reasonCode], ['error', 'INVALID_INPUT']);
  // A malformed principal: core's minimal error evidence (ADR-022: the refs of the genuine compiled
  // policy, nothing of the request), and no more than it.
  const malformed = await metered(enforceRead, readPlan({ principal: { ...principal('u-agent', ['agent']), kind: 'HOST-SECRET' } }));
  assert.deepEqual({ ...plain(malformed.r.evidence.decision), providerVersion: undefined }, { outcome: 'error', reasonCode: 'INVALID_INPUT', policyRef: POLICY_REF, catalogRef: CATALOG_REF, providerVersion: undefined });
});

test('E03: a host error is only HOST_ERROR: its message, stack and name are in no evidence or label', async () => {
  const thrower = (name) => () => { const e = new Error(`HOST-SECRET ${name}`); e.name = 'HOST-SECRET'; throw e; };
  for (const [stage, o] of [
    ['load', { load: thrower('load') }],
    ['final_check', { finalCheck: thrower('final') }],
    ['authorize', { principal: principal('u-agent', ['agent'], 'e0'), refreshPrincipal: thrower('refresh') }],
  ]) {
    const { r } = await metered(enforceRead, readPlan(o));
    assert.deepEqual([r.stage, r.reasonCode], [stage, 'HOST_ERROR']);
  }
  const plan = readPlan();
  Object.defineProperty(plan, 'protection', { get: thrower('getter'), enumerable: true });
  const { r } = await metered(enforceRead, plan);
  assert.deepEqual([r.stage, r.reasonCode], ['load', 'HOST_ERROR']);
});

test('E05: a stale decision: one retry counted where it began, and the evidence is of the decision after it', async () => {
  const { r, events } = await metered(enforceRead, readPlan({
    principal: principal('u-agent', ['agent'], 'e1'), expectedAccessEpoch: 'e0',
    refreshPrincipal: () => ({ principal: principal('u-agent', ['agent'], 'e2'), expectedAccessEpoch: 'e2' }),
  }));
  assert.equal(r.status, 'deliver');
  assert.equal(r.evidence.retry, 'authorize');
  assert.equal(r.evidence.decision.accessEpoch, 'e2');
  assert.deepEqual(events, [
    ['authz_decision', { outcome: 'deny', reasonCode: 'STALE_CONTEXT' }],
    ['authz_decision', { outcome: 'allow' }],
    ['stale_retry', { stage: 'authorize' }],
    ['enforcement_result', { operation: 'read', outcome: 'deliver' }],
  ]);
});

test('E05: \'stale\' at the final check: counted at final_check; the evidence is of the second attempt (the confirmed version)', async () => {
  let n = 0;
  const { r, events } = await metered(enforceRead, readPlan({
    load: () => rowOf(String(7 + n++)),
    finalCheck: (c) => (c.resourceVersion === '8' ? true : 'stale'),
  }));
  assert.equal(r.status, 'deliver');
  assert.deepEqual([r.evidence.retry, r.evidence.decision.resourceVersion, r.evidence.confirmedBy], ['final_check', '8', 'final_check']);
  assert.deepEqual(events.map(([name, l]) => `${name}:${l.outcome ?? l.stage}`), ['authz_decision:allow', 'stale_retry:final_check', 'authz_decision:allow', 'enforcement_result:deliver']);
  // The second attempt finds no row: nothing of the first attempt's decision or protection stays.
  let m = 0;
  const gone = await metered(enforceRead, readPlan({ load: () => (m++ === 0 ? rowOf() : undefined), finalCheck: () => 'stale' }));
  assert.deepEqual(plain(gone.r.evidence), { operation: 'read', outcome: 'refused', stage: 'load', reasonCode: 'NOT_FOUND', retry: 'final_check', metricsFailures: 0 });
});

test('E05: a protection that gives no bytes: counted with the profile\'s id; a forged profile\'s id is never used', async () => {
  const blocking = protect(compiled, [{ field: 'internalNote', effect: 'block' }]);
  const { r, events } = await metered(enforceRead, readPlan({ protection: blocking }));
  assert.deepEqual([r.stage, r.reasonCode], ['protect', 'BLOCKED_FIELD']);
  assert.deepEqual(plain(r.evidence.protection), { outcome: 'blocked', reasonCode: 'BLOCKED_FIELD', profileId: 'ticket-read', revision: 1 });
  assert.deepEqual(events[1], ['protection_blocked', { outcome: 'blocked', reasonCode: 'BLOCKED_FIELD', profileId: 'ticket-read' }]);

  const forged = Object.freeze({ profileId: 'HOST-SECRET-profile', revision: 1, resourceType: 'Ticket', action: 'read' });
  const f = await metered(enforceRead, readPlan({ protection: forged }));
  assert.deepEqual([f.r.stage, f.r.reasonCode], ['protect', 'INVALID_PROFILE']);
  assert.deepEqual(plain(f.r.evidence.protection), { outcome: 'error', reasonCode: 'INVALID_PROFILE' });
  assert.deepEqual(f.events[1], ['protection_blocked', { outcome: 'error', reasonCode: 'INVALID_PROFILE' }]);
});

test('E05: a provider error is counted as such', async () => {
  const throwing = { version: 'throwing-1', prepare: (rules) => ({ status: 'ok', handle: rules }), matchRules: () => { throw new Error('HOST-SECRET provider'); } };
  const c = compileWith(typedPolicy, typedPolicyRef, typedCatalog, typedCatalogRef, throwing);
  const { r, events } = await metered(enforceRead, readPlan({ compiled: c, protection: protect(c) }));
  assert.deepEqual([r.stage, r.reasonCode], ['authorize', 'PROVIDER_ERROR']);
  assert.deepEqual(events.slice(0, 2), [['authz_decision', { outcome: 'error', reasonCode: 'PROVIDER_ERROR' }], ['provider_error', { reasonCode: 'PROVIDER_ERROR' }]]);
});

test('E05: an abort or a deadline is counted as the run\'s result at its stage', T, async () => {
  const c = new AbortController();
  c.abort();
  const a = await metered(enforceRead, readPlan({ signal: c.signal }));
  assert.deepEqual(a.events, [['enforcement_result', { operation: 'read', outcome: 'refused', stage: 'load', reasonCode: 'ABORTED' }]]);
  const d = await metered(enforceRead, readPlan({ signal: AbortSignal.timeout(1), load: () => new Promise(() => {}) }));
  assert.deepEqual(d.events, [['enforcement_result', { operation: 'read', outcome: 'refused', stage: 'load', reasonCode: 'DEADLINE_EXCEEDED' }]]);
});

test('E05: a MetricsPort that fails in any way changes nothing in the result; its failures are counted', T, async () => {
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const plans = [readPlan(), readPlan({ principal: principal('u-other', []) }), readPlan({ finalCheck: () => false })];
    for (const plan of plans) {
      const base = await enforceRead(plan);
      assert.equal(base.evidence.metricsFailures, 0);
      const same = (r, name) => {
        assert.deepEqual(plain(bare(r)), plain(bare(base)), name);
        assert.equal(bytesOf(r), bytesOf(base), name);
        const { metricsFailures, ...ev } = plain(r.evidence);
        const { metricsFailures: _, ...ev0 } = plain(base.evidence);
        assert.deepEqual(ev, ev0, name);
        return metricsFailures;
      };
      const thrown = await metered(enforceRead, plan, 'throw');
      assert.equal(same(thrown.r, 'throws'), thrown.events.length);
      assert.equal(same((await metered(enforceRead, plan, 'reject')).r, 'rejects'), 0);
      for (const [name, metrics] of [['not a port', {}], ['null', null], ['a number', 1], ['increment not a function', { increment: 'x' }]]) {
        assert.equal(same(await enforceRead({ ...plan, metrics }), name), 1, name);
      }
      const getter = { ...plan };
      Object.defineProperty(getter, 'metrics', { get: () => { throw new Error('HOST-SECRET'); }, enumerable: true });
      assert.equal(same(await enforceRead(getter), 'getter'), 1);
      // A port that tries to change the run from inside: abort its signal, change the row and the
      // plan, mutate the labels. The result is already fixed when it is called.
      const ctl = new AbortController();
      const row = rowOf();
      let calls = 0;
      const hostile = {
        increment(name, labels) {
          calls += 1;
          ctl.abort();
          row.values.title = 'changed by the port';
          hostilePlan.finalCheck = () => false;
          try { labels.outcome = 'changed'; } catch { /* frozen */ }
          return { then: () => { throw new Error('HOST-SECRET then'); } };
        },
      };
      const hostilePlan = { ...plan, load: () => row, signal: ctl.signal, metrics: hostile };
      const h = await enforceRead(hostilePlan);
      if (base.status === 'deliver') assert.ok(bytesOf(h).includes('TITLE-SECRET'));
      // Its `then` throws: each counter is a failure, and nothing else happens.
      assert.equal(same(h, 'hostile'), calls);
    }
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, [], 'a rejecting port leaves no unhandled rejection');
});

// The write.
const wcompiled = compileWith(writePolicy, writePolicyRef, writeCatalog, writeCatalogRef);
const wprotection = compileProtectionProfile(wcompiled, { profileId: 'ticket-read', revision: 1, resourceType: 'Ticket', action: 'read', rules: [{ field: 'internalNote', effect: 'remove' }] }).protection;
const after = () => ({ resource: { ...structuredClone(RESOURCE), version: '8' }, values: { ...VALUES, status: 'closed' } });
function writePlan(o = {}) {
  return {
    compiled: wcompiled, resourceType: 'Ticket', action: 'update', resourceId: 't-1', principal: principal('u-agent', ['agent']), expectedAccessEpoch: 'e1',
    input: { status: 'closed', title: 'INPUT-SECRET' },
    load: async () => structuredClone(RESOURCE),
    commit: async () => ({ status: 'committed', after: after() }),
    respond: { protection: wprotection, finalCheck: async () => true },
    ...o,
  };
}

test('E03: a committed write with its response: the write decision, and the response\'s own decision, protection and confirmation; no input', async () => {
  const { r, events } = await metered(enforceWrite, writePlan());
  assert.equal(r.status, 'committed');
  const e = plain(r.evidence);
  assert.deepEqual(Object.keys(e), ['operation', 'outcome', 'decision', 'response', 'metricsFailures']);
  assert.deepEqual([e.operation, e.outcome, e.decision.outcome, e.decision.resourceVersion, e.decision.accessEpoch], ['write', 'committed', 'allow', '7', 'e1']);
  assert.deepEqual({ ...e.response, decision: undefined }, {
    outcome: 'deliver', decision: undefined, protection: { outcome: 'redact', profileId: 'ticket-read', revision: 1, detectorVersions: [], findingCount: 0 }, confirmedBy: 'final_check',
  });
  assert.deepEqual([e.response.decision.outcome, e.response.decision.resourceVersion], ['allow', '8']);
  assert.deepEqual(events, [
    ['authz_decision', { outcome: 'allow' }],
    ['authz_decision', { outcome: 'allow' }],
    ['enforcement_result', { operation: 'write', outcome: 'committed' }],
  ]);
  const noResponse = await metered(enforceWrite, writePlan({ respond: undefined }));
  assert.deepEqual(Object.keys(noResponse.r.evidence), ['operation', 'outcome', 'decision', 'metricsFailures']);
  const unchecked = await metered(enforceWrite, writePlan({ respond: { protection: wprotection } }));
  assert.equal(unchecked.r.evidence.response.confirmedBy, 'decision');
});

test('E03: the evidence is not the commit: refused, rejected and unknown are told apart, each with its reason', async () => {
  const invalid = await metered(enforceWrite, writePlan({ input: { bogus: 'INPUT-SECRET' } }));
  assert.deepEqual({ ...invalid.r.evidence, decision: undefined }, { operation: 'write', outcome: 'refused', stage: 'validate', reasonCode: 'UNKNOWN_FIELD', decision: undefined, metricsFailures: 0 });
  assert.equal(invalid.r.evidence.decision.outcome, 'allow');

  const rejected = await metered(enforceWrite, writePlan({ commit: () => ({ status: 'rejected' }) }));
  assert.deepEqual({ ...rejected.r.evidence, decision: undefined }, { operation: 'write', outcome: 'rejected', decision: undefined, metricsFailures: 0 });
  assert.deepEqual(rejected.events.at(-1), ['enforcement_result', { operation: 'write', outcome: 'rejected' }]);

  const unknown = await metered(enforceWrite, writePlan({ commit: () => { throw new Error('HOST-SECRET deadlock'); } }));
  assert.deepEqual({ ...unknown.r.evidence, decision: undefined }, { operation: 'write', outcome: 'commit_unknown', reasonCode: 'HOST_ERROR', decision: undefined, metricsFailures: 0 });
  assert.deepEqual(unknown.events.at(-1), ['enforcement_result', { operation: 'write', outcome: 'commit_unknown', reasonCode: 'HOST_ERROR' }]);

  const c = new AbortController();
  const aborted = await metered(enforceWrite, writePlan({ signal: c.signal, commit: () => { c.abort(); return new Promise(() => {}); } }));
  assert.deepEqual([aborted.r.status, aborted.r.evidence.reasonCode], ['commit_unknown', 'ABORTED']);

  const stale = await metered(enforceWrite, writePlan({
    expectedAccessEpoch: 'e0',
    refreshPrincipal: () => ({ principal: principal('u-agent', ['agent'], 'e2'), expectedAccessEpoch: 'e2' }),
  }));
  assert.deepEqual([stale.r.status, stale.r.evidence.retry, stale.r.evidence.decision.accessEpoch], ['committed', 'authorize', 'e2']);
});

test('E05: a withheld response: the write is counted as committed, and the withheld response on its own', async () => {
  const { r, events } = await metered(enforceWrite, writePlan({ respond: { protection: wprotection, finalCheck: () => 'stale' } }));
  assert.deepEqual(bare(plain(r)), { status: 'committed', staleRetry: false, responseRefused: { stage: 'final_check', reasonCode: 'STALE_CONTEXT' } });
  assert.deepEqual({ ...plain(r.evidence.response), decision: undefined }, {
    outcome: 'withheld', stage: 'final_check', reasonCode: 'STALE_CONTEXT', decision: undefined, protection: { outcome: 'redact', profileId: 'ticket-read', revision: 1, detectorVersions: [], findingCount: 0 },
  });
  assert.deepEqual(events.slice(-2), [
    ['enforcement_result', { operation: 'write', outcome: 'committed' }],
    ['response_withheld', { stage: 'final_check', reasonCode: 'STALE_CONTEXT' }],
  ]);
  const blocked = compileProtectionProfile(wcompiled, { profileId: 'ticket-read', revision: 2, resourceType: 'Ticket', action: 'read', rules: [{ field: 'internalNote', effect: 'block' }] }).protection;
  const b = await metered(enforceWrite, writePlan({ respond: { protection: blocked } }));
  assert.deepEqual(plain(b.r.evidence.response.protection), { outcome: 'blocked', reasonCode: 'BLOCKED_FIELD', profileId: 'ticket-read', revision: 2 });
  assert.ok(b.events.some(([n, l]) => n === 'protection_blocked' && l.profileId === 'ticket-read'));
});

test('E05: a failing MetricsPort changes nothing in a write, and the commit is called once', T, async () => {
  for (const o of [{}, { commit: () => ({ status: 'rejected' }) }, { input: { bogus: 1 } }]) {
    let commits = 0;
    const plan = writePlan({ ...o, commit: async (...a) => { commits++; return (o.commit ?? (() => ({ status: 'committed', after: after() })))(...a); } });
    const base = await enforceWrite(plan);
    const n = commits;
    for (const mode of ['throw', 'reject']) {
      const { r } = await metered(enforceWrite, plan, mode);
      assert.deepEqual(plain(bare(r)), plain(bare(base)), mode);
      assert.equal(bytesOf(r), bytesOf(base));
    }
    assert.equal(commits, n * 3);
  }
});
