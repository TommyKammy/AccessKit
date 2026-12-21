// I1-08c (05 §2; ADR-045): the existing host's authorization of projects (a stand-in with per-project
// memberships, host-authz.mjs) composed with AccessKit's decision by AND, over real loopback HTTP on a
// real SQLite file. An answer only when both allow; a deny or an error of either refuses; never OR.
// Each difference met on the request path is logged (`shadow_diff`), and the comparison report
// (shadow.mjs) lists the differences over every row. Synthetic data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Database } from 'node:sqlite';
import { createDatabase, openReadWrite } from '../src/db.mjs';
import { openDirectory, principalRecords } from '../src/directory.mjs';
import { createHost } from './fixture-host.mjs';
import { openProjectMembershipAuthorization } from '../src/host-authz.mjs';
import { openPolicySource } from '../src/pap.mjs';
import { readDocument } from '../src/policy.mjs';
import { openProjectStore, openProjectWriter, PROJECT, projectResource } from '../src/projects.mjs';
import { compareAccess } from '../src/shadow.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, '../fixtures/workspace-project');
const catalogPath = join(fixture, 'catalog.json');
const policyPath = join(fixture, 'policy.json');
const profilePath = join(here, '../config/project-read.profile.json');

const PRINCIPALS = [
  { id: 'u-lead', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['member'] },
  { id: 'u-mem', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['member'] },
  { id: 'u-maint', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['maintainer'] },
  { id: 'u-guest', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['guest'] },
  { id: 'svc-report', kind: 'service', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['reporter'] },
];
const project = (id, o = {}) => ({
  tenant_id: 'ws-a', id, version: 1, lead_id: 'u-maint', visibility: 'workspace', archived: 0, status: 'active',
  name: `name ${id}`, description: `DESC-SECRET ${id}`, ...o,
});
const PROJECTS = [
  project('p-01', { lead_id: 'u-lead' }),
  project('p-02'), // u-mem is its editor, not its lead
  project('p-03', { visibility: 'private' }), // u-mem is its viewer
  project('p-04', { lead_id: 'u-lead', visibility: 'private' }), // its lead is not its project member
  project('p-05', { lead_id: 'u-guest', status: 'planned' }), // the guest leads it, not a project member
  project('p-06', { archived: 1 }),
  project('p-07', { lead_id: 'u-lead', status: 'planned' }),
  project('p-08', { lead_id: 'u-mem', visibility: 'private' }),
];
const MEMBERS = [
  { projectId: 'p-01', principalId: 'u-lead', role: 'editor' },
  { projectId: 'p-02', principalId: 'u-mem', role: 'editor' },
  { projectId: 'p-03', principalId: 'u-mem', role: 'viewer' },
  { projectId: 'p-07', principalId: 'u-lead', role: 'editor' },
  { projectId: 'p-08', principalId: 'u-mem', role: 'editor' },
].map((m) => ({ tenantId: 'ws-a', ...m }));
const IDS = PROJECTS.map((p) => p.id);

// What each side allows to read (worked out by hand from the policy and host-authz.mjs).
const READS = {
  'u-mem': { both: ['p-01', 'p-02', 'p-05', 'p-06', 'p-07', 'p-08'], accesskitOnly: [], hostOnly: ['p-03'] },
  'u-lead': { both: ['p-01', 'p-02', 'p-05', 'p-06', 'p-07'], accesskitOnly: ['p-04'], hostOnly: [] },
  'u-maint': { both: IDS, accesskitOnly: [], hostOnly: [] },
  'u-guest': { both: [], accesskitOnly: ['p-05'], hostOnly: [] },
  'svc-report': { both: ['p-01', 'p-02', 'p-06'], accesskitOnly: [], hostOnly: ['p-05', 'p-07'] },
};

let dir, path, store, writer, directory, source, hostAuthz, tokens;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'ak-reference-host-shadow-'));
  path = join(dir, 'workspace.sqlite');
  const policy = readDocument(policyPath);
  createDatabase(path, {
    projects: PROJECTS, projectMembers: MEMBERS, tenants: { 'ws-a': 1 }, principals: principalRecords(PRINCIPALS),
    policies: [{ tenantId: 'ws-a', policyId: 'project-policy', revision: 1, document: JSON.stringify(policy.value), catalogDigest: readDocument(catalogPath).digest, active: true }],
  });
  store = openProjectStore(path);
  writer = openProjectWriter(path);
  directory = openDirectory(path);
  source = openPolicySource(path, { catalogPath, profiles: { 'ws-a': profilePath } });
  hostAuthz = openProjectMembershipAuthorization(path);
  tokens = Object.fromEntries(PRINCIPALS.map((p) => [p.id, directory.createSession(p.id)]));
});
after(() => {
  for (const c of [store, writer, directory, source, hostAuthz]) c.close();
  rmSync(dir, { recursive: true, force: true });
});

async function withHost(fn, { authz = hostAuthz, txWriter = writer } = {}) {
  const logs = [];
  const host = createHost({
    policies: source.policies, store, directory, log: (e) => logs.push(e),
    resources: [projectResource({ store, writer: txWriter, protections: source.protectionsOf('Project'), hostAuthorization: authz })],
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
  return { status: res.status, body: text === '' ? undefined : JSON.parse(text) };
};
async function listAll(base, who) {
  const pages = [];
  let cursor;
  for (let i = 0; i < 20; i++) {
    const r = await call(base, `/v1/projects?limit=2${cursor === undefined ? '' : `&cursor=${cursor}`}`, who);
    assert.equal(r.status, 200, who);
    pages.push(r.body.items.map((x) => x.id));
    cursor = r.body.nextCursor;
    if (cursor === undefined) return pages;
  }
  throw new Error('too many pages');
}
const diffs = (logs) => logs.filter((e) => e.result === 'shadow_diff').map(({ resourceId, principalId, action, accesskit, host }) => ({ resourceId, principalId, action, accesskit, host }));
const row = (id) => {
  const db = new Database(path, { readOnly: true });
  try {
    return db.prepare("SELECT * FROM projects WHERE tenant_id = 'ws-a' AND id = ?").get(id);
  } finally {
    db.close();
  }
};
const eventCount = () => {
  const db = new Database(path, { readOnly: true });
  try {
    return db.prepare('SELECT count(*) AS n FROM audit_outbox').get().n;
  } finally {
    db.close();
  }
};

test('the comparison report: what each side allows over every row, and each side\'s list form against its per-row form', () => {
  for (const [who, expected] of Object.entries(READS)) {
    const r = compareAccess({ path, rowType: PROJECT, compiled: source.policies.get('ws-a'), principal: directory.snapshotOf(who, 'ws-a'), action: 'read', hostAuthorization: hostAuthz });
    assert.deepEqual({ both: r.both, accesskitOnly: r.accesskitOnly, hostOnly: r.hostOnly }, expected, who);
    assert.equal(r.rows, IDS.length);
    assert.deepEqual([r.listConsistent.accesskit, r.listConsistent.host], [true, true], who);
  }
  // Updates: per row only (no list form).
  const u = compareAccess({ path, rowType: PROJECT, compiled: source.policies.get('ws-a'), principal: directory.snapshotOf('u-mem', 'ws-a'), action: 'update', hostAuthorization: hostAuthz });
  assert.deepEqual([u.both, u.accesskitOnly, u.hostOnly, u.listConsistent], [['p-08'], [], ['p-02'], undefined]);
  assert.deepEqual(u.accesskit, { allow: 1, NO_GRANT: 6, MANDATORY_DENY: 1 });
  assert.ok(!JSON.stringify(u).includes('DESC-SECRET'));
});

test('reads: a single GET answers only when both allow; each difference is logged, an agreement is not', async () => {
  await withHost(async (base, logs) => {
    for (const [who, expected] of Object.entries(READS)) {
      for (const id of IDS) {
        const before = logs.length;
        const r = await call(base, `/v1/projects/${id}`, who);
        assert.equal(r.status, expected.both.includes(id) ? 200 : 404, `${who} ${id}`);
        const logged = diffs(logs.slice(before));
        if (expected.accesskitOnly.includes(id)) {
          assert.deepEqual(logged, [{ resourceId: id, principalId: who, action: 'read', accesskit: 'allow', host: 'deny' }], `${who} ${id}`);
        } else if (expected.hostOnly.includes(id)) {
          assert.deepEqual(logged, [{ resourceId: id, principalId: who, action: 'read', accesskit: 'NO_GRANT', host: 'allow' }], `${who} ${id}`);
        } else {
          assert.deepEqual(logged, [], `${who} ${id}`);
        }
      }
    }
    // The 404 of a difference is the 404 of a missing project (same body keys).
    const diff = await call(base, '/v1/projects/p-04', 'u-lead');
    const missing = await call(base, '/v1/projects/p-00', 'u-lead');
    assert.deepEqual([diff.status, Object.keys(diff.body).sort()], [missing.status, Object.keys(missing.body).sort()]);
    // No diff log holds a value.
    assert.ok(!JSON.stringify(logs.filter((e) => e.result === 'shadow_diff')).includes('DESC-SECRET'));
  });
});

test('lists: the host\'s condition is in the SQL before LIMIT, so pages hold only rows both allow, full until the last', async () => {
  await withHost(async (base, logs) => {
    for (const [who, expected] of Object.entries(READS)) {
      const pages = await listAll(base, who);
      assert.deepEqual(pages.flat(), expected.both, who);
      // Rows only one side allows take no place: every page but the last is full.
      for (const p of pages.slice(0, -1)) assert.equal(p.length, 2, who);
    }
    assert.ok(!logs.some((e) => e.result === 'page_refused'));
    assert.deepEqual(diffs(logs), []); // the SQL already composed both: no row of a page differs
  });
});

test('updates: committed only when both allow, re-checked in the transaction; differences logged, nothing written on a refusal', async () => {
  await withHost(async (base, logs) => {
    const patch = (who, id, p) => call(base, `/v1/projects/${id}`, who, { method: 'PATCH', body: { operationId: `op-${randomUUID()}`, expectedVersion: '1', patch: p } });
    const events = eventCount();
    // The host allows (an editor), AccessKit does not (not the lead, not a maintainer).
    let before = logs.length;
    assert.equal((await patch('u-mem', 'p-02', { name: 'x' })).status, 404);
    assert.deepEqual(diffs(logs.slice(before)), [{ resourceId: 'p-02', principalId: 'u-mem', action: 'update', accesskit: 'NO_GRANT', host: 'allow' }]);
    // AccessKit allows (the lead), the host does not (not a project member): refused in the transaction.
    before = logs.length;
    assert.equal((await patch('u-lead', 'p-04', { name: 'x' })).status, 404);
    assert.deepEqual(diffs(logs.slice(before)), [{ resourceId: 'p-04', principalId: 'u-lead', action: 'update', accesskit: 'allow', host: 'deny' }]);
    assert.ok(logs.slice(before).some((e) => e.reason === 'denied'));
    // Both refuse (archived): no difference.
    before = logs.length;
    assert.equal((await patch('u-maint', 'p-06', { name: 'x' })).status, 404);
    assert.deepEqual(diffs(logs.slice(before)), []);
    assert.deepEqual([row('p-02').version, row('p-04').version, row('p-06').version], [1, 1, 1]);
    assert.equal(eventCount(), events);
    // Both allow (the lead and an editor): committed, the response item read through the same AND.
    const ok = await patch('u-lead', 'p-01', { description: 'changed' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.item.description, 'changed');
    assert.equal(row('p-01').version, 2);
    assert.equal(eventCount(), events + 1);
  });
});

test('RV-01 (DOC-17 R-01, R-02): on a row AccessKit allows and the host does not, a bad patch and a wrong expectedVersion are 404, as on no row', async () => {
  await withHost(async (base, logs) => {
    const patch = (who, id, body) => call(base, `/v1/projects/${id}`, who, { method: 'PATCH', body: { operationId: `op-${randomUUID()}`, ...body } });
    const events = eventCount();
    const versions = [row('p-01').version, row('p-04').version];
    // p-04: AccessKit allows u-lead (the lead), the host does not (not a project member). GET is 404.
    assert.equal((await call(base, '/v1/projects/p-04', 'u-lead')).status, 404);
    // R-01: a field the decision does not allow (validate), and an unknown one: 404, as on a missing row.
    for (const bad of [{ unknown: 'x' }, { visibility: 'workspace' }]) {
      const hidden = await patch('u-lead', 'p-04', { expectedVersion: '1', patch: bad });
      const none = await patch('u-lead', 'p-none', { expectedVersion: '1', patch: bad });
      assert.deepEqual([hidden.status, hidden.body.code], [404, 'not_found'], JSON.stringify(bad));
      assert.deepEqual([none.status, none.body.code], [404, 'not_found'], JSON.stringify(bad));
    }
    // R-02: every expectedVersion is 404, the row's own (1) included: its version is not told.
    for (const v of ['0', '1', '2', '99']) {
      const r = await patch('u-lead', 'p-04', { expectedVersion: v, patch: { name: 'probe' } });
      assert.deepEqual([r.status, r.body.code], [404, 'not_found'], v);
    }
    assert.equal((await patch('u-lead', 'p-none', { expectedVersion: '1', patch: { name: 'probe' } })).status, 404);
    // On a row both allow (p-01), the same requests keep their answers: 400 and 409.
    assert.deepEqual((await patch('u-lead', 'p-01', { expectedVersion: '1', patch: { unknown: 'x' } })).body.code, 'bad_request');
    const conflict = await patch('u-lead', 'p-01', { expectedVersion: '99', patch: { name: 'probe' } });
    assert.deepEqual([conflict.status, conflict.body.code], [409, 'version_conflict']);
    assert.deepEqual([row('p-01').version, row('p-04').version], versions);
    assert.equal(eventCount(), events);
  });
});

test('RV-01: a transaction that compares versions before the permission still tells nothing: the entry asks disclosableNow before 409 or 400', async () => {
  // Another host's transaction might answer conflict or invalid before it checks its own permission.
  for (const status of ['conflict', 'invalid']) {
    const calls = [];
    const early = { update: (args) => { calls.push(args.id); return { status }; } };
    await withHost(async (base, logs) => {
      const patch = (id) => call(base, `/v1/projects/${id}`, 'u-lead', { method: 'PATCH', body: { operationId: `op-${randomUUID()}`, expectedVersion: '1', patch: { name: 'probe' } } });
      const hidden = await patch('p-04'); // AccessKit allows, the host does not
      assert.deepEqual([hidden.status, hidden.body.code], [404, 'not_found'], status);
      assert.deepEqual(calls, ['p-04', 'p-04'], `${status}: decided once more, then 404`);
      const shown = await patch('p-01'); // both allow
      assert.deepEqual([shown.status, shown.body.code], status === 'conflict' ? [409, 'version_conflict'] : [400, 'bad_request'], status);
      assert.equal(logs.filter((e) => e.result === 'rejected').length, 3, status);
    }, { txWriter: early });
  }
});

test('the update response and a receipt replay read the item through the same AND, and log its difference (PR #28 review)', async () => {
  // A host that allows u-lead to update p-07 (its editor) but no longer to read it.
  const narrowed = {
    check: (c) => (c.action === 'read' && c.row.id === 'p-07' ? 'deny' : hostAuthz.check(c)),
    listClause: hostAuthz.listClause,
  };
  await withHost(async (base, logs) => {
    const body = { operationId: `op-${randomUUID()}`, expectedVersion: '1', patch: { description: 'kept' } };
    const want = [{ resourceId: 'p-07', principalId: 'u-lead', action: 'read', accesskit: 'allow', host: 'deny' }];
    // Committed (both allow the update); the response item is withheld by the host's read check.
    let before = logs.length;
    const first = await call(base, '/v1/projects/p-07', 'u-lead', { method: 'PATCH', body });
    assert.equal(first.status, 200);
    assert.equal(first.body.item, undefined);
    assert.ok(first.body.receipt);
    assert.equal(row('p-07').version, 2);
    assert.deepEqual(diffs(logs.slice(before)), want);
    // The same operation again: answered from its receipt, the item withheld and the difference logged.
    before = logs.length;
    const again = await call(base, '/v1/projects/p-07', 'u-lead', { method: 'PATCH', body });
    assert.equal(again.status, 200);
    assert.equal(again.body.item, undefined);
    assert.ok(logs.slice(before).some((e) => e.result === 'replayed'));
    assert.deepEqual(diffs(logs.slice(before)), want);
    assert.ok(!JSON.stringify(diffs(logs)).includes('kept'));
  }, { authz: narrowed });
});

test('never OR: a project membership the host grants does not open what AccessKit refuses; it moves only that principal\'s epoch', async () => {
  await withHost(async (base) => {
    const memPage = await call(base, '/v1/projects?limit=1', 'u-mem');
    const leadPage = await call(base, '/v1/projects?limit=1', 'u-lead');
    const epochs = { mem: directory.currentAccessEpoch('u-mem', 'ws-a'), lead: directory.currentAccessEpoch('u-lead', 'ws-a') };
    // The existing host makes u-mem an editor of p-04 (private, led by u-lead).
    const db = openReadWrite(path);
    try {
      db.prepare("INSERT INTO project_members (tenant_id, project_id, principal_id, role) VALUES ('ws-a', 'p-04', 'u-mem', 'editor')").run();
      assert.throws(() => db.prepare("UPDATE project_members SET role = 'viewer' WHERE project_id = 'p-04'").run(), /never changed/);
    } finally {
      db.close();
    }
    assert.notEqual(directory.currentAccessEpoch('u-mem', 'ws-a'), epochs.mem);
    assert.equal(directory.currentAccessEpoch('u-lead', 'ws-a'), epochs.lead);
    // The host now allows u-mem on p-04; AccessKit still refuses: no read, no update.
    assert.equal((await call(base, '/v1/projects/p-04', 'u-mem')).status, 404);
    assert.equal((await call(base, '/v1/projects/p-04', 'u-mem', { method: 'PATCH', body: { operationId: `op-${randomUUID()}`, expectedVersion: '1', patch: { name: 'x' } } })).status, 404);
    // u-mem's old cursor is stale; u-lead's still pages on.
    assert.equal((await call(base, `/v1/projects?limit=1&cursor=${memPage.body.nextCursor}`, 'u-mem')).status, 400);
    assert.equal((await call(base, `/v1/projects?limit=1&cursor=${leadPage.body.nextCursor}`, 'u-lead')).status, 200);
  });
});

test('an error of the host authorization refuses (AND), and a type with no list condition serves no list', async () => {
  const throwing = { check: () => { throw new Error('host down'); }, listClause: hostAuthz.listClause };
  await withHost(async (base, logs) => {
    assert.equal((await call(base, '/v1/projects/p-01', 'u-maint')).status, 404);
    assert.deepEqual(diffs(logs), [{ resourceId: 'p-01', principalId: 'u-maint', action: 'read', accesskit: 'allow', host: 'error' }]);
    // The list's rows pass the SQL, then the per-row check refuses: the page is refused, never partial.
    assert.equal((await call(base, '/v1/projects?limit=2', 'u-maint')).status, 503);
  }, { authz: throwing });
  const odd = { check: () => 'maybe', listClause: () => undefined };
  await withHost(async (base, logs) => {
    assert.equal((await call(base, '/v1/projects/p-01', 'u-maint')).status, 404);
    assert.equal(diffs(logs)[0].host, 'error');
    assert.equal((await call(base, '/v1/projects', 'u-maint')).status, 404);
    assert.equal(logs.at(-1).reason, 'host_condition');
  }, { authz: odd });
});

test('the host\'s list condition selects exactly the rows its check allows, over every combination of role, visibility, archived and project role', () => {
  const d = mkdtempSync(join(tmpdir(), 'ak-reference-host-shadow-grid-'));
  try {
    const p = join(d, 'grid.sqlite');
    const principals = [
      ['h-member', 'human', ['member']], ['h-maint', 'human', ['maintainer']], ['h-guest', 'human', ['guest']], ['h-none', 'human', []],
      ['h-member-guest', 'human', ['guest', 'member']], ['s-report', 'service', ['reporter']], ['s-member', 'service', ['member']], ['s-maint', 'service', ['maintainer']],
    ];
    const projects = [];
    const members = [];
    let n = 0;
    for (const visibility of ['workspace', 'private']) {
      for (const archived of [0, 1]) {
        for (const status of ['planned', 'active']) {
          for (const lead of principals.map((x) => x[0])) {
            const id = `g-${String(n++).padStart(3, '0')}`;
            projects.push({ tenant_id: 'ws-g', id, version: 1, lead_id: lead, visibility, archived, status, name: id, description: '' });
            principals.forEach(([pid], i) => {
              const role = [undefined, 'viewer', 'editor'][(n + i) % 3];
              if (role !== undefined) members.push({ tenantId: 'ws-g', projectId: id, principalId: pid, role });
            });
          }
        }
      }
    }
    const records = principals.map(([id, kind, roles]) => ({ id, kind, tenantId: 'ws-g', active: true, membershipActive: true, roles }));
    records.push({ id: 'h-gone', kind: 'human', tenantId: 'ws-g', active: true, membershipActive: false, roles: ['maintainer'] });
    const policy = readDocument(policyPath).value;
    createDatabase(p, {
      projects, projectMembers: members, tenants: { 'ws-g': 1 }, principals: principalRecords(records),
      policies: [{ tenantId: 'ws-g', policyId: 'project-policy', revision: 1, document: JSON.stringify({ ...policy, tenantId: 'ws-g' }), catalogDigest: readDocument(catalogPath).digest, active: true }],
    });
    const dirG = openDirectory(p);
    const src = openPolicySource(p, { catalogPath, profiles: { 'ws-g': profilePath } });
    const authz = openProjectMembershipAuthorization(p);
    try {
      let allowed = 0;
      for (const { id } of records) {
        for (const action of ['read', 'update']) {
          const r = compareAccess({ path: p, rowType: PROJECT, compiled: src.policies.get('ws-g'), principal: dirG.snapshotOf(id, 'ws-g'), action, hostAuthorization: authz });
          assert.equal(r.rows, projects.length);
          if (action === 'read') {
            assert.deepEqual([r.listConsistent.accesskit, r.listConsistent.host], [true, true], id);
            allowed += r.both.length + r.hostOnly.length;
          }
        }
      }
      assert.ok(allowed > 0);
      // The inactive member: nothing on either side.
      const gone = compareAccess({ path: p, rowType: PROJECT, compiled: src.policies.get('ws-g'), principal: dirG.snapshotOf('h-gone', 'ws-g'), action: 'read', hostAuthorization: authz });
      assert.deepEqual([gone.both, gone.hostOnly, gone.accesskitOnly], [[], [], []]);
    } finally {
      dirG.close();
      src.close();
      authz.close();
    }
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
