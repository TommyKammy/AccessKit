// Owner-only bootstrap of an empty, disposable Ticket database. No migrations,
// logins, seed data or access to the owner connection from the HTTP host.
import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { cursorTableStatements } from '@accesskit-js/plan-kysely/cursor';
import { outboxTableStatements, outboxGrantStatements } from '@accesskit-js/audit-kysely';

const ddl = name => readFileSync(new URL(name, import.meta.url), 'utf8');
function role(name) {
  if (typeof name !== 'string' || !/^[a-z_][a-z_0-9]{0,62}$/.test(name) || name === 'public') {
    throw new TypeError('Expected a synthetic login role');
  }
  return '"' + name + '"';
}

async function apply(owner, statements) {
  await owner.transaction().execute(async tx => {
    for (const statement of statements) await sql.raw(statement).execute(tx);
  });
}

export function installTicketReads(owner, writer) {
  const app = role(writer);
  return apply(owner, [
    ddl('pg-schema.sql'), ...cursorTableStatements(),
    `GRANT SELECT ON tickets,ticket_readers,ticket_policy TO ${app};
     GRANT INSERT ON ticket_decisions TO ${app};
     GRANT SELECT,INSERT ON revoked_credentials TO ${app};
     GRANT SELECT,INSERT,DELETE ON list_cursors TO ${app}`,
  ]);
}

export function installTicketWrites(owner, writer, worker) {
  const app = role(writer);
  const delivery = role(worker);
  if (writer === worker) throw new TypeError('Separate writer and delivery roles required');
  return apply(owner, [
    ...outboxTableStatements(), ...outboxGrantStatements({ writer, worker }), ddl('pg-write.sql'),
    `ALTER ROLE ${app} SET lock_timeout='2s';
     ALTER ROLE ${app} SET statement_timeout='4s';
     GRANT UPDATE (title,status) ON tickets TO ${app};
     GRANT UPDATE (lock_only) ON ticket_policy,ticket_readers TO ${app};
     GRANT SELECT,INSERT ON operation_receipts TO ${app};
     GRANT SELECT ON ticket_decisions TO ${delivery};
     GRANT SELECT,INSERT,DELETE,UPDATE(token,expires_ms) ON ticket_decision_leases TO ${delivery};
     GRANT SELECT,INSERT ON ticket_decision_delivery TO ${delivery}`,
  ]);
}
