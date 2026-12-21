// Run only through the disposable PostgreSQL runner. Use the current revision
// and the same mandatory English name inspection as the integrated Ticket.
import assert from 'node:assert/strict';
import { connect, createDatabase, createRole } from '../../packages/plan-kysely/test/pg-support.mjs';
import { installProject } from '../../examples/reference-host/db/project/schema.mjs';
import { projectSettings } from '../../examples/reference-host/src/project/settings.mjs';
import { createPgProjectHost } from '../../examples/reference-host/src/project/host.mjs';
import { ISSUER, PROFILE_ID, testIdentity, issue } from '../../examples/reference-host/test/idp.mjs';
import { newPresidioFixture } from './fixture.mjs';

const database = 'project_live';
const services = newPresidioFixture();
const owner = await createDatabase(database);
let db, host;
try {
  const user = 'project_app';
  const password = await createRole(owner, user, 'nosuperuser nobypassrls');
  await createRole(owner, 'project_worker', 'nosuperuser nobypassrls');
  await installProject(owner, user, 'project_worker');
  const { compiled, def } = projectSettings();
  await owner.insertInto('project_policy').values({ tenant_id: 'org-a', policy_digest: compiled.policyRef.digest,
    catalog_digest: compiled.catalogRef.digest, contract_version: def.version }).execute();
  await owner.insertInto('project_readers').values({ tenant_id: 'org-a', principal_id: 'alex', active: true,
    member: true, kind: 'human', roles: ['agent'], read_scope: true, write_scope: true }).execute();
  await owner.insertInto('projects').values({ tenant_id: 'org-a', id: 'a', name: 'Repair ticket',
    owner_id: 'alex', archived: false, contact_email: 'alex@example.test', billing_code: 'AA-1001' }).execute();
  const { provider, calls } = services.start();
  db = connect({ database, user, password, max: 4 });
  host = await createPgProjectHost({ db, provider, identity: testIdentity(), corpusLanguage: 'en', writes: true,
    bindings: [{ verified: { profileId: PROFILE_ID, issuer: ISSUER, subject: 'alex' }, principalId: 'alex', tenantId: 'org-a' }] });
  const url = await host.listen() + '/v1/projects';
  const headers = { authorization: 'Bearer ' + await issue('alex') };
  const page = await fetch(url, { headers });
  assert.equal(page.status, 200);
  assert.deepEqual(await page.json(), { items: [{ id: 'a', name: 'Repair ticket', contact_email: 'a***@example.test' }] });
  const rename = async (operationId, name, expected) => {
    const response = await fetch(url + '/a', { method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ operationId, expectedVersion: '1', patch: { name } }) });
    assert.equal(response.status, expected);
    assert.deepEqual(Object.keys(await response.json()).sort(), ['code', 'correlationId']);
  };
  await rename('blocked', 'Contact Alice Johnson', 404);
  assert.equal(calls.anonymized, 1);
  services.stopAnalyzer();
  await rename('offline', 'Repair complete', 503);
  assert.equal(calls.analyzed, 3);
  const row = await owner.selectFrom('projects').select(['version', 'name']).executeTakeFirst();
  assert.deepEqual(row, { version: 1, name: 'Repair ticket' });
  for (const table of ['operation_receipts', 'audit_outbox']) {
    assert.equal((await owner.selectFrom(table).selectAll().execute()).length, 0);
  }
  console.log('[project-live] masked list, detection and outage rollback passed');
} finally {
  try { await host?.close(); await db?.destroy(); await owner.destroy(); }
  finally { services.close(); }
}
