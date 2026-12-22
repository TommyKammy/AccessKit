import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connect, createDatabase, createRole } from './pg-support.mjs';
import { projectDefinition } from '../../../examples/reference-host/config/project-contract.mjs';
import { installProject } from '../../../examples/reference-host/db/project/schema.mjs';
import { createPgProjectHost } from '../../../examples/reference-host/src/project/host.mjs';
import { projectSettings } from '../../../examples/reference-host/src/project/settings.mjs';
import { ISSUER, PROFILE_ID, issue, testIdentity } from '../../../examples/reference-host/test/idp.mjs';
import { projectCases } from '../../../examples/reference-host/test/project-cases.mjs';

test('V2-21: Project classification propagates through real rows, HTTP, replay and both audits', async t => {
  const database = 'v221_project';
  const owner = await createDatabase(database);
  t.after(() => owner.destroy());
  async function login(user) {
    const password = await createRole(owner, user, 'nosuperuser nobypassrls');
    return () => connect({ database, user, password, max: 4 });
  }
  await projectCases({ owner, writer: await login('project_writer'), worker: await login('project_worker'),
    previous: JSON.parse(JSON.stringify(projectDefinition('INTERNAL'))) });
});

test('REL-13 R-08: Project replaces a late stale allow with one error and no disclosure metadata', async () => {
  const database = 'project_late_change';
  const owner = await createDatabase(database);
  let db, app;
  try {
    const user = 'project_late_writer';
    const password = await createRole(owner, user, 'nosuperuser nobypassrls');
    await createRole(owner, 'project_late_worker', 'nosuperuser nobypassrls');
    await installProject(owner, user, 'project_late_worker');
    const { compiled, def } = projectSettings();
    await owner.insertInto('project_policy').values({ tenant_id: 'org-a', policy_digest: compiled.policyRef.digest,
      catalog_digest: compiled.catalogRef.digest, contract_version: def.version }).execute();
    await owner.insertInto('project_readers').values({ tenant_id: 'org-a', principal_id: 'alex', active: true,
      member: true, kind: 'human', roles: ['agent'], read_scope: true, write_scope: true }).execute();
    await owner.insertInto('projects').values({ tenant_id: 'org-a', id: 'a', owner_id: 'alex', archived: false,
      name: 'Atlas', contact_email: 'alex@example.test', billing_code: 'AA-1001' }).execute();

    const steps = [];
    // Change the row on another connection after PG accepts the allow, before the final check.
    db = connect({ database, user, password, max: 4, async trace(text, values, result) {
      if (result?.command === 'INSERT' && text.includes('insert into "project_decisions"')) {
        steps.push(values.find(value => value === 'allow' || value === 'error'));
        if (steps.length === 1) {
          await owner.updateTable('projects').set({ archived: true })
            .where('tenant_id', '=', 'org-a').where('id', '=', 'a').execute();
        }
      } else if (steps.length && ['ROLLBACK', 'COMMIT'].includes(result?.command)) {
        steps.push(result.command);
      }
    } });
    app = await createPgProjectHost({ db, identity: testIdentity(), corpusLanguage: 'en', writes: true,
      bindings: [{ principalId: 'alex', tenantId: 'org-a', verified: { profileId: PROFILE_ID, issuer: ISSUER, subject: 'alex' } }],
      provider: { anonymizeText: text => ({ ok: true, value: { entitiesDetected: 0, anonymizedText: text } }) } });
    const response = await fetch(await app.listen() + '/v1/projects/a', {
      headers: { authorization: 'Bearer ' + await issue('alex') },
    });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.has('etag'), false);
    const body = await response.json();
    assert.deepEqual(Object.keys(body).sort(), ['code', 'correlationId']);
    assert.equal(body.code, 'unavailable');
    assert.deepEqual(steps, ['allow', 'ROLLBACK', 'error', 'COMMIT']);
    assert.deepEqual(await owner.selectFrom('projects').select(['archived', 'version']).execute(),
      [{ archived: true, version: 2 }]);
    assert.deepEqual(await owner.selectFrom('project_decisions').select(['tenant_id', 'resource_id', 'resource_version',
      'correlation_id', 'operation', 'decision', 'masked_fields', 'removed_fields', 'denied_fields']).execute(),
    [{ tenant_id: 'org-a', resource_id: 'a', resource_version: '1', correlation_id: body.correlationId,
      operation: 'read', decision: 'error', masked_fields: [], removed_fields: [], denied_fields: [] }]);
  } finally {
    await app?.close();
    await db?.destroy();
    await owner.destroy();
  }
});

test('REL-13 R-15: a confirmed Project denial still counts once if its insert crosses the deadline', async t => {
  const database = 'project_denial_wait';
  const owner = await createDatabase(database);
  const user = 'project_denial_writer';
  const password = await createRole(owner, user, 'nosuperuser nobypassrls');
  let app, db;
  t.after(async () => { await app?.close(); await db?.destroy(); await owner.destroy(); });
  await createRole(owner, 'project_denial_worker', 'nosuperuser nobypassrls');
  await installProject(owner, user, 'project_denial_worker');
  const { compiled, def } = projectSettings();
  await owner.insertInto('project_policy').values({ tenant_id: 'org-a', policy_digest: compiled.policyRef.digest,
    catalog_digest: compiled.catalogRef.digest, contract_version: def.version }).execute();
  await owner.insertInto('project_readers').values({ tenant_id: 'org-a', principal_id: 'alex', active: true,
    member: true, kind: 'human', roles: ['agent'], read_scope: true, write_scope: true }).execute();
  await owner.insertInto('projects').values({ tenant_id: 'org-a', id: 'a', owner_id: 'alex', archived: false,
    name: 'Atlas', contact_email: 'alex@example.test', billing_code: 'AA-1001' }).execute();
  let now = 0, lateReads = 0;
  db = connect({ database, user, password, trace(text) {
    if (text.includes('insert into "project_decisions"')) now = 5000;
    if (now && text.includes('from "revoked_credentials"')) lateReads++;
  } });
  app = await createPgProjectHost({ db, identity: testIdentity(), corpusLanguage: 'en', writes: true,
    bindings: [{ principalId: 'alex', tenantId: 'org-a', verified: { profileId: PROFILE_ID, issuer: ISSUER, subject: 'alex' } }],
    monotonicNow: () => now, provider: { anonymizeText: () => assert.fail('No output scan') } });
  const response = await fetch(await app.listen() + '/v1/projects/a', {
    method: 'PATCH', headers: { authorization: 'Bearer ' + await issue('alex'), 'content-type': 'application/json' },
    body: JSON.stringify({ operationId: 'blocked', expectedVersion: '1', patch: { billing_code: 'ZZ-8000' } }),
  });
  assert.equal(response.status, 503);
  const { correlationId, code } = await response.json();
  assert.equal(code, 'unavailable');
  assert.equal(lateReads, 0);
  assert.deepEqual(await owner.selectFrom('project_decisions').select(['decision','operation','correlation_id','denied_fields']).execute(),
    [{ decision: 'deny', operation: 'field_deny', correlation_id: correlationId, denied_fields: ['billing_code'] }]);
  assert.deepEqual(await owner.selectFrom('projects').select(['version', 'billing_code']).execute(),
    [{ version: 1, billing_code: 'AA-1001' }]);
  for (const table of ['operation_receipts','audit_outbox']) assert.deepEqual(await owner.selectFrom(table).selectAll().execute(), []);
});
