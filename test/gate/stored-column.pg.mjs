// D06/D08 on a second resource. Never widen Ticket or add a second Project production profile.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Type } from '@sinclair/typebox';
import { akField, defineResourceContract } from '@accesskit-js/contract';
import { compileProtectionProfile } from '@accesskit-js/protector-json';
import { createDatabase, createRole, connect } from '../../packages/plan-kysely/test/pg-support.mjs';
import { installProject } from '../../examples/reference-host/db/project/schema.mjs';
import { projectSettings } from '../../examples/reference-host/src/project/settings.mjs';
import { createPgProjectHost } from '../../examples/reference-host/src/project/host.mjs';
import { issue, ISSUER, PROFILE_ID, testIdentity } from '../../examples/reference-host/test/idp.mjs';

function settings(registered) {
  const properties = {
    id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
    name: akField(Type.String({ minLength: 1, maxLength: 80 }), { sensitivity: 'INTERNAL', writable: true, freeText: true }),
    contact_email: akField(Type.String(), { sensitivity: 'PII', mask: 'mask_email' }),
  };
  if (registered) properties.billing_code = akField(Type.String(), { sensitivity: 'RESTRICTED' });
  const version = registered ? 'project/2' : 'project/unregistered';
  const contract = defineResourceContract({ name: 'Project', version, tenantColumn: 'tenant_id', versionColumn: 'version',
    fieldMappings: Object.keys(properties).map(id => ({ id, path: id, column: id })),
    readSchema: Type.Object(properties, { additionalProperties: false }) });
  assert.deepEqual(contract.readFields, ['id', 'name', 'contact_email']);
  assert.deepEqual(contract.writeFields, ['name']);
  assert.doesNotMatch(JSON.stringify(contract.publicSchemas), /billing_code|x-ak|RESTRICTED/);
  const { compiled } = projectSettings();
  const profile = compileProtectionProfile(compiled,
    { profileId: 'project-contacts', revision: 2, resourceType: 'Project', action: 'read', rules: [] },
    { structured: { version, contract: contract.readProtection } });
  assert.equal(profile.status, 'ok');
  const fields = Object.values(contract.readProtection.index);
  const audited = fields.filter(field => field.meta.auditAccess);
  return { compiled, protection: profile.protection, writable: contract.writeFields,
    def: { version, columns: fields.map(({ id, column }) => ({ name: id, column })) },
    masked: audited.filter(f => f.meta.mask === 'mask_email').map(f => f.id),
    removed: audited.filter(f => f.meta.mask === 'remove').map(f => f.id) };
}

test('V2-23: real column fetched before and after registration, never disclosed, audited when classified', async t => {
  const database = 'v223_column', user = 'gate_writer', worker = 'gate_worker';
  const owner = await createDatabase(database);
  t.after(() => owner.destroy());
  const password = await createRole(owner, user, 'nosuperuser nobypassrls');
  await createRole(owner, worker, 'nosuperuser nobypassrls');
  await installProject(owner, user, worker);
  const secret = 'XY-4321';
  await owner.insertInto('projects').values({ tenant_id: 'org-a', id: 'a', name: 'Atlas',
    contact_email: 'alex@example.test', owner_id: 'alex', archived: false, billing_code: secret }).execute();
  await owner.insertInto('project_readers').values({ tenant_id: 'org-a', principal_id: 'alex', roles: ['agent'],
    kind: 'human', active: true, member: true, read_scope: true, write_scope: true }).execute();
  const bindings = [{ principalId: 'alex', tenantId: 'org-a',
    verified: { subject: 'alex', issuer: ISSUER, profileId: PROFILE_ID } }];
  const token = await issue('alex');
  let loaded = 0;
  const db = connect({ database, user, password, trace(text, _, shape) {
    if (shape?.command === 'SELECT' && text.includes('from "projects"') && shape.fields.includes('billing_code')) loaded++;
  } });
  t.after(() => db.destroy());
  const provider = { anonymizeText: text => ({ ok: true, value: { entitiesDetected: 0, anonymizedText: text } }) };
  const item = { id: 'a', name: 'Atlas', contact_email: 'a***@example.test' };
  for (const registered of [false, true]) {
    const config = settings(registered);
    const version = config.def.version;
    if (!registered) await owner.insertInto('project_policy').values({ tenant_id: 'org-a', contract_version: version,
      catalog_digest: config.compiled.catalogRef.digest, policy_digest: config.compiled.policyRef.digest }).execute();
    else await owner.updateTable('project_policy').set({ contract_version: version }).where('tenant_id', '=', 'org-a').execute();
    const app = await createPgProjectHost({ db, bindings, provider, identity: testIdentity(), corpusLanguage: 'en', writes: true }, config);
    const start = loaded;
    try {
      const base = await app.listen() + '/v1/projects';
      const call = async (suffix, status, body) => {
        const before = loaded;
        const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
        const res = await fetch(base + suffix, body ? { method: 'PATCH', body: JSON.stringify(body), headers } : { headers });
        assert.equal(res.status, status);
        assert.ok(loaded > before, 'missing actual SELECT of billing_code');
        const payload = await res.text();
        assert.ok(!payload.includes(secret) && !payload.includes('billing_code'));
        return JSON.parse(payload);
      };
      assert.deepEqual(await call('/a', 200), item);
      assert.deepEqual(await call('', 200), { items: [item] });
      const update = { operationId: 'save-' + registered, expectedVersion: registered ? '2' : '1',
        patch: { name: registered ? 'Orion' : 'Beacon' } };
      await call('/a', 400, { ...update, patch: { ...update.patch, billing_code: 'XX-0000' } });
      const answer = await call('/a', 200, update);
      item.name = update.patch.name;
      assert.deepEqual(answer.item, item);
      assert.equal(answer.receipt.resourceVersion, registered ? '3' : '2');
      const row = await owner.selectFrom('projects').select(['name', 'billing_code']).executeTakeFirstOrThrow();
      assert.ok(row.name === item.name && row.billing_code === secret);
      const decisions = await owner.selectFrom('project_decisions').selectAll().where('contract_version', '=', version).execute();
      assert.deepEqual(decisions.map(r => r.operation).sort(), registered ? ['field_deny', 'list', 'read'] : ['list', 'read']);
      for (const d of decisions) {
        const denied = d.operation === 'field_deny';
        assert.equal(d.decision, denied ? 'deny' : 'allow');
        assert.deepEqual(d.removed_fields, registered && !denied ? ['billing_code'] : []);
        assert.deepEqual(d.denied_fields, denied ? ['billing_code'] : []);
      }
      const events = await owner.selectFrom('audit_outbox').selectAll().execute();
      assert.equal(events.length, registered ? 2 : 1);
      assert.ok(!JSON.stringify([decisions, events]).includes(secret));
      t.diagnostic(JSON.stringify({ registered, selects: loaded - start, decisions: decisions.length, events: events.length }));
    } finally { await app.close(); }
  }
});
