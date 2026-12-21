// The harness separately checks that only the requested services restarted.
import assert from 'node:assert/strict';

export function verifyStartup(records) {
  assert.deepEqual(records.map(row => row.scenario), ['cold', 'both1', 'both2', 'analyzer', 'anonymizer']);
  for (const { pageMs, scenario, ...outcome } of records) {
    assert.ok(Number.isFinite(pageMs) && pageMs > 0 && pageMs <= 300, scenario);
    assert.deepEqual(outcome, { analyzed: 31, anonymized: 20, list: 200, detail: 200, audits: 2 }, scenario);
  }
}
