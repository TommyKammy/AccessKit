import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openReadWrite } from '../src/db.mjs';
import { openOutboxDelivery } from '../src/audit.mjs';
import { createTicketHost } from '../src/ticket-detail/host.mjs';
import { openDetailStore } from '../src/ticket-detail/store.mjs';
import { openDirectory } from '../src/directory.mjs';
import { seed } from './detail-fixture.mjs';
import { tokenFor, testIdentity } from './idp.mjs';
import { deliverDecision, sqliteDecisions } from '../src/ticket-detail/decisions.mjs';
import { writeCases } from '../../../test/integration/write-cases.mjs';

async function open(provider, identity, monotonicNow, list) {
  const dir = mkdtempSync(join(tmpdir(), 'ak-write-'));
  const path = join(dir, 'ticket.sqlite');
  seed(path);
  const db = openReadWrite(path);
  db.exec("INSERT INTO ticket_write_scopes VALUES ('staff','org-a','tickets:write',1,1)");
  const store = openDetailStore(path, { writes: true });
  if (list) Object.assign(store, { statuses: ['open'], list });
  let before, after;
  const transaction = store.ops.transaction;
  store.ops.transaction = async (...args) => {
    if (before) { const fn = before; before = undefined; await fn(); }
    const result = await transaction(...args);
    if (after) { const fn = after; after = undefined; await fn(); }
    return result;
  };
  const host = createTicketHost({ store, directory: openDirectory(path), identity, provider, monotonicNow, corpusLanguage: 'en' });
  let stopped;
  const stop = () => stopped ??= host.close();
  return {
    path, store, base: await host.listen(), token: id => tokenFor(host.directory, id), stop,
    interleave(phase, fn) { if (phase === 'before') before = fn; else after = fn; },
    exec: s => db.exec(s), rows: s => db.prepare(s).all(),
    serialize: store.ops.serialize,
    decisions: sqliteDecisions(db, 'org-a'),
    async deliver(sink) {
      const worker = openOutboxDelivery(path, { sink, batchSize: 1, baseDelayMs: 1, maxDelayMs: 1 });
      try { await worker.runOnce(); } finally { worker.close(); }
    },
    async close() { await stop(); db.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

writeCases('SQLite', open);

test('I03: a detail waiting behind writers expires before its audit can allow the response', async t => {
  const scanned = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = await open({ anonymizeText(text) {
    scanned.resolve();
    return { ok: true, value: { anonymizedText: text, entitiesDetected: 0 } };
  } }, testIdentity());
  t.after(async () => { release.resolve(); await f.close(); });
  const headers = { authorization: 'Bearer ' + await f.token('staff') };
  const held = f.serialize(() => release.promise);
  const request = fetch(f.base + '/v1/tickets/ticket-4', { headers, signal: AbortSignal.timeout(10000) });
  await Promise.race([scanned.promise, request.then(() => assert.fail('scan did not start'))]);
  const response = await request;
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('etag'), null);
  assert.deepEqual(Object.keys(await response.json()).sort(), ['code','correlationId']);
  release.resolve();
  await held;
  await f.serialize(() => {});
  const rows = f.rows("SELECT decision FROM ticket_read_decisions WHERE resource_id='ticket-4'");
  assert.deepEqual(rows.map(r => r.decision), ['error']);
});

test('I06: a standalone worker persists a retry when the receiver ignores cancellation after shutdown', async t => {
  const f = await open({ anonymizeText: text => ({ ok: true, value: { entitiesDetected: 0, anonymizedText: text } }) }, testIdentity());
  t.after(() => f.close());
  const headers = { authorization: 'Bearer ' + await f.token('staff') };
  const response = await fetch(f.base + '/v1/tickets/ticket-1', { headers });
  assert.equal(response.status, 200);
  await response.text();
  await f.stop();
  const child = spawnSync(process.execPath, ['--input-type=module', '-', f.path], {
    cwd: new URL('../../../', import.meta.url), encoding: 'utf8', timeout: 6000,
    input: `
      import { openReadWrite } from './examples/reference-host/src/db.mjs';
      import { deliverDecision, sqliteDecisions } from './examples/reference-host/src/ticket-detail/decisions.mjs';
      const db = openReadWrite(process.argv[2]);
      try {
        const result = await deliverDecision(sqliteDecisions(db, 'org-a'), {
          deliver() { return new Promise(() => {}); }
        });
        console.log(result);
      } finally { db.close(); }
    `,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), 'retry');
  const attempts = f.rows('SELECT * FROM ticket_decision_delivery');
  assert.equal(attempts.length, 1);
  const [attempt] = attempts;
  assert.equal(attempt.state, 'retry');
  assert.equal(attempt.attempt, 1n);
  assert.ok(attempt.next_attempt_ms > attempt.recorded_at_ms);
  assert.equal(f.rows('SELECT * FROM ticket_decision_leases').length, 0);
  let id;
  assert.equal(await deliverDecision(f.decisions, {
    deliver(event) { id = event.eventId; return { status: 'delivered' }; },
  }, { now: () => Number(attempt.next_attempt_ms) }), 'delivered');
  assert.equal(id, 'decision.' + attempt.correlation_id);
});

test('I03: an expired detail cannot commit allow when the queued writer finishes before the timer runs', async t => {
  let tick = 100;
  const scanned = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = await open({ anonymizeText(text) {
    scanned.resolve();
    return { ok: true, value: { anonymizedText: text, entitiesDetected: 0 } };
  } }, testIdentity(), () => tick);
  t.after(async () => { release.resolve(); await f.close(); });
  const headers = { authorization: 'Bearer ' + await f.token('staff') };
  const held = f.serialize(async () => {
    await release.promise;
    // Synchronous work crosses the deadline. The timer has not had a turn.
    tick += 5000;
  });
  const request = fetch(f.base + '/v1/tickets/ticket-4', { headers });
  await Promise.race([scanned.promise, request.then(() => assert.fail('scan did not start'))]);
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  await held;
  const response = await request;
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('etag'), null);
  assert.deepEqual(Object.keys(await response.json()).sort(), ['code', 'correlationId']);
  await f.serialize(() => {});
  assert.deepEqual(f.rows('SELECT decision FROM ticket_read_decisions').map(r => r.decision), ['error']);
});

test('REL-13 R-15: deadline wins over late revocation on both receipt paths', async t => {
  let now = 0;
  const f = await open({}, testIdentity(), () => now);
  t.after(() => f.close());
  const headers = { authorization: 'Bearer ' + await f.token('staff') };
  const revoked = f.store.isRevoked;
  for (const path of ['/missing', '?operationId=missing']) {
    let checks = 0;
    f.store.isRevoked = ref => {
      if (++checks === 1) return revoked(ref);
      now += 5000;
      return true;
    };
    const r = await fetch(f.base + '/v1/operations' + path, { headers });
    assert.equal(r.status, 503);
    assert.equal((await r.json()).code, 'unavailable');
    assert.equal(checks, 2);
  }
});

test('REL-13 R-15: pending receipt refusal checks hold capacity through timeout until settlement', { timeout: 15000 }, async t => {
  const f = await open({}, testIdentity());
  const release = Promise.withResolvers();
  t.after(async () => { release.resolve(false); await f.close(); });
  const headers = { authorization: 'Bearer ' + await f.token('staff') };
  const get = () => fetch(f.base + '/v1/operations/missing', { headers });
  const revoked = f.store.isRevoked;
  const requests = [];
  let checks = 0;
  for (let i = 0; i < 64; i++) {
    const started = Promise.withResolvers();
    f.store.isRevoked = ref => {
      if (++checks % 2) return revoked(ref);
      started.resolve();
      return release.promise;
    };
    const pending = get();
    requests.push(pending);
    await Promise.race([started.promise, pending.then(() => assert.fail('Missing refusal check'))]);
  }
  assert.equal((await get()).status, 503);
  for (const response of await Promise.all(requests)) assert.equal(response.status, 503);
  assert.equal((await get()).status, 503);
  assert.equal(checks, 128);
  release.resolve(false);
  f.store.isRevoked = revoked;
  assert.equal((await get()).status, 404);
});

test('R-15 follow-up: a delayed write permission check cannot start a late read', async t => {
  let now = 0;
  const f = await open({}, testIdentity(), () => now);
  t.after(() => f.close());
  const headers = { authorization: 'Bearer ' + await f.token('staff'), 'content-type': 'application/json' };
  const { ops, load, current } = f.store;
  const { writable } = ops;
  for (const phase of [1, 2]) {
    let checks = 0, late = 0;
    now = 0;
    ops.writable = async (...args) => {
      const result = await writable(...args);
      if (++checks === phase) now = 5000;
      return result;
    };
    f.store.load = (...args) => { if (now) late++; return load(...args); };
    f.store.current = (...args) => { if (now) late++; return current(...args); };
    const r = await fetch(f.base + '/v1/tickets/ticket-1', { method: 'PATCH', headers,
      body: JSON.stringify({ operationId: 'delayed-' + phase, expectedVersion: '1', patch: { unknown: 'extra' } }) });
    assert.equal(r.status, 503);
    assert.equal(checks, phase);
    assert.equal(late, 0);
  }
});

// Hold the host slot after the Gateway has already released its own slot.
function pendingRefusals(store, get, post) {
  const { isRevoked } = store;
  const pending = [];
  async function hold() {
    const started = Promise.withResolvers();
    let checks = 0;
    store.isRevoked = ref => {
      if (++checks === 1) return isRevoked(ref);
      started.resolve();
      return post.promise;
    };
    const job = get();
    pending.push(job);
    await Promise.race([started.promise, job.then(() => assert.fail('Refusal check did not start'))]);
    store.isRevoked = isRevoked;
  }
  return { hold, pending };
}

test('R-15 follow-up: authentication, route and refusal waits share 64 slots', { timeout: 20000 }, async t => {
  const f = await open({}, testIdentity());
  const auth = Promise.withResolvers(), route = Promise.withResolvers(), post = Promise.withResolvers();
  t.after(async () => { auth.resolve(false); route.resolve(); post.resolve(false); await f.close(); });
  const headers = { authorization: 'Bearer ' + await f.token('staff') };
  const get = () => fetch(f.base + '/v1/operations/missing', { headers });
  const { isRevoked, ops } = f.store;
  const { lookup } = ops;
  const entered = Promise.withResolvers();
  f.store.isRevoked = () => { entered.resolve(); return auth.promise; };
  const first = get();
  await entered.promise;
  f.store.isRevoked = isRevoked;
  let routing = false;
  ops.lookup = () => { routing = true; return route.promise; };
  const second = get();
  assert.deepEqual((await Promise.all([first, second])).map(r => r.status), [503, 503]);
  assert.ok(routing);
  ops.lookup = lookup;
  // Both timed-out calls are still running. Occupy all remaining slots in
  // the post-Gateway credential check, without waiting on a real DB.
  const { hold, pending } = pendingRefusals(f.store, get, post);
  for (let i = 0; i < 62; i++) await hold();
  assert.equal((await get()).status, 503);
  auth.resolve(false);
  await hold();
  assert.equal((await get()).status, 503);
  route.resolve();
  assert.equal((await get()).status, 404);
  post.resolve(false);
  for (const r of await Promise.all(pending)) assert.equal(r.status, 404);
});

test('R-15: a timed-out list keeps its slot through finish, detail records one refusal', { timeout: 20000 }, async t => {
  const selection = Promise.withResolvers(), finish = Promise.withResolvers(), detail = Promise.withResolvers();
  const others = Promise.withResolvers();
  const statuses = [];
  let selected = 0, loaded = 0;
  const f = await open({}, testIdentity(), undefined, () => ({
    async select() { selected++; await selection.promise; return { status: 'unavailable' }; },
    async finish(status) { statuses.push(status); await finish.promise; throw new Error('Page cancelled'); },
  }));
  t.after(async () => {
    selection.resolve(); detail.resolve(); finish.resolve(); others.resolve(false);
    await f.close();
  });
  const headers = { authorization: 'Bearer ' + await f.token('staff') };
  const get = path => fetch(f.base + '/v1/' + path, { headers });
  const originalFinish = f.store.finish;
  let recorded = 0;
  f.store.finish = (...args) => { recorded++; return originalFinish(...args); };
  const load = f.store.load;
  f.store.load = async (...args) => { loaded++; await detail.promise; return load(...args); };
  const replies = await Promise.all([get('tickets?limit=1'), get('tickets/ticket-1')]);
  assert.deepEqual(replies.map(r => r.status), [503, 503]);
  assert.deepEqual([selected, loaded, statuses.length], [1, 1, 0]);
  detail.resolve();
  selection.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(statuses, [503]);
  assert.deepEqual(f.rows('SELECT decision FROM ticket_read_decisions').map(r => r.decision), ['error']);

  const { hold, pending } = pendingRefusals(f.store, () => get('operations/missing'), others);
  for (let i = 0; i < 63; i++) await hold();
  assert.equal((await get('operations/missing')).status, 503);
  finish.resolve();
  assert.equal((await get('operations/missing')).status, 404);
  others.resolve(false);
  for (const response of await Promise.all(pending)) assert.equal(response.status, 404);
  assert.deepEqual(statuses, [503]);
  assert.equal(recorded, 1, 'REL-14 R-20: one detail audit after early timeout, with no slot leaked');
  assert.deepEqual(f.rows('SELECT decision FROM ticket_read_decisions').map(r => r.decision), ['error']);
});

test('R-15: a list expiring before the timer fires still notifies finish once', async t => {
  const statuses = [];
  let elapsed = 0;
  const f = await open({}, testIdentity(), () => elapsed, () => ({
    select() { elapsed = 5000; return { status: 'ok', rows: [] }; },
    finish(status) { statuses.push(status); return { status }; },
  }));
  t.after(f.close);
  const headers = { authorization: 'Bearer ' + await f.token('staff') };
  const response = await fetch(f.base + '/v1/tickets?limit=1', { headers });
  assert.equal(response.status, 503);
  assert.deepEqual(statuses, [503]);
});
