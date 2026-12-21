import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sql } from 'kysely';
import { createDatabase, createRole } from './pg-support.mjs';
import { installTicketReads, installTicketWrites } from '../../../examples/reference-host/db/ticket/schema.mjs';

test('V2-20: a failed Ticket grant leaves no partial schema and preserves earlier stages', async t => {
  const owner = await createDatabase('ticket_install');
  t.after(() => owner.destroy());
  const writer = 'ticket_install_app', worker = 'ticket_install_worker';
  const tables = async () => (await sql`SELECT tablename FROM pg_tables
    WHERE schemaname='public' ORDER BY tablename`.execute(owner)).rows.map(r => r.tablename);
  assert.throws(() => installTicketReads(owner, 'public'), TypeError);
  assert.throws(() => installTicketWrites(owner, writer, writer), TypeError);
  assert.throws(() => installTicketWrites(owner, writer, 'invalid role'), TypeError);
  await assert.rejects(installTicketReads(owner, writer), { code: '42704' });
  assert.deepEqual(await tables(), []);
  await createRole(owner, writer, 'nosuperuser nobypassrls');
  await installTicketReads(owner, writer);
  const reads = await tables();
  assert.ok(reads.includes('tickets') && reads.includes('list_cursors'));
  await assert.rejects(installTicketWrites(owner, writer, worker), { code: '42704' });
  assert.deepEqual(await tables(), reads);
  await createRole(owner, worker, 'nosuperuser nobypassrls');
  await installTicketWrites(owner, writer, worker);
  const full = await tables();
  assert.ok(full.includes('operation_receipts') && full.includes('audit_outbox'));
});
