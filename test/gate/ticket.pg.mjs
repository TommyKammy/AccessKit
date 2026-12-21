// ADR-063: handwritten expectations, independent of the catalog, query plan and returned rows.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fc from 'fast-check';
import { RUNS, SEED } from '../support/runs.mjs';
import { writePg } from '../../packages/plan-kysely/test/ticket-write-fixture.mjs';

const one = { id: 'ticket-1', title: 'Repair ticket 1', status: 'open' };
const four = { id: 'ticket-4', title: 'Repair ticket 4', status: 'resolved' };
const ticket = n => '/tickets/ticket-' + n;
const receipt = '/operations/saved';
const query = '/operations?operationId=saved';
const change = (operationId, patch = { status: 'resolved' }, version = 1) =>
  ({ operationId, expectedVersion: String(version), patch });

async function open(t) {
  let offline = false;
  const scans = [];
  const db = await writePg({ anonymizeText(text) {
    scans.push(text);
    return offline ? { ok: false } : { ok: true, value: { entitiesDetected: 0, anonymizedText: text } };
  } });
  t.after(() => db.close());
  const tokens = { staff: await db.token('staff'), other: await db.token('other'),
    expired: await db.token('staff', { claims: { iat: 1, exp: 2 } }) };
  async function send(path, status, body, who = 'staff') {
    const headers = { authorization: 'Bearer ' + tokens[who] };
    const res = await fetch(db.base + '/v1' + path, body ? {
      method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body),
    } : { headers });
    assert.equal(res.status, status, path + ' expected ' + status + ', got ' + res.status);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const data = await res.json();
    if (status !== 200) {
      assert.equal(res.headers.get('etag'), null);
      assert.deepEqual(Object.keys(data).sort(), ['code', 'correlationId']);
      assert.match(data.correlationId, /^[a-z0-9_-]{22}$/i);
      assert.equal(data.code, { 400: 'bad_request', 401: 'unauthenticated', 403: 'forbidden',
        404: 'not_found', 409: 'version_conflict', 503: 'unavailable' }[status]);
    }
    return data;
  }
  async function verify(version, title, status) {
    const [state] = await db.rows(`SELECT title,status,version,
      (SELECT count(*)::int FROM operation_receipts) receipts,
      (SELECT count(*)::int FROM audit_outbox) events,
      (SELECT count(*)::int FROM tickets WHERE id <> 'ticket-1' AND version <> 1) unexpected
      FROM tickets WHERE id='ticket-1'`);
    assert.deepEqual(state, { title, status, version, receipts: version - 1, events: version - 1, unexpected: 0 });
  }
  return { db, send, verify, scans, outage(value) { offline = value; } };
}

test('V2-23: 19 integrated Ticket decisions from the comparison table, including every page', async t => {
  const { db, send, verify } = await open(t);
  for (const n of [1, 2, 3, 4, 5, 6]) {
    const expected = n === 1 ? one : n === 4 ? four : undefined;
    const item = await send(ticket(n), expected ? 200 : 404);
    if (expected) assert.deepEqual(item, expected);
  }
  const page = await send('/tickets?limit=1', 200);
  assert.match(page.nextCursor, /^[a-zA-Z0-9_-]{43}$/);
  assert.deepEqual(page, { items: [one], nextCursor: page.nextCursor });
  assert.deepEqual(await send('/tickets?limit=1&cursor=' + page.nextCursor, 200), { items: [four] });
  assert.deepEqual(await send('/tickets?limit=10', 200), { items: [one, four] });
  for (const n of [3, 5, 6]) await send(ticket(n), 404, change('hidden-' + n));
  await send(ticket(1), 409, change('stale', undefined, 2));
  await send(ticket(1), 400, change('private', { internalNote: 'Example' }));
  await send(ticket(1), 400, change('extra', { status: 'in_progress' }));
  await verify(1, one.title, one.status);
  // ticket-2 belongs to staff but is assigned to someone else.
  await send(ticket(2), 404, change('other-owner'));
  const saved = await send(ticket(1), 200, change('saved'));
  assert.deepEqual(saved.item, { ...one, status: 'resolved' });
  assert.equal(saved.receipt.resourceVersion, '2');
  await db.exec("UPDATE ticket_readers SET roles='{}' WHERE principal_id='staff'");
  await send(ticket(1), 404);
  await send('/tickets', 403);
  await send(ticket(1), 404, change('revoked', undefined, 2));
  await verify(2, one.title, 'resolved');
});

test('V2-23: all five routes check expiry, storage faults and recovery without a second commit', async t => {
  const { db, send, verify, scans } = await open(t);
  const saved = await send(ticket(1), 200, change('saved'));
  const routes = [[ticket(1)], ['/tickets?limit=1'], [ticket(1), change('next', { status: 'closed' }, 2)],
    [receipt], [query]];
  const counts = () => db.rows(`SELECT (SELECT count(*)::int FROM list_cursors) cursors,
    (SELECT count(*)::int FROM ticket_decisions) decisions`);
  for (const [path, body] of routes) await send(path, 401, body, 'expired');
  assert.equal(scans.length, 1);
  assert.deepEqual(await counts(), [{ cursors: 0, decisions: 0 }]);
  // Reads append decisions, PATCH appends a success event. Receipt lookups only read storage.
  await db.exec(`CREATE FUNCTION skip_gate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
    CREATE TRIGGER gate BEFORE INSERT ON ticket_decisions FOR EACH ROW EXECUTE FUNCTION skip_gate();
    CREATE TRIGGER gate BEFORE INSERT ON audit_outbox FOR EACH ROW EXECUTE FUNCTION skip_gate()`);
  for (const [path, body] of routes.slice(0, 3)) await send(path, 503, body);
  await db.exec(`DROP TRIGGER gate ON ticket_decisions; DROP TRIGGER gate ON audit_outbox;
    ALTER TABLE operation_receipts RENAME TO offline_receipts`);
  for (const [path] of routes.slice(3)) await send(path, 503);
  await db.exec('ALTER TABLE offline_receipts RENAME TO operation_receipts');
  assert.deepEqual(await counts(), [{ cursors: 0, decisions: 0 }]);
  await verify(2, one.title, 'resolved');
  for (const [path] of routes.slice(3)) assert.deepEqual(await send(path, 200), { receipt: saved.receipt });
  const current = { ...one, status: 'resolved' };
  assert.deepEqual(await send(ticket(1), 200), current);
  assert.deepEqual(await send('/tickets', 200), { items: [current, four] });
  assert.deepEqual(await send(ticket(1), 200, change('saved')), saved);
  await verify(2, one.title, 'resolved');
});

const sample = fc.record({
  route: fc.constantFrom('detail', 'list', 'patch', 'path', 'query'),
  n: fc.constantFrom(0, 1, 1, 1, 2, 3, 4, 5, 6),
  who: fc.constantFrom('staff', 'staff', 'staff', 'other', 'expired'),
  filter: fc.constantFrom('', 'open', 'resolved', 'closed'),
  problem: fc.constantFrom('none', 'none', 'none', 'mixed', 'stale', 'offline'),
});

test('V2-23: generated direct HTTP requests agree with independent responses, scans and PG commits', async t => {
  const f = await open(t);
  const saved = await f.send(ticket(1), 200, change('saved'));
  const current = { ...one, status: 'resolved' };
  const other = { id: 'ticket-2', title: 'Other', status: 'open' };
  const counts = {}, decisions = {};
  const committed = ['saved'];
  assert.deepEqual(saved, { item: current, receipt: { operationId: 'saved', status: 'committed',
    resourceType: 'Ticket', resourceId: one.id, purpose: 'ticket.update', resourceVersion: '2',
    committedAt: saved.receipt.committedAt } });
  let version = 2;
  const total = Math.max(2000, RUNS);
  const cases = fc.sample(sample, { seed: SEED, numRuns: total });
  for (const [i, { route, n: target, who, filter, problem }] of cases.entries()) {
    // Keep ticket-4 as a fixed list boundary. Only ticket-1 changes in this model.
    const n = route === 'patch' && target === 4 ? 1 : target;
    const rows = who === 'staff' ? [current, four] : [other];
    let status = 200, expected, path, body, inspections = [];
    if (route === 'detail') {
      path = ticket(n);
      expected = rows.find(row => row.id === 'ticket-' + n);
      if (expected) inspections = [expected.title];
      else status = 404;
    } else if (route === 'list') {
      path = '/tickets' + (filter ? '?status=' + filter : '');
      expected = { items: rows.filter(row => !filter || row.status === filter) };
      inspections = expected.items.map(item => item.title);
    } else if (route === 'patch') {
      path = ticket(n);
      const patch = { title: 'Maintenance ' + i };
      if (problem === 'mixed') patch.ownerId = 'other';
      body = change('op-' + i, patch, problem === 'stale' ? 99 + version : n === 1 ? version : 1);
      // Only an authorized row can reveal a validation or version error (ADR-063).
      if (who !== 'staff' || n !== 1) status = 404;
      else if (problem === 'mixed') status = 400;
      else if (problem === 'stale') status = 409;
      else inspections = [patch.title];
    } else {
      path = route === 'path' ? receipt : query;
      expected = { receipt: saved.receipt };
      if (who !== 'staff') status = 404;
    }
    if (who === 'expired') { status = 401; inspections = []; }
    if (problem === 'offline' && inspections.length) { status = 503; inspections.length = 1; }
    f.outage(problem === 'offline');
    f.scans.length = 0;
    try {
      const data = await f.send(path, status, body, who);
      assert.deepEqual(f.scans, inspections);
      if (status === 200 && body) {
        committed.push(body.operationId);
        current.title = body.patch.title;
        version++;
        expected = { item: current, receipt: { operationId: body.operationId, status: 'committed',
          resourceType: 'Ticket', resourceId: one.id, purpose: 'ticket.update', resourceVersion: String(version),
          committedAt: data.receipt.committedAt } };
      }
      if (status === 200) assert.deepEqual(data, expected);
      await f.verify(version, current.title, current.status);
      const bucket = counts[route] ??= { allow: 0, deny: 0, error: 0 };
      const outcome = status === 200 ? 'allow' : status === 503 ? 'error' : 'deny';
      bucket[outcome]++;
      if (['list', 'detail'].includes(route) && status !== 401) {
        const key = [route === 'list' ? 'list' : 'read', who, outcome].join('/');
        decisions[key] = (decisions[key] ?? 0) + 1;
      }
    } catch (cause) {
      throw new Error('seed=' + SEED + ' case=' + i + ' route=' + route, { cause });
    }
  }
  for (const key of ['detail', 'list', 'patch', 'path', 'query']) {
    assert.ok(counts[key].allow && counts[key].deny);
    if (!['path', 'query'].includes(key)) assert.ok(counts[key].error);
  }
  const records = await f.db.rows(`SELECT operation || '/' || principal_id || '/' || decision AS key,
    count(*)::int AS n FROM ticket_decisions GROUP BY 1`);
  assert.deepEqual(Object.fromEntries(records.map(row => [row.key, row.n])), decisions);
  const events = await f.db.rows(`SELECT r.operation_id, r.resource_version, a.event FROM operation_receipts r
    JOIN audit_outbox a ON r.event_id=a.event_id ORDER BY r.resource_version`);
  assert.deepEqual(events.map(row => row.operation_id), committed);
  for (const [i, row] of events.entries()) {
    assert.equal(row.resource_version, i + 2);
    assert.equal(row.event.operation.operationId, committed[i]);
    assert.equal(row.event.operation.resourceVersion, String(i + 2));
    assert.deepEqual(row.event.operation.changedFields, [i ? 'title' : 'status']);
    assert.equal(row.event.decision.subjectId, 'staff');
    assert.ok(!JSON.stringify(row.event).includes('Maintenance '));
  }
  assert.equal(cases.length, total);
  t.diagnostic(JSON.stringify({ seed: SEED, total, counts, commits: version - 2 }));
});
