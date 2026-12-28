// This file runs in the isolated tarball consumer. The generator and its input
// have already been removed. Inspect the real loader, including lazy imports.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

const modules = new URL('./node_modules/', import.meta.url).href;
const host = new URL('./host/', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    if (resolved.url.startsWith('node:')) return resolved;
    assert.ok(resolved.url.startsWith(modules) || resolved.url.startsWith(host),
      'Reference host import outside the consumer');
    assert.doesNotMatch(resolved.url, /node_modules\/(?:@accesskit-js\/contract|@sinclair\/typebox)\//);
    if (context.parentURL?.startsWith(host) && resolved.url.startsWith(modules)) {
      assert.match(specifier, /^(?:@accesskit-js\/[a-z-]+(?:\/[a-z-]+)?|@hono\/node-server|kysely)$/);
    }
    return resolved;
  },
});

const { projectSettings } = await import('./host/src/project/settings.mjs');
assert.deepEqual(projectSettings().removed, ['billing_code']);
const { ticketReadContract } = await import('./host/src/ticket-detail/store.mjs');
const { createPgTicketHost } = await import('./host/src/ticket-detail/pg-host.mjs');
const { openTicketDelivery } = await import('./host/src/ticket-detail/pg-delivery.mjs');
const { installTicketReads, installTicketWrites } = await import('./host/db/ticket/schema.mjs');
const { compiled, def } = ticketReadContract();
assert.equal(def.version, 'detail/1');
assert.equal(compiled.tenantId, 'org-a');

async function exercise() {
  // Only the dedicated test runner provides this temporary, loopback cluster.
  const env = process.env;
  assert.equal(env.AK_PG_HOST, '127.0.0.1');
  assert.equal(env.AK_PG_USER, 'accesskit_owner');
  assert.equal(env.AK_PG_DATABASE, 'accesskit');
  assert.ok(env.AK_PG_PASSWORD && env.AK_PG_PASSWORD === env.POSTGRES_PASSWORD);
  assert.match(env.AK_PG_PORT, /^[1-9][0-9]{0,4}$/);
  const { default: pg } = await import('pg');
  const { Kysely, PostgresDialect, sql } = await import('kysely');
  const { ISSUER, PROFILE_ID, testIdentity, issue } = await import('./host/test/idp.mjs');
  const pools = [];
  function connect(user, password, database = env.AK_PG_DATABASE) {
    const pool = new pg.Pool({ host: env.AK_PG_HOST, port: Number(env.AK_PG_PORT),
      user, password, database });
    const db = new Kysely({ dialect: new PostgresDialect({ pool }) });
    // Project's harness closes its own application and worker pools.
    if (database === env.AK_PG_DATABASE || user === env.AK_PG_USER) pools.push(db);
    return db;
  }
  const owner = connect(env.AK_PG_USER, env.AK_PG_PASSWORD);
  async function login(name, database) {
    const password = crypto.randomUUID();
    await sql`CREATE ROLE ${sql.id(name)} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD ${sql.lit(password)}`.execute(owner);
    return () => connect(name, password, database);
  }
  let app;
  try {
    // A different database in the same disposable cluster. No shared policy,
    // cursor, receipt or outbox tables, even when IDs coincide.
    const { projectCases } = await import('./host/test/project-cases.mjs');
    await sql`CREATE DATABASE project_consumer TEMPLATE template0`.execute(owner);
    await projectCases({
      owner: connect(env.AK_PG_USER, env.AK_PG_PASSWORD, 'project_consumer'),
      writer: await login('project_writer', 'project_consumer'),
      worker: await login('project_worker', 'project_consumer'),
      previous: JSON.parse(readFileSync(new URL('./previous.json', import.meta.url))),
    });
    const writer = await login('ticket_writer');
    const worker = await login('ticket_worker');
    await installTicketReads(owner, 'ticket_writer');
    await installTicketWrites(owner, 'ticket_writer', 'ticket_worker');
    await owner.insertInto('ticket_policy').values({ tenant_id: 'org-a', policy_digest: compiled.policyRef.digest,
      catalog_digest: compiled.catalogRef.digest, contract_version: def.version }).execute();
    await sql`INSERT INTO ticket_readers (tenant_id,principal_id,active,member,read_scope,kind,roles,write_scope,write_status)
      VALUES ('org-a','staff',true,true,true,'human','{agent}',true,true)`.execute(owner);
    await sql`INSERT INTO tickets (tenant_id,id,owner_id,assignee_id,restricted,title,status)
      VALUES ('org-a','one','other','staff',false,'Repair','open'),
             ('org-a','two','staff','other',false,'Other','open'),
             ('org-a','three','staff','staff',true,'Restricted','open'),
             ('org-b','four','staff','staff',false,'Foreign','open')`.execute(owner);

    const delivery = await openTicketDelivery(worker());
    const inspected = [];
    app = await createPgTicketHost({ db: writer(), identity: testIdentity(), corpusLanguage: 'en', writes: true,
      bindings: [{ verified: { profileId: PROFILE_ID, issuer: ISSUER, subject: 'staff' },
        principalId: 'staff', tenantId: 'org-a' }],
      provider: { async anonymizeText(text) {
        inspected.push(text);
        return { ok: true, value: { entitiesDetected: 0, anonymizedText: text } };
      } },
    });
    const base = await app.listen();
    const headers = { authorization: 'Bearer ' + await issue('staff') };
    const examples = JSON.parse(readFileSync(new URL('./ticket-examples.json', import.meta.url)));
    assert.equal(examples.length, 4);
    const [detailExample, listExample, patchExample, resultExample] = examples;
    async function request(path, status, body, etag = null) {
      const response = await fetch(base + '/v1/' + path, body ? { method: 'PATCH',
        headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) } : { headers });
      assert.equal(response.status, status, path);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('etag'), etag, path);
      const result = await response.json();
      if (status !== 200) assert.deepEqual(Object.keys(result).sort(), ['code', 'correlationId']);
      return result;
    }
    const item = { id: 'one', title: 'Repair', status: 'open' };
    assert.deepEqual(detailExample, item);
    assert.deepEqual(listExample, { items: [item] });
    assert.deepEqual(await request('tickets/one', 200, undefined, '"1"'), item);
    assert.deepEqual(await request('tickets', 200), { items: [item] });
    assert.equal((await request('tickets?limit=0', 400)).code, 'bad_request');
    for (const key of ['two', 'three', 'four']) {
      assert.equal((await request('tickets/' + key, 404)).code, 'not_found');
    }
    await request('tickets/one', 404, { operationId: 'blocked', expectedVersion: '1', patch: { title: 'Denied' } });
    const update = { operationId: 'change', expectedVersion: '1', patch: { status: 'resolved' } };
    assert.deepEqual(patchExample, update);
    const result = await request('tickets/one', 200, update, '"2"');
    // The published example uses a fixed UTC time. Everything else must match on the wire.
    const iso = value => assert.equal(new Date(value).toISOString(), value);
    iso(result.receipt.committedAt);
    iso(resultExample.receipt.committedAt);
    assert.deepEqual(result, { ...resultExample, receipt: {
      ...resultExample.receipt, committedAt: result.receipt.committedAt,
    } });
    assert.deepEqual(result.item, { ...item, status: 'resolved' });
    assert.equal(result.receipt.resourceVersion, '2');
    for (const path of ['operations/change', 'operations?operationId=change']) {
      assert.deepEqual(await request(path, 200), { receipt: result.receipt });
    }
    assert.deepEqual(inspected, ['Repair', 'Repair', 'Repair']);
    assert.deepEqual((await request('tickets/one', 200, update, '"2"')).receipt, result.receipt);
    assert.equal((await request('tickets/one', 409, { ...update, patch: { status: 'closed' } })).code,
      'operation_conflict');
    assert.equal((await request('tickets/one', 409, { ...update, operationId: 'stale' })).code,
      'version_conflict');
    const rows = await owner.selectFrom('operation_receipts').selectAll().execute();
    assert.equal(rows.length, 1);
    const sent = [];
    const send = () => delivery.deliverSuccess({ leaseMs: 5000, deliveryTimeoutMs: 1000, maxAttempts: 3, delayMs: 1,
      sink: { async deliver(event) { sent.push(event.eventId); return { status: 'delivered' }; } } });
    assert.equal((await send()).result, 'delivered');
    assert.equal(await send(), undefined);
    assert.deepEqual(sent, [rows[0].event_id]);
    const denied = await owner.selectFrom('ticket_decisions').select('decision').where('operation', '=', 'field_deny').execute();
    assert.deepEqual(denied, [{ decision: 'deny' }]);
  } finally {
    try { await app?.close(); } finally { await Promise.all(pools.map(db => db.destroy())); }
  }
}

if (process.argv.includes('--postgres')) await exercise();
