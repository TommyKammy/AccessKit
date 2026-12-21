import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'kysely';
import { deliverDecision } from '../../../integration/ticket/decisions.mjs';
import { writeCases } from '../../../integration/ticket/write-cases.mjs';
import { writePg } from './ticket-write-fixture.mjs';

writeCases('PostgreSQL', writePg);

// Advance the shared clock only after PostgreSQL confirms that the claim
// is waiting for a lock. The competing worker uses a separate connection.
for (const waitMs of [4600, 5200]) {
  test('PostgreSQL / I06: recheck lease after a ' + waitMs + 'ms claim delay', async t => {
    const f = await writePg({ anonymizeText: text => ({ ok: true, value: { entitiesDetected: 0, anonymizedText: text } }) });
    t.after(() => f.close());
    const headers = { authorization: 'Bearer ' + await f.token('staff') };
    const response = await fetch(f.base + '/v1/tickets/ticket-1', { headers });
    assert.equal(response.status, 200);
    await response.text();
    let at = Date.now(), pending, competing, remaining;
    const options = { now: () => at };
    const sent = [];
    const sink = { async deliver(event) {
      sent.push(event.eventId);
      const [row] = await f.rows('SELECT expires_ms FROM ticket_decision_leases');
      remaining = Number(row.expires_ms) - at;
      at += 500;
      competing = await deliverDecision(f.otherDecisions, { deliver(e) {
        sent.push(e.eventId);
        return { status: 'retry', reason: 'network' };
      } }, options);
      return { status: 'delivered' };
    } };
    await f.owner.transaction().execute(async tx => {
      await sql`LOCK TABLE ticket_decision_leases IN SHARE MODE`.execute(tx);
      pending = deliverDecision(f.decisions, sink, options);
      const end = performance.now() + 3000;
      for (;;) {
        const result = await sql`SELECT 1 FROM pg_locks WHERE relation='ticket_decision_leases'::regclass
          AND NOT granted AND mode='RowExclusiveLock'`.execute(tx);
        if (result.rows.length) break;
        assert.ok(performance.now() < end, 'claim did not wait for the lock');
        await sleep(10);
      }
      at += waitMs;
    });
    assert.equal(await pending, 'delivered');
    assert.equal(competing, 'empty');
    assert.equal(sent.length, 1);
    assert.ok(remaining >= 2000);
    assert.deepEqual(await f.rows('SELECT attempt,state FROM ticket_decision_delivery'), [{ attempt: 1, state: 'delivered' }]);
    assert.equal(await f.otherDecisions.next(at + 3600000), undefined);
  });
}
