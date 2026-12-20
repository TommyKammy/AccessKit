import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ShadowWindow, counters, operations } from '../../scripts/shadow-window.js';
import { decide, reviewEvidence, shadowEvidence } from '../../scripts/week6-decision.js';

test('host counters are independent, cannot decrease, disappear, or count duplicates', () => {
  const host = counters();
  host.httpList = 2;
  const window = new ShadowWindow(host);
  const observer = window.begin('httpList', 4);
  assert.throws(() => window.begin('httpList', 4));
  assert.throws(() => window.begin('httpList', 2));
  host.httpList = 5;
  const row = window.close(host)[0]!;
  observer.onError('timeout');
  assert.equal(row.total, 3);
  assert.equal(row.missing, 2);
  assert.equal(row.pending, 1);
  assert.throws(() => new ShadowWindow(host).close(counters()));
  assert.throws(() => new ShadowWindow(host).close({ ...host, mcpList: NaN }));
});

test('reference reconciliation cannot grant real observation or conceal incomplete or failed runs', () => {
  const windows = [1, 2].map((boot) => {
    const allowed = counters(), denied = counters();
    const coverage = operations.map((op) => {
      const total = op.endsWith('List') ? 4 : 2;
      allowed[op] = total - 1;
      denied[op] = 1;
      return { op, first: 0, last: total, total, match: total, diff: 0, error: 0,
        missing: 0, pending: 0, recordingFailures: 0 };
    });
    return { boot, allowed, denied, coverage, analyzer: 15, replayed: 13, checked: 14, audits: 12, writes: 1, concurrent: 2 };
  });
  const faults = [{ served: 8, legacyOnly: 1, akOnly: 1, errors: ['evaluation', 'timeout', 'recording'],
    counts: { first: 40, last: 48, total: 8, match: 1, diff: 2, error: 2, pending: 1, missing: 2, recordingFailures: 1 } }];
  const reference = shadowEvidence(windows, faults);
  assert.equal(reference.status, 'PASS');
  assert.ok(decide({ sameStateAndSideEffects: reference }).missing.includes('approvedHostObservation'));
  assert.equal(shadowEvidence(windows, []).status, 'MISSING');
  assert.equal(shadowEvidence(windows.slice(1), faults).status, 'MISSING');
  windows[1]!.coverage[3]!.missing++;
  assert.equal(shadowEvidence(windows, faults).status, 'FAIL');
  const candidate = { source: 'test', lock: 'test' };
  assert.deepEqual(reviewEvidence({ candidate, checks: { sameStateAndSideEffects: { status: 'FAIL' } } }, candidate), {});
});
