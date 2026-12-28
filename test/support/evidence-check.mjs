// E1-03 (E03, E05; ADR-018, ADR-030; INV-14): checks of a run's evidence and of the counters it
// sent, shared by the unit and property tests. Independent of the implementation: the allowed keys
// and the expected decision record are written out here from the ADR.
import assert from 'node:assert/strict';
import { METRIC_NAMES } from '@accesskit-js/enforcement';

const READ_KEYS = ['operation', 'outcome', 'stage', 'reasonCode', 'retry', 'decision', 'protection', 'confirmedBy', 'metricsFailures'];
const WRITE_KEYS = ['operation', 'outcome', 'stage', 'reasonCode', 'retry', 'decision', 'response', 'metricsFailures'];
const RESPONSE_KEYS = ['outcome', 'stage', 'reasonCode', 'decision', 'protection', 'confirmedBy'];
/** ADR-030: core's evidence without tenantId, principalId, resourceType, resourceId and action. */
export const DECISION_KEYS = ['outcome', 'reasonCode', 'policyRef', 'catalogRef', 'providerVersion', 'principalKind', 'accessEpoch', 'resourceVersion', 'matchedRuleIds', 'ignoredRoleCount'];
const PROTECTED_KEYS = ['outcome', 'profileId', 'revision', 'detectorVersions', 'findingCount'];
const UNPROTECTED_KEYS = ['outcome', 'reasonCode', 'profileId', 'revision'];
const LABEL_KEYS = ['operation', 'outcome', 'stage', 'reasonCode', 'detectorId', 'profileId'];

/** The record the ADR expects of a decision: the listed keys of core's decision and evidence, nothing else. */
export function expectedRecord(decision) {
  const out = { outcome: decision.outcome };
  if (decision.outcome !== 'allow') out.reasonCode = decision.reasonCode;
  for (const k of DECISION_KEYS.slice(2)) if (decision.evidence[k] !== undefined) out[k] = decision.evidence[k];
  return out;
}

/** A plain deep copy, to compare frozen records with deepEqual. */
export const plain = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function deepFrozen(v, path) {
  if (typeof v !== 'object' || v === null) return;
  assert.ok(Object.isFrozen(v), `${path} is frozen`);
  for (const [k, x] of Object.entries(v)) deepFrozen(x, `${path}.${k}`);
}

function keysIn(o, allowed, path) {
  const keys = Object.keys(o);
  for (const k of keys) assert.ok(allowed.includes(k), `${path}: unexpected key ${k}`);
  // In the ADR's order.
  assert.deepEqual(keys, allowed.filter((k) => keys.includes(k)), `${path}: key order`);
}

function strings(v, out = []) {
  if (typeof v === 'string') out.push(v);
  else if (typeof v === 'object' && v !== null) for (const x of Object.values(v)) strings(x, out);
  return out;
}

function checkDecision(d, path) {
  keysIn(d, DECISION_KEYS, path);
  assert.ok(['allow', 'deny', 'error'].includes(d.outcome), path);
  assert.equal('reasonCode' in d, d.outcome !== 'allow', `${path}: a reason code exactly for a non-allow`);
}

function checkProtection(p, path) {
  if (p.outcome === 'allow' || p.outcome === 'redact') keysIn(p, PROTECTED_KEYS, path);
  else {
    assert.ok(['blocked', 'error'].includes(p.outcome), path);
    keysIn(p, UNPROTECTED_KEYS, path);
    assert.equal('profileId' in p, p.reasonCode !== 'INVALID_PROFILE', `${path}: the profile's id unless the profile was invalid`);
  }
}

/**
 * The evidence of `r` (a read or write result) agrees with the result, holds only the ADR's keys,
 * is frozen through, and holds none of `forbidden` (IDs, values, inputs, host error messages) as a
 * string or inside one.
 */
export function checkEvidence(r, { forbidden = [], failures } = {}) {
  const e = r.evidence;
  assert.ok(e !== undefined, 'every result carries evidence');
  deepFrozen(e, 'evidence');
  assert.equal(typeof e.metricsFailures, 'number');
  if (failures !== undefined) assert.equal(e.metricsFailures, failures, 'metricsFailures');
  assert.equal('retry' in e, r.staleRetry, 'a retry exactly when staleRetry');
  if (e.decision !== undefined) checkDecision(e.decision, 'evidence.decision');
  if (e.operation === 'read') {
    keysIn(e, READ_KEYS, 'evidence');
    assert.equal(e.outcome, r.status);
    if (r.status === 'deliver') {
      assert.ok(!('stage' in e) && !('reasonCode' in e));
      assert.ok(['final_check', 'decision'].includes(e.confirmedBy));
      assert.equal(e.decision.outcome, 'allow');
      assert.equal(e.protection.outcome, r.response.evidence.outcome);
    } else {
      assert.equal(e.stage, r.stage);
      assert.equal(e.reasonCode, r.reasonCode);
      assert.ok(!('confirmedBy' in e));
    }
    if ('retry' in e) assert.ok(['authorize', 'final_check'].includes(e.retry));
    if (e.protection !== undefined) checkProtection(e.protection, 'evidence.protection');
    if (r.status === 'refused' && r.stage === 'load') assert.ok(!('decision' in e) && !('protection' in e), 'nothing of an earlier attempt');
    if (r.status === 'refused' && r.stage === 'protect') assert.equal(e.protection.reasonCode, r.reasonCode);
  } else {
    assert.equal(e.operation, 'write');
    keysIn(e, WRITE_KEYS, 'evidence');
    assert.equal(e.outcome, r.status);
    if (r.status === 'refused') {
      assert.equal(e.stage, r.stage);
      assert.equal(e.reasonCode, r.reasonCode);
    } else if (r.status === 'commit_unknown') {
      assert.ok(!('stage' in e));
      assert.equal(e.reasonCode, r.reasonCode);
    } else assert.ok(!('stage' in e) && !('reasonCode' in e));
    if ('retry' in e) assert.equal(e.retry, 'authorize');
    if (r.status !== 'refused' || r.stage === 'commit') assert.equal(e.decision.outcome, 'allow', 'the commit was reached on an allow');
    if (r.status === 'refused' && r.stage === 'load') assert.ok(!('decision' in e));
    if (e.response !== undefined) {
      assert.equal(r.status, 'committed');
      const x = e.response;
      keysIn(x, RESPONSE_KEYS, 'evidence.response');
      if (r.response !== undefined) {
        assert.equal(x.outcome, 'deliver');
        assert.ok(['final_check', 'decision'].includes(x.confirmedBy));
        assert.equal(x.protection.outcome, r.response.evidence.outcome);
      } else {
        assert.equal(x.outcome, 'withheld');
        assert.deepEqual([x.stage, x.reasonCode], [r.responseRefused.stage, r.responseRefused.reasonCode]);
      }
      if (x.decision !== undefined) checkDecision(x.decision, 'evidence.response.decision');
      if (x.protection !== undefined) checkProtection(x.protection, 'evidence.response.protection');
    } else assert.ok(r.response === undefined && r.responseRefused === undefined);
  }
  for (const s of strings(e)) for (const f of forbidden) assert.ok(s !== f && !(f.length >= 4 && s.includes(f)), `evidence holds ${JSON.stringify(f)}`);
}

/** A MetricsPort that records what it gets, and fails as `mode` says after recording. */
export function recordingPort(mode = 'ok') {
  const events = [];
  return {
    events,
    port: {
      increment(name, labels) {
        events.push([name, labels]);
        if (mode === 'throw') throw new Error('METRICS-SECRET');
        if (mode === 'reject') return Promise.reject(new Error('METRICS-SECRET'));
        return undefined;
      },
    },
  };
}

/**
 * The counters of one run agree with its result and evidence: known names and label keys, frozen
 * labels of strings, one enforcement_result last but for a withheld response, one stale_retry
 * exactly on a retry, a decision count consistent with the evidence, and none of `forbidden`.
 */
export function checkMetrics(events, r, { forbidden = [] } = {}) {
  for (const [name, labels] of events) {
    assert.ok(METRIC_NAMES.includes(name), name);
    assert.ok(Object.isFrozen(labels), 'labels are frozen');
    for (const [k, v] of Object.entries(labels)) {
      assert.ok(LABEL_KEYS.includes(k), `label ${k}`);
      assert.equal(typeof v, 'string');
      for (const f of forbidden) assert.ok(v !== f && !(f.length >= 4 && v.includes(f)), `label holds ${JSON.stringify(f)}`);
    }
  }
  const e = r.evidence;
  const named = (n) => events.filter(([x]) => x === n);
  const results = named('enforcement_result');
  assert.equal(results.length, 1, 'one enforcement_result');
  const [, labels] = results[0];
  const want = { operation: e.operation, outcome: r.status };
  if (r.status === 'refused') Object.assign(want, { stage: r.stage, reasonCode: r.reasonCode });
  if (r.status === 'commit_unknown') want.reasonCode = r.reasonCode;
  assert.deepEqual({ ...labels }, want);
  const withheld = named('response_withheld');
  if (r.responseRefused !== undefined) {
    assert.deepEqual(withheld.map(([, l]) => ({ ...l })), [{ stage: r.responseRefused.stage, reasonCode: r.responseRefused.reasonCode }]);
    assert.equal(events.at(-1)[0], 'response_withheld');
    assert.equal(events.at(-2)[0], 'enforcement_result');
  } else {
    assert.equal(withheld.length, 0);
    assert.equal(events.at(-1)[0], 'enforcement_result');
  }
  assert.equal(named('stale_retry').length, r.staleRetry ? 1 : 0);
  if (r.staleRetry) assert.deepEqual({ ...named('stale_retry')[0][1] }, { stage: e.retry });
  const decisions = named('authz_decision');
  const lastDecisions = [e.decision, e.response?.decision].filter((d) => d !== undefined);
  assert.ok(decisions.length >= lastDecisions.length, 'every recorded decision was counted');
  assert.ok(decisions.length <= (e.operation === 'read' ? 2 : 3), 'at most one retry');
  for (const [, l] of decisions) assert.equal('reasonCode' in l, l.outcome !== 'allow');
  const providerErrors = decisions.filter(([, l]) => l.reasonCode === 'PROVIDER_ERROR').length;
  assert.equal(named('provider_error').length, providerErrors);
  const blocked = [e.protection, e.response?.protection].filter((p) => p !== undefined && (p.outcome === 'blocked' || p.outcome === 'error'));
  assert.ok(named('protection_blocked').length >= blocked.length);
  assert.equal(named('dlp_result').length, 0, 'no Detector before D2');
}
