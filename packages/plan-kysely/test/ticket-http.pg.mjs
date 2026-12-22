// V2-07. The owner changes synthetic fixtures only. HTTP uses an RLS-bound role.
import { before, after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { bindings, openTicketPg, seedTicketPg } from './ticket-http-fixture.mjs';
import { createPgTicketHost } from '../../../examples/reference-host/src/ticket-detail/pg-host.mjs';
import { testIdentity, issue } from '../../../examples/reference-host/test/idp.mjs';

const clean = text => ({ ok: true, value: { entitiesDetected: 0, anonymizedText: text } });
let owner, db, host, url, token, inspect, calls, trace, offset, elapsed;
const admin = statement => sql.raw(statement).execute(owner);
const count = async table => Number((await owner.selectFrom(table).select(eb => eb.fn.countAll().as('n')).executeTakeFirst()).n);

before(async () => {
  ({ owner, db } = await openTicketPg(text => trace?.(text)));
  await admin('CREATE FUNCTION ignore_decision() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$');
  host = await createPgTicketHost({
    db, bindings, identity: { ...testIdentity(), now: () => new Date(Date.now() + offset) }, corpusLanguage: 'en',
    monotonicNow: () => elapsed ?? performance.now(),
    provider: { anonymizeText(text, signal) { calls.push(text); return inspect(text, signal); } },
  });
  url = await host.listen() + '/v1/tickets';
  token = await issue('staff');
});
after(async () => { await host?.close(); await db?.destroy(); await owner?.destroy(); });

beforeEach(async () => {
  calls = [];
  inspect = clean;
  offset = 0;
  elapsed = undefined;
  trace = undefined;
  await seedTicketPg(owner);
});

const get = (suffix = '', credential = token) => fetch(url + suffix, { headers: { authorization: 'Bearer ' + credential } });
async function ok(suffix) {
  const r = await get(suffix);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  return r.text();
}
async function refused(suffix, status, code, credential) {
  const r = await get(suffix, credential);
  assert.equal(r.status, status);
  const body = await r.json();
  assert.deepEqual(Object.keys(body).sort(), ['code', 'correlationId']);
  if (code) assert.equal(body.code, code);
}
const cursor = async () => JSON.parse(await ok('?limit=1')).nextCursor;

test('I02/I04: every page matches the ordered authorized detail bytes, including hidden boundaries and NULL', async () => {
  const details = [];
  for (let n = 0; n <= 7; n++) {
    const suffix = '/ticket-' + n;
    if ([1, 4].includes(n)) details.push(await ok(suffix));
    else await refused(suffix, 404);
  }
  assert.deepEqual(details, ['{"id":"ticket-1","title":"Repair ticket 1","status":"open"}',
    '{"id":"ticket-4","title":"Repair ticket 4","status":"resolved"}']);
  calls = [];
  const first = await ok('?limit=1');
  const next = JSON.parse(first).nextCursor;
  assert.match(next, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(first, '{"items":[' + details[0] + '],"nextCursor":"' + next + '"}');
  assert.equal(await ok('?limit=1&cursor=' + next), '{"items":[' + details[1] + ']}');
  assert.deepEqual(calls, ['Repair ticket 1', 'Repair ticket 4']);
  assert.equal(await ok(''), '{"items":[' + details.join(',') + ']}');
  assert.equal(await count('ticket_decisions'), 11);
  assert.equal(await count('list_cursors'), 1);
});

test('I02: canonical query only, filter before LIMIT, authorized empty and default/maximum boundaries', async () => {
  for (const bad of ['limit=0','limit=01','limit=51','limit=1&limit=2','status=open&status=open',
    'status=pending','sort=title','channel=http','cursor=x&cursor=y']) await refused('?' + bad, 400);
  assert.equal(await ok('?status=closed'), '{"items":[]}');
  assert.equal(await ok('?status=resolved&limit=1'), '{"items":[{"id":"ticket-4","title":"Repair ticket 4","status":"resolved"}]}');
  await admin(`INSERT INTO tickets(tenant_id,id,owner_id,assignee_id,restricted,title,status)
    SELECT 'org-a','x-'||n,'other','staff',false,'Maintenance','open' FROM generate_series(10,58) AS n`);
  const standard = JSON.parse(await ok(''));
  assert.equal(standard.items.length, 20);
  const max = JSON.parse(await ok('?limit=50'));
  assert.equal(max.items.length, 50);
  const end = JSON.parse(await ok('?cursor=' + max.nextCursor));
  assert.deepEqual(end, { items: [{ id: 'x-58', title: 'Maintenance', status: 'open' }] });
  const filtered = JSON.parse(await ok('?limit=50&status=open'));
  assert.equal(filtered.items.length, 50);
  assert.equal(Object.hasOwn(filtered, 'nextCursor'), false);
});

test('I04: every cursor has exactly the requested lifetime on the database clock', async () => {
  for (let i = 0; i < 20; i++) await cursor();
  const result = await admin(`select count(*)::int as issued,
    bool_and(expires_at - issued_at = interval '5 minutes') as exact from list_cursors`);
  assert.deepEqual(result.rows, [{ issued: 20, exact: true }]);
});

test('I04: cursor lifetime and binding, changed filters, another reader, prior versions', async () => {
  const next = await cursor();
  const suffix = '?cursor=' + next;
  const r = await admin(`select position, expires_at-issued_at <= interval '5 minutes' as bounded from list_cursors`);
  assert.deepEqual(r.rows, [{ position: 'ticket-1', bounded: true }]);
  await refused('?cursor=old', 400, 'invalid_cursor');
  await refused(suffix + '&status=open', 400, 'invalid_cursor');
  await refused(suffix, 400, 'invalid_cursor', await issue('other'));
  await refused(suffix, 403, 'forbidden', await issue('outsider'));
  assert.equal(JSON.parse(await ok(suffix)).items[0].id, 'ticket-4');
  for (const change of [
    "UPDATE ticket_readers SET roles='{agent}' WHERE principal_id='staff'",
    'UPDATE ticket_policy SET policy_digest=policy_digest',
    "UPDATE list_cursors SET expires_at=clock_timestamp()",
    "UPDATE list_cursors SET sort='title'",
    "UPDATE list_cursors SET action='update'",
    "UPDATE list_cursors SET policy_revision=policy_revision+1",
    "UPDATE list_cursors SET filter_key='old-contract'",
    "UPDATE list_cursors SET tenant_id='org-b'",
  ]) {
    const current = '?cursor=' + await cursor();
    await admin(change);
    await refused(current, 400, 'invalid_cursor');
  }
});

test('R-43: keep unmatched continuations, forget only the rejected handle', async () => {
  const first = '?cursor=' + await cursor();
  const second = '?cursor=' + await cursor();
  await refused(first + '&status=open', 400, 'invalid_cursor');
  await refused(first, 400, 'invalid_cursor', await issue('other'));
  assert.equal(await count('list_cursors'), 2);
  await admin("UPDATE list_cursors SET sort='title'");
  await refused(first, 400, 'invalid_cursor');
  assert.equal(await count('list_cursors'), 1);
  await refused(first, 400, 'invalid_cursor');
  assert.equal(await count('list_cursors'), 1);
  await refused(second, 400, 'invalid_cursor');
  assert.equal(await count('list_cursors'), 0);
});

test('I10: check current authority before cursor lookup, including a valid but revoked role', async () => {
  const suffix = '?cursor=' + await cursor();
  await admin("UPDATE ticket_readers SET roles='{}' WHERE principal_id='staff'");
  const reads = [];
  trace = text => reads.push(text);
  await refused(suffix, 403, 'forbidden');
  await refused('?cursor=unknown', 403, 'forbidden');
  await refused('', 403, 'forbidden');
  await refused('/ticket-1', 404);
  assert.equal(reads.some(s => s.includes('list_cursors')), false);
  await admin("UPDATE ticket_readers SET roles='{agent}',read_scope=false WHERE principal_id='staff'");
  await refused(suffix, 403, 'forbidden', await issue('staff', { claims: { scope: 'tickets:read' } }));
  assert.equal(reads.some(s => s.includes('list_cursors')), false);
});

test('Bearer only, HTTP and direct, no legacy session or expired credential', async () => {
  for (const claims of [{ act: { sub: 'other' } }, { ak_ch: ['mcp'] }, { exp: 1 }]) {
    await refused('', 401, undefined, await issue('staff', { claims }));
  }
  assert.equal((await fetch(url, { headers: { cookie: 'session=staff' } })).status, 401);
  await host.revoke(token);
  await refused('', 401);
  assert.equal(await count('ticket_decisions'), 0);
});

const extra = () => admin(`INSERT INTO tickets(tenant_id,id,owner_id,assignee_id,restricted,title,status)
  VALUES ('org-a','ticket-8','staff','staff',false,'Another ticket','open')`);

for (const [label, result] of [
  ['blocked', () => ({ ok: true, value: { entitiesDetected: 1, anonymizedText: 'hidden' } })],
  ['outage', () => ({ ok: false })], ['malformed', () => ({ ok: true, value: {} })],
  ['deadline', () => new Promise(() => {})],
]) test('I10: second item ' + label + ' discards the whole page and continuation', async () => {
  await extra();
  inspect = text => calls.length === 1 ? clean(text) : result();
  await refused('?limit=2', 503, 'unavailable');
  assert.equal(calls.length, 2);
  assert.equal(await count('list_cursors'), 0);
  assert.deepEqual(await owner.selectFrom('ticket_decisions').select('decision').execute(), [{ decision: 'error' }]);
});

for (const [label, change, status] of [
  ['scope', () => admin('UPDATE ticket_readers SET read_scope=false'), 403],
  ['membership', () => admin('UPDATE ticket_readers SET member=false'), 403],
  ['policy', () => admin("UPDATE ticket_policy SET policy_digest='stale'"), 403],
  ['title', () => admin("UPDATE tickets SET title='Changed' WHERE id='ticket-1'"), 503],
  ['lookahead', () => admin("UPDATE tickets SET restricted=true WHERE id='ticket-4'"), 503],
  ['new match', () => admin("UPDATE tickets SET assignee_id='staff' WHERE id='ticket-0'"), 503],
  ['expiry', () => { offset = 3700000; }, 401],
  ['revocation', () => host.revoke(token), 401],
]) test('I10: ' + label + ' changes during DLP', async () => {
  inspect = async text => { await change(); return clean(text); };
  await refused('?limit=1', status);
  assert.equal(await count('list_cursors'), 0);
  assert.equal((await owner.selectFrom('ticket_decisions').selectAll().where('decision','=','allow').execute()).length, 0);
});

// A separate connection changes and restores the same facts while the scan
// is pending. The old epoch/version must still withhold the response.
for (const [label, change, listStatus] of [
  ['membership', "UPDATE ticket_readers SET member=false WHERE principal_id='staff'; UPDATE ticket_readers SET member=true WHERE principal_id='staff'", 403],
  ['assignment', "UPDATE tickets SET assignee_id='other' WHERE id='ticket-1'; UPDATE tickets SET assignee_id='staff' WHERE id='ticket-1'", 503],
]) {
  for (const [suffix, status] of [['/ticket-1', 404], ['?limit=1', listStatus]]) {
    test('V2-15 / I10: ' + label + ' restored during scan still invalidates ' + suffix, async () => {
      inspect = async text => {
        inspect = clean;
        await admin(change);
        return clean(text);
      };
      await refused(suffix, status);
      assert.equal(calls.length, 1);
      assert.equal(await count('list_cursors'), 0);
      assert.deepEqual(await owner.selectFrom('ticket_decisions').select('decision').execute(),
        [{ decision: status === 503 ? 'error' : 'deny' }]);
      const fresh = JSON.parse(await ok(suffix));
      assert.equal((fresh.items?.[0] ?? fresh).id, 'ticket-1');
    });
  }
}

for (const phase of ['selection', 'scan', 'page recheck', 'final authority check']) {
  test('I10: list deadline during ' + phase + ' leaves no cursor or allow decision', async () => {
    // Advance only the Gateway clock. The abort timer has not fired.
    elapsed = 0;
    let pages = 0, issued = false, audited = false, lateTransactions = 0;
    inspect = text => {
      if (phase === 'scan') elapsed = 5000;
      return clean(text);
    };
    trace = text => {
      if (elapsed === 5000 && /^begin/i.test(text)) lateTransactions++;
      if (text.includes('from "tickets"')) {
        pages++;
        if ((pages === 1 && phase === 'selection') || (pages === 2 && phase === 'page recheck')) elapsed = 5000;
      }
      if (text.includes('insert into "list_cursors"')) issued = true;
      if (text.includes('insert into "ticket_decisions"')) audited = true;
      if (audited && text.includes('from "ticket_readers"') && phase === 'final authority check') elapsed = 5000;
    };
    await refused('?limit=1', 503, 'unavailable');
    assert.equal(elapsed, 5000);
    assert.deepEqual({ cursors: await count('list_cursors'), decisions: await count('ticket_decisions') },
      { cursors: 0, decisions: 0 });
    assert.equal(issued, phase === 'final authority check');
    assert.equal(lateTransactions, 0);
  });
}

// REL-13. Observe the committed decision from a separate connection.
async function detailFailure(status, expected) {
  const response = await get('/ticket-1');
  assert.equal(response.status, status);
  assert.equal(response.headers.has('etag'), false);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  assert.deepEqual(Object.keys(body).sort(), ['code', 'correlationId']);
  assert.equal(body.code, status === 401 ? 'unauthenticated' : 'unavailable');
  const rows = await owner.selectFrom('ticket_decisions')
    .select(['correlation_id', 'tenant_id', 'operation', 'resource_id', 'decision']).execute();
  assert.deepEqual(rows, expected.map(decision => ({
    correlation_id: body.correlationId, tenant_id: 'org-a', operation: 'read', resource_id: 'ticket-1', decision,
  })));
}

for (const [label, change] of [
  ['revocation', () => host.revoke(token)],
  ['expiry', () => { offset = 3700000; }],
]) test('REL-13 R-09: ' + label + ' during detail inspection records one error', async () => {
  inspect = async text => { await change(); return clean(text); };
  await detailFailure(401, ['error']);
  await refused('/ticket-1', 401);
  assert.equal(await count('ticket_decisions'), 1);
  assert.equal(calls.length, 1);
});

const decisionInsert = text => text.includes('insert into "ticket_decisions"');
for (const [label, change, status] of [
  ['row version', () => admin("UPDATE tickets SET restricted=true WHERE id='ticket-1'"), 503],
  ['membership', () => admin("UPDATE ticket_readers SET member=false WHERE principal_id='staff'"), 503],
  ['revocation', () => host.revoke(token), 401],
  ['revocation and row change', async () => {
    await admin("UPDATE tickets SET restricted=true WHERE id='ticket-1'");
    await host.revoke(token);
  }, 401],
  ['revocation at deadline', async () => { await host.revoke(token); elapsed = 5000; }, 503],
  ['expiry', () => { offset = 3700000; }, 401],
  ['deadline', () => { elapsed = 5000; }, 503],
]) test('REL-13 R-08: late ' + label + ' replaces rolled-back detail allow with one error', async () => {
  elapsed = 0;
  const steps = [];
  trace = text => {
    if (decisionInsert(text)) {
      steps.push('insert');
      if (steps.length === 1) return change();
    } else if (steps.length && /^(rollback|commit)$/i.test(text)) steps.push(text.toLowerCase());
  };
  await detailFailure(status, ['error']);
  assert.deepEqual(steps, ['insert', 'rollback', 'insert', 'commit']);
  assert.equal(calls.length, 1);
});

test('REL-13 R-08: a host cannot borrow an outer transaction for its detail audit', async () => {
  await db.transaction().execute(tx => assert.rejects(
    createPgTicketHost({ db: tx, bindings, identity: testIdentity(), corpusLanguage: 'en' }),
    /requires a pool/,
  ));
});

test('REL-13 R-08: an unconfirmed rollback cannot start a second audit', async () => {
  let inserts = 0, interrupted = false;
  trace = text => {
    if (decisionInsert(text) && ++inserts === 1) return admin("UPDATE tickets SET restricted=true WHERE id='ticket-1'");
    if (inserts && text.toLowerCase() === 'rollback') {
      interrupted = true;
      throw new Error('Rollback acknowledgement lost');
    }
  };
  await detailFailure(503, []);
  assert.equal(interrupted, true);
  assert.equal(inserts, 1);
});

test('REL-13 R-08: no second decision after a lost commit acknowledgement', async () => {
  let inserts = 0;
  trace = text => {
    if (decisionInsert(text)) inserts++;
    if (inserts && text.toLowerCase() === 'commit') throw new Error('Acknowledgement lost');
  };
  await detailFailure(503, ['allow']);
  assert.equal(inserts, 1);
});

test('REL-13 R-08: a missing error insert fails closed without another retry', async () => {
  await admin(`CREATE TRIGGER ignore_error BEFORE INSERT ON ticket_decisions
    FOR EACH ROW WHEN (NEW.decision='error') EXECUTE FUNCTION ignore_decision()`);
  let inserts = 0;
  try {
    trace = text => {
      if (decisionInsert(text) && ++inserts === 1) return admin("UPDATE tickets SET restricted=true WHERE id='ticket-1'");
    };
    await detailFailure(503, []);
    assert.equal(inserts, 2);
  } finally { await admin('DROP TRIGGER ignore_error ON ticket_decisions'); }
});

test('I10: silent decision failure rolls back cursor issuance', async () => {
  await admin(`CREATE TRIGGER ignore BEFORE INSERT ON ticket_decisions FOR EACH ROW EXECUTE FUNCTION ignore_decision()`);
  try {
    await refused('?limit=1', 503);
    assert.equal(await count('list_cursors'), 0);
    assert.equal(await count('ticket_decisions'), 0);
  } finally { await admin('DROP TRIGGER ignore ON ticket_decisions'); }
  await cursor();
  assert.equal(await count('list_cursors'), 1);
  assert.equal(await count('ticket_decisions'), 1);
});

test('I10: a row changing during the audit invalidates the pending page and cursor', async () => {
  trace = text => {
    if (text.includes('insert into "ticket_decisions"')) return admin("UPDATE tickets SET restricted=true WHERE id='ticket-1'");
  };
  await refused('?limit=1', 503);
  assert.equal(await count('list_cursors'), 0);
  assert.equal(await count('ticket_decisions'), 0);
});

test('I10: fixed output scan vetoes the page before the additional detector', async () => {
  await admin("UPDATE tickets SET title='example@example.com' WHERE id='ticket-1'");
  await refused('?limit=1', 503);
  assert.deepEqual(calls, []);
  assert.equal(await count('list_cursors'), 0);
});

test('I04: continuation expiring mid-page cannot issue a successor', async () => {
  await extra();
  const suffix = '?limit=1&cursor=' + await cursor();
  inspect = async text => { await admin('UPDATE list_cursors SET expires_at=clock_timestamp()'); return clean(text); };
  await refused(suffix, 503);
  assert.equal(await count('list_cursors'), 0);
  await refused(suffix, 400, 'invalid_cursor');
});

test('I10: ignored cursor insert also rolls back the allow decision', async () => {
  await admin('CREATE TRIGGER skip_cursor BEFORE INSERT ON list_cursors FOR EACH ROW EXECUTE FUNCTION ignore_decision()');
  try {
    await refused('?limit=1', 503);
    assert.equal(await count('list_cursors'), 0);
    assert.equal(await count('ticket_decisions'), 0);
  } finally { await admin('DROP TRIGGER skip_cursor ON list_cursors'); }
});

test('REL-13 R-10: consuming the oldest cursor at 99 and 100, with and without a successor', async () => {
  await admin(`INSERT INTO tickets(tenant_id,id,owner_id,assignee_id,restricted,title,status)
    VALUES ('org-a','x-1','other','staff',false,'Maintenance','open')`);
  const first = await cursor();
  let latest;
  for (let i = 1; i < 99; i++) latest = await cursor();
  const page = handle => ok('?limit=1&cursor=' + handle).then(JSON.parse);
  assert.equal(await count('list_cursors'), 99);
  const middle = await page(first);
  assert.equal(middle.items[0].id, 'ticket-4');
  assert.equal(await count('list_cursors'), 100);
  assert.equal(JSON.parse(await ok('?cursor=' + first)).items.length, 2);
  const repeated = await page(first);
  assert.deepEqual(repeated.items, middle.items);
  assert.equal(await count('list_cursors'), 100);
  await refused('?cursor=' + first, 400, 'invalid_cursor');
  assert.deepEqual((await page(latest)).items, middle.items);
  for (const handle of [middle.nextCursor, repeated.nextCursor]) {
    assert.deepEqual(await page(handle), { items: [{ id: 'x-1', title: 'Maintenance', status: 'open' }] });
  }
  assert.equal(await count('list_cursors'), 100);
});

test('REL-13 R-10: deletion during audit still cancels continuation and rolls back issuance', async () => {
  await admin(`INSERT INTO tickets(tenant_id,id,owner_id,assignee_id,restricted,title,status)
    VALUES ('org-a','x-1','other','staff',false,'Maintenance','open')`);
  const first = await cursor();
  trace = text => {
    if (text.includes('insert into "ticket_decisions"')) return admin('DELETE FROM list_cursors');
  };
  await refused('?limit=1&cursor=' + first, 503);
  assert.equal(await count('list_cursors'), 0);
  assert.equal(await count('ticket_decisions'), 1);
});

test('REL-13 R-13: a NULL version after startup cannot authorize detail, a page or lookahead', async () => {
  await admin('ALTER TABLE tickets ALTER COLUMN version DROP NOT NULL');
  try {
    await admin(`INSERT INTO tickets(tenant_id,id,version,owner_id,assignee_id,restricted,title,status)
      VALUES ('org-a','ticket-2a',NULL,'other','staff',false,'Maintenance','open')`);
    await refused('/ticket-2a', 503, 'unavailable');
    await refused('?limit=1', 503, 'unavailable');
    await refused('?limit=3', 503, 'unavailable');
    assert.deepEqual(calls, []);
    assert.equal(await count('list_cursors'), 0);
    const decisions = await owner.selectFrom('ticket_decisions').select(['decision', 'resource_version']).execute();
    assert.deepEqual(decisions, Array(3).fill({ decision: 'error', resource_version: null }));
  } finally {
    await admin("DELETE FROM tickets WHERE id='ticket-2a'; ALTER TABLE tickets ALTER COLUMN version SET NOT NULL");
  }
  await ok('/ticket-1');
});

for (const table of ['revoked_credentials', 'ticket_readers']) {
  test('REL-13 R-14: authentication storage failure returns 503 before admission for ' + table, async () => {
    trace = text => {
      if (text.includes('from "' + table + '"')) throw new Error('synthetic dependency outage');
    };
    for (const path of ['', '/ticket-1']) await refused(path, 503, 'unavailable');
    assert.equal(await count('ticket_decisions'), 0);
    assert.deepEqual(calls, []);
  });
}

for (const [label, lose] of [['revocation', () => host.revoke(token)], ['expiry', () => { offset = 3700000; }]]) {
  for (const phase of ['scan', 'audit']) {
    test('REL-13 R-14: list ' + label + ' during ' + phase + ' records one error and no cursor', async () => {
      if (phase === 'scan') inspect = async text => { await lose(); return clean(text); };
      else trace = text => {
        if (text.includes('insert into "ticket_decisions"')) {
          trace = undefined;
          return lose();
        }
      };
      const response = await get('?limit=1');
      assert.equal(response.status, 401);
      const { correlationId, code } = await response.json();
      assert.equal(code, 'unauthenticated');
      assert.deepEqual(await owner.selectFrom('ticket_decisions').select(['correlation_id', 'operation', 'decision']).execute(),
        [{ correlation_id: correlationId, operation: 'list', decision: 'error' }]);
      assert.equal(await count('list_cursors'), 0);
      await refused('', 401);
      assert.equal(await count('ticket_decisions'), 1);
    });
  }
}

for (const change of ['row', 'continuation']) {
  test('R-42: late revocation and changed ' + change + ' replace only a rolled-back allow', async () => {
    await extra();
    const suffix = change === 'row' ? '?limit=1' : '?limit=1&cursor=' + await cursor();
    const steps = [];
    trace = async text => {
      if (decisionInsert(text)) {
        steps.push('insert');
        if (steps.length === 1) {
          await admin(change === 'row' ? "UPDATE tickets SET restricted=true WHERE id='ticket-1'" : 'DELETE FROM list_cursors');
          await host.revoke(token);
        }
      } else if (steps.length && /^(rollback|commit)$/i.test(text)) steps.push(text.toLowerCase());
    };
    const response = await get(suffix);
    assert.equal(response.status, 401);
    const { correlationId, code } = await response.json();
    assert.equal(code, 'unauthenticated');
    assert.deepEqual(steps, ['insert', 'rollback', 'insert', 'commit']);
    assert.deepEqual(await owner.selectFrom('ticket_decisions').select(['operation', 'decision'])
      .where('correlation_id', '=', correlationId).execute(), [{ operation: 'list', decision: 'error' }]);
    assert.equal(await count('list_cursors'), 0);
  });
}
