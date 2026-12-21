import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openReadWrite } from '../src/db.mjs';
import { openOutboxDelivery } from '../src/audit.mjs';
import { createTicketReadHost } from '../src/ticket-detail/host.mjs';
import { openDetailStore } from '../src/ticket-detail/store.mjs';
import { openDirectory } from '../src/directory.mjs';
import { seed } from './detail-fixture.mjs';
import { tokenFor } from './idp.mjs';
import { sqliteDecisions } from '../../../integration/ticket/decisions.mjs';
import { writeCases } from '../../../integration/ticket/write-cases.mjs';

writeCases('SQLite', async (provider, identity) => {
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
    decisions: sqliteDecisions(db, 'org-a'),
    async deliver(sink) {
      const worker = openOutboxDelivery(path, { sink, batchSize: 1, baseDelayMs: 1, maxDelayMs: 1 });
      try { await worker.runOnce(); } finally { worker.close(); }
    },
    async close() { await stop(); db.close(); rmSync(dir, { recursive: true, force: true }); },
  };
});
