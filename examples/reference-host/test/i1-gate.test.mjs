// I1-08e: the I1 Gate's epoch granularity (08 §2 epoch粒度; acceptance I10; ADR-016), as a rate. In
// one tenant, one principal's access changes at a fixed beat (every third operation) while other
// principals read single rows and page through lists with their cursors. The STALE_CONTEXT rate of
// the unrelated principals must be 0 (no stale retry, no refused cursor, every answer delivered),
// and the changed principal must be caught each time (its next read decided again on its new
// snapshot, its old cursor refused).
//
// Two fixtures: Ticket, where the change is the principal's roles (directory.update), and Project
// with the existing host's authorization (ADR-045), where it is a per-project membership of the
// existing host (project_members: inserted, then deleted). Real loopback HTTP, real SQLite files.
// Synthetic data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase, openReadWrite, openTicketStore } from '../src/db.mjs';
import { openDirectory, principalRecords } from '../src/directory.mjs';
import { activatePolicy, activateProtection, readDocument } from '../src/policy.mjs';
import { createHost } from './fixture-host.mjs';
import { openPolicySource } from '../src/pap.mjs';
import { openProjectStore, openProjectWriter, projectResource } from '../src/projects.mjs';
import { openProjectMembershipAuthorization } from '../src/host-authz.mjs';
import { forGateway, gatewayToken, testIdentity } from './idp.mjs';
// G1-02d: a GET under /v1/tickets/ is the Gateway's: the session's principal sends a bearer token (JWT) there.
const bearerOf = async (directory, method, path, token) => (forGateway(method, path) ? gatewayToken(directory, token) : token);

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, '../../../docs/plan/v0.1/fixtures');
const project = join(here, '../fixtures/workspace-project');
const config = join(here, '../config');
const OPS = 600; // 200 changes, 400 reads and pages of the unrelated principals
const LIMIT = 20;

let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'ak-reference-host-i1-gate-'));
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Every metric the enforcement runs send, and every host log entry, in order. */
function recorders() {
  const events = [];
  const logs = [];
  return { events, logs, metrics: { increment: (name, labels) => events.push([name, labels]) }, log: (e) => logs.push(e) };
}

/**
 * Runs the churn: `change()` every third operation; otherwise the next unrelated reader's operation
 * (a single read or the next page of its list). After each change the changed principal pages on with
 * its old cursor and reads once. Returns the counts.
 */
async function churn({ base, tokens, directory, readers, changed, change, ids, path, rec }) {
  const cursors = new Map();
  const counts = { reads: 0, pages: 0, staleRetries: 0, refusedCursors: 0, notDelivered: 0, changes: 0, changedStaleCursor: 0, changedRetried: 0 };
  const get = async (who, url) => {
    const res = await fetch(`${base}${url}`, { headers: { authorization: `Bearer ${await bearerOf(directory, 'GET', url, tokens[who])}` } });
    return { status: res.status, body: await res.json() };
  };
  const page = async (who) => {
    const c = cursors.get(who);
    return get(who, `/v1/${path}?limit=${LIMIT}${c === undefined ? '' : `&cursor=${c}`}`);
  };
  let reader = 0;
  for (let i = 0; i < OPS; i++) {
    if (i % 3 === 0) {
      // The changed principal holds a cursor from before the change.
      const before = await page(changed);
      assert.equal(before.status, 200);
      cursors.set(changed, before.body.nextCursor);
      change(i);
      counts.changes++;
      // Its next read was decided on its old snapshot: decided again on the new one (a stale retry).
      const from = rec.events.length;
      const r = await get(changed, `/v1/${path}/${ids[i % ids.length]}`);
      assert.ok(r.status === 200 || r.status === 404);
      if (rec.events.slice(from).some(([n]) => n === 'stale_retry')) counts.changedRetried++;
      // Its old cursor is bound to the old epoch: refused.
      const stale = await page(changed);
      if (stale.status === 400 && stale.body.code === 'invalid_cursor') counts.changedStaleCursor++;
      cursors.delete(changed);
      continue;
    }
    const who = readers[reader++ % readers.length];
    const from = rec.events.length;
    const fromLog = rec.logs.length;
    if (i % 2 === 0) {
      const r = await page(who);
      counts.pages++;
      if (r.status !== 200) counts.notDelivered++;
      else cursors.set(who, r.body.nextCursor);
    } else {
      const r = await get(who, `/v1/${path}/${ids[i % ids.length]}`);
      counts.reads++;
      if (r.status !== 200 && r.status !== 404) counts.notDelivered++;
    }
    counts.staleRetries += rec.events.slice(from).filter(([n]) => n === 'stale_retry').length;
    counts.refusedCursors += rec.logs.slice(fromLog).filter((e) => e.result === 'cursor_refused').length;
    counts.staleRetries += rec.logs.slice(fromLog).filter((e) => e.retried === true).length;
  }
  return counts;
}

test('I10 rate (Ticket): a principal\'s roles change every third operation; the unrelated principals\' STALE_CONTEXT rate is 0, the changed principal is refused each time', async () => {
  const PRINCIPALS = [
    { id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'] },
    { id: 'u-emp-a', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'] },
    { id: 'u-auditor', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['auditor'] },
    { id: 'svc-l1', kind: 'service', tenantId: 'org-a', active: true, membershipActive: true, roles: ['l1-responder'] },
    { id: 'u-churn', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'] },
  ];
  const rows = Array.from({ length: 300 }, (_, i) => ({
    tenant_id: 'org-a', id: `t-${String(i).padStart(3, '0')}`, version: 1, owner_id: i % 2 === 0 ? 'u-emp-a' : 'u-churn',
    restricted: 0, status: ['open', 'resolved', 'closed'][i % 3], priority: 1 + (i % 4), title: `title ${i}`, internal_note: `note ${i}`,
  }));
  const path = join(dir, 'tickets.sqlite');
  createDatabase(path, { tickets: rows, tenants: { 'org-a': 1 }, principals: principalRecords(PRINCIPALS) });
  const store = openTicketStore(path);
  const directory = openDirectory(path);
  const policy = activatePolicy(join(fixtures, 'policy.example.json'), join(fixtures, 'catalog.example.json'));
  const protections = new Map([[policy.tenantId, activateProtection(policy.compiled, join(config, 'ticket-read.profile.json'))]]);
  const rec = recorders();
  const host = createHost({ identity: testIdentity(), policies: new Map([[policy.tenantId, policy.compiled]]), protections, store, directory, metrics: rec.metrics, log: rec.log });
  const base = await host.listen();
  try {
    const tokens = Object.fromEntries(PRINCIPALS.map((p) => [p.id, directory.createSession(p.id)]));
    const counts = await churn({
      base, tokens, directory, rec, path: 'tickets', ids: rows.map((r) => r.id),
      readers: ['u-agent', 'u-emp-a', 'u-auditor', 'svc-l1'], changed: 'u-churn',
      change: (i) => directory.update('u-churn', { roles: (i / 3) % 2 === 0 ? ['employee'] : ['agent'] }),
    });
    assert.deepEqual(
      { staleRetries: counts.staleRetries, refusedCursors: counts.refusedCursors, notDelivered: counts.notDelivered },
      { staleRetries: 0, refusedCursors: 0, notDelivered: 0 },
    );
    assert.equal(counts.reads + counts.pages, OPS - OPS / 3);
    assert.equal(counts.changes, OPS / 3);
    assert.equal(counts.changedStaleCursor, counts.changes); // its cursor is refused after every change
    // G1-02d: its next single read is the Gateway's, with a bearer token: the request reads the
    // principal's snapshot when it is authenticated, so it is decided on the new one with no retry.
    assert.equal(counts.changedRetried, 0);
  } finally {
    await host.close();
    store.close();
    directory.close();
  }
});

test('I10 rate (Project, with the existing host\'s authorization): a per-project membership changes every third operation; the unrelated principals\' STALE_CONTEXT rate is 0, the changed principal is refused each time', async () => {
  const PRINCIPALS = [
    { id: 'u-maint', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['maintainer'] },
    { id: 'u-mem', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['member'] },
    { id: 'u-lead', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['member'] },
    { id: 'u-churn', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['member'] },
  ];
  const rows = Array.from({ length: 300 }, (_, i) => ({
    tenant_id: 'ws-a', id: `p-${String(i).padStart(3, '0')}`, version: 1, lead_id: i % 3 === 0 ? 'u-lead' : 'u-maint',
    visibility: i % 4 === 0 ? 'private' : 'workspace', archived: 0, status: 'active', name: `name ${i}`, description: `description ${i}`,
  }));
  const path = join(dir, 'projects.sqlite');
  createDatabase(path, {
    projects: rows, tenants: { 'ws-a': 1 }, principals: principalRecords(PRINCIPALS),
    projectMembers: [{ tenantId: 'ws-a', projectId: 'p-001', principalId: 'u-mem', role: 'viewer' }],
    policies: [{ tenantId: 'ws-a', policyId: 'project-policy', revision: 1, document: JSON.stringify(readDocument(join(project, 'policy.json')).value), catalogDigest: readDocument(join(project, 'catalog.json')).digest, active: true }],
  });
  const store = openProjectStore(path);
  const writer = openProjectWriter(path);
  const directory = openDirectory(path);
  const source = openPolicySource(path, { catalogPath: join(project, 'catalog.json'), profiles: { 'ws-a': join(config, 'project-read.profile.json') } });
  const authz = openProjectMembershipAuthorization(path);
  const admin = openReadWrite(path);
  const rec = recorders();
  const host = createHost({ identity: testIdentity(),
    policies: source.policies, store, directory, metrics: rec.metrics, log: rec.log,
    resources: [projectResource({ store, writer, protections: source.protectionsOf('Project'), hostAuthorization: authz })],
  });
  const base = await host.listen();
  try {
    const tokens = Object.fromEntries(PRINCIPALS.map((p) => [p.id, directory.createSession(p.id)]));
    const insert = admin.prepare("INSERT INTO project_members (tenant_id, project_id, principal_id, role) VALUES ('ws-a', 'p-000', 'u-churn', 'viewer')");
    const remove = admin.prepare("DELETE FROM project_members WHERE tenant_id = 'ws-a' AND project_id = 'p-000' AND principal_id = 'u-churn'");
    const counts = await churn({
      base, tokens, directory, rec, path: 'projects', ids: rows.map((r) => r.id),
      readers: ['u-maint', 'u-mem', 'u-lead'], changed: 'u-churn',
      change: (i) => ((i / 3) % 2 === 0 ? insert.run() : remove.run()),
    });
    assert.deepEqual(
      { staleRetries: counts.staleRetries, refusedCursors: counts.refusedCursors, notDelivered: counts.notDelivered },
      { staleRetries: 0, refusedCursors: 0, notDelivered: 0 },
    );
    assert.equal(counts.changes, OPS / 3);
    assert.equal(counts.changedStaleCursor, counts.changes);
    assert.equal(counts.changedRetried, counts.changes);
  } finally {
    await host.close();
    admin.close();
    for (const c of [store, writer, directory, source, authz]) c.close();
  }
});
