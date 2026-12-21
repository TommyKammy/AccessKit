import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startupCases, startupObservation, startupResult } from '../../scripts/startup-results.js';

const metrics = { status: 200, elapsedMs: 320, dlpMs: 300, calls: 20, analyzer: 20, anonymizer: 20,
  audits: 1, orderedTickets: 10, changedAndMatched: 20 };
const tap = (patch = {}) => [
  '# [presidio-startup] ' + JSON.stringify({ ...metrics, ...patch }),
  '# tests 1', '# pass 1', '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0',
].join('\n');

test('startup matrix covers cold, both twice, analyzer only and anonymizer only in order', () => {
  const a = 'presidio-analyzer', b = 'presidio-anonymizer';
  assert.deepEqual(startupCases.map(c => c.restart), [[], [a, b], [a, b], [a], [b]]);
});

test('startup requires a single complete passing child and valid metrics', () => {
  const failed = '# [startup-observation] 503 325 301 20 20 18';
  assert.deepEqual(startupObservation('untrusted\n' + failed + '\nbody'), {
    status: 503, elapsedMs: 325, dlpMs: 301, calls: 20, analyzer: 20, anonymizer: 18,
  });
  assert.equal(startupObservation(failed + ' body'), undefined);
  assert.throws(() => startupResult(0, failed));
  assert.deepEqual(startupResult(0, tap({ extra: 'discard' })), { exit: 0, ...metrics });
  for (const exit of [null, 1]) assert.throws(() => startupResult(exit, tap()));
  for (const text of ['', tap() + '\n' + tap(), tap().replace('skipped 0', 'skipped 1'),
    tap({ status: 503 }), tap({ dlpMs: 300.00001 }), tap({ changedAndMatched: 19 }), tap({ audits: 0 })]) {
    assert.throws(() => startupResult(0, text));
  }
});
