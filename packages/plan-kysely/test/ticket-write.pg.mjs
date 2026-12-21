import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'kysely';
import { deliverDecision } from '../../../examples/reference-host/src/ticket-detail/decisions.mjs';
import { writeCases } from '../../../test/integration/write-cases.mjs';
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

// Recreate HTTP and worker connections against the same disposable database.
// The owner's connection observes committed rows and injects fixture faults only.
async function recoveryHost(t, inspect, operationId = 'resume:1') {
  const scans = [];
  const f = await writePg({ anonymizeText(text, signal) {
    scans.push(text);
    if (inspect) return inspect(text, signal);
    return { ok: true, value: { entitiesDetected: 0, anonymizedText: text } };
  } });
  t.after(() => f.close());
  const token = await f.token('staff');
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  const patch = (title = 'Saved once', op = operationId, version = '1', signal) =>
    fetch(f.base + '/v1/tickets/ticket-1', {
      method: 'PATCH', headers, signal,
      body: JSON.stringify({ operationId: op, expectedVersion: version, patch: { title } }),
    });
  const receipt = () => fetch(f.base + '/v1/operations?operationId=' + encodeURIComponent(operationId), { headers });
  async function check(version, n) {
    const rows = await f.rows(`SELECT version,
      (SELECT count(*)::int FROM operation_receipts) AS receipts,
      (SELECT count(*)::int FROM audit_outbox) AS events,
      (SELECT count(*)::int FROM operation_receipts r JOIN audit_outbox a USING(event_id,tenant_id)
        WHERE a.event->>'eventId'=r.event_id AND a.event->'operation'->>'operationId'=r.operation_id
        AND a.event->'operation'->>'resourceVersion'=r.resource_version::text
        AND a.event->'decision'->>'subjectId'=r.principal_id
        AND a.event->'scope'->>'resourceId'=r.resource_id) AS matched
      FROM tickets WHERE tenant_id='org-a' AND id='ticket-1'`);
    assert.deepEqual(rows, [{ version, receipts: n, events: n, matched: n }]);
  }
  return { f, scans, token, patch, receipt, check };
}

async function closed(response, status) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('etag'), null);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys(await response.json()).sort(), ['code', 'correlationId']);
}

test('V2-19: inconsistent stored receipt aborts the update and the outbox together', async t => {
  const { f, patch, receipt, check } = await recoveryHost(t);
  await f.exec(`CREATE FUNCTION wrong_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN NEW.resource_version := NEW.resource_version + 1; RETURN NEW; END $$;
    CREATE TRIGGER wrong_version BEFORE INSERT ON operation_receipts FOR EACH ROW EXECUTE FUNCTION wrong_receipt()`);
  await closed(await patch(), 503);
  await check(1, 0);
  await closed(await receipt(), 404);
  await f.exec('DROP TRIGGER wrong_version ON operation_receipts');
  assert.equal((await patch()).status, 200);
  await check(2, 1);
});

test('V2-19: a credential revoked while acquiring the Ticket lock stops before UPDATE and inspection', async t => {
  const { f, scans, token, patch, check } = await recoveryHost(t);
  f.interleave('locked', () => f.revoke(token));
  await closed(await patch(), 401);
  await check(1, 0);
  assert.equal(f.updates(), 0);
  assert.equal(scans.length, 0);
});

test('V2-19: revocation holding the principal lock wins over an in-flight PATCH', async t => {
  const { f, scans, patch, check } = await recoveryHost(t);
  let request;
  await f.owner.transaction().execute(async tx => {
    await sql`UPDATE ticket_readers SET member=false WHERE principal_id='staff'`.execute(tx);
    request = patch();
    const end = performance.now() + 3000;
    for (;;) {
      const waiting = await sql`SELECT 1 FROM pg_locks WHERE NOT granted
        AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`.execute(tx);
      if (waiting.rows.length) break;
      assert.ok(performance.now() < end, 'no blocked writer');
      await sleep(10);
    }
  });
  await closed(await request, 404);
  await check(1, 0);
  assert.equal(f.updates(), 0);
  assert.equal(scans.length, 0);
});

test('V2-19: lost COMMIT acknowledgement, fresh HTTP host and durable replay', async t => {
  const { f, patch, check, receipt } = await recoveryHost(t);
  f.interleave('after', () => { throw new Error('Lost acknowledgement'); });
  await closed(await patch(), 503);
  await check(2, 1);
  const pending = await f.rows('SELECT * FROM audit_outbox');
  assert.equal(pending[0].attempts, 0);
  assert.equal(pending[0].delivered_at, null);
  await f.restart();
  const r = await receipt();
  assert.equal(r.status, 200);
  const saved = (await r.json()).receipt;
  assert.equal(saved.resourceVersion, '2');
  const replay = await patch();
  assert.equal(replay.status, 200);
  assert.deepEqual((await replay.json()).receipt, saved);
  await closed(await patch('Different content'), 409);
  assert.equal(f.updates(), 1);
  await check(2, 1);
  assert.deepEqual(await f.rows('SELECT * FROM audit_outbox'), pending);
  const sent = [];
  const sink = { deliver(e) { sent.push(e.eventId); return { status: 'delivered' }; } };
  assert.equal((await f.deliver(sink)).result, 'delivered');
  await f.restart();
  assert.equal(await f.deliver(sink), undefined);
  assert.deepEqual(sent, [pending[0].event_id]);
  await check(2, 1);
});

test('V2-19: receiver persisted the event but the worker lost its acknowledgement, restart and deduplicate', async t => {
  const { f, patch, check } = await recoveryHost(t);
  assert.equal((await patch()).status, 200);
  // The synthetic receiver commits on its own connection. Fail only the
  // worker's subsequent write, leaving the claim intact until DB lease expiry.
  await f.exec(`CREATE TABLE received(event_id text PRIMARY KEY);
    CREATE FUNCTION interrupt_ack() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'simulated acknowledgement failure'; END $$;
    CREATE TRIGGER interrupt_ack BEFORE UPDATE OF delivered_at ON audit_outbox
      FOR EACH ROW EXECUTE FUNCTION interrupt_ack()`);
  const sent = [];
  const receiver = { async deliver(event) {
    sent.push(event.eventId);
    await sql`INSERT INTO received VALUES (${event.eventId}) ON CONFLICT DO NOTHING`.execute(f.owner);
    return { status: 'delivered' };
  } };
  await assert.rejects(f.deliver(receiver), /simulated acknowledgement failure/);
  const [claim] = await f.rows('SELECT event_id, event, attempts, lease_until, delivered_at FROM audit_outbox');
  assert.equal(claim.attempts, 1);
  assert.ok(claim.lease_until);
  assert.equal(claim.delivered_at, null);
  assert.deepEqual(await f.rows('SELECT * FROM received'), [{ event_id: claim.event_id }]);
  await f.exec('DROP TRIGGER interrupt_ack ON audit_outbox');
  await f.restart();
  assert.equal(await f.deliver(receiver), undefined);
  const end = performance.now() + 10000;
  while (!(await f.rows('SELECT lease_until <= clock_timestamp() AS due FROM audit_outbox'))[0].due) {
    assert.ok(performance.now() < end, 'lease did not expire');
    await sleep(50);
  }
  assert.deepEqual(await f.deliver(receiver), { eventId: claim.event_id, attempt: 2, result: 'delivered' });
  assert.equal(await f.deliver(receiver), undefined);
  assert.deepEqual(sent, [claim.event_id, claim.event_id]);
  assert.deepEqual(await f.rows('SELECT * FROM received'), [{ event_id: claim.event_id }]);
  assert.deepEqual(await f.rows('SELECT event FROM audit_outbox WHERE delivered_at IS NOT NULL AND lease_until IS NULL'),
    [{ event: claim.event }]);
  await check(2, 1);
});

test('V2-19: decision retry and success dead letter survive restart without blocking later work', async t => {
  const { f, patch, check } = await recoveryHost(t);
  await f.exec("UPDATE ticket_readers SET write_title=false WHERE principal_id='staff'");
  await closed(await patch(), 404);
  await check(1, 0);
  const seen = [];
  const at = Date.now();
  const sink = { deliver(e) { seen.push(e); return { status: seen.length === 1 ? 'retry' : 'delivered' }; } };
  assert.equal(await deliverDecision(f.decisions, sink, { now: () => at }), 'retry');
  const [retry] = await f.rows('SELECT * FROM ticket_decision_delivery');
  assert.equal(retry.state, 'retry');
  await f.exec("UPDATE ticket_readers SET write_title=true WHERE principal_id='staff'");
  assert.equal((await patch()).status, 200);
  const dead = await f.deliver({ deliver: () => ({ status: 'rejected', reason: 'client_error' }) });
  assert.equal(dead.result, 'dead_letter');
  await f.restart();
  assert.equal(await deliverDecision(f.decisions, sink, { now: () => Number(retry.next_attempt_ms) - 1 }), 'empty');
  assert.equal(await deliverDecision(f.decisions, sink, { now: () => Number(retry.next_attempt_ms) }), 'delivered');
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0], seen[1]);
  assert.equal(seen[0].type, 'field_deny');
  assert.equal(seen[0].outcome, 'deny');
  assert.notEqual(seen[0].eventId, dead.eventId);
  assert.equal((await patch('Next change', 'resume:2', '2')).status, 200);
  const delivered = await f.deliver({ deliver: () => ({ status: 'delivered' }) });
  assert.equal(delivered.result, 'delivered');
  assert.notEqual(delivered.eventId, dead.eventId);
  await f.restart();
  assert.equal(await f.deliver(sink), undefined);
  assert.equal(await deliverDecision(f.decisions, sink), 'empty');
  assert.deepEqual(await f.rows('SELECT event_id, last_error FROM audit_outbox WHERE dead_at IS NOT NULL'),
    [{ event_id: dead.eventId, last_error: 'client_error' }]);
  assert.deepEqual(await f.rows('SELECT attempt,state FROM ticket_decision_delivery ORDER BY attempt'),
    [{ attempt: 1, state: 'retry' }, { attempt: 2, state: 'delivered' }]);
  await check(3, 2);
});

test('V2-19: receipts and both decision records are append-only, including during recovery', async t => {
  const { f, patch, check } = await recoveryHost(t);
  assert.equal((await patch()).status, 200);
  await f.exec("UPDATE ticket_readers SET write_title=false WHERE principal_id='staff'");
  await closed(await patch('Not permitted', 'denied', '2'), 404);
  assert.equal(await deliverDecision(f.decisions, { deliver: () => ({ status: 'delivered' }) }), 'delivered');
  for (const [table, key] of [['operation_receipts','event_id'], ['ticket_decisions','correlation_id'],
    ['ticket_decision_delivery','correlation_id']]) {
    for (const statement of ['UPDATE ' + table + ' SET ' + key + '=' + key, 'DELETE FROM ' + table, 'TRUNCATE ' + table + ' CASCADE']) {
      await assert.rejects(f.exec(statement), /Ticket history is append-only/);
    }
    assert.equal((await f.rows('SELECT * FROM ' + table)).length, 1);
  }
  await check(2, 1);
});

test('V2-19: HTTP disconnect during post-update inspection rolls back and releases the lock', { timeout: 12000 }, async t => {
  const client = new AbortController();
  const ended = Promise.withResolvers();
  let first = true;
  const { f, patch, receipt, check } = await recoveryHost(t, (text, signal) => {
    if (!first) return { ok: true, value: { entitiesDetected: 0, anonymizedText: text } };
    first = false;
    signal.addEventListener('abort', () => ended.resolve(signal.reason), { once: true });
    client.abort();
    return new Promise(() => {});
  });
  await assert.rejects(patch('Saved once', 'resume:1', '1', client.signal), { name: 'AbortError' });
  assert.notEqual((await ended.promise)?.name, 'TimeoutError', 'the HTTP disconnect must cancel the scanner');
  assert.equal(f.updates(), 1);
  // Wait behind the cancelled transaction. A plain SELECT could still read
  // the old version while the original writer was about to commit.
  await f.exec("SELECT id FROM tickets WHERE tenant_id='org-a' AND id='ticket-1' FOR UPDATE");
  await check(1, 0);
  await closed(await receipt(), 404);
  assert.equal((await patch()).status, 200);
  await check(2, 1);
});

test('V2-19: worker startup refuses a disabled outbox guard or disabled decision RLS and resumes from the retained event', async t => {
  const { f, patch, check } = await recoveryHost(t);
  const response = await patch();
  assert.equal(response.status, 200);
  await response.text();
  const pending = await f.rows('SELECT * FROM audit_outbox');
  await f.exec('ALTER TABLE audit_outbox DISABLE TRIGGER audit_outbox_guard');
  await assert.rejects(f.restart(), /Ticket delivery schema mismatch/);
  assert.deepEqual(await f.rows('SELECT * FROM audit_outbox'), pending);
  await f.exec('ALTER TABLE audit_outbox ENABLE TRIGGER audit_outbox_guard');
  await f.exec('ALTER TABLE ticket_decision_delivery DISABLE ROW LEVEL SECURITY');
  await assert.rejects(f.restart(), /Ticket delivery schema mismatch/);
  assert.deepEqual(await f.rows('SELECT * FROM audit_outbox'), pending);
  await f.exec('ALTER TABLE ticket_decision_delivery ENABLE ROW LEVEL SECURITY');
  await f.restart();
  const sent = await f.deliver({ deliver: () => ({ status: 'delivered' }) });
  assert.deepEqual(sent, { eventId: pending[0].event_id, attempt: 1, result: 'delivered' });
  await check(2, 1);
});

test('V2-26: withdraw all Ticket routes, drain the write, retire cursors and continue delivery', async t => {
  const { f, token, patch, receipt, check } = await recoveryHost(t, undefined, 'withdraw-1');
  const headers = { authorization: 'Bearer ' + token };
  const get = path => fetch(f.base + '/v1/' + path, { headers });
  const list = () => get('tickets?limit=1');
  const detail = () => get('tickets/ticket-1');
  const lookup = () => get('operations/withdraw-1');
  const decisions = () => f.rows(`SELECT correlation_id, operation, decision, tenant_id
    FROM ticket_decisions`);
  assert.deepEqual(await decisions(), []);
  assert.equal((await detail()).status, 200);
  const { nextCursor } = await (await list()).json();
  assert.ok(nextCursor);
  const resume = () => get('tickets?limit=1&cursor=' + encodeURIComponent(nextCursor));
  assert.equal((await resume()).status, 200);

  // Stop accepting connections before COMMIT. Draining the active HTTP request
  // must not block its transaction, so only await close after reading the reply.
  let draining;
  f.interleave('saved', () => { draining = f.stop(); });
  const saved = await patch();
  assert.equal(saved.status, 200);
  const { receipt: committed } = await saved.json();
  assert.equal(committed.operationId, 'withdraw-1');
  assert.ok(draining);
  await draining;
  for (const request of [detail, list, patch, lookup, receipt]) {
    await assert.rejects(request(), error => error.cause?.code === 'ECONNREFUSED');
  }
  await check(2, 1);
  const stopped = await decisions();
  assert.deepEqual(stopped.map(d => [d.operation, d.decision]).sort(),
    [['list', 'allow'], ['list', 'allow'], ['read', 'allow']]);
  const [{ event_id: successId }] = await f.rows('SELECT event_id FROM operation_receipts');
  const sent = [], received = [];
  const sink = { deliver(event) { sent.push(event.eventId); return { status: 'delivered' }; } };
  const decisionSink = { deliver({ eventId, type, outcome, tenantId }) {
    received.push({ eventId, type, outcome, tenantId });
    return { status: 'delivered' };
  } };
  async function deliverBatch(batch) {
    for (const _ of batch) assert.equal(await deliverDecision(f.decisions, decisionSink), 'delivered');
    assert.equal(await deliverDecision(f.decisions, decisionSink), 'empty');
  }
  // Compare the complete attempt history and both receivers, independent of claim order.
  async function reconcile(success, delivered, pending = []) {
    assert.deepEqual(sent, success ? [successId] : []);
    assert.deepEqual(await f.rows(`SELECT event_id, attempts, delivered_at IS NOT NULL AS delivered,
      lease_until, next_attempt_at, dead_at FROM audit_outbox`), [{
      event_id: successId, attempts: success ? 1 : 0, delivered: success,
      lease_until: null, next_attempt_at: null, dead_at: null,
    }]);
    const byId = (a, b) => a.correlation_id.localeCompare(b.correlation_id);
    const all = [...delivered, ...pending].sort(byId);
    assert.ok(all.every(d => d.tenant_id === 'org-a'));
    assert.deepEqual((await decisions()).sort(byId), all);
    assert.deepEqual(await f.rows('SELECT correlation_id FROM ticket_decision_leases'), []);
    const attempts = await f.rows('SELECT correlation_id, attempt, state, next_attempt_ms FROM ticket_decision_delivery');
    assert.deepEqual(attempts.sort(byId), delivered.toSorted(byId).map(({ correlation_id }) =>
      ({ correlation_id, attempt: 1, state: 'delivered', next_attempt_ms: null })));
    const byEvent = (a, b) => a.eventId.localeCompare(b.eventId);
    assert.deepEqual(received.toSorted(byEvent), delivered.map(d => ({
      eventId: 'decision.' + d.correlation_id, type: d.operation, outcome: d.decision, tenantId: d.tenant_id,
    })).sort(byEvent));
  }
  await reconcile(false, [], stopped);
  // Explicit maintenance step on this disposable tenant after all issuers stop.
  // A routine restart alone is not a withdrawal.
  const retired = await f.rows("DELETE FROM list_cursors WHERE tenant_id='org-a' AND subject_type='Ticket' RETURNING 1");
  assert.equal(retired.length, 1);
  assert.deepEqual(await f.deliver(sink), { eventId: successId, attempt: 1, result: 'delivered' });
  await deliverBatch(stopped);
  await reconcile(true, stopped);

  await f.restart();
  await reconcile(true, stopped);
  const stale = await resume();
  assert.equal(stale.status, 400);
  assert.equal((await stale.json()).code, 'invalid_cursor');
  assert.equal((await detail()).status, 200);
  assert.equal((await list()).status, 200);
  for (const request of [lookup, receipt]) {
    const response = await request();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { receipt: committed });
  }
  const replay = await patch();
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), {
    receipt: committed, item: { id: 'ticket-1', status: 'open', title: 'Saved once' },
  });
  assert.equal(f.updates(), 1);
  const fresh = (await decisions()).filter(d => !stopped.some(old => old.correlation_id === d.correlation_id));
  // The retired cursor is itself a list refusal.
  assert.deepEqual(fresh.map(d => [d.operation, d.decision]).sort(),
    [['list', 'allow'], ['list', 'deny'], ['read', 'allow']]);
  await reconcile(true, stopped, fresh);
  assert.equal(await f.deliver(sink), undefined);
  await deliverBatch(fresh);
  await reconcile(true, [...stopped, ...fresh]);
  await check(2, 1);
});
