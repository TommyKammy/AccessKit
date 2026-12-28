import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { cursorTableStatements } from '@accesskit-js/plan-kysely/cursor';
import { outboxTableStatements, outboxGrantStatements } from '@accesskit-js/audit-kysely';

// Empty disposable database only. The writer and worker are independent logins.
export async function installProject(owner, writer, worker) {
  if ([writer, worker].some(r => typeof r !== 'string' || !/^[a-z_][a-z_0-9]{0,62}$/.test(r) || r === 'public') ||
      writer === worker) throw new TypeError('Expected distinct Project roles');
  const grants = outboxGrantStatements({ writer, worker });
  await owner.transaction().execute(async tx => {
    for (const statement of [...cursorTableStatements(), ...outboxTableStatements(), ...grants,
      readFileSync(new URL('pg.sql', import.meta.url), 'utf8')]) await sql.raw(statement).execute(tx);
    await sql.raw(`ALTER ROLE "${writer}" SET lock_timeout='2s';
      ALTER ROLE "${writer}" SET statement_timeout='4s';
      GRANT SELECT ON projects,project_readers,project_policy TO "${writer}";
      GRANT UPDATE (lock_only) ON project_readers,project_policy TO "${writer}";
      GRANT UPDATE (name,billing_code) ON projects TO "${writer}";
      GRANT SELECT,INSERT ON revoked_credentials,operation_receipts TO "${writer}";
      GRANT INSERT ON project_decisions TO "${writer}";
      GRANT SELECT,INSERT,DELETE ON list_cursors TO "${writer}"`).execute(tx);
  });
}
