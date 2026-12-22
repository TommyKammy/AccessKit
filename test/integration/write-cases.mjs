// The same HTTP expectations run against two independent transactions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { testIdentity } from '../../examples/reference-host/test/idp.mjs';
import { deliverDecision } from '../../examples/reference-host/src/ticket-detail/decisions.mjs';

const clean = text => ({ ok: true, value: { entitiesDetected: 0, anonymizedText: text } });
const change = { operationId: 'op-1', expectedVersion: '1', patch: { title: 'Repair complete', status: 'resolved' } };
const noBody = async (response, status, code) => {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('etag'), null);
  const body = await response.json();
  assert.deepEqual(Object.keys(body).sort(), ['code', 'correlationId']);
  if (code) assert.equal(body.code, code);
  return body;
};
export function writeCases(engine, open) {
  const pg = engine === 'PostgreSQL';
  const scenario = (name, run, monotonicNow) => test(engine + ' / ' + name, async t => {
    let inspect = clean;
    let offset = 0;
    const f = await open({ anonymizeText: (text, signal) => inspect(text, signal) },
      { ...testIdentity(), now: () => new Date(Date.now() + offset) }, monotonicNow);
    t.after(() => f.close());
    const tokens = new Map();
    const auth = async id => {
      if (!tokens.has(id)) tokens.set(id, await f.token(id));
      return { authorization: 'Bearer ' + tokens.get(id) };
    };
    const patch = async (body = change, n = 1, who = 'staff') => fetch(f.base + '/v1/tickets/ticket-' + n, {
      method: 'PATCH', headers: { ...await auth(who), 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const receipt = async (op = change.operationId, who = 'staff') =>
      fetch(f.base + '/v1/operations/' + op, { headers: await auth(who) });
    const byId = async (op, who = 'staff', extra = '') =>
      fetch(f.base + '/v1/operations?operationId=' + encodeURIComponent(op) + extra, { headers: await auth(who) });
    const read = async (n = 1) => fetch(f.base + '/v1/tickets/ticket-' + n, { headers: await auth('staff') });
    const check = async (version, committed, denied = 0) => {
      const [row] = await f.rows("SELECT version FROM tickets WHERE tenant_id='org-a' AND id='ticket-1'");
      assert.equal(Number(row.version), version);
      for (const table of ['operation_receipts', 'audit_outbox']) assert.equal((await f.rows('SELECT * FROM ' + table)).length, committed);
      const decisions = await f.rows('SELECT * FROM ' + (pg ? 'ticket_decisions' : 'ticket_read_decisions') + " WHERE operation='field_deny'");
      assert.equal(decisions.length, denied);
      for (const d of decisions) assert.equal(d.decision, 'deny');
    };
    const limitFields = () => f.exec(pg
      ? "UPDATE ticket_readers SET write_title=false WHERE principal_id='staff'"
      : "DELETE FROM ticket_write_scopes; INSERT INTO ticket_write_scopes VALUES ('staff','org-a','tickets:write',0,1)");
    const withdraw = () => f.exec(pg
      ? "UPDATE ticket_readers SET member=false WHERE principal_id='staff'"
      : "UPDATE memberships SET active=0 WHERE principal_id='staff'");
    const failInsert = table => f.exec(pg
      ? `CREATE FUNCTION skip_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
         CREATE TRIGGER skip BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION skip_insert()`
      : `CREATE TRIGGER skip BEFORE INSERT ON ${table} BEGIN SELECT RAISE(IGNORE); END`);
    await run({ ...f, mock: t.mock, auth, patch, receipt, byId, read, check, limitFields, withdraw, failInsert,
      scan: fn => { inspect = fn; }, expire: () => { offset = 3700000; } });
  });

  scenario('V2-18: one inspection per item, none for receipts or conflicts, a fresh one on replay', async f => {
    const seen = [];
    f.scan(text => { seen.push(text); return clean(text); });
    const first = await f.patch();
    assert.equal(first.status, 200);
    const { item, receipt } = await first.json();
    assert.equal(item.title, change.patch.title);
    assert.deepEqual(seen, [item.title]);
    for (const response of [await f.receipt(), await f.byId(change.operationId)]) {
      assert.equal(response.headers.get('etag'), null);
      assert.deepEqual(await response.json(), { receipt });
    }
    await noBody(await f.patch({ ...change, patch: { status: 'closed' } }), 409, 'operation_conflict');
    assert.deepEqual(seen, [item.title]);
    assert.deepEqual(await (await f.read()).json(), item);
    assert.deepEqual(seen, [item.title, item.title]);
    assert.deepEqual(await (await f.patch()).json(), { receipt, item });
    assert.deepEqual(seen, [item.title, item.title, item.title]);
    await f.check(2, 1);
  });

  scenario('I03/I05: independent row denial, version after authorization and closed input', async f => {
    for (const n of [2,3,5,6]) await noBody(await f.patch({ ...change, expectedVersion: 'wrong' }, n), 404);
    await noBody(await f.patch({ ...change, expectedVersion: '01' }), 409, 'version_conflict');
    for (const patch of [{}, { internalNote: 'x' }, { status: 'pending' }, { ownerId: 'staff' },
      { title: '' }, { title: 'a'.repeat(201) }, { title: 'a\u0007b' }, { title: 'example@example.com' }]) {
      await noBody(await f.patch({ ...change, patch }), 400);
    }
    for (const input of [{ ...change, extra: 1 }, { ...change, expectedVersion: 1 }, { ...change, operationId: '' }]) {
      await noBody(await f.patch(input), 400);
    }
    await noBody(await f.patch(change, 2, 'other'), 404);
    await f.exec(pg ? "UPDATE ticket_readers SET roles='{}' WHERE principal_id='staff'" : "DELETE FROM role_assignments WHERE principal_id='staff'");
    await noBody(await f.patch(), 404);
    await f.check(1, 0);
  });

  scenario('I06/I07: single result, receipt namespace, canonical replay and live item', async f => {
    const answer = await f.patch();
    assert.equal(answer.status, 200);
    assert.equal(answer.headers.get('etag'), '"2"');
    assert.equal(answer.headers.get('cache-control'), 'no-store');
    const { receipt, item } = await answer.json();
    assert.deepEqual(receipt, { operationId: 'op-1', purpose: 'ticket.update', status: 'committed',
      resourceType: 'Ticket', resourceId: 'ticket-1', resourceVersion: '2', committedAt: receipt.committedAt });
    assert.deepEqual(item, { id: 'ticket-1', ...change.patch });
    assert.deepEqual(await (await f.read()).json(), item);
    assert.deepEqual(await (await f.receipt()).json(), { receipt });
    for (const who of ['other','outsider']) await noBody(await f.receipt('op-1', who), 404);
    await noBody(await f.receipt('missing'), 404);
    const [event] = await f.rows('SELECT * FROM audit_outbox');
    const [saved] = await f.rows('SELECT * FROM operation_receipts');
    const payload = pg ? event.event : JSON.parse(event.event);
    assert.equal(event.event_id, saved.event_id);
    assert.equal(payload.eventId, saved.event_id);
    assert.equal(payload.operation.operationId, 'op-1');
    assert.equal(payload.operation.resourceVersion, '2');
    assert.deepEqual(payload.operation.changedFields.sort(), ['status','title']);
    assert.equal(payload.decision.subjectId, 'staff');
    assert.equal(payload.decision.action, 'update');
    assert.equal(JSON.stringify(payload).includes(change.patch.title), false);
    await noBody(await f.patch({ ...change, patch: { status: 'closed' } }), 409, 'operation_conflict');
    await noBody(await f.patch(change, 4), 409, 'operation_conflict');
    await f.check(2, 1);
    assert.equal((await f.patch({ ...change, operationId: 'op-2', expectedVersion: '2', patch: { title: 'Later title' } })).status, 200);
    const replay = await f.patch({ ...change, patch: { status: 'resolved', title: change.patch.title } });
    assert.equal(replay.headers.get('etag'), '"3"');
    assert.deepEqual(await replay.json(), { receipt, item: { ...item, title: 'Later title' } });
    await f.exec("UPDATE tickets SET restricted=true,version=version+1 WHERE id='ticket-1'");
    for (const r of [await f.receipt(), await f.patch()]) {
      assert.equal(r.headers.get('etag'), null);
      assert.deepEqual(await r.json(), { receipt });
    }
    await f.withdraw();
    await noBody(await f.receipt(), 404);
    await noBody(await f.patch(), 404);
    await f.check(4, 2);
  });

  scenario('I06: protected HTTP answers cross the gateway without JSON.parse', async f => {
    const parse = JSON.parse;
    const seen = new Set();
    f.mock.method(JSON, 'parse', (text, ...args) => {
      if (typeof text === 'string') seen.add(text);
      return parse(text, ...args);
    });
    const check = async (result, prefix) => {
      assert.equal(result.status, 200);
      assert.equal(result.headers.get('cache-control'), 'no-store');
      const text = await result.text();
      assert.ok(text.startsWith(prefix));
      assert.equal(seen.has(text), false, 'protected bytes parsed again');
    };
    await check(await f.read(), '{"id":');
    if (pg) await check(await fetch(f.base + '/v1/tickets?limit=1', { headers: await f.auth('staff') }), '{"items":');
    await check(await f.patch(), '{"receipt":');
    await check(await f.patch(), '{"receipt":');
    await check(await f.receipt(), '{"receipt":');
    await f.check(2, 1);
  });

  scenario('I07: concurrent identical and conflicting attempts', async f => {
    const same = await Promise.all([f.patch(), f.patch(), f.patch()]);
    for (const r of same) assert.equal(r.status, 200);
    const answers = await Promise.all(same.map(r => r.json()));
    assert.deepEqual(answers[1], answers[0]);
    assert.deepEqual(answers[2], answers[0]);
    const body = { operationId: 'op-2', expectedVersion: '2', patch: { status: 'closed' } };
    const results = await Promise.all([f.patch(body), f.patch({ ...body, patch: { title: 'Different' } })]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    await noBody(results.find(r => r.status === 409), 409, 'operation_conflict');
    assert.equal((await f.receipt('op-2')).status, 200);
    await f.check(3, 2);
  });

  scenario('I05/I07: competing operation sees a confirmed version conflict on its first response', async f => {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    f.scan(async text => {
      entered.resolve();
      await resume.promise;
      return clean(text);
    });
    const first = f.patch();
    await Promise.race([entered.promise, first.then(() => assert.fail('first write did not wait for scan'))]);
    // B has its original row snapshot. Only now allow A to commit.
    f.interleave('before', resume.resolve);
    const second = f.patch({ ...change, operationId: 'op-2', patch: { status: 'closed' } });
    assert.equal((await first).status, 200);
    await noBody(await second, 409, 'version_conflict');
    await noBody(await f.receipt('op-2'), 404);
    await f.check(2, 1);
  });

  scenario('V2-15 / I03: restoring write access cannot revive an in-flight decision', async f => {
    let changed = false;
    f.interleave('before', async () => {
      await f.limitFields();
      await f.exec(pg
        ? "UPDATE ticket_readers SET write_title=true WHERE principal_id='staff'"
        : "DELETE FROM ticket_write_scopes; INSERT INTO ticket_write_scopes VALUES ('staff','org-a','tickets:write',1,1)");
      changed = true;
    });
    await noBody(await f.patch(), 404);
    assert.ok(changed);
    await f.check(1, 0);
    // New snapshot, same values and same operation ID. No stale receipt was created.
    const fresh = await f.patch();
    assert.equal(fresh.status, 200);
    assert.equal((await fresh.json()).item.title, change.patch.title);
    await f.check(2, 1);
  });

  scenario('V2-15 / I05: partial field access preserves the row but mixed PATCH changes nothing', async f => {
    await f.limitFields();
    const detail = await f.read();
    assert.equal(detail.status, 200);
    const before = await detail.json();
    await noBody(await f.patch(), 404);
    await f.check(1, 0, 1);
    assert.deepEqual(await (await f.read()).json(), before);
    const allowed = await f.patch({ ...change, operationId: 'op-status', patch: { status: 'closed' } });
    assert.equal(allowed.status, 200);
    assert.deepEqual((await allowed.json()).item, { ...before, status: 'closed' });
    await f.check(2, 1, 1);
  });

  scenario('I05: a concurrent change of visibility withholds the conflict', async f => {
    f.interleave('before', () => f.exec("UPDATE tickets SET restricted=true,version=version+1 WHERE id='ticket-1'"));
    await noBody(await f.patch(), 404);
    await f.check(2, 0);
  });

  for (const expire of pg ? [false] : [false, true]) {
    scenario('I03/I06: read another ticket while PATCH holds the writer, expiry=' + expire, async f => {
      const entered = Promise.withResolvers();
      const resume = Promise.withResolvers();
      f.scan(async text => {
        if (text === change.patch.title) {
          entered.resolve();
          await resume.promise;
        } else {
          // SQLite can finish the read checks and enqueue its decision before
          // the next turn. Never wait for the GET response to release PATCH.
          setImmediate(() => {
            if (expire) f.expire();
            resume.resolve();
          });
        }
        return clean(text);
      });
      const write = f.patch();
      await Promise.race([entered.promise, write.then(() => assert.fail('missing write scan'))]);
      const read = await f.read(4);
      if (expire) {
        await noBody(read, 401, 'unauthenticated');
        await noBody(await write, 401, 'unauthenticated');
      } else {
        assert.equal(read.status, 200);
        assert.equal((await read.json()).id, 'ticket-4');
        assert.equal((await write).status, 200);
      }
      const table = pg ? 'ticket_decisions' : 'ticket_read_decisions';
      const rows = await f.rows("SELECT decision FROM " + table + " WHERE operation='read' AND resource_id='ticket-4'");
      assert.deepEqual(rows.map(r => r.decision), [expire ? 'error' : 'allow']);
      await f.check(expire ? 1 : 2, expire ? 0 : 1);
    });
  }

  scenario('REL-13 R-09: detail expiry during inspection delivers a single read error', async f => {
    f.scan(text => { f.expire(); return clean(text); });
    const { correlationId } = await noBody(await f.read(), 401, 'unauthenticated');
    const seen = [];
    const sink = { deliver(event) { seen.push(event); return { status: 'delivered' }; } };
    assert.equal(await deliverDecision(f.decisions, sink), 'delivered');
    assert.equal(await deliverDecision(f.decisions, sink), 'empty');
    assert.deepEqual(seen.map(e => [e.eventId, e.type, e.outcome]), [['decision.' + correlationId, 'read', 'error']]);
    await f.check(1, 0);
  });

  scenario('I05/I06: field denial commits only a decision and delivery survives shutdown', async f => {
    await f.limitFields();
    await noBody(await f.patch({ ...change, expectedVersion: 'old' }), 404);
    await f.check(1, 0, 1);
    await f.stop();
    const seen = [];
    const sink = { deliver(e) { seen.push(e); return { status: seen.length === 1 ? 'retry' : 'delivered' }; } };
    const at = Date.now();
    assert.equal(await deliverDecision(f.decisions, sink, { now: () => at }), 'retry');
    assert.equal(await deliverDecision(f.decisions, sink, { now: () => at }), 'empty');
    assert.equal(await deliverDecision(f.decisions, sink, { now: () => at + 1000 }), 'delivered');
    assert.equal(await deliverDecision(f.decisions, sink), 'empty');
    assert.deepEqual(seen[0], seen[1]);
    assert.equal(seen[0].type, 'field_deny');
    assert.equal(seen[0].outcome, 'deny');
    assert.equal(Object.hasOwn(seen[0], 'operation'), false);
  });

  scenario('I06: permanent refusal retains the event and lets later reads and denials through', async f => {
    assert.equal((await f.read()).status, 200);
    assert.equal((await f.read(4)).status, 200);
    await f.limitFields();
    await noBody(await f.patch(), 404);
    const seen = [], alerts = [];
    const sink = { deliver(event) {
      seen.push(event);
      return event.eventId === seen[0].eventId ? { status: 'rejected', reason: 'invalid_event' } : { status: 'delivered' };
    } };
    for (const expected of ['dead', 'delivered', 'delivered', 'empty']) {
      assert.equal(await deliverDecision(f.decisions, sink, { alert: e => alerts.push(e) }), expected);
    }
    assert.deepEqual(seen.map(e => e.type), ['read', 'read', 'field_deny']);
    assert.equal(new Set(seen.map(e => e.eventId)).size, 3);
    assert.deepEqual(alerts, [{ alert: 'audit_dead_letter', stream: 'decision', attempt: 1, reason: 'invalid_event' }]);
    const dead = await f.rows("SELECT * FROM ticket_decision_delivery WHERE state='dead'");
    assert.equal(dead.length, 1);
    assert.equal('decision.' + dead[0].correlation_id, seen[0].eventId);
    await f.check(1, 0, 1);
  });

  scenario('I06: backoff skips a pending event and caps retries without logging raw errors', async f => {
    assert.equal((await f.read()).status, 200);
    assert.equal((await f.read(4)).status, 200);
    const seen = [], alerts = [];
    let at = Date.now();
    const send = () => deliverDecision(f.decisions, { deliver(e) {
      seen.push(e.eventId);
      if (seen[0] !== e.eventId) return { status: 'delivered' };
      if (seen.length === 1) return { status: 'retry', reason: 'rate_limited', retryAfterMs: 5000 };
      throw new Error('private receiver text');
    } }, { now: () => at, alert: e => alerts.push(e) });
    assert.equal(await send(), 'retry');
    assert.equal(await send(), 'delivered');
    at += 4999;
    assert.equal(await send(), 'empty');
    for (let n = 2; n <= 12; n++) {
      at += 3600000;
      assert.equal(await send(), n === 12 ? 'dead' : 'retry');
    }
    assert.equal(await send(), 'empty');
    assert.equal(seen.filter(id => id === seen[0]).length, 12);
    assert.deepEqual(alerts, [{ alert: 'audit_dead_letter', stream: 'decision', attempt: 12, reason: 'exhausted' }]);
    assert.equal((await f.rows("SELECT * FROM ticket_decision_delivery WHERE reason='exhausted'")).length, 1);
  });

  scenario('I06: pending dead-letter notification does not block the next delivery', async f => {
    assert.equal((await f.read()).status, 200);
    assert.equal((await f.read()).status, 200);
    const pending = Promise.withResolvers();
    const alerts = [];
    const alert = message => { alerts.push(message); return pending.promise; };
    let timedOut = false;
    const watchdog = setTimeout(() => { timedOut = true; pending.resolve(); }, 3000);
    try {
      const reject = { deliver: () => ({ status: 'rejected', reason: 'invalid_event' }) };
      assert.equal(await deliverDecision(f.decisions, reject, { alert }), 'dead');
      assert.deepEqual(alerts, [{ alert: 'audit_dead_letter', stream: 'decision', attempt: 1, reason: 'invalid_event' }]);
      const accept = { deliver: () => ({ status: 'delivered' }) };
      assert.equal(await deliverDecision(f.decisions, accept, { alert }), 'delivered');
      assert.equal(timedOut, false);
      pending.reject(new Error('notification unavailable'));
      assert.equal(await deliverDecision(f.decisions, accept, { alert }), 'empty');
      assert.equal((await f.rows("SELECT * FROM ticket_decision_delivery WHERE state='dead'")).length, 1);
      assert.equal(alerts.length, 1);
    } finally {
      clearTimeout(watchdog);
      pending.resolve();
    }
  });

  scenario('I06: ignored delivery acknowledgement is retried with the same event ID', async f => {
    assert.equal((await f.read()).status, 200);
    await f.failInsert('ticket_decision_delivery');
    const ids = [];
    const sink = { deliver(e) { ids.push(e.eventId); return { status: 'delivered' }; } };
    assert.equal(await deliverDecision(f.decisions, sink), 'retry');
    assert.equal((await f.rows('SELECT * FROM ticket_decision_delivery')).length, 0);
    await f.exec(pg ? 'DROP TRIGGER skip ON ticket_decision_delivery' : 'DROP TRIGGER skip');
    assert.equal(await deliverDecision(f.decisions, sink), 'delivered');
    assert.equal(await deliverDecision(f.decisions, sink), 'empty');
    assert.deepEqual(ids, [ids[0], ids[0]]);
    assert.equal((await f.rows("SELECT * FROM ticket_decision_delivery WHERE state='delivered'")).length, 1);
  });

  for (const first of ['delivered', 'retry']) {
    scenario('I06: only one sender can deliver a pending decision, first result ' + first, async f => {
      assert.equal((await f.read()).status, 200);
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const ids = [];
      let at = Date.now();
      const options = { now: () => at };
      const pending = deliverDecision(f.decisions, { async deliver(e) {
        ids.push(e.eventId);
        entered.resolve();
        await release.promise;
        return { status: first, reason: 'network' };
      } }, options);
      await Promise.race([entered.promise, pending.then(() => assert.fail('first delivery did not start'))]);
      const competing = await deliverDecision(f.decisions, { deliver(e) {
        ids.push(e.eventId);
        return { status: first === 'delivered' ? 'retry' : 'delivered' };
      } }, options);
      release.resolve();
      assert.equal(await pending, first);
      assert.equal(competing, 'empty');
      assert.equal(ids.length, 1);
      at += 3600000;
      const success = { deliver(e) { ids.push(e.eventId); return { status: 'delivered' }; } };
      if (first === 'retry') assert.equal(await deliverDecision(f.decisions, success, options), 'delivered');
      assert.equal(await deliverDecision(f.decisions, success, options), 'empty');
      assert.equal(new Set(ids).size, 1);
      assert.equal(ids.length, first === 'retry' ? 2 : 1);
      assert.equal((await f.rows("SELECT * FROM ticket_decision_delivery WHERE state='delivered'")).length, 1);
      assert.equal((await f.rows('SELECT * FROM ticket_decision_leases')).length, 0);
    });
  }

  scenario('I06: a second short lease defers delivery without consuming an attempt', async f => {
    assert.equal((await f.read()).status, 200);
    let at = Date.now(), sent = 0, reclaimed = 0, rotated = false;
    const options = { now: () => at };
    const port = {
      ...f.decisions,
      async claim(now) {
        const claim = await f.decisions.claim(now);
        at += 4600;
        return claim;
      },
      async reclaim(previous, now) {
        reclaimed++;
        const claim = await f.decisions.reclaim(previous, now);
        rotated = claim.token !== previous.token;
        at += 3500;
        return claim;
      },
    };
    const sink = { deliver() { sent++; return { status: 'delivered' }; } };
    assert.equal(await deliverDecision(port, sink, options), 'retry');
    assert.equal(reclaimed, 1);
    assert.equal(rotated, true);
    assert.equal(sent, 0);
    assert.equal((await f.rows('SELECT * FROM ticket_decision_delivery')).length, 0);
    at += 1500;
    assert.equal(await deliverDecision(f.decisions, sink, options), 'delivered');
    assert.equal(sent, 1);
    assert.equal(await f.decisions.next(at), undefined);
  });

  scenario('I06: a lost lease is recoverable and only a matching persisted ack is idempotent', async f => {
    assert.equal((await f.read()).status, 200);
    const now = Date.now();
    const claims = await Promise.all([f.decisions.claim(now), f.decisions.claim(now)]);
    const winners = claims.filter(Boolean);
    assert.equal(winners.length, 1);
    const [lost] = winners;
    assert.equal(await f.decisions.claim(now + 4999), undefined);
    const owner = await f.decisions.claim(now + 5000);
    assert.equal(owner.row.correlation_id, lost.row.correlation_id);
    assert.notEqual(owner.token, lost.token);
    assert.equal(await f.decisions.reclaim(lost, now + 5001), undefined);
    const ack = { correlation_id: owner.row.correlation_id, attempt: 1, state: 'delivered',
      recorded_at_ms: now + 5001, next_attempt_ms: null, reason: null };
    assert.equal(await f.decisions.save(ack, lost.token), false);
    assert.equal(await f.decisions.save(ack, owner.token), true);
    assert.equal(await f.decisions.save(ack, owner.token), true);
    assert.equal(await f.decisions.save({ ...ack, attempt: 2 }, lost.token), false);
    assert.equal((await f.rows('SELECT * FROM ticket_decision_delivery')).length, 1);
    assert.equal(await f.decisions.next(now + 10000), undefined);
  });

  for (const table of ['operation_receipts','audit_outbox',pg ? 'ticket_decisions' : 'ticket_read_decisions']) {
    scenario('I06: ignored insert into ' + table + ' cannot succeed', async f => {
      if (table.includes('decision')) await f.limitFields();
      await f.failInsert(table);
      await noBody(await f.patch(), 503);
      await f.check(1, 0);
    });
  }

  for (const [name, scan, status] of [
    ['block', () => ({ ok: true, value: { entitiesDetected: 1, anonymizedText: 'hidden' } }), 404],
    ['outage', () => ({ ok: false }), 503], ['malformed', () => ({}), 503],
    ['timeout', () => new Promise(() => {}), 503],
  ]) scenario('L01/L02: post-update ' + name + ' rolls back all records', async f => {
    f.scan(scan);
    await noBody(await f.patch(), status);
    await noBody(await f.receipt(), 404);
    await f.check(1, 0);
    f.scan(clean);
    assert.equal((await f.patch()).status, 200);
    await f.check(2, 1);
  });

  // Keep the credential valid. Only the monotonic request clock advances,
  // before the Gateway timer has an opportunity to fire.
  const timed = (name, run) => {
    let now = 100;
    scenario('I03/I07: PATCH deadline ' + name, f => run(f, ms => { now += ms; }), () => now);
  };

  if (!pg) timed('passes in the SQLite writer queue', async (f, advance) => {
    const queued = Promise.withResolvers();
    f.interleave('before', queued.resolve);
    const writer = f.serialize(async () => {
      await queued.promise;
      advance(5000);
    });
    let scans = 0;
    f.scan(text => { scans++; return clean(text); });
    const request = f.patch();
    try {
      await Promise.race([queued.promise, request.then(() => assert.fail('write never queued'))]);
    } finally { queued.resolve(); }
    await writer;
    await noBody(await request, 503, 'unavailable');
    await f.serialize(() => {});
    assert.equal(scans, 0);
    await f.check(1, 0);
    await noBody(await f.receipt(), 404);
  });

  if (pg) for (const phase of ['locked', 'saved']) {
    timed('passes after PostgreSQL phase ' + phase, async (f, advance) => {
      f.interleave(phase, () => advance(5000));
      await noBody(await f.patch(), 503, 'unavailable');
      assert.equal(f.updates(), phase === 'locked' ? 0 : 1);
      await f.check(1, 0);
      await noBody(await f.receipt(), 404);
    });
  }

  for (const elapsed of [4999, 5000]) {
    timed('during protection at ' + elapsed + 'ms', async (f, advance) => {
      f.scan(text => { advance(elapsed); return clean(text); });
      const response = await f.patch();
      if (elapsed === 4999) {
        assert.equal(response.status, 200);
      } else {
        await noBody(response, 503, 'unavailable');
        await f.check(1, 0);
        await noBody(await f.receipt(), 404);
        f.scan(clean);
        assert.equal((await f.patch()).status, 200);
      }
      await f.check(2, 1);
    });
  }

  timed('passes after COMMIT, receipt and replay remain available', async (f, advance) => {
    f.interleave('after', () => advance(5000));
    await noBody(await f.patch(), 503, 'unavailable');
    await f.check(2, 1);
    const response = await f.receipt();
    assert.equal(response.status, 200);
    const { receipt } = await response.json();
    assert.equal(receipt.resourceVersion, '2');
    const replay = await f.patch();
    assert.equal(replay.status, 200);
    assert.deepEqual((await replay.json()).receipt, receipt);
    await f.check(2, 1);
  });

  scenario('I03: expiry during protection never commits a write', async f => {
    f.scan(text => { f.expire(); return clean(text); });
    await noBody(await f.patch(), 401, 'unauthenticated');
    await f.check(1, 0);
  });

  scenario('I06: failed delivery after shutdown keeps the change and uses a stable event ID', async f => {
    assert.equal((await f.patch()).status, 200);
    await f.stop();
    const ids = [];
    const sink = { deliver(event) {
      ids.push(event.eventId);
      return ids.length === 1 ? { status: 'retry', reason: 'network' } : { status: 'delivered' };
    } };
    await f.deliver(sink);
    await f.check(2, 1);
    await sleep(20);
    await f.deliver(sink);
    await f.deliver(sink);
    assert.equal(ids.length, 2);
    assert.equal(new Set(ids).size, 1);
    await f.check(2, 1);
  });

  scenario('I03: role revoked between the optimistic decision and locking the writer', async f => {
    f.interleave('before', () => f.exec(pg
      ? "UPDATE ticket_readers SET roles='{}' WHERE principal_id='staff'"
      : "DELETE FROM role_assignments WHERE principal_id='staff'"));
    await noBody(await f.patch(), 404);
    await f.check(1, 0);
  });

  scenario('I03: immediately after commit, a restricted row withholds only the item', async f => {
    f.interleave('after', () => f.exec("UPDATE tickets SET restricted=true,version=version+1 WHERE id='ticket-1'"));
    const r = await f.patch();
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('etag'), null);
    assert.deepEqual(await r.json(), await (await f.receipt()).json());
    await f.check(3, 1);
  });

  scenario('I03: immediately after commit, losing membership also withholds the receipt', async f => {
    f.interleave('after', f.withdraw);
    await noBody(await f.patch(), 404);
    await noBody(await f.receipt(), 404);
    await f.check(2, 1);
  });

  scenario('I07: the full opaque ID domain can be looked up without the PATCH body', async f => {
    const ids = ['job:100', 'job%3A100', '.', '..', '/'.repeat(256),
      Array.from({ length: 94 }, (_, i) => String.fromCharCode(i + 33)).join('')];
    for (const [index, operationId] of ids.entries()) {
      const result = await f.patch({ ...change, operationId, expectedVersion: String(index + 1) });
      assert.equal(result.status, 200);
      const { receipt } = await result.json();
      assert.equal(receipt.operationId, operationId);
      assert.deepEqual(await (await f.byId(operationId)).json(), { receipt });
    }
    for (const who of ['other', 'outsider']) await noBody(await f.byId(ids[0], who), 404);
    for (const path of ['job:100', 'job%3A100']) await noBody(await f.receipt(path), 404);
    await noBody(await f.byId('job:100', 'staff', '&operationId=x'), 400);
    await noBody(await f.byId('job:100', 'staff', '&other=x'), 400);
    await noBody(await f.byId('x'.repeat(257)), 400);
    await f.check(ids.length + 1, ids.length);
  });

  scenario('I07: reconcile a lost COMMIT response with a non-path ID alone', async f => {
    f.interleave('after', () => { throw new Error('Simulated lost commit acknowledgement'); });
    const operationId = 'job:100';
    await noBody(await f.patch({ ...change, operationId }), 503);
    const result = await f.byId(operationId);
    assert.equal(result.status, 200);
    assert.equal((await result.json()).receipt.operationId, operationId);
    await f.check(2, 1);
  });

  scenario('I07: COMMIT acknowledgement lost, reconcile by receipt then replay once', async f => {
    f.interleave('after', () => { throw new Error('Simulated lost commit acknowledgement'); });
    await noBody(await f.patch(), 503);
    const r = await f.receipt();
    assert.equal(r.status, 200);
    const { receipt } = await r.json();
    assert.equal(receipt.resourceVersion, '2');
    assert.deepEqual((await (await f.patch()).json()).receipt, receipt);
    await f.check(2, 1);
  });

  scenario('I06: race after receipt insert rolls the transaction back', async f => {
    await f.exec(pg
      ? `CREATE FUNCTION change_after() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          UPDATE tickets SET restricted=true WHERE id=NEW.resource_id; RETURN NEW; END $$;
         CREATE TRIGGER change_after AFTER INSERT ON operation_receipts FOR EACH ROW EXECUTE FUNCTION change_after()`
      : `CREATE TRIGGER change_after AFTER INSERT ON operation_receipts BEGIN
          UPDATE tickets SET restricted=1,version=version+1 WHERE id=NEW.resource_id; END`);
    await noBody(await f.patch(), 503);
    await f.check(1, 0);
  });

  scenario('I06: read decisions are delivered separately and cannot become success events', async f => {
    assert.equal((await f.read()).status, 200);
    const seen = [];
    assert.equal(await deliverDecision(f.decisions, { deliver(e) { seen.push(e); return {status: 'delivered'}; } }), 'delivered');
    assert.equal(seen[0].type, 'read');
    assert.equal(seen[0].outcome, 'allow');
    assert.equal(JSON.stringify(seen).includes('Repair ticket'), false);
    await f.check(1, 0);
  });
}
