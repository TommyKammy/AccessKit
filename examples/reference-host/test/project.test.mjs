// I1-08b: the second fixture (05 §2; fixtures/workspace-project/), the Workspace/Project model of an
// existing business host, over real loopback HTTP on a real SQLite file. A workspace is a tenant; the
// project policy is published and activated through the host's PAP (I1-06 handoff #5), not given to
// the host; project role and visibility are expressed in strict/1 (lead = eqPrincipalId, visibility
// and archived compared with fixed values). The acceptance I01-I08 and I10 are checked on Project,
// and the host command that revokes a membership (epoch bump, audit, old cursors and answers stale).
// Synthetic data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Database } from 'node:sqlite';
import { authorize, compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { validateAuditEvent } from '@accesskit-js/audit';
import { createDatabase } from '../src/db.mjs';
import { openDirectory, principalRecords } from '../src/directory.mjs';
import { createHost } from './fixture-host.mjs';
import { openMembershipAdmin } from '../src/membership.mjs';
import { openPolicyAdmin, openPolicySource } from '../src/pap.mjs';
import { readDocument } from '../src/policy.mjs';
import { openProjectStore, openProjectWriter, PROJECT, projectResource } from '../src/projects.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, '../fixtures/workspace-project');
const catalogPath = join(fixture, 'catalog.json');
const policyPath = join(fixture, 'policy.json');
const profilePath = join(here, '../config/project-read.profile.json');
const casesDoc = JSON.parse(readFileSync(join(fixture, 'authorization-cases.json'), 'utf8'));

const PRINCIPALS = [
  { id: 'u-lead', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['member'] },
  { id: 'u-mem', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['member'] },
  { id: 'u-maint', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['maintainer'] },
  { id: 'u-guest', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['guest'] },
  { id: 'svc-report', kind: 'service', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['reporter'] },
  // The host's administrator: no workspace role, only the host's permissions (outside the policy).
  { id: 'u-admin', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: [], papPermissions: ['policy.publish', 'policy.activate', 'membership.revoke'] },
  { id: 'u-b', kind: 'human', tenantId: 'ws-b', active: true, membershipActive: true, roles: ['maintainer'] },
];
const project = (tenant_id, id, o = {}) => ({
  tenant_id, id, version: 1, lead_id: 'u-lead', visibility: 'workspace', archived: 0, status: 'active',
  name: `name ${id}`, description: `DESC-SECRET ${id}`, ...o,
});
const PROJECTS = [
  project('ws-a', 'p-01'),
  project('ws-a', 'p-02', { lead_id: 'u-maint' }),
  project('ws-a', 'p-03', { lead_id: 'u-maint', visibility: 'private' }),
  project('ws-a', 'p-04', { visibility: 'private' }), // the lead's private project
  project('ws-a', 'p-05', { lead_id: 'u-guest', status: 'planned' }),
  project('ws-a', 'p-06', { lead_id: 'u-maint', archived: 1 }),
  project('ws-a', 'p-07', { lead_id: 'u-maint', status: 'done' }),
  project('ws-a', 'p-08', { lead_id: 'u-mem' }),
  project('ws-a', 'p-09', { lead_id: 'u-mem', visibility: 'private' }),
  project('ws-a', 'p-10', { lead_id: 'u-maint' }),
  project('ws-b', 'p-01', { lead_id: 'u-b', name: 'OTHER-WORKSPACE' }), // the same ID in another workspace
  project('ws-b', 'p-99', { lead_id: 'u-b', name: 'OTHER-ONLY' }),
];
const ALL_IDS = PROJECTS.filter((p) => p.tenant_id === 'ws-a').map((p) => p.id);

let dir, path, store, writer, directory, source, admin, members, tokens;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'ak-reference-host-project-'));
  path = join(dir, 'workspace.sqlite');
  // No policy for any workspace yet: the project policy is published and activated over the PAP.
  createDatabase(path, { projects: PROJECTS, tenants: { 'ws-a': 1, 'ws-b': 1 }, principals: principalRecords(PRINCIPALS) });
  store = openProjectStore(path);
  writer = openProjectWriter(path);
  directory = openDirectory(path);
  source = openPolicySource(path, { catalogPath, profiles: { 'ws-a': [profilePath] } });
  admin = openPolicyAdmin(path);
  members = openMembershipAdmin(path);
  tokens = Object.fromEntries(PRINCIPALS.map((p) => [p.id, directory.createSession(p.id)]));
});
after(() => {
  for (const c of [store, writer, directory, source, admin, members]) c.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A host serving the Project type from the PAP's live views; `wrap` may replace the store or writer seen by the descriptor. */
async function withHost(fn, { wrap = {} } = {}) {
  const logs = [];
  const host = createHost({
    policies: source.policies, store, directory, pap: { source, admin }, log: (e) => logs.push(e),
    resources: [projectResource({ store: wrap.store ?? store, writer: wrap.writer ?? writer, protections: source.protectionsOf('Project') })],
  });
  const base = await host.listen();
  try {
    return await fn(base, logs);
  } finally {
    await host.close();
  }
}
const call = async (base, p, who, { method = 'GET', body } = {}) => {
  const headers = { authorization: `Bearer ${tokens[who]}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, etag: res.headers.get('etag'), body: text === '' ? undefined : JSON.parse(text) };
};
/** Every page of a list, following nextCursor. */
async function listAll(base, who, query = '') {
  const ids = [];
  let cursor;
  for (let i = 0; i < 20; i++) {
    const q = [query, 'limit=2', cursor === undefined ? '' : `cursor=${cursor}`].filter((x) => x !== '').join('&');
    const r = await call(base, `/v1/projects?${q}`, who);
    if (r.status !== 200) return { status: r.status };
    assert.deepEqual(Object.keys(r.body).filter((k) => k !== 'items' && k !== 'nextCursor'), [], 'a page has no count or other keys');
    ids.push(...r.body.items.map((x) => x.id));
    cursor = r.body.nextCursor;
    if (cursor === undefined) return { status: 200, ids };
  }
  throw new Error('too many pages');
}
const outboxEvents = () => {
  const db = new Database(path, { readOnly: true });
  try {
    return db.prepare('SELECT event FROM audit_outbox ORDER BY created_at, event_id').all().map((r) => JSON.parse(r.event));
  } finally {
    db.close();
  }
};
const projectRow = (tenantId, id) => {
  const db = new Database(path, { readOnly: true });
  try {
    return db.prepare('SELECT * FROM projects WHERE tenant_id = ? AND id = ?').get(tenantId, id);
  } finally {
    db.close();
  }
};

test('authorization cases W01-W22 of the Project fixture with the CASL provider', () => {
  const catalog = readDocument(catalogPath);
  const policy = readDocument(policyPath);
  const r = compilePolicy(policy.value, { id: policy.value.id, revision: policy.value.revision, digest: policy.digest, semanticsVersion: 'strict/1' },
    catalog.value, { id: catalog.value.id, revision: catalog.value.revision, digest: catalog.digest }, createCaslProvider());
  assert.equal(r.status, 'ok');
  assert.equal(casesDoc.cases.length, 22);
  for (const c of casesDoc.cases) {
    const d = authorize(r.compiled, { principal: c.principal, resource: c.resource, action: c.action, expectedAccessEpoch: c.expectedAccessEpoch });
    assert.equal(d.outcome, c.expected.outcome, c.id);
    if (c.expected.reasonCode) assert.equal(d.reasonCode, c.expected.reasonCode, c.id);
    if (c.expected.fields) assert.deepEqual([...d.fields].sort(), [...c.expected.fields].sort(), c.id);
  }
});

test('I08: nothing is served before the PAP activates the project policy; publish and activate make it the tenant\'s', async () => {
  await withHost(async (base, logs) => {
    assert.equal((await call(base, '/v1/projects/p-01', 'u-maint')).status, 404);
    assert.equal(logs.at(-1).result, 'no_policy');
    // A workspace role gives no PAP permission.
    const document = readFileSync(policyPath, 'utf8');
    assert.equal((await call(base, '/v1/policies', 'u-maint', { method: 'POST', body: { operationId: `op-${randomUUID()}`, document } })).status, 404);
    const published = await call(base, '/v1/policies', 'u-admin', { method: 'POST', body: { operationId: `op-${randomUUID()}`, document } });
    assert.equal(published.status, 200);
    const ref = published.body.policy;
    assert.deepEqual([ref.policyId, ref.revision], ['project-policy', 1]);
    // Published, not active: still nothing.
    assert.equal((await call(base, '/v1/projects/p-01', 'u-maint')).status, 404);
    const activated = await call(base, '/v1/policies/active', 'u-admin', { method: 'PUT', body: { operationId: `op-${randomUUID()}`, expected: null, target: ref } });
    assert.equal(activated.status, 200);
    const read = await call(base, '/v1/projects/p-01', 'u-maint');
    assert.equal(read.status, 200);
    assert.equal(read.etag, '"1"');
    const policyEvents = outboxEvents().filter((e) => e.type.startsWith('policy.'));
    assert.deepEqual(policyEvents.map((e) => e.type), ['policy.publish', 'policy.activate']);
    for (const e of policyEvents) assert.equal(validateAuditEvent(e).status, 'ok');
  });
});

test('I01 and reads by project role and visibility: the answer is the decision\'s fields of the workspace\'s own row', async () => {
  await withHost(async (base) => {
    const read = async (who, id) => {
      const r = await call(base, `/v1/projects/${id}`, who);
      return r.status === 200 ? Object.keys(r.body).sort().join(',') : r.status;
    };
    const ALL = 'description,id,name,status,visibility';
    const NO_DESC = 'id,name,status,visibility';
    assert.equal(await read('u-mem', 'p-01'), NO_DESC); // workspace project, not its lead
    assert.equal(await read('u-lead', 'p-01'), ALL); // its lead
    assert.equal(await read('u-mem', 'p-04'), 404); // private, not its lead
    assert.equal(await read('u-lead', 'p-04'), ALL); // private, its lead
    assert.equal(await read('u-maint', 'p-04'), ALL); // a maintainer sees every project
    assert.equal(await read('u-guest', 'p-01'), 404); // a guest sees only what it leads
    assert.equal(await read('u-guest', 'p-05'), ALL);
    assert.equal(await read('svc-report', 'p-01'), 'id,name,status'); // the reporter: active workspace projects
    assert.equal(await read('svc-report', 'p-05'), 404);
    assert.equal(await read('u-mem', 'p-06'), NO_DESC); // archived: still readable
    // I01: the same ID in another workspace is never read; an ID only there is a plain 404.
    const same = await call(base, '/v1/projects/p-01', 'u-maint');
    assert.equal(same.body.name, 'name p-01');
    const otherOnly = await call(base, '/v1/projects/p-99', 'u-maint');
    const missing = await call(base, '/v1/projects/p-00', 'u-maint');
    assert.deepEqual([otherOnly.status, Object.keys(otherOnly.body).sort()], [missing.status, Object.keys(missing.body).sort()]);
    assert.equal(otherOnly.status, 404);
    // ws-b has no active policy: its maintainer reads nothing, its own projects included.
    assert.equal((await call(base, '/v1/projects/p-99', 'u-b')).status, 404);
  });
});

test('I02: each principal\'s list is exactly the projects its single GET allows, in pages that count nothing else; filters only on disclosed fields', async () => {
  await withHost(async (base, logs) => {
    for (const who of ['u-lead', 'u-mem', 'u-maint', 'u-guest', 'svc-report']) {
      const allowed = [];
      for (const id of ALL_IDS) if ((await call(base, `/v1/projects/${id}`, who)).status === 200) allowed.push(id);
      const listed = await listAll(base, who);
      assert.deepEqual(listed, { status: 200, ids: allowed }, who);
    }
    // Filters: status (every grant shows it) and visibility (not shown to the reporter).
    assert.deepEqual((await listAll(base, 'u-maint', 'status=done')).ids, ['p-07']);
    assert.deepEqual((await listAll(base, 'u-mem', 'visibility=private')).ids, ['p-09']);
    assert.deepEqual((await listAll(base, 'u-maint', 'status=active&visibility=private')).ids, ['p-03', 'p-04', 'p-09']);
    assert.equal((await call(base, '/v1/projects?visibility=workspace', 'svc-report')).status, 400);
    assert.equal(logs.at(-1).reason, 'filter_not_disclosed');
    assert.equal((await call(base, '/v1/projects?description=x', 'u-maint')).status, 400); // not a filter of the type
    // I04 on Project: a cursor is the principal's and the filter's.
    const first = await call(base, '/v1/projects?limit=2', 'u-maint');
    const cursor = first.body.nextCursor;
    assert.equal((await call(base, `/v1/projects?limit=2&cursor=${cursor}`, 'u-mem')).status, 400);
    assert.equal((await call(base, `/v1/projects?limit=2&status=active&cursor=${cursor}`, 'u-maint')).status, 400);
    assert.equal((await call(base, `/v1/projects?limit=2&cursor=${cursor}`, 'u-maint')).status, 200);
  });
});

test('I05-I07: PATCH changes only the decision\'s writable fields, commits receipt and event together, and answers a repeat from the receipt', async () => {
  await withHost(async (base) => {
    const patch = (who, id, body) => call(base, `/v1/projects/${id}`, who, { method: 'PATCH', body });
    // I05: the lead, the visibility, the archived flag and the tenant are not writable by anyone.
    for (const field of ['leadId', 'visibility', 'archived', 'tenantId', 'id']) {
      assert.equal((await patch('u-maint', 'p-02', { operationId: `op-${randomUUID()}`, expectedVersion: '1', patch: { [field]: 'x' } })).status, 400, field);
    }
    // A maintainer who is not the lead changes name and status, not the description.
    assert.equal((await patch('u-maint', 'p-01', { operationId: `op-${randomUUID()}`, expectedVersion: '1', patch: { description: 'x' } })).status, 400);
    // A member who is not the lead cannot update; an archived project cannot be updated, even by its lead.
    assert.equal((await patch('u-mem', 'p-01', { operationId: `op-${randomUUID()}`, expectedVersion: '1', patch: { name: 'x' } })).status, 404);
    assert.equal((await patch('u-maint', 'p-06', { operationId: `op-${randomUUID()}`, expectedVersion: '1', patch: { name: 'x' } })).status, 404);
    // The project rules on the state after the change.
    assert.equal((await patch('u-lead', 'p-01', { operationId: `op-${randomUUID()}`, expectedVersion: '1', patch: { status: 'archived' } })).status, 400);
    assert.equal(projectRow('ws-a', 'p-01').version, 1);
    // The lead changes its project's description.
    const operationId = `op-${randomUUID()}`;
    const body = { operationId, expectedVersion: '1', patch: { description: 'new description', status: 'done' } };
    const r = await patch('u-lead', 'p-01', body);
    assert.equal(r.status, 200);
    assert.equal(r.etag, '"2"');
    assert.deepEqual([r.body.receipt.purpose, r.body.receipt.resourceType, r.body.receipt.resourceVersion], ['project.update', 'Project', '2']);
    assert.deepEqual([r.body.item.description, r.body.item.status], ['new description', 'done']);
    const row = projectRow('ws-a', 'p-01');
    assert.deepEqual([row.version, row.lead_id, row.visibility, row.archived, row.name], [2, 'u-lead', 'workspace', 0, 'name p-01']);
    // I06: one event, in the same commit, with no value of the change.
    const events = outboxEvents().filter((e) => e.type === 'project.update');
    assert.equal(events.length, 1);
    const [event] = events;
    assert.equal(validateAuditEvent(event).status, 'ok');
    assert.deepEqual(event.scope, { tenantId: 'ws-a', resourceType: 'Project', resourceId: 'p-01' });
    assert.deepEqual([...event.operation.changedFields].sort(), ['description', 'status']);
    assert.equal(event.decision.policyRef.id, 'project-policy');
    assert.ok(!JSON.stringify(event).includes('new description'));
    // I07: the same request again is the receipt; other content under the same ID is a conflict.
    const again = await patch('u-lead', 'p-01', body);
    assert.deepEqual([again.status, again.body.receipt.resourceVersion], [200, '2']);
    assert.equal((await patch('u-lead', 'p-01', { ...body, patch: { status: 'active' } })).status, 409);
    assert.equal(projectRow('ws-a', 'p-01').version, 2);
    assert.equal(outboxEvents().filter((e) => e.type === 'project.update').length, 1);
    // ws-b's row with the same ID was not touched.
    assert.equal(projectRow('ws-b', 'p-01').version, 1);
  });
});

test('I03 on Project: a revocation committed between the decision and the transaction refuses the update; nothing is committed', async () => {
  const before = projectRow('ws-a', 'p-08');
  let fired = false;
  const racing = {
    update: (args) => {
      if (!fired) {
        fired = true;
        assert.equal(members.revoke({ tenantId: 'ws-a', principalId: 'u-admin', targetId: 'u-mem', operationId: `rv-${randomUUID()}` }).status, 'committed');
      }
      return writer.update(args);
    },
  };
  try {
    await withHost(async (base, logs) => {
      const r = await call(base, '/v1/projects/p-08', 'u-mem', { method: 'PATCH', body: { operationId: `op-${randomUUID()}`, expectedVersion: '1', patch: { name: 'late' } } });
      assert.equal(r.status, 404);
      assert.ok(logs.some((e) => e.reason === 'stale'));
    }, { wrap: { writer: racing } });
    assert.equal(fired, true);
    assert.deepEqual(projectRow('ws-a', 'p-08'), before);
  } finally {
    directory.update('u-mem', { tenantId: 'ws-a', membershipActive: true });
    directory.refreshSession(tokens['u-mem']);
  }
});

test('revoke membership (05 §2): a host command with its own permission; the epoch moves, an event is written, old cursors and answers are stale, other principals are unaffected (I10)', async () => {
  await withHost(async (base, logs) => {
    // Cursors of the target and of an unrelated principal, and an ETag of the target.
    const memPage = await call(base, '/v1/projects?limit=1', 'u-mem');
    const maintPage = await call(base, '/v1/projects?limit=1', 'u-maint');
    assert.ok(memPage.body.nextCursor !== undefined && maintPage.body.nextCursor !== undefined);
    const epochBefore = { mem: directory.currentAccessEpoch('u-mem', 'ws-a'), maint: directory.currentAccessEpoch('u-maint', 'ws-a') };

    // Who may revoke: the host permission only (a maintainer of the workspace may not), never oneself.
    const rv = (principalId, targetId, operationId = `rv-${randomUUID()}`) => members.revoke({ tenantId: 'ws-a', principalId, targetId, operationId });
    assert.equal(rv('u-maint', 'u-mem').status, 'denied');
    assert.equal(rv('u-admin', 'u-admin').status, 'invalid');
    assert.equal(rv('u-admin', 'u-b').status, 'not_found'); // a member of another workspace only
    const operationId = `rv-${randomUUID()}`;
    const done = rv('u-admin', 'u-mem', operationId);
    assert.equal(done.status, 'committed');
    assert.deepEqual([done.receipt.purpose, done.receipt.resource_type, done.receipt.resource_id], ['membership.revoke', 'Membership', 'u-mem']);
    assert.equal(validateAuditEvent(done.event).status, 'ok');
    assert.deepEqual(done.event.decision, { subjectId: 'u-admin', subjectKind: 'human', action: 'update', authority: 'host', permission: 'membership.revoke', outcome: 'allow' });
    assert.deepEqual(outboxEvents().at(-1), done.event);
    // The same operation again is the receipt; the same ID for another target is a conflict; a revoked membership is not active.
    assert.equal(rv('u-admin', 'u-mem', operationId).status, 'duplicate');
    assert.equal(rv('u-admin', 'u-lead', operationId).status, 'operation_conflict');
    assert.equal(rv('u-admin', 'u-mem').status, 'not_active');

    // The target's epoch moved (and its membership is inactive); the unrelated principal's did not (I10).
    assert.equal(directory.currentAccessEpoch('u-mem', 'ws-a') === epochBefore.mem, false);
    assert.equal(directory.snapshotOf('u-mem', 'ws-a').membershipActive, false);
    assert.equal(directory.currentAccessEpoch('u-maint', 'ws-a'), epochBefore.maint);
    // The target's old cursor and every read are refused; the session is the same token.
    // (Refused before its epoch is compared: the refreshed principal is no longer an active member, so it has no plan.)
    assert.equal((await call(base, `/v1/projects?limit=1&cursor=${memPage.body.nextCursor}`, 'u-mem')).status, 400);
    assert.deepEqual([logs.at(-1).result, logs.at(-1).reason], ['cursor_refused', 'plan']);
    assert.equal((await call(base, '/v1/projects/p-08', 'u-mem')).status, 404);
    assert.equal((await call(base, `/v1/operations/${operationId}`, 'u-mem')).status, 404);
    // The unrelated principal's cursor still pages on (I10: no STALE_CONTEXT for it).
    const next = await call(base, `/v1/projects?limit=1&cursor=${maintPage.body.nextCursor}`, 'u-maint');
    assert.equal(next.status, 200);
    assert.equal(logs.at(-1).result, 'deliver');
  });
  directory.update('u-mem', { tenantId: 'ws-a', membershipActive: true });
  directory.refreshSession(tokens['u-mem']);
});

test('revoke membership: an answer being prepared when the revocation commits is withheld (old response stale)', async () => {
  let armed = true;
  const racing = {
    ...store,
    find: (tenantId, id) => {
      const row = store.find(tenantId, id);
      if (armed) {
        armed = false; // after the load, before the decision's final check
        assert.equal(members.revoke({ tenantId: 'ws-a', principalId: 'u-admin', targetId: 'u-lead', operationId: `rv-${randomUUID()}` }).status, 'committed');
      }
      return row;
    },
    listIds: (plan, page) => store.listIds(plan, page),
  };
  try {
    await withHost(async (base) => {
      const r = await call(base, '/v1/projects/p-04', 'u-lead');
      assert.equal(r.status, 404);
      assert.equal(armed, false);
    }, { wrap: { store: racing } });
  } finally {
    directory.update('u-lead', { tenantId: 'ws-a', membershipActive: true });
    directory.refreshSession(tokens['u-lead']);
  }
  // Active again: the same read is answered (a new epoch, a new decision).
  await withHost(async (base) => assert.equal((await call(base, '/v1/projects/p-04', 'u-lead')).status, 200));
});

test('the Project row type and the PAP\'s read profiles per resource type', () => {
  // The projects table keeps the ticket rules: inserted once, never deleted, keys fixed, versions forward.
  const db = new Database(path);
  try {
    assert.throws(() => db.prepare(`INSERT INTO projects (tenant_id, id, version, lead_id, visibility, archived, status, name, description)
      VALUES ('ws-a', 'p-02', 1, 'u-lead', 'workspace', 0, 'active', 'x', '')`).run(), /inserted once/);
    assert.throws(() => db.prepare("DELETE FROM projects WHERE tenant_id = 'ws-a' AND id = 'p-02'").run(), /never deleted/);
    assert.throws(() => db.prepare("UPDATE projects SET id = 'p-xx', version = version + 1 WHERE tenant_id = 'ws-a' AND id = 'p-02'").run(), /key never changes/);
    assert.throws(() => db.prepare("UPDATE projects SET name = 'x' WHERE tenant_id = 'ws-a' AND id = 'p-02'").run(), /version forward/);
    assert.throws(() => db.prepare("UPDATE projects SET lead_id = NULL, version = version + 1 WHERE tenant_id = 'ws-a' AND id = 'p-02'").run(), /NOT NULL/);
    assert.throws(() => db.prepare("INSERT INTO pap_permissions (principal_id, tenant_id, permission) VALUES ('u-maint', 'ws-a', 'membership.grant')").run(), /CHECK/);
  } finally {
    db.close();
  }
  // The snapshot of a row read without the select list is a host error.
  const row = store.find('ws-a', 'p-02');
  assert.equal(PROJECT.resourceOf(row).attributes.archived, false);
  assert.throws(() => PROJECT.resourceOf({ ...row, nul_lead_id: undefined }), /PROJECT_SELECT/);
  // One read profile per type: the Project view has it, a type without a profile has none, and two
  // profiles of one type for a tenant are refused when the source is opened.
  assert.equal(source.protectionsOf('Project').get('ws-a').resourceType, 'Project');
  assert.equal(source.protectionsOf('Ticket').get('ws-a'), undefined);
  assert.equal(source.protections.get('ws-a').resourceType, 'Project');
  assert.throws(() => openPolicySource(path, { catalogPath, profiles: { 'ws-a': [profilePath, profilePath] } }), /one read profile per resource type/);
});
