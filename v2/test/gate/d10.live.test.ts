import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPair } from 'jose';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openDisposablePool } from '../../scripts/disposable-db.js';
import { Meter, agent, delegate, manager } from './d07-host.js';
import { ISSUER, AUDIENCE, TICKETS, mintJwt, type ActorProfile } from './ticket-identities.js';
import { comparisonApps } from './d10-variants.js';
import { invalidCursorTimes } from './ticket-model.js';

const atlas = '31000000-0000-4000-8000-000000000001';
const birch = '31000000-0000-4000-8000-000000000002';
const cedar = '32000000-0000-4000-8000-000000000003';
const access = 'projects:read projects:write';
const owner = { ...agent, scope: access };
const admin = { ...manager, scope: access + ' pii:read_raw' };
const delegated = { ...admin, act: { ...delegate.act!, scope: admin.scope } };
const empty = { ...delegated, act: { ...delegated.act, scope: '' } };
const path = '/v1/projects';
const ticket = '/v1/tickets/';
const expected = { id: atlas, tenant_id: 'tenant-alpha', owner_id: 'user-agt-a1', name: 'Atlas',
  contact_email: 'a***@example.test', version: 1 };
const original = { ...expected, contact_email: 'atlas@example.test', billing_code: 'AA-1001' };

test('D10 Ticket and Project shared HTTP requirements, classification change and delegated MCP', async (t) => {
  const pool = await openDisposablePool(process.env.DATABASE_URL, 5);
  const { privateKey, publicKey } = await generateKeyPair('EdDSA');
  const opts = { issuer: ISSUER, audience: AUDIENCE, policyVersion: '2026-12.1' };
  const correlations: string[] = [];
  async function issue(profile: ActorProfile) {
    const id = crypto.randomUUID();
    correlations.push(id);
    return { id, token: await mintJwt(privateKey, profile, '10m', id) };
  }
  const events = async (id: string) => (await pool.query(
    `SELECT resource_type,resource_id,channel,action,decision,accessed_fields,redacted_fields,dlp_applied,
       actor_id,principal_id,tenant_id,policy_version FROM audit_outbox WHERE correlation_id=$1`, [id])).rows;
  const project = async () => (await pool.query('SELECT * FROM projects WHERE id=$1', [atlas])).rows[0];
  const saved = (await pool.query('SELECT *,updated_at::text AS stamp FROM tickets WHERE id=$1',
    [TICKETS.alphaA1Patch])).rows[0];
  assert.deepEqual(await project(), original);
  async function restore() {
    await pool.query('UPDATE projects SET name=$1,billing_code=$2,version=$3 WHERE id=$4',
      [original.name, original.billing_code, original.version, atlas]);
    await pool.query('UPDATE tickets SET title=$1,version=$2,updated_at=$3,compliance_hold_code=$4 WHERE id=$5',
      [saved.title, saved.version, saved.stamp, saved.compliance_hold_code, saved.id]);
  }
  t.after(async () => {
    try {
      await restore();
      await pool.query('DELETE FROM audit_outbox WHERE correlation_id=ANY($1::text[])', [correlations]);
    } finally { await pool.end(); }
  });
  for (const variant of ['initial', 'current', 'ticketExtended'] as const) {
    const apps = await comparisonApps(variant);
    const meter = new Meter();
    const a = apps.createBaselineApp({ ...opts, pool, publicKey, dlp: meter });
    const d = apps.createReferenceApp(pool, { ...opts, keyResolver: publicKey, algorithms: ['EdDSA'] }, meter);
    const classified = variant !== 'initial';
    const extended = variant === 'ticketExtended';
    const masked = classified ? expected : { ...expected, billing_code: original.billing_code };
    type Outcome = { status: number; data: unknown; ev: unknown; calls: number };
    const outcomes: Outcome[][] = [];
    for (const [side, app] of [['A', a], ['D', d.app]] as const) {
      const started = performance.now();
      const results: Outcome[] = [];
      async function http(profile: ActorProfile, url: string, status: number, body?: object, deny = status === 403) {
        const { id, token } = await issue(profile);
        meter.reset();
        const res = await app.request(url, {
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          ...(body && { method: 'PATCH', body: JSON.stringify(body) }),
        });
        assert.equal(res.status, status, side + ' ' + variant + ' request ' + results.length);
        const dto = await res.json() as Record<string, any>;
        const rows = await events(id);
        const allow = status === 200;
        assert.equal(rows.length, Number(allow || deny));
        const ev = rows[0];
        if (ev) {
          const type = url.startsWith(path) ? 'Project' : 'Ticket';
          const rid = url.split('?')[0]!.split('/')[3] ?? null;
          assert.equal(ev.resource_type, type);
          assert.equal(ev.resource_id, rid);
          assert.equal(ev.action, type.toLowerCase() + (body ? ':update' : rid ? ':read' : ':list'));
          assert.equal(ev.decision, allow ? 'allow' : 'deny');
          assert.equal(ev.channel, 'http');
          assert.equal(ev.actor_id, profile.act?.sub ?? null);
          assert.equal(ev.principal_id, profile.sub);
          assert.equal(ev.tenant_id, profile.tid);
          assert.equal(ev.policy_version, opts.policyVersion);
          ev.accessed_fields.sort();
          ev.redacted_fields.sort();
        }
        if (allow) assert.equal(res.headers.get('cache-control'), 'no-store');
        else assert.ok(Object.keys(dto).every((k) => ['code', 'message', 'error'].includes(k)));
        results.push({ status, data: allow ? dto : null, ev, calls: meter.calls });
        return { dto, ev };
      }
      if (variant !== 'ticketExtended') {
        const detail = path + '/' + atlas;
        assert.equal((await app.request(path)).status, 401);
        const first = await http(admin, path + '?limit=1', 200);
        assert.deepEqual(first.dto, { items: [original], nextCursor: atlas });
        const next = await http(admin, path + '?cursor=' + atlas, 200);
        assert.deepEqual(next.dto.items.map((x: { id: string }) => x.id), [birch]);
        assert.equal(next.dto.nextCursor, null);
        assert.deepEqual((await http(owner, path, 200)).dto, { items: [masked], nextCursor: null });
        assert.deepEqual((await http(empty, path, 200)).dto, { items: [], nextCursor: null });
        assert.deepEqual((await http(admin, detail, 200)).dto, original);
        for (const profile of [owner, delegated, { ...admin, scope: access }]) {
          const { dto, ev } = await http(profile, detail, 200);
          assert.deepEqual(dto, masked);
          assert.deepEqual(ev.redacted_fields, classified ? ['billing_code', 'contact_email'] : ['contact_email']);
        }
        const beta = await http({ ...admin, tid: 'tenant-beta', sub: 'user-mgr-b' }, path, 200);
        assert.deepEqual(beta.dto.items.map((x: { id: string }) => x.id), [cedar]);
        await http(owner, path + '/' + birch, 403);
        await http(admin, path + '/' + cedar, 404);
        await http(empty, detail, 403);
        await http(manager, detail, 403);
        await http(admin, path + '?cursor=bad', 400);
        await http(owner, detail, 400, { version: 1, owner_id: 'other' });
        await http(owner, detail, 400, { version: 1, billing_code: 'bad' });
        await http(owner, detail, 409, { version: 2, name: 'Delta' });
        await http({ ...owner, scope: 'projects:read' }, detail, 403, { version: 1, name: 'Delta' });
        await http({ ...owner, scope: 'projects:write' }, detail, 403, { version: 1, name: 'Delta' }, false);
        assert.deepEqual(await project(), original);
        assert.deepEqual((await http(owner, detail, 200, { version: 1, name: 'Delta' })).dto,
          { ...masked, name: 'Delta', version: 2 });
        await restore();
        for (const profile of [owner, delegated, admin]) {
          const ok = !classified || profile === admin;
          const { dto, ev } = await http(profile, detail, ok ? 200 : 403,
            { version: 1, name: 'Delta', billing_code: 'CC-2222' });
          const updated = { ...original, name: 'Delta', billing_code: 'CC-2222', version: 2 };
          assert.deepEqual(await project(), ok ? updated : original);
          if (ok) {
            assert.deepEqual(dto, profile === admin ? updated : { ...updated, contact_email: masked.contact_email });
            assert.ok(ev.accessed_fields.includes('billing_code'));
          } else assert.deepEqual(ev.accessed_fields, []);
          await restore();
        }
        const noRaw = { ...admin, scope: access };
        const blind = await http(noRaw, detail, 200, { version: 1, billing_code: 'CC-2222' });
        assert.deepEqual(blind.dto, { ...masked, version: 2, ...(!classified && { billing_code: 'CC-2222' }) });
        assert.equal((await project()).billing_code, 'CC-2222');
        await restore();
        // Affect only the Project write action in this serial disposable fixture.
        await pool.query(`ALTER TABLE audit_outbox ADD CONSTRAINT d10_failure
          CHECK (action <> 'project:update') NOT VALID`);
        try {
          await http(admin, detail, 503, { version: 1, name: 'Delta' });
          await http({ ...owner, scope: 'projects:read' }, detail, 503, { version: 1, name: 'Delta' });
          assert.deepEqual(await project(), original);
        } finally {
          await pool.query('ALTER TABLE audit_outbox DROP CONSTRAINT d10_failure');
        }
        assert.equal(results.every((r) => r.calls === 0), true);
      }
      const projects = results.length;
      const projectMs = performance.now() - started;
      if (variant !== 'initial') {
        const detail = ticket + TICKETS.alphaA1Read;
        const update = ticket + TICKETS.alphaA1Patch;
        for (const profile of [manager, agent]) {
          const { dto } = await http(profile, '/v1/tickets?limit=2', 200);
          assert.equal(dto.items.length, 2);
          assert.ok(dto.nextCursor);
        }
        const raw = await http(manager, detail, 200);
        assert.equal('compliance_hold_code' in raw.dto, extended);
        assert.ok(raw.dto.comments.some((c: { is_internal: boolean }) => c.is_internal));
        for (const profile of [agent, { ...manager, act: delegate.act }]) {
          const { dto, ev } = await http(profile, detail, 200);
          assert.equal(ev.dlp_applied, true);
          assert.equal(dto.internal_note, undefined);
          assert.equal(dto.compliance_hold_code, undefined);
          assert.ok(dto.comments.every((c: { is_internal: boolean }) => !c.is_internal));
          assert.equal(JSON.stringify(dto).includes('john.miller@acme-corp.example'), false);
        }
        await http(agent, ticket + TICKETS.alphaA2Other, 403);
        await http(manager, ticket + TICKETS.betaCanary, 404);
        await http(agent, update, 403, { version: 1, priority: 'urgent' });
        await http(manager, update, 409, { version: 2, title: 'Changed' });
        await http(agent, update, extended ? 403 : 400, { version: 1, compliance_hold_code: 'changed' });
        await http(manager, update, extended ? 200 : 400, { version: 1, compliance_hold_code: 'changed' });
        await restore();
        for (const profile of [manager, agent]) {
          const { dto } = await http(profile, update, 200, { version: 1, title: 'Changed' });
          assert.equal(dto.version, 2);
          assert.equal(dto.title, 'Changed');
          await restore();
        }
        meter.mode = 'unavailable';
        await http(agent, detail, 503, undefined, true);
        await http(agent, update, 503, { version: 1, title: 'Changed' });
        const check = (await pool.query('SELECT version,title FROM tickets WHERE id=$1', [saved.id])).rows[0];
        assert.deepEqual(check, { version: saved.version, title: saved.title });
        meter.mode = 'live';
      }
      outcomes.push(results);
      console.log('[d10-http]', JSON.stringify({ side, variant, projects, tickets: results.length - projects,
        projectMs: projects ? projectMs : null, elapsedMs: performance.now() - started }));
    }
    assert.equal(outcomes[0]!.length, outcomes[1]!.length);
    outcomes[0]!.forEach((r, i) => assert.deepEqual(outcomes[1]![i], r, variant + ' request ' + i));
    if (variant === 'ticketExtended') continue;

    const started = performance.now();
    let token = '';
    const { server } = apps.createReferenceMcp(d, () => token);
    const client = new Client({ name: 'comparison', version: '1' });
    const [local, peer] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(peer), client.connect(local)]);
    try {
      const tools = await client.listTools();
      assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), ['projects.get_context', 'tickets.get_context']);
      assert.doesNotMatch(JSON.stringify(tools), /x-ak|RESTRICTED|billing_code/);
      const inputs = [{ limit: 1 }, { projectId: atlas }, { cursor: atlas }, { projectId: cedar },
        { projectId: atlas, channel: 'http' }, { projectId: atlas }];
      for (const [i, args] of inputs.entries()) {
        const auth = await issue({ ...(i === 5 ? admin : delegated), channels: ['mcp'] });
        token = auth.token;
        const result = await client.callTool({ name: 'projects.get_context', arguments: args });
        const body = JSON.parse((result.content as { text: string }[])[0]!.text);
        const rows = await events(auth.id);
        if (i >= 3) {
          assert.equal(result.isError, true);
          assert.deepEqual(Object.keys(body).sort(), ['code', 'message']);
          assert.equal(body.code, ['RESOURCE_NOT_FOUND', 'VALIDATION_FAILED', 'AUTH_INVALID_DELEGATION'][i - 3]);
          assert.equal(rows.length, 0);
          continue;
        }
        assert.equal(rows.length, 1);
        assert.equal(rows[0].channel, 'mcp');
        assert.equal(rows[0].actor_id, delegated.act.sub);
        assert.equal(rows[0].redacted_fields.includes('billing_code'), classified);
        if (i === 0) assert.deepEqual(body, { items: [masked], nextCursor: atlas });
        if (i === 1) assert.deepEqual(body, masked);
        if (i === 2) assert.deepEqual(body.items.map((x: { id: string }) => x.id), [birch]);
      }
      console.log('[d10-mcp]', JSON.stringify({ variant, calls: inputs.length, elapsedMs: performance.now() - started }));
    } finally { await Promise.all([client.close(), server.close()]); }
  }
});

test('D10 ticket list inputs have the same limits, continuation and errors in A and D', async (t) => {
  const pool = await openDisposablePool(process.env.DATABASE_URL, 3);
  const ids: string[] = [];
  t.after(async () => {
    try { await pool.query('DELETE FROM audit_outbox WHERE correlation_id=ANY($1::text[])', [ids]); }
    finally { await pool.end(); }
  });
  const { privateKey, publicKey } = await generateKeyPair('EdDSA');
  const apps = await comparisonApps('current');
  const opts = { issuer: ISSUER, audience: AUDIENCE, policyVersion: '2026-12.1' };
  const meter = new Meter();
  const a = apps.createBaselineApp({ ...opts, pool, publicKey, dlp: meter });
  const d = apps.createReferenceApp(pool, { ...opts, keyResolver: publicKey, algorithms: ['EdDSA'] }, meter).app;
  const rows = await pool.query('SELECT id FROM tickets WHERE tenant_id=$1 ORDER BY created_at DESC,id DESC', [manager.tid]);
  const expectedIds = rows.rows.map(row => row.id);
  assert.ok(expectedIds.length > 50);
  const encode = (stamp: string, id = String(TICKETS.alphaA1Read)) =>
    Buffer.from(JSON.stringify({ t: stamp, id })).toString('base64url');
  const stamp = '2026-01-01T00:00:00.123456Z';
  const invalid = ['', 'broken', encode('invalid'), encode(stamp, 'invalid'), encode(stamp) + '!', 'a'.repeat(257),
    ...invalidCursorTimes.map(time => encode(time))];
  const limits = [['', 20], ['0', 20], ['-1', 20], ['abc', 20], ['2.5', 20], ['1', 1], ['50', 50], ['51', 50]] as const;
  for (const [side, app] of [['A', a], ['D', d]] as const) {
    async function get(query: string) {
      const id = crypto.randomUUID();
      ids.push(id);
      const token = await mintJwt(privateKey, manager, '10m', id);
      const res = await app.request('/v1/tickets?' + query, { headers: { authorization: 'Bearer ' + token } });
      const body = await res.json() as { items?: { id: string }[]; nextCursor?: string; code?: string };
      return { status: res.status, body };
    }
    const bad = [];
    for (const raw of invalid) {
      const res = await get('cursor=' + raw);
      bad.push([res.status, res.body.code]);
    }
    const audits = await pool.query('SELECT decision FROM audit_outbox WHERE correlation_id=ANY($1::text[])',
      [ids.slice(-invalid.length)]);
    for (const [time, expected] of [
      ['0001-01-01T00:00:00.000Z', []],
      ['9999-12-31T23:59:59.999999Z', expectedIds.slice(0, 1)],
    ] as const) {
      const page = await get('limit=1&cursor=' + encode(time));
      assert.equal(page.status, 200, side);
      assert.deepEqual(page.body.items?.map(row => row.id), expected, side);
    }
    const sizes = [];
    for (const [raw] of limits) {
      const res = await get('limit=' + raw);
      sizes.push(res.body.items?.length);
    }
    assert.deepEqual({ bad, sizes, audits: audits.rowCount }, {
      bad: invalid.map(() => [400, 'VALIDATION_FAILED']), sizes: limits.map(([, n]) => n), audits: 0,
    }, side);
    let cursor: string | undefined;
    const actual: string[] = [];
    do {
      const res = await get('limit=11' + (cursor ? '&cursor=' + cursor : ''));
      assert.equal(res.status, 200);
      assert.ok(res.body.items?.length);
      actual.push(...res.body.items.map(row => row.id));
      assert.ok(actual.length <= expectedIds.length);
      cursor = res.body.nextCursor;
    } while (cursor);
    assert.deepEqual(actual, expectedIds, side);
    assert.equal(meter.calls, 0);
  }
});
