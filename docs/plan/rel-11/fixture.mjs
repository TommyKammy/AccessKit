import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { host, pg, idp, ticketReadContract } from './candidate.mjs';
import { caslHost } from './casl.mjs';

const { installTicketReads, installTicketWrites } = await host('db/ticket/schema.mjs');
const { installProject } = await host('db/project/schema.mjs');
const { createPgTicketHost } = await host('src/ticket-detail/pg-host.mjs');
const { projectSettings } = await host('src/project/settings.mjs');
const { createPgProjectHost } = await host('src/project/host.mjs');

let serial = 0;
export const rowId = n => 'r' + String(n).padStart(2, '0');
export const item = (project, n, text = 'Repair ticket') => project
  ? { id: rowId(n), name: text, contact_email: 'a***@example.test' }
  : { id: rowId(n), title: text, status: 'open' };

// Each series gets a new schema, reader, worker, cursor space, receipts and audit tables.
export async function isolated(arm, resource, services, run) {
  const project = resource === 'Project';
  const prefix = resource.toLowerCase();
  const table = prefix + 's';
  const database = 'rel_trial_' + ++serial;
  const user = database + '_writer', worker = database + '_worker';
  const owner = await pg.createDatabase(database);
  let db, server;
  try {
    const password = await pg.createRole(owner, user, 'nosuperuser nobypassrls');
    await pg.createRole(owner, worker, 'nosuperuser nobypassrls');
    if (project) await installProject(owner, user, worker);
    else {
      await installTicketReads(owner, user);
      await installTicketWrites(owner, user, worker);
    }
    const { compiled, def } = project ? projectSettings() : ticketReadContract();
    const people = ['alex', 'other', 'outsider'];
    const bindings = people.map(id => ({ verified: { profileId: idp.PROFILE_ID, issuer: idp.ISSUER, subject: id },
      principalId: id, tenantId: id === 'outsider' ? 'org-b' : 'org-a' }));
    await owner.insertInto(prefix + '_policy').values({ tenant_id: 'org-a', policy_digest: compiled.policyRef.digest,
      catalog_digest: compiled.catalogRef.digest, contract_version: def.version }).execute();
    await owner.insertInto(prefix + '_readers').values(bindings.map(b => ({
      tenant_id: b.tenantId, principal_id: b.principalId, active: true, member: true, kind: 'human',
      roles: ['agent'], read_scope: true, write_scope: true, ...project ? {} : { write_title: true, write_status: true },
    }))).execute();
    const rows = Array.from({ length: 24 }, (_, i) => {
      const who = i === 22 ? 'other' : 'alex';
      return { tenant_id: i === 23 ? 'org-b' : 'org-a', id: rowId(i), owner_id: who,
        ...project ? { archived: i === 21, name: 'Repair ticket', contact_email: 'alex@example.test', billing_code: 'AA-1001' }
          : { assignee_id: who, restricted: i === 21, title: 'Repair ticket', status: 'open' } };
    });
    await owner.insertInto(table).values(rows).execute();
    db = pg.connect({ database, user, password, max: 4 });
    const token = await idp.issue('alex');
    const denied = await idp.issue('alex', { claims: { ak_ch: ['mcp'] } });
    const calls = services.calls;
    const issued = [];
    let durations, texts, first, last;
    const provider = { async anonymizeText(text, signal) {
      const start = performance.now();
      first ??= start;
      texts.push(text);
      try { return await services.provider.anonymizeText(text, signal); }
      finally { last = performance.now(); durations.push(last - start); }
    } };
    const create = project ? createPgProjectHost : arm === 'A' ? caslHost : createPgTicketHost;
    server = await create({ db, provider, bindings, identity: idp.testIdentity(), corpusLanguage: 'en', writes: true });
    const url = await server.listen() + '/v1/' + table;
    async function request(path, { status = 200, body, scans, etag, reject = false }) {
      const headers = { authorization: 'Bearer ' + (reject ? denied : token) };
      const options = body ? { method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(body) } : { headers };
      const before = calls.analyzed;
      first = last = undefined;
      durations = []; texts = [];
      const target = url + path;
      const start = performance.now();
      const response = await fetch(target, options);
      const bytes = await response.arrayBuffer();
      const ms = performance.now() - start;
      assert.equal(response.status, status);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      if (etag) assert.equal(response.headers.get('etag'), '"' + etag + '"');
      const analyzer = calls.analyzed - before;
      assert.equal(analyzer, scans.length);
      assert.deepEqual(texts, scans);
      assert.equal(durations.length, scans.length);
      assert.ok(durations.every(t => Number.isFinite(t) && t > 0 && t <= 300));
      const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (data.nextCursor !== undefined) {
        assert.equal(typeof data.nextCursor, 'string');
        issued.push(createHash('sha256').update(data.nextCursor).digest('hex'));
      }
      if (status !== 200) {
        assert.deepEqual(Object.keys(data).sort(), ['code','correlationId']);
        assert.equal(data.code, status === 401 ? 'unauthenticated' : 'not_found');
      }
      return { ms, analyzer, durations, dlpMs: last - first, data };
    }

    async function audit({ lists = 0, reads = 0, writes = 0, deniedReads = 0, cursors = lists }) {
      const all = name => owner.selectFrom(name).selectAll().execute();
      const decisions = await all(prefix + '_decisions');
      assert.equal(decisions.length, lists + reads + deniedReads);
      for (const [operation, decision, count] of [['list','allow',lists],['read','allow',reads],['read','deny',deniedReads]]) {
        assert.equal(decisions.filter(d => d.operation === operation && d.decision === decision).length, count);
      }
      for (const d of decisions) {
        assert.equal(d.tenant_id, 'org-a');
        assert.equal(d.principal_id, 'alex');
        assert.equal(d.policy_digest, compiled.policyRef.digest);
        assert.equal(d.contract_version, def.version);
      }
      // issueCursor evicts older handles after 100 for our single principal.
      // Every list decision must still be present, including the evicted pages.
      assert.equal(issued.length, cursors);
      assert.equal(new Set(issued).size, cursors);
      const retained = await all('list_cursors');
      assert.equal(retained.length, Math.min(100, cursors));
      const digests = new Set(retained.map(r => r.handle_digest.toString('hex')));
      assert.ok(issued.slice(-100).every(digest => digests.has(digest)));
      assert.ok(retained.every(r => r.tenant_id === 'org-a' && r.principal_id === 'alex'));
      const receipts = await all('operation_receipts');
      const events = new Map((await all('audit_outbox')).map(r => [r.event_id, r.event]));
      assert.equal(receipts.length, writes);
      assert.equal(events.size, writes);
      for (const r of receipts) {
        assert.equal(r.tenant_id, 'org-a');
        assert.equal(r.principal_id, 'alex');
        assert.equal(r.resource_id, rowId(1));
        assert.equal(r.resource_type, resource);
        assert.equal(r.operation_id, 'op-' + (r.resource_version - 1));
        const event = events.get(r.event_id);
        assert.equal(event.operation.operationId, r.operation_id);
        assert.equal(event.operation.resourceVersion, String(r.resource_version));
        assert.deepEqual(event.operation.changedFields, [project ? 'name' : 'title']);
        assert.equal(event.decision.policyRef.digest, compiled.policyRef.digest);
        assert.equal(event.decision.outcome, 'allow');
        assert.equal(event.decision.subjectId, 'alex');
      }
      const stored = await owner.selectFrom(table).selectAll().orderBy('id').execute();
      const expected = rows.map(r => ({ ...r, version: 1 }));
      if (writes) Object.assign(expected[1], { version: writes + 1,
        [project ? 'name' : 'title']: writes % 2 ? 'Repair complete' : 'Repair ticket' });
      assert.deepEqual(stored, expected);
      return { audits: decisions.length + events.size, issued: issued.length, retained: retained.length };
    }
    await audit({});
    return await run({ request, audit, project, resource });
  } finally {
    try { await server?.close(); }
    finally { await db?.destroy(); await owner.destroy(); }
  }
}
