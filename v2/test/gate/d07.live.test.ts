import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TicketContract } from '../../examples/v2-mvp/src/ticket.contract.js';
import { agent, delegate, failures, limited, manager, startHost, type Route } from './d07-host.js';
import { measureLanguage } from './d07-language.js';
import { measureRoutes, verifyOutage } from './d07-routes.js';
import { TICKETS, type ActorProfile } from './ticket-identities.js';
import { invalidCursorTimes } from './ticket-model.js';

test('D07 admission at expiry and revocation, delegated ceiling and recovery', async (t) => {
  const t0 = 1_800_000_000;
  t.mock.timers.enable({ apis: ['Date'], now: (t0 - 1) * 1000 });
  const revoked = new Map<string, number>();
  let down = false;
  let change: 'active' | 'principal' | 'actor' | 'delegation' | 'policy' = 'active';
  const host = await startHost((ctx, id) => {
    if (down) throw new Error('authority offline');
    if (change === 'principal' && ctx.principal.id === manager.sub) return false;
    if (change === 'actor' && ctx.actor?.id === delegate.act!.sub) return false;
    if (change === 'delegation' && ctx.principal.id === manager.sub && ctx.actor) return false;
    if (change === 'policy') return false;
    return ctx.tenantId === 'tenant-alpha' && ctx.policyVersion === TicketContract.version &&
      Date.now() / 1000 < (revoked.get(id) ?? Infinity);
  });
  t.after(() => host.close());
  const { invoke, issue, meter, pool } = host;
  const cases: { route: Route; expiry: boolean; auth: Awaited<ReturnType<typeof issue>> }[] = [];
  for (const [route, profile] of [['httpRead', agent], ['mcpRead', delegate]] as const) {
    for (const expiry of [true, false]) {
      const auth = await issue(profile, expiry ? '1s' : '10m');
      if (!expiry) revoked.set(auth.id, t0);
      cases.push({ route, expiry, auth });
    }
  }
  const matrix = [];
  for (const offset of [-1, 0, 1]) {
    if (offset !== -1) t.mock.timers.tick(1000);
    for (const { route, auth, expiry } of cases) {
      const res = await invoke(route, auth);
      const expected = offset < 0 ? 200 : route === 'mcpRead' ? 'mcpError' : expiry ? 401 : 403;
      assert.equal(res.status, expected);
      const payload = JSON.parse(res.text);
      if (offset < 0) assert.equal(payload.id, TICKETS.alphaA1Read);
      else {
        assert.equal(payload.code, expiry ? 'AUTH_EXPIRED_TOKEN' : 'AUTHZ_DENIED');
        assert.deepEqual(Object.keys(payload).sort(), ['code', 'message']);
        assert.equal(meter.calls, 0);
      }
      matrix.push({ route, offset, event: expiry ? 'expiry' : 'revocation', outcome: payload.code ?? 'allow' });
    }
  }
  const audit = await pool.query('SELECT decision FROM audit_outbox WHERE correlation_id=ANY($1::text[])',
    [cases.map((c) => c.auth.id)]);
  assert.deepEqual(audit.rows, Array(4).fill({ decision: 'allow' }));
  for (const [route, profile] of [['httpRead', agent], ['mcpRead', delegate]] as const) {
    const auth = await issue(profile);
    down = true;
    const refusal = await invoke(route, auth);
    assert.equal(refusal.status, route === 'mcpRead' ? 'mcpError' : 503);
    assert.equal(JSON.parse(refusal.text).code, 'AUTH_UNAVAILABLE');
    assert.equal(meter.calls, 0);
    down = false;
    assert.equal((await invoke(route, auth)).status, 200);
  }
  const directAuth = await issue(manager);
  const delegatedAuth = await issue(delegate);
  for (const state of ['principal', 'actor', 'delegation', 'policy'] as const) {
    change = state;
    const direct = await invoke('httpRead', directAuth);
    assert.equal(direct.status, state === 'actor' || state === 'delegation' ? 200 : 403);
    const delegated = await invoke('mcpRead', delegatedAuth);
    assert.equal(delegated.status, 'mcpError');
    assert.equal(JSON.parse(delegated.text).code, 'AUTHZ_DENIED');
    assert.equal(meter.calls, 0);
  }
  change = 'active';
  for (const [route, profile, raw] of [
    ['httpRead', manager, true], ['httpRead', { ...delegate, channels: ['http'] }, false],
    ['httpRead', agent, false], ['mcpRead', delegate, false], ['mcpRead', limited, false],
  ] as const) {
    const res = await invoke(route, await issue(profile));
    assert.equal(res.status, 200);
    const item = JSON.parse(res.text);
    assert.equal(Object.hasOwn(item, 'internal_note'), raw);
    assert.equal(item.comments.length, raw ? 2 : 1);
    assert.equal(meter.calls === 0, raw);
  }
  for (const [profile, target, code] of [
    [limited, TICKETS.alphaA2Other, 'AUTHZ_DENIED'],
    [{ ...delegate, act: { ...delegate.act!, roles: [] } }, TICKETS.alphaA1Read, 'AUTHZ_DENIED'],
    [{ ...delegate, act: { ...delegate.act!, scope: '' } }, TICKETS.alphaA1Read, 'AUTHZ_DENIED'],
    [{ ...delegate, act: undefined }, TICKETS.alphaA1Read, 'AUTH_INVALID_DELEGATION'],
  ] as const) {
    const res = await invoke('mcpRead', await issue(profile), 1, target);
    assert.equal(res.status, 'mcpError');
    assert.equal(JSON.parse(res.text).code, code);
    assert.equal(meter.calls, 0);
  }
  console.log('[admission]', JSON.stringify(matrix));
});

test('D07 HTTP and MCP outage responses, rollback and privileged controls', async (t) => {
  const host = await startHost(() => true);
  t.after(() => host.close());
  for (const mode of failures) console.log('[outage]', JSON.stringify(await verifyOutage(host, mode)));
});

test('D07 live Presidio five-route sample', async (t) => {
  const host = await startHost(() => true);
  t.after(() => host.close());
  const samples = await measureRoutes(host);
  console.log('[routes]', JSON.stringify(samples));
  for (const sample of samples) {
    assert.equal(sample.failures, 0, sample.route);
    assert.equal(sample.success, 25);
  }
});

test('D07 separate language counts on real description and public comment fields', async (t) => {
  const host = await startHost(() => true);
  t.after(() => host.close());
  const totals = await measureLanguage(host);
  console.log('[language]', JSON.stringify(totals));
  assert.equal(totals.length, 24);
  for (const row of totals) {
    assert.equal(row.failed + row.skipped, 0);
    if (row.group === 'en') assert.equal(row.raw, 0, row.field + '/' + row.kind);
  }
});

test('ticket pagination rejects invalid HTTP and MCP cursors before loading a page', async (t) => {
  const host = await startHost(() => true);
  t.after(() => host.close());
  const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString('base64url');
  const fields = { t: '2025-01-01T00:00:00.000Z', id: TICKETS.alphaA1Read };
  for (const route of ['mcpList', 'httpList'] as const) {
    const auth = await host.issue(route === 'mcpList' ? delegate : agent);
    for (const cursor of ['broken', encode({}), encode({ ...fields, t: 'invalid' }),
      encode({ ...fields, id: 'invalid' }), encode(fields) + '!',
      ...invalidCursorTimes.map(stamp => encode({ ...fields, t: stamp }))]) {
      const result = await host.invoke(route, auth, 1, undefined, { cursor });
      assert.equal(result.status, route === 'mcpList' ? 'mcpError' : 400);
      assert.equal(JSON.parse(result.text).code, 'VALIDATION_FAILED');
      assert.equal(host.meter.calls, 0);
    }
    const audits = await host.pool.query('SELECT decision FROM audit_outbox WHERE correlation_id=$1', [auth.id]);
    assert.equal(audits.rowCount, 0);
    for (const stamp of [fields.t, '0001-01-01T00:00:00.000123Z']) {
      const cursor = encode({ ...fields, t: stamp });
      assert.equal((await host.invoke(route, auth, 1, undefined, { cursor })).status, 200);
    }
  }
});

test('ticket pagination keeps microseconds and the UUID tie-breaker across both transports', async (t) => {
  const host = await startHost(() => true);
  const tid = 'cursor-' + crypto.randomUUID();
  t.after(async () => {
    try { await host.pool.query('DELETE FROM tickets WHERE tenant_id=$1', [tid]); }
    finally { await host.close(); }
  });
  // The first boundary splits 11 equal timestamps. The final row is 1 µs older.
  await host.pool.query(`INSERT INTO tickets (tenant_id,status,priority,title,customer_email,created_at)
    SELECT $1,'open','low','page','sample@example.test',
           TIMESTAMPTZ '2026-01-01 00:00:00.123456+00' - CASE WHEN n=12 THEN INTERVAL '1 microsecond' ELSE INTERVAL '0' END
    FROM generate_series(1,12) AS n`, [tid]);
  const expected = await host.pool.query('SELECT id FROM tickets WHERE tenant_id=$1 ORDER BY created_at DESC,id DESC', [tid]);
  assert.equal(expected.rowCount, 12);
  for (const route of ['httpList', 'mcpList'] as const) {
    const auth = await host.issue({ ...(route === 'mcpList' ? delegate : manager), tid });
    const first = await host.invoke(route, auth);
    assert.equal(first.status, 200);
    const page = JSON.parse(first.text);
    assert.equal(page.items.length, 10);
    assert.ok(page.nextCursor);
    const second = await host.invoke(route, auth, 1, undefined, { cursor: page.nextCursor });
    assert.equal(second.status, 200);
    const rest = JSON.parse(second.text);
    assert.equal(rest.nextCursor, null);
    assert.deepEqual([...page.items, ...rest.items].map(row => row.id), expected.rows.map(row => row.id));
  }
});
