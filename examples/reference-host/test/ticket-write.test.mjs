import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openReadWrite } from '../src/db.mjs';
import { openOutboxDelivery } from '../src/audit.mjs';
import { createTicketReadHost } from '../src/ticket-detail/host.mjs';
import { openDetailStore } from '../src/ticket-detail/store.mjs';
import { openDirectory } from '../src/directory.mjs';
import { seed } from './detail-fixture.mjs';
import { tokenFor, testIdentity } from './idp.mjs';
import { sqliteDecisions } from '../../../integration/ticket/decisions.mjs';
import { writeCases } from '../../../integration/ticket/write-cases.mjs';

async function open(provider, identity) {
  const dir = mkdtempSync(join(tmpdir(), 'ak-write-'));
  const path = join(dir, 'ticket.sqlite');
  seed(path);
  const db = openReadWrite(path);
  db.exec("INSERT INTO ticket_write_scopes VALUES ('staff','org-a','tickets:write',1,1)");
  const store = openDetailStore(path, { writes: true });
  let before, after;
  const transaction = store.ops.transaction;
  store.ops.transaction = async (...args) => {
    if (before) { const fn = before; before = undefined; await fn(); }
    const result = await transaction(...args);
    if (after) { const fn = after; after = undefined; await fn(); }
    return result;
  };
  const host = createTicketReadHost({ store, directory: openDirectory(path), identity, provider, corpusLanguage: 'en' });
  let stopped;
  const stop = () => stopped ??= host.close();
  return {
    base: await host.listen(), token: id => tokenFor(host.directory, id), stop,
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
