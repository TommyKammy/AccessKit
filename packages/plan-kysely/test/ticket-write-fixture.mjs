import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { outboxTableStatements, outboxGrantStatements } from '@accesskit/audit-kysely';
import { createRole, connect } from './pg-support.mjs';
import { openTicketPg, seedTicketPg, bindings } from './ticket-http-fixture.mjs';
import { createPgTicketHost } from '../../../integration/ticket/pg-host.mjs';
import { openTicketDelivery } from '../../../integration/ticket/pg-delivery.mjs';
import { issue, testIdentity } from '../../../examples/reference-host/test/idp.mjs';

let index = 0;
export async function writePg(provider, identity = testIdentity(), monotonicNow) {
  const suffix = '_write_' + ++index;
  let before, locked, saved, after, inserted = false, updates = 0;
  const { owner, db: initial, database, user, connectApp } = await openTicketPg(async text => {
    if (before && text.includes('from "tickets"')) { const fn = before; before = undefined; await fn(); }
    if (locked && text.includes('from "tickets"') && text.includes('for update')) {
      const fn = locked; locked = undefined; await fn();
    }
    if (text.includes('update "tickets"')) updates++;
    if (text.includes('insert into "operation_receipts"')) {
      inserted = true;
      if (saved) { const fn = saved; saved = undefined; await fn(); }
    }
    if (after && inserted && text.toLowerCase() === 'commit') { const fn = after; after = undefined; await fn(); }
  }, suffix);
  const worker = 'ak_worker' + suffix;
  const password = await createRole(owner, worker, 'nosuperuser nobypassrls');
  const connectWorker = (max = 1) => connect({ database, user: worker, password, max });
  let db = initial, delivery = connectWorker(2), other = connectWorker();
  const exec = statement => sql.raw(statement).execute(owner);
  let host, base, sender, competitor;
  async function start() {
    sender = await openTicketDelivery(delivery);
    competitor = await openTicketDelivery(other);
    host = await createPgTicketHost({ db, identity, provider, bindings, corpusLanguage: 'en', writes: true, monotonicNow });
    base = await host.listen();
  }
  async function disconnect() {
    await host?.close();
    host = sender = competitor = undefined;
    await other.destroy();
    await delivery.destroy();
    await db.destroy();
  }
  async function close() {
    await disconnect();
    await owner.destroy();
  }
  try {
    await seedTicketPg(owner);
    for (const statement of [...outboxTableStatements(), ...outboxGrantStatements({ writer: user, worker })]) await exec(statement);
    await exec(readFileSync(new URL('../../../integration/ticket/pg-write.sql', import.meta.url), 'utf8'));
    await exec(`ALTER ROLE ${user} SET lock_timeout='2s';
      ALTER ROLE ${user} SET statement_timeout='4s';
      GRANT UPDATE (title,status) ON tickets TO ${user};
      GRANT UPDATE (lock_only) ON ticket_policy,ticket_readers TO ${user};
      GRANT SELECT,INSERT ON operation_receipts TO ${user};
      GRANT SELECT ON ticket_decisions TO ${worker};
      GRANT SELECT,INSERT,DELETE,UPDATE(token,expires_ms) ON ticket_decision_leases TO ${worker};
      GRANT SELECT,INSERT ON ticket_decision_delivery TO ${worker};
      UPDATE ticket_readers SET write_scope=true,write_title=true,write_status=true WHERE principal_id='staff'`);
    await start();
    return {
      // Keep only the fixture owner's independent observation connection.
      // No DDL, seed or delivery state is replayed on a fresh host.
      async restart() {
        await disconnect();
        db = connectApp();
        delivery = connectWorker(2);
        other = connectWorker();
        before = locked = saved = after = undefined;
        inserted = false;
        await start();
      },
      interleave(phase, fn) {
        if (phase === 'before') before = fn;
        else if (phase === 'locked') locked = fn;
        else if (phase === 'saved') saved = fn;
        else if (phase === 'after') after = fn;
        else throw new Error('Unknown phase');
      },
      updates: () => updates,
      get base() { return base; }, get db() { return db; }, owner,
      close, stop: () => host.close(), token: issue, revoke: token => host.revoke(token),
      exec, rows: async statement => (await exec(statement)).rows,
      get decisions() { return sender.decisionsFor('org-a'); },
      get otherDecisions() { return competitor.decisionsFor('org-a'); },
      deliver: sink => sender.deliverSuccess({ sink, leaseMs: 5000, deliveryTimeoutMs: 1000, delayMs: 1, maxAttempts: 3 }),
    };
  } catch (e) { await close(); throw e; }
}
