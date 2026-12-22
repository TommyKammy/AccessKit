// ADR-063 / V2-06. The independent oracle describes HTTP bytes, not implementation DTOs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { readDocument } from '../src/policy.mjs';
import { checkContract, openDetailStore } from '../src/ticket-detail/store.mjs';
import { createTicketDetailHost } from '../src/ticket-detail/host.mjs';
import { fixture } from './detail-fixture.mjs';
import { tokenFor, testIdentity, issue, PROFILE_ID, ISSUER } from './idp.mjs';

const clean = text => ({ ok: true, value: { entitiesDetected: 0, anonymizedText: text } });
const decisions = f => f.db.prepare('SELECT decision FROM ticket_read_decisions ORDER BY rowid').all().map(r => r.decision);
async function setup(t, inspect = clean, identity) {
  const f = await fixture({ anonymizeText: inspect }, identity);
  t.after(f.close);
  return f;
}
async function refused(response, status) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.has('etag'), false);
  const body = await response.json();
  assert.deepEqual(Object.keys(body).sort(), ['code', 'correlationId']);
  assert.equal(body.code, { 401: 'unauthenticated', 404: 'not_found', 503: 'unavailable' }[status]);
}
async function allowed(response, n) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('etag'), '"1"');
  const expected = JSON.stringify({ id: 'ticket-' + n, title: 'Repair ticket ' + n, status: 'open' });
  assert.equal(Buffer.from(await response.arrayBuffer()).equals(Buffer.from(expected)), true);
}

test('V2-06 / GET: separate owner, assignment, mandatory deny, tenant, missing and unassigned', async t => {
  let calls = 0;
  const f = await setup(t, text => { calls++; return clean(text); });
  for (const n of [1, 4]) await allowed(await f.get(n), n);
  for (const n of [2, 3, 5, 6, 7]) await refused(await f.get(n), 404);
  f.directory.update('staff', { roles: [] });
  await refused(await f.get(1), 404);
  assert.equal(calls, 2);
  assert.deepEqual(decisions(f), ['allow', 'allow', ...Array(6).fill('deny')]);
  for (const table of ['operation_receipts', 'audit_outbox']) {
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n, 0n);
  }
  assert.equal(f.db.prepare('SELECT MAX(version) AS v FROM tickets').get().v, 1n);
  const events = f.db.prepare('SELECT * FROM ticket_read_decisions').all();
  assert.equal(events.some(e => Object.values(e).some(v => typeof v === 'string' &&
    (v.includes('Repair ticket') || v.includes('Not in the response') || v.includes(f.token)))), false);
});

test('V2-06 / GET: only bound human with host scope, direct HTTP, no fallback', async t => {
  let calls = 0;
  const f = await setup(t, text => { calls++; return clean(text); });
  for (const id of ['service', 'unscoped', 'outsider']) {
    await refused(await f.get(1, await tokenFor(f.directory, id)), 404);
  }
  const subject = 'bound-agent';
  f.directory.bindIdentity({ profileId: PROFILE_ID, issuer: ISSUER, subject }, 'staff');
  for (const claims of [{ act: { sub: 'delegate' } }, { ak_ch: ['mcp'] }, { exp: 1 }]) {
    await refused(await f.get(1, await issue(subject, { claims })), 401);
  }
  const session = f.directory.createSession('staff');
  await refused(await f.get(1, session), 401);
  assert.equal((await fetch(f.base + '/v1/tickets')).status, 404);
  assert.equal((await fetch(f.base + '/v1/tickets/ticket-1', { method: 'PATCH' })).status, 405);
  assert.equal(calls, 0);
});

test('V2-06 / fixed DLP precedes Presidio, detected writable title is never replaced', async t => {
  let calls = 0;
  const f = await setup(t, () => { calls++; return { ok: true, value: { entitiesDetected: 1, anonymizedText: 'hidden' } }; });
  await refused(await f.get(8), 404);
  assert.equal(calls, 0);
  await refused(await f.get(9), 404);
  assert.equal(calls, 1);
  assert.deepEqual(decisions(f), ['deny', 'deny']);
});

test('V2-06 / missing, failed, malformed, inconsistent and unresponsive provider refuse with 503', async t => {
  const missing = await fixture(undefined);
  t.after(missing.close);
  await refused(await missing.get(1), 503);
  const replies = [
    () => { throw new Error('provider unavailable'); },
    () => ({ ok: false }), () => ({ ok: true, value: {} }),
    () => clean('unexpected'), () => new Promise(() => {}),
  ];
  const f = await setup(t, () => replies.shift()());
  for (let i = 0; i < 5; i++) await refused(await f.get(1), 503);
  assert.deepEqual(decisions(f), Array(5).fill('error'));
});

for (const [label, mutate] of [
  ['membership', f => f.directory.update('staff', { membershipActive: false })],
  ['role', f => f.directory.update('staff', { roles: [] })],
  ['scope', f => f.db.exec("DELETE FROM ticket_read_scopes WHERE principal_id='staff'")],
  ['policy', f => f.db.exec("UPDATE tenants SET policy_epoch=policy_epoch+1 WHERE tenant_id='org-a'")],
  ['assignment', f => f.db.exec("UPDATE tickets SET version=version+1,assignee_id='other' WHERE id='ticket-1'")],
  ['restriction', f => f.db.exec("UPDATE tickets SET version=version+1,restricted=1 WHERE id='ticket-1'")],
  ['title', f => f.db.exec("UPDATE tickets SET version=version+1,title='Changed' WHERE id='ticket-1'")],
]) {
  test('V2-06 / discard sealed result on concurrent change: ' + label, async t => {
    const f = await setup(t, text => { mutate(f); return clean(text); });
    await refused(await f.get(1), 404);
    assert.deepEqual(decisions(f), ['deny']);
  });
}

test('V2-06 / credential revoked during inspection is also refused at the next admission', async t => {
  let calls = 0;
  const f = await setup(t, text => { calls++; f.revoke(f.token); return clean(text); });
  await refused(await f.get(1), 401);
  await refused(await f.get(1), 401);
  assert.equal(calls, 1);
  assert.deepEqual(decisions(f), ['error']);
});

test('V2-06 / missing scope cannot be replaced by JWT claims even on an assigned row', async t => {
  const f = await setup(t);
  f.db.exec("UPDATE tickets SET version=version+1, assignee_id='unscoped' WHERE id='ticket-1'");
  const subject = 'no-host-grants';
  f.directory.bindIdentity({ profileId: PROFILE_ID, issuer: ISSUER, subject }, 'unscoped');
  await refused(await f.get(1, await issue(subject, { claims: { scope: 'tickets:read', roles: ['agent'] } })), 404);
  assert.deepEqual(decisions(f), ['deny']);
});

test('V2-06 / expiration during DLP withholds bytes and records no allow', async t => {
  let offset = 0;
  const f = await setup(t, text => { offset = 7200000; return clean(text); },
    { ...testIdentity(), now: () => new Date(Date.now() + offset) });
  await refused(await f.get(1), 401);
  assert.deepEqual(decisions(f), ['error']);
});

test('REL-13 R-08: SQLite records only the error when the deadline passes after the insert', async t => {
  const f = await setup(t);
  const store = openDetailStore(f.db.location());
  try {
    const principal = f.directory.snapshotOf('staff', 'org-a');
    let checks = 0;
    const status = store.finish({
      principal, version: '1', id: 'ticket-1', credential: 'fixture', correlationId: 'late',
      requestStatus: code => ++checks === 1 ? code : 503,
    }, 200);
    assert.equal(status, 503);
    assert.equal(checks, 2);
    assert.deepEqual(decisions(f), ['error']);
  } finally { store.close(); }
});

test('V2-06 / audit unavailable never releases success, including a silent failed insert', async t => {
  const f = await setup(t);
  for (const failure of ["RAISE(ABORT,'offline')", "RAISE(ROLLBACK,'offline')", 'RAISE(IGNORE)']) {
    f.db.exec('CREATE TRIGGER offline BEFORE INSERT ON ticket_read_decisions BEGIN SELECT ' + failure + '; END');
    await refused(await f.get(1), 503);
    assert.deepEqual(decisions(f), []);
    f.db.exec('DROP TRIGGER offline');
  }
  await allowed(await f.get(1), 1);
  assert.deepEqual(decisions(f), ['allow']);
});

test('V2-06 / concurrent requests keep their decisions, IDs and bytes separate', async t => {
  const f = await setup(t);
  const replies = await Promise.all([1, 2, 3, 4].map(n => f.get(n)));
  await allowed(replies[0], 1);
  await refused(replies[1], 404);
  await refused(replies[2], 404);
  await allowed(replies[3], 4);
  const rows = f.db.prepare('SELECT resource_id,decision FROM ticket_read_decisions ORDER BY resource_id').all();
  assert.deepEqual(rows.map(r => [r.resource_id, r.decision]), [
    ['ticket-1', 'allow'], ['ticket-2', 'deny'], ['ticket-3', 'deny'], ['ticket-4', 'allow'],
  ]);
});

test('V2-06 / RV-08: early rejection closes a connection with unread body', async t => {
  const f = await setup(t);
  const { hostname, port } = new URL(f.base);
  const response = await new Promise((resolve, reject) => {
    const socket = connect(Number(port), hostname);
    let head = '';
    socket.setTimeout(3000, () => socket.destroy(new Error('Connection left open')));
    socket.on('error', reject);
    socket.on('data', chunk => { head += chunk; });
    socket.on('end', () => resolve(head.split('\r\n\r\n')[0]));
    socket.on('connect', () => socket.write('GET /v1/tickets/ticket-1 HTTP/1.1\r\nHost: ' +
      hostname + ':' + port + '\r\nContent-Length: 500\r\n\r\nx'));
  });
  assert.equal(/^HTTP\/1.1 401 /.test(response), true);
  assert.equal(/connection: close/i.test(response), true);
});

test('V2-06 / startup rejects metadata drift, missing assignment column and other corpora', async t => {
  const def = readDocument(new URL('../config/ticket-detail.generated.json', import.meta.url)).value;
  const catalog = readDocument(new URL('../config/ticket-catalog.json', import.meta.url)).value;
  for (const mutate of [
    d => { delete d.columns[0].sensitivity; },
    d => { d.columns[1].column = 'id'; },
    d => { d.schema.properties.id['x-ak'] = {}; },
    d => { d.schema.properties.title.type = 'integer'; },
    d => { d.schema.properties.status.anyOf[0].const = 'pending'; },
    d => { d.catalog.resourceTypes[0].fields.pop(); },
  ]) {
    const copy = structuredClone(def);
    mutate(copy);
    assert.throws(() => checkContract(copy, catalog), /contract mismatch/);
  }
  assert.throws(() => createTicketDetailHost({ corpusLanguage: 'ja' }), /English/);
  const f = await setup(t);
  f.db.exec('ALTER TABLE tickets RENAME COLUMN assignee_id TO missing_assignment');
  assert.throws(() => openDetailStore(f.db.location()), /column mismatch/);
});

test('V2-06 / shutdown retains decisions and revocation without reopening the legacy route', async t => {
  const f = await setup(t);
  await allowed(await f.get(1), 1);
  f.revoke(f.token);
  await f.stop();
  await assert.rejects(f.get(1));
  const restarted = createTicketDetailHost({
    path: f.db.location(), identity: testIdentity(), corpusLanguage: 'en', provider: { anonymizeText: clean },
  });
  try {
    const base = await restarted.listen();
    const token = await tokenFor(restarted.directory, 'staff');
    const get = id => fetch(base + '/v1/tickets/ticket-' + id, { headers: { authorization: 'Bearer ' + token } });
    await refused(await get(2), 404);
    await allowed(await get(1), 1);
    assert.deepEqual(decisions(f), ['allow', 'deny', 'allow']);
    assert.equal(f.db.prepare('SELECT count(*) n FROM revoked_ticket_credentials').get().n, 1n);
  } finally { await restarted.close(); }
});

test('V2-06 / active policy and trigger checks are required at startup', async t => {
  const f = await setup(t);
  const path = f.db.location();
  await f.stop();
  f.db.exec('BEGIN; UPDATE tenants SET active_policy_id=NULL, active_revision=NULL, policy_epoch=policy_epoch+1');
  f.db.exec('COMMIT');
  assert.throws(() => openDetailStore(path), /policy not active/);
  f.db.exec('DROP TRIGGER tickets_version_forward');
  assert.throws(() => openDetailStore(path), /schema mismatch/);
});

test('REL-14 R-19: a malformed stored ticket is an error, a missing row is still a denial', async t => {
  const f = await setup(t);
  f.db.exec("UPDATE tickets SET version=version+1,title='' WHERE id='ticket-1'");
  await refused(await f.get(1), 503);
  await refused(await f.get(6), 404);
  assert.deepEqual(decisions(f), ['error', 'deny']);
});

test('REL-14 R-23: check the original HTTP target before URL resolution', async t => {
  const f = await setup(t);
  const { hostname, port } = new URL(f.base);
  for (const [target, status] of [
    ['/v1/./tickets/ticket-1', 404], ['/v1/tickets/../tickets/ticket-1', 404],
    ['/v1/%2e/tickets/ticket-1', 404], ['/v1/tickets/ticket-1#', 400],
    ['/v1/tickets/ticket-1?' + 'a'.repeat(2048), 414],
  ]) {
    const response = await new Promise((resolve, reject) => {
      const socket = connect(Number(port), hostname);
      let data = '';
      socket.on('error', reject);
      socket.on('data', chunk => { data += chunk; });
      socket.on('end', () => resolve(data));
      socket.on('connect', () => socket.end('GET ' + target + ' HTTP/1.1\r\nHost: example.test\r\nConnection: close\r\n\r\n'));
    });
    assert.equal(response.split(' ')[1], String(status));
    assert.match(response, /cache-control: no-store/i);
  }
  assert.deepEqual(decisions(f), []);
});
