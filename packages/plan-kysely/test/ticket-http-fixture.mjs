// Disposable PG only. The HTTP application never receives the fixture owner.
import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { cursorTableStatements } from '@accesskit/plan-kysely/cursor';
import { createDatabase, createRole, connect } from './pg-support.mjs';
import { ticketReadContract } from '../../../examples/reference-host/src/ticket-detail/store.mjs';
import { ISSUER, PROFILE_ID } from '../../../examples/reference-host/test/idp.mjs';


export const bindings = ['staff', 'other', 'outsider'].map(id => ({
  verified: { profileId: PROFILE_ID, issuer: ISSUER, subject: id },
  principalId: id, tenantId: id === 'outsider' ? 'org-b' : 'org-a',
}));

export async function openTicketPg(trace, suffix = '') {
  const database = 'v207_ticket' + suffix;
  const user = 'ak_v207_app' + suffix;
  const admin = statement => sql.raw(statement).execute(owner);
  const owner = await createDatabase(database);
  const password = await createRole(owner, user, 'nosuperuser nobypassrls');
  await admin(readFileSync(new URL('../../../integration/ticket/pg-schema.sql', import.meta.url), 'utf8'));
  for (const stmt of cursorTableStatements()) await admin(stmt);
  await admin(`GRANT SELECT ON tickets,ticket_readers,ticket_policy TO ${user};
    GRANT INSERT ON ticket_decisions TO ${user};
    GRANT SELECT,INSERT ON revoked_credentials TO ${user};
    GRANT SELECT,INSERT,DELETE ON list_cursors TO ${user}`);
  const connectApp = () => connect({ database, user, password, max: 4, trace });
  return { owner, db: connectApp(), database, user, connectApp };
}

export async function seedTicketPg(owner) {
  const admin = statement => sql.raw(statement).execute(owner);
  await admin(`TRUNCATE tickets,ticket_policy,ticket_readers,ticket_decisions,list_cursors,revoked_credentials;
    INSERT INTO ticket_readers(tenant_id,principal_id,active,member,read_scope,kind,roles)
    VALUES ('org-a','staff',true,true,true,'human','{agent}'),('org-a','other',true,true,true,'human','{agent}'),
      ('org-b','outsider',true,true,true,'human','{agent}');
    INSERT INTO tickets(tenant_id,id,owner_id,assignee_id,restricted,title,status)
    VALUES ('org-a','ticket-0','staff',NULL,false,'Unassigned','open'),
      ('org-a','ticket-1','other','staff',false,'Repair ticket 1','open'),
      ('org-a','ticket-2','staff','other',false,'Other','open'),
      ('org-a','ticket-3','staff','staff',true,'Restricted','open'),
      ('org-a','ticket-4','staff','staff',false,'Repair ticket 4','resolved'),
      ('org-b','ticket-5','staff','staff',false,'Foreign','open'),
      ('org-a','ticket-7','staff','staff',NULL,'Unclassified','open')`);
  const { def, compiled } = ticketReadContract();
  await owner.insertInto('ticket_policy').values({ tenant_id: 'org-a', policy_digest: compiled.policyRef.digest,
    catalog_digest: compiled.catalogRef.digest, contract_version: def.version }).execute();
}
