// Independent HTTP and storage expectations, shared by workspace and tarball tests.
// Use the same database across the classification change, including old receipts.
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { deliverOnce } from '@accesskit-js/audit-kysely';
import { installProject } from '../db/project/schema.mjs';
import { createPgProjectHost } from '../src/project/host.mjs';
import { projectSettings } from '../src/project/settings.mjs';
import { ISSUER, PROFILE_ID, issue, testIdentity } from './idp.mjs';

export async function projectCases({ owner, writer, worker, previous }) {
  const old = projectSettings(previous, 'project/1');
  const current = projectSettings();
  const policy = ({ compiled, def }) => ({ policy_digest: compiled.policyRef.digest,
    catalog_digest: compiled.catalogRef.digest, contract_version: def.version });
  await installProject(owner, 'project_writer', 'project_worker');
  await owner.insertInto('project_policy').values({ tenant_id: 'org-a', ...policy(old) }).execute();
  await sql`INSERT INTO project_readers (tenant_id,principal_id,active,member,kind,roles,read_scope,write_scope) VALUES
    ('org-a','empty',true,true,'human','{agent}',true,true),
    ('org-a','alex',true,true,'human','{agent}',true,true),
    ('org-a','chief',true,true,'human','{manager}',true,true),
    ('org-a','reader',true,true,'human','{manager}',true,false),
    ('org-a','writer',true,true,'human','{manager}',false,true)`.execute(owner);
  await sql`INSERT INTO projects (tenant_id,id,owner_id,archived,name,contact_email,billing_code) VALUES
    ('org-a','a','alex',false,'Atlas','alex@example.test','AA-1001'),
    ('org-a','b','other',false,'Beacon','blair@example.test','BB-1002'),
    ('org-a','c','alex',true,'Closed','cameron@example.test','CC-1003'),
    ('org-a','d','alex',false,'Delta','dana@example.test','DD-1004'),
    ('org-b','e','alex',false,'Elsewhere','eric@example.test','EE-1005')`.execute(owner);
  const db = writer(), delivery = worker();
  const subjects = ['alex','chief','reader','writer','empty'];
  const bindings = subjects.map(id => ({ principalId: id, tenantId: 'org-a',
    verified: { profileId: PROFILE_ID, issuer: ISSUER, subject: id } }));
  const tokens = Object.fromEntries(await Promise.all(subjects.map(async id =>
    [id, await issue(id, { claims: { roles: ['manager'], scope: 'pii:read_raw' } })])));
  let offline = false, duringScan;
  const inspected = [];
  const provider = { async anonymizeText(text) {
    inspected.push(text);
    if (offline) return { ok: false };
    if (duringScan) { const change = duringScan; duringScan = undefined; await change(); }
    return { ok: true, value: { entitiesDetected: 0, anonymizedText: text } };
  } };
  const options = { db, provider, corpusLanguage: 'en', bindings, identity: testIdentity(), writes: true };
  const apps = [];
  async function start(settings) {
    const app = await createPgProjectHost(options, settings);
    apps.push(app);
    const base = await app.listen();
    return async (path, status, who = 'alex', body) => {
      const headers = { authorization: 'Bearer ' + tokens[who] };
      const response = await fetch(base + '/v1/' + path, body ? { method: 'PATCH',
        headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) } : { headers });
      assert.equal(response.status, status, who + ' ' + path.split('?')[0]);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const answer = await response.json();
      if (status !== 200) assert.deepEqual(Object.keys(answer).sort(), ['code', 'correlationId']);
      return answer;
    };
  }
  const atlas = { id: 'a', name: 'Atlas', contact_email: 'a***@example.test' };
  const before = { ...atlas, billing_code: 'AA-1001' };
  const patch = (operationId, expectedVersion, changes) => ({ operationId, expectedVersion, patch: changes });
  const change = patch('original', '1', { billing_code: 'ZZ-9000' });
  const state = async () => (await sql`SELECT name,billing_code,version,
    (SELECT count(*)::int FROM operation_receipts) receipts, (SELECT count(*)::int FROM audit_outbox) events
    FROM projects WHERE tenant_id='org-a' AND id='a'`.execute(owner)).rows[0];
  try {
    const first = await start(old);
    assert.deepEqual(await first('projects', 200, 'empty'), { items: [] });
    assert.deepEqual(await first('projects/a', 200), before);
    const page = await first('projects?limit=1', 200);
    assert.deepEqual(page.items, [before]);
    assert.ok(page.nextCursor);
    await first('projects/a', 400, 'alex', patch('invalid', '1', { billing_code: 'bad' }));
    const updated = await first('projects/a', 200, 'alex', change);
    assert.deepEqual(updated.item, { ...atlas, billing_code: 'ZZ-9000' });
    const saved = { name: 'Atlas', billing_code: 'ZZ-9000', version: 2, receipts: 1, events: 1 };
    assert.deepEqual(await state(), saved);
    // Switch the active policy while a real detail response is being checked.
    duringScan = () => owner.updateTable('project_policy').set(policy(current)).where('tenant_id', '=', 'org-a').execute();
    await first('projects/a', 404);
    await first('projects', 403);
    await first('projects/a', 404, 'alex', patch('stale', '2', { name: 'Old host' }));
    assert.deepEqual(await state(), saved);

    const get = await start();
    assert.deepEqual(await get('projects', 200, 'empty'), { items: [] });
    await get('projects?cursor=' + encodeURIComponent(page.nextCursor), 400);
    for (const who of ['alex','chief']) {
      assert.deepEqual(await get('projects/a', 200, who), atlas);
      await get('projects/c', 404, who);
      await get('projects/e', 404, who);
      await get('projects/a', 400, who, patch('blocked', '2', { name: 'No partial update', billing_code: 'XX-7777' }));
    }
    await get('projects/b', 404);
    await get('projects/b', 404, 'alex', patch('foreign', '1', { name: 'No' }));
    await get('projects/c', 404, 'chief', patch('archived', '1', { name: 'No' }));
    await get('projects/a', 404, 'reader', patch('reader', '2', { name: 'No' }));
    await get('projects/a', 404, 'writer');
    await get('projects/a', 404, 'writer', patch('writer', '2', { name: 'No' }));
    const beacon = { id: 'b', name: 'Beacon', contact_email: 'b***@example.test' };
    const delta = { id: 'd', name: 'Delta', contact_email: 'd***@example.test' };
    assert.deepEqual(await get('projects/b', 200, 'chief'), beacon);
    assert.deepEqual(await get('projects', 200, 'chief'), { items: [atlas, beacon, delta] });
    const next = await get('projects?limit=1', 200);
    assert.deepEqual(next.items, [atlas]);
    assert.deepEqual(await get('projects?cursor=' + encodeURIComponent(next.nextCursor), 200), { items: [delta] });
    await get('projects?cursor=' + encodeURIComponent(next.nextCursor), 400, 'chief');
    assert.deepEqual(await get('operations/original', 200), { receipt: updated.receipt });
    await get('operations/original', 404, 'chief');
    const replay = await get('projects/a', 200, 'alex', change);
    assert.deepEqual(replay, { item: atlas, receipt: updated.receipt });
    await get('projects/a', 409, 'alex', patch('original', '1', { name: 'Conflict' }));
    await get('projects/a', 409, 'alex', patch('version', '1', { name: 'Conflict' }));
    offline = true;
    await get('projects/a', 503);
    await get('projects', 503);
    const rename = patch('rename', '2', { name: 'Orion' });
    await get('projects/a', 503, 'alex', rename);
    offline = false;
    assert.deepEqual(await state(), saved);
    // Neither missing decision storage nor missing success storage may be
    // treated as a successful write. Keep the prior history intact.
    await sql`ALTER TABLE project_decisions ADD CONSTRAINT fail_deny CHECK (operation <> 'field_deny') NOT VALID`.execute(owner);
    await get('projects/a', 503, 'alex', patch('deny-fault', '2', { billing_code: 'XX-7777' }));
    await sql`ALTER TABLE project_decisions DROP CONSTRAINT fail_deny`.execute(owner);
    await sql`ALTER TABLE audit_outbox ADD CONSTRAINT fail_save CHECK (false) NOT VALID`.execute(owner);
    await get('projects/a', 503, 'alex', rename);
    await sql`ALTER TABLE audit_outbox DROP CONSTRAINT fail_save`.execute(owner);
    assert.deepEqual(await state(), saved);
    const result = await get('projects/a', 200, 'alex', rename);
    assert.deepEqual(result.item, { ...atlas, name: 'Orion' });
    assert.deepEqual(await get('operations?operationId=rename', 200), { receipt: result.receipt });
    assert.deepEqual(await state(), { ...saved, name: 'Orion', version: 3, receipts: 2, events: 2 });

    duringScan = () => owner.updateTable('project_readers').set({ member: false }).where('principal_id', '=', 'alex').execute();
    await get('projects/a', 404);
    await get('operations/original', 404);
    await get('projects?cursor=' + encodeURIComponent(next.nextCursor), 403);
    assert.ok(inspected.length > 0 && inspected.every(text => ['Atlas','Beacon','Delta','Orion'].includes(text)));

    const audits = await owner.selectFrom('project_decisions').selectAll().execute();
    const empty = audits.filter(r => r.principal_id === 'empty');
    assert.deepEqual(empty.map(r => r.contract_version).sort(), ['project/1', 'project/2']);
    for (const row of empty) {
      assert.deepEqual([row.operation, row.decision, row.masked_fields, row.removed_fields], ['list', 'allow', [], []]);
    }
    for (const operation of ['read', 'list']) {
      for (const version of ['project/1','project/2']) {
        const allows = audits.filter(r => r.principal_id !== 'empty' && r.operation === operation && r.contract_version === version && r.decision === 'allow');
        assert.ok(allows.length);
        for (const row of allows) {
          assert.deepEqual(row.masked_fields, ['contact_email']);
          assert.deepEqual(row.removed_fields, version === 'project/1' ? [] : ['billing_code']);
        }
      }
    }
    const denied = audits.filter(r => r.operation === 'field_deny');
    assert.deepEqual(denied.map(r => r.principal_id).sort(), ['alex','chief']);
    for (const row of denied) {
      assert.equal(row.decision, 'deny');
      assert.deepEqual(row.denied_fields, ['billing_code']);
    }
    const sent = [];
    const send = () => deliverOnce(delivery, { leaseMs: 5000, deliveryTimeoutMs: 1000, maxAttempts: 3, delayMs: 1,
      sink: { async deliver(event) { sent.push(event); return { status: 'delivered' }; } } });
    for (let i = 0; i < 2; i++) assert.equal((await send()).result, 'delivered');
    assert.equal(await send(), undefined);
    for (const [id, fields, digest] of [['original', ['billing_code'], old.compiled.policyRef.digest],
      ['rename', ['name'], current.compiled.policyRef.digest]]) {
      const event = sent.find(e => e.operation.operationId === id);
      assert.equal(event.scope.resourceType, 'Project');
      assert.equal(event.decision.policyRef.digest, digest);
      assert.deepEqual(event.operation.changedFields, fields);
    }
    assert.doesNotMatch(JSON.stringify([audits, sent]), /@example|ZZ-9000|XX-7777|Atlas|Orion|No partial update/);
  } finally {
    await Promise.all(apps.map(app => app.close()));
    await Promise.all([db.destroy(), delivery.destroy()]);
  }
}
