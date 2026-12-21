import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyStartup } from './startup.mjs';

test('V2-23: incomplete, repeated or unsuccessful cold starts cannot pass the matrix', () => {
  const rows = ['cold', 'both1', 'both2', 'analyzer', 'anonymizer'].map(scenario => ({
    scenario, analyzed: 31, anonymized: 20, list: 200, detail: 200, audits: 2, pageMs: 300,
  }));
  verifyStartup(rows);
  assert.throws(() => verifyStartup(rows.slice(1)));
  for (const change of [{ scenario: 'cold' }, { list: 503 }, { detail: 503 }, { analyzed: 30 },
    { anonymized: 0 }, { audits: 1 }, { pageMs: 301 }, { pageMs: 0 }, { pageMs: NaN }]) {
    assert.throws(() => verifyStartup([...rows.slice(0, 4), { ...rows[4], ...change }]));
  }
});
