import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Database } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { createDatabase, openTicketStore } from '../../examples/reference-host/src/db.mjs';
import { openDirectory, principalRecords } from '../../examples/reference-host/src/directory.mjs';
import { activatePolicy, activateProtection } from '../../examples/reference-host/src/policy.mjs';
import { createHost } from '../../examples/reference-host/src/host.mjs';
import { openTicketWriter } from '../../examples/reference-host/src/write.mjs';
import { openOutboxDelivery } from '../../examples/reference-host/src/audit.mjs';
import { tokenFor, testIdentity } from '../../examples/reference-host/test/idp.mjs';
import { counters } from '../../v2/scripts/shadow-window.ts';
import { id, rows, legacyItem } from '../../test/gate/reference.mjs';

// Do not put response bodies, credentials or row identifiers in assertion output.
export function check(ok, label) {
  if (!ok) throw new Error(label);
}
export function same(actual, expected, label) {
  check(isDeepStrictEqual(actual, expected), label);
}

export async function withHost(use) {
  const dir = mkdtempSync(join(tmpdir(), 'ak-v204-'));
  const path = join(dir, 'tickets.sqlite');
  const resources = [];
  const own = r => { resources.push(r); return r; };
  try {
    const principals = ['staff', 'other'].map(id => ({
      id, kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'],
    }));
    createDatabase(path, { tickets: rows, tenants: { 'org-a': 1, 'org-b': 1 }, principals: principalRecords(principals) });
    const store = own(openTicketStore(path));
    const directory = own(openDirectory(path));
    const writer = own(openTicketWriter(path));
    const db = own(new Database(path, { readOnly: true }));
    const fixtures = resolve('../docs/plan/v0.1/fixtures');
    const policy = activatePolicy(join(fixtures, 'policy.example.json'), join(fixtures, 'catalog.example.json'));
    const protection = activateProtection(policy.compiled, resolve('../examples/reference-host/config/ticket-read.profile.json'));
    const host = own(createHost({
      identity: testIdentity(), policies: new Map([[policy.tenantId, policy.compiled]]),
      protections: new Map([[policy.tenantId, protection]]), store, directory, writer, log: () => {},
    }));
    const counts = counters();
    host.server.prependListener('request', req => {
      const op = req.method === 'PATCH' ? 'httpPatch' : req.url.startsWith('/v1/tickets/') ? 'httpRead' : 'httpList';
      counts[op]++;
    });
    const base = await host.listen();
    const bearer = await tokenFor(directory, 'staff');
    const session = directory.createSession('staff');
    const snapshot = () => directory.snapshotOf('staff', 'org-a');
    const tickets = () => db.prepare('SELECT * FROM tickets ORDER BY id').all().map(r => ({ ...r }));
    const count = table => db.prepare('SELECT count(*) AS n FROM ' + table).get().n;
    function verifyState(commits = []) {
      const expected = structuredClone(rows);
      for (const commit of commits) Object.assign(expected[commit.n - 1], { version: 2, status: 'resolved' });
      same(tickets(), expected, 'SQLite rows');
      same(count('audit_outbox'), commits.length, 'outbox cardinality');
      same(count('operation_receipts'), commits.length, 'receipt cardinality');
      for (const commit of commits) {
        const r = db.prepare(`SELECT operation_id, resource_id, resource_version, committed_at FROM operation_receipts
          JOIN audit_outbox USING (tenant_id, event_id) WHERE operation_id = ?`).get(commit.operationId);
        check(r?.operation_id === commit.operationId && r.resource_id === id(commit.n) &&
          String(r.resource_version) === '2' && r.committed_at === commit.committedAt, 'linked receipt');
      }
    }

    async function request(c) {
      const list = c.kind === 'list';
      const headers = { authorization: 'Bearer ' + (list ? session : bearer) };
      const init = { headers };
      if (c.kind === 'patch') {
        headers['content-type'] = 'application/json';
        init.method = 'PATCH';
        init.body = JSON.stringify({ operationId: c.operationId, expectedVersion: String(c.version), patch: c.changes });
      }
      const suffix = list ? '?limit=' + c.limit : '/' + id(c.n);
      const r = await fetch(base + '/v1/tickets' + suffix, init);
      return { status: r.status, headers: Object.fromEntries(r.headers), bytes: new Uint8Array(await r.arrayBuffer()) };
    }

    async function replayAndDeliver(commits) {
      for (const c of commits) {
        const replay = await request(c);
        same(replay.status, 200, 'replay status');
        same(decode(replay).receipt, c.receipt, 'receipt replay');
        verifyState(commits);
      }
      let deliveries = 0;
      const worker = own(openOutboxDelivery(path, { sink: {
        async deliver() { deliveries++; return { status: 'delivered' }; },
      } }));
      same((await worker.runOnce()).delivered, commits.length, 'outbox delivered');
      same((await worker.runOnce()).claimed, 0, 'outbox already delivered');
      same(deliveries, commits.length, 'delivery calls');
      verifyState(commits);
    }
    return await use({ counts, snapshot, request, verifyState, replayAndDeliver,
      revoke: () => directory.update('staff', { roles: [] }) });
  } finally {
    for (const r of resources.reverse()) await r.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

export function decode(r) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(r.bytes)); }
  catch { throw new Error('Invalid host response'); }
}

export function verifyLegacy(c, r) {
  same(r.status, c.status, c.kind + ' HTTP status ' + r.status + ' expected ' + c.status);
  same(r.headers['cache-control'], 'no-store', 'HTTP cache');
  const body = decode(r);
  if (r.status !== 200) {
    const code = { 400: 'bad_request', 404: 'not_found', 409: 'version_conflict' }[c.status];
    check(typeof body.correlationId === 'string' && body.correlationId.length > 0, 'host correlation');
    same(body, { code, correlationId: body.correlationId }, 'public host error');
    return;
  }
  if (c.kind === 'list') {
    const page = { items: c.left.map(n => legacyItem(n)) };
    if (c.limit === 1) {
      check(/^[A-Za-z0-9_-]{43}$/.test(body.nextCursor), 'opaque host cursor');
      page.nextCursor = body.nextCursor;
    }
    same(body, page, 'host page');
  } else if (c.kind === 'read') {
    same(r.headers.etag, '"1"', 'read ETag');
    same(body, legacyItem(c.n), 'host detail');
  } else {
    same(r.headers.etag, '"2"', 'write ETag');
    const committedAt = body.receipt?.committedAt;
    check(Number.isFinite(Date.parse(committedAt)), 'receipt time');
    const receipt = { operationId: c.operationId, purpose: 'ticket.update', status: 'committed',
      resourceType: 'Ticket', resourceId: id(c.n), resourceVersion: '2', committedAt };
    same(body, { receipt, item: legacyItem(c.n, 'resolved') }, 'host PATCH');
    return { ...c, receipt, committedAt };
  }
}
