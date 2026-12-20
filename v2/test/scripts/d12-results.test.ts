import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeComparison, comparisonEvidence, p95, routeFaultEvidence, type Series } from '../../scripts/d12-results.js';
import { result, reviewEvidence } from '../../scripts/week6-decision.js';

const candidate = { source: 'a', lock: 'b' };
const http = ['httpList', 'httpRead', 'httpPatch'];
const routes = [...http, 'mcpList', 'mcpRead'];
function fixture() {
  const series: Series[] = [];
  for (const [pair, arm] of [[1, 'A'], [1, 'D'], [2, 'D'], [2, 'A'], [3, 'A'], [3, 'D'],
    [1, 'dlp'], [2, 'dlp'], [3, 'dlp']] as const) {
    const dlp = arm === 'dlp';
    for (const route of dlp ? routes : http) series.push({
      pair, arm, route, warmup: dlp ? 3 : 30, attempts: dlp ? 25 : 300, audits: dlp ? 28 : 330,
      calls: dlp ? 56 : 0, analyzer: dlp ? 56 : 0, anonymizer: dlp ? 40 : 0, errors: [],
      ms: dlp ? Array(25).fill(300) : Array(300).fill(arm === 'A' ? 1 : 6),
      dlpMs: dlp ? Array(25).fill(25) : [],
    });
  }
  return { protocol: 'D03-v1', candidate, complete: true, parity: true, timeoutMs: 300,
    node: 'v22.12.0', pg: '16.16', pnpm: 'pnpm/12.23.0', series };
}

test('D12 recomputes nine unrounded deltas and fifteen live budgets independently', () => {
  assert.equal(p95([99, ...Array(19).fill(1)]), 1);
  const data = fixture();
  const check = () => comparisonEvidence(data, candidate);
  assert.equal(check().threeAlternatingPairs?.status, 'PASS');
  assert.equal(check().allDlpRoutes?.status, 'PASS');
  data.series[8]!.ms.fill(6.00001);
  data.series[32]!.ms.fill(300.00001);
  data.complete = false;
  assert.equal(check().threeAlternatingPairs?.status, 'FAIL');
  assert.equal(check().allDlpRoutes?.status, 'FAIL');
});

test('D12 rejects unmatched versions, wrong order, partial or unmetered measurements and manual overrides', () => {
  const data = fixture();
  assert.deepEqual(comparisonEvidence(data, { ...candidate, lock: 'changed' }), {});
  const checks = Object.fromEntries(['allRouteFaults', 'allDlpRoutes', 'threeAlternatingPairs'].map((name) =>
    [name, { status: 'PASS', ref: 'fake.md', sha256: 'a'.repeat(64) }]));
  assert.deepEqual(reviewEvidence({ candidate, checks }, candidate, () => 'a'.repeat(64)), {});
  const check = () => comparisonEvidence(data, candidate);
  data.series[6]!.arm = 'A';
  data.series[18]!.analyzer = 0;
  assert.equal(check().threeAlternatingPairs?.status, 'MISSING');
  assert.equal(check().allDlpRoutes?.status, 'MISSING');
  data.series[6]!.arm = 'D';
  data.series[0]!.ms.pop();
  data.series.pop();
  assert.equal(check().threeAlternatingPairs?.status, 'MISSING');
  assert.equal(check().allDlpRoutes?.status, 'MISSING');
  data.series[1]!.calls = 1;
  data.series[24]!.errors.push('DLP_UNAVAILABLE');
  assert.equal(check().threeAlternatingPairs?.status, 'FAIL');
  assert.equal(check().allDlpRoutes?.status, 'FAIL');
});

test('D12 requires complete audit and DLP fault matrices and preserves observed failures', () => {
  const rows = routes.map((route) => ({ route, allow: 1, expired: 1, auditError: route.startsWith('mcp') ? 'mcpError' : 503,
    protectedBytes: 0, failedWrites: 0, failedAuditRows: 0 }));
  const pass = result(true, 'covered');
  assert.equal(routeFaultEvidence(rows, pass).status, 'PASS');
  assert.equal(routeFaultEvidence(rows, undefined).status, 'MISSING');
  assert.equal(routeFaultEvidence(rows.slice(1), pass).status, 'MISSING');
  rows[2]!.failedWrites = 1;
  assert.equal(routeFaultEvidence(rows, undefined).status, 'FAIL');
});

test('detail p95 uses the actual A/D order, warns in the last ms and ignores saved summaries', () => {
  const data = { ...fixture(), readPairs: [{ level: 'OK' }] };
  data.series[4]!.ms.fill(4.999999);
  data.series[7]!.ms.fill(5); // D goes first in pair two
  const read = () => analyzeComparison(data, candidate);
  assert.deepEqual(read().readPairs?.map(p => [p.pair, p.order, p.level]), [
    [1, 'AD', 'OK'], [2, 'DA', 'WATCH'], [3, 'AD', 'WATCH'],
  ]);
  assert.equal(read().readPairs?.[1]?.remainingMs, 1);
  assert.equal(read().readPairs?.[2]?.remainingMs, 0);
  assert.equal(read().evidence.threeAlternatingPairs?.status, 'PASS');
  data.series[16]!.ms.fill(6.000001);
  assert.equal(read().readPairs?.[2]?.level, 'EXCEEDED');
  assert.equal(read().evidence.threeAlternatingPairs?.status, 'FAIL');
  data.series[7]!.ms.pop();
  assert.equal(read().readPairs, null);
  assert.equal(read().evidence.threeAlternatingPairs?.status, 'FAIL');
});
