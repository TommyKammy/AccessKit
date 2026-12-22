import assert from 'node:assert/strict';
import { isolated, item } from './fixture.mjs';
import { load } from './candidate.mjs';
import { parity } from './trial.mjs';
const { newPresidioFixture } = await load('integration/presidio/fixture.mjs');
const fixture = newPresidioFixture();
try {
  const services = fixture.start();
  await parity(services);
  assert.deepEqual(services.calls, { analyzed: 102, anonymized: 0 });
  console.log('Parity OK', services.calls);
  // Untimed regression for the per-principal cursor retention boundary.
  for (const arm of ['A', 'D']) {
    await isolated(arm, 'Ticket', services, async f => {
      for (let i = 1; i <= 101; i++) {
        const r = await f.request('?limit=1', { scans: ['Repair ticket'] });
        assert.deepEqual(r.data.items, [item(false, 0)]);
        if (i >= 99) {
          const counts = await f.audit({ lists: i });
          assert.deepEqual(counts, { audits: i, issued: i, retained: i > 100 ? 100 : i });
          console.log(arm, counts);
        }
      }
    });
  }
} finally { fixture.close(); }
