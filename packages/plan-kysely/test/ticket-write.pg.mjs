import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'kysely';
import { deliverDecision } from '../../../integration/ticket/decisions.mjs';
import { writeCases } from '../../../integration/ticket/write-cases.mjs';
import { writePg } from './ticket-write-fixture.mjs';

writeCases('PostgreSQL', writePg);

test('V2-13: all five Ticket routes require a direct HTTP credential', async t => {
  let scans = 0;
  const f = await writePg({ anonymizeText(text) {
    scans++;
    return { ok: true, value: { entitiesDetected: 0, anonymizedText: text } };
  } });
  t.after(() => f.close());
  const item = '/v1/tickets/ticket-1';
  const get = (path, token) => fetch(f.base + path, { headers: { authorization: 'Bearer ' + token } });
  const patch = (token, operationId, expectedVersion, title) => fetch(f.base + item, {
    method: 'PATCH', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ operationId, expectedVersion, patch: { title } }),
  });
  // Use the same bound human and a real receipt. Missing rows must not explain a refusal.
  const direct = await f.token('staff', { claims: { ak_ch: ['http'] } });
  const saved = await patch(direct, 'op-direct', '1', 'Updated');
  assert.equal(saved.status, 200);
  const { receipt } = await saved.json();
  assert.equal(receipt.operationId, 'op-direct');
  const paths = [item, '/v1/tickets?limit=1', '/v1/operations/op-direct', '/v1/operations?operationId=op-direct'];
  for (const path of paths) {
    const response = await get(path, direct);
    assert.equal(response.status, 200);
    const body = await response.json();
    if (path.startsWith('/v1/operations')) assert.deepEqual(body, { receipt });
  }
  const state = async () => ({
    scans, updates: f.updates(),
    row: await f.rows("SELECT title,version FROM tickets WHERE tenant_id='org-a' AND id='ticket-1'"),
    counts: await f.rows(`SELECT (SELECT count(*) FROM list_cursors) AS cursors,
      (SELECT count(*) FROM ticket_decisions) AS decisions,
      (SELECT count(*) FROM operation_receipts) AS receipts,
      (SELECT count(*) FROM audit_outbox) AS events`),
  });
  const before = await state();
  const next = token => patch(token, 'op-next', '2', 'Second change');
  const requests = [...paths.map(path => token => get(path, token)), next];
  for (const claims of [{ ak_ch: ['http'], act: { sub: 'delegate' } }, { ak_ch: ['mcp'] }]) {
    const token = await f.token('staff', { claims });
    for (const request of requests) {
      const response = await request(token);
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.has('etag'), false);
      const error = await response.json();
      assert.deepEqual(Object.keys(error).sort(), ['code', 'correlationId']);
      assert.equal(error.code, 'unauthenticated');
    }
    assert.deepEqual(await state(), before);
  }
  const accepted = await next(direct);
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).receipt.resourceVersion, '3');
});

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
