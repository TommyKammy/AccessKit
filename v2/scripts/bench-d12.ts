import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { generateKeyPair } from 'jose';
import { createBaselineApp } from '../examples/baseline-casl/src/app.js';
import { createReferenceApp } from '../examples/v2-mvp/src/app.js';
import { TicketContract } from '../examples/v2-mvp/src/ticket.contract.js';
import { createV2TicketMcpServer } from '../examples/v2-mvp/src/ticket.mcp.js';
import { agent, delegate, manager, Meter, routes, type Route } from '../test/gate/d07-host.js';
import { ISSUER, AUDIENCE, mintJwt, TICKETS } from '../test/gate/ticket-identities.js';
import { expectedPage, type TicketRow } from '../test/gate/ticket-model.js';
import { identifyCandidate } from './candidate.js';
import { openDisposablePool } from './disposable-db.js';
import { analyzeComparison, httpRoutes, orders, type Series } from './d12-results.js';
import { logReadP95, sameCandidate } from './week6-decision.js';

const output = 'docs/measurements/v2-d12.json';
const candidate = identifyCandidate();
const series: Series[] = [];
const report = {
  candidate, protocol: 'D03-v1', started: new Date().toISOString(), node: process.version,
  pnpm: process.env.npm_config_user_agent?.split(' ')[0], pg: '', timeoutMs: 300,
  parity: null as boolean | null, complete: false, series,
  readPairs: null as ReturnType<typeof analyzeComparison>['readPairs'],
};
const save = () => writeFileSync(output, JSON.stringify(report) + '\n');
const actions = {
  httpList: 'ticket:list', httpRead: 'ticket:read', httpPatch: 'ticket:update',
  mcpList: 'ticket:mcp_list_context', mcpRead: 'ticket:mcp_get_context',
};

async function run() {
  const meter = new Meter();
  const pool = await openDisposablePool(process.env.DATABASE_URL, 4);
  const db = await pool.connect();
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const common = { issuer: ISSUER, audience: AUDIENCE, policyVersion: TicketContract.version };
  const a = createBaselineApp({ pool, publicKey, ...common, dlp: meter });
  const d = createReferenceApp(pool, { ...common, keyResolver: publicKey, algorithms: ['EdDSA'] }, meter);
  const listen = (fetch: typeof a.fetch) => serve({ fetch, hostname: '127.0.0.1', port: 0 });
  const servers = { A: listen(a.fetch), D: listen(d.app.fetch) };
  let jwt = '';
  const { server } = createV2TicketMcpServer({ ...d, resolveToken: () => jwt });
  const client = new Client({ name: 'd12', version: '1' });
  const [transport, peer] = InMemoryTransport.createLinkedPair();
  let ready = false;

  // PostgreSQL keeps the original timestamps at full precision, including cursor ties.
  async function restore() {
    await db.query(`BEGIN;
      TRUNCATE tickets, ticket_comments, audit_outbox RESTART IDENTITY;
      INSERT INTO tickets SELECT * FROM original_tickets;
      INSERT INTO ticket_comments SELECT * FROM original_comments;
      COMMIT`);
    const { rows } = await db.query(`SELECT
      (SELECT count(*) FROM tickets) = 244 AND (SELECT count(*) FROM ticket_comments) = 484
      AND NOT EXISTS (TABLE original_tickets EXCEPT TABLE tickets)
      AND NOT EXISTS (TABLE original_comments EXCEPT TABLE ticket_comments)
      AND NOT EXISTS (TABLE audit_outbox) AS restored`);
    assert.ok(rows[0].restored);
  }

  try {
    await Promise.all(Object.values(servers).map((s) => once(s, 'listening')));
    await Promise.all([client.connect(transport), server.connect(peer)]);
    report.pg = (await db.query('SHOW server_version')).rows[0].server_version;
    assert.equal(report.pg, '16.16');
    await db.query(`CREATE TEMP TABLE original_tickets AS TABLE tickets;
      CREATE TEMP TABLE original_comments AS TABLE ticket_comments`);
    const { rows } = await db.query<TicketRow>('SELECT id, tenant_id, assignee_id FROM tickets WHERE version=1 ORDER BY created_at DESC,id DESC');
    assert.equal(rows.length, 244);
    assert.equal((await db.query('SELECT count(*) FROM ticket_comments')).rows[0].count, '484');
    ready = true;

    async function measure(pair: number, arm: Series['arm'], route: Route) {
      const live = arm === 'dlp', mcp = route.startsWith('mcp'), list = route.endsWith('List'), patch = route === 'httpPatch';
      const profile = !live ? manager : mcp ? delegate : agent;
      const limit = live ? 10 : 20;
      const page = expectedPage({ id: profile.sub, tenant: profile.tid, channel: mcp ? 'mcp' : 'http',
        roles: profile.roles, scopes: profile.scope.split(' '),
        actor: profile.act && { roles: profile.act.roles, scopes: profile.act.scope.split(' ') } }, rows, limit);
      const id = patch ? TICKETS.alphaA1Patch : TICKETS.alphaA1Read;
      const address = servers[arm === 'A' ? 'A' : 'D'].address();
      assert.ok(address && typeof address !== 'string');
      const url = 'http://127.0.0.1:' + address.port + '/v1/tickets' + (list ? '?limit=' + limit : '/' + id);
      const args = { name: 'tickets.get_context', arguments: list ? { limit } : { ticketId: id } };
      const warm = !pair ? 0 : live ? 3 : 30, n = !pair ? 1 : live ? 25 : 300;
      const sample: Series = { pair, arm, route, warmup: 0, attempts: 0, errors: [], audits: 0,
        calls: 0, analyzer: 0, anonymizer: 0, ms: [], dlpMs: [] };
      if (pair) series.push(sample);
      const ids: string[] = [];
      let version = 1;
      let firstBody: unknown;
      for (let i = 0; i < warm + n; i++) {
        const correlation = crypto.randomUUID();
        ids.push(correlation);
        jwt = await mintJwt(privateKey, profile, '10m', correlation);
        const change = live ? { title: i % 2 ? 'test-b' : 'test-a' } : { priority: i % 2 ? 'medium' : 'high' };
        const options = { headers: { authorization: 'Bearer ' + jwt, 'content-type': 'application/json' },
          ...(patch && { method: 'PATCH', body: JSON.stringify({ version, ...change }) }) };
        meter.reset();
        if (i >= warm) sample.attempts++;
        let error = 'transport';
        try {
          let elapsed: number, text: string, status: number | string;
          if (mcp) {
            const start = performance.now();
            const res = await client.callTool(args);
            elapsed = performance.now() - start;
            status = res.isError ? 'mcpError' : 200;
            const content = res.content as { text: string }[];
            assert.equal(content.length, 1);
            text = content[0]!.text;
          } else {
            const start = performance.now();
            const res = await fetch(url, options);
            const bytes = await res.arrayBuffer();
            elapsed = performance.now() - start;
            status = res.status;
            text = new TextDecoder().decode(bytes);
          }
          error = 'payload';
          const body = JSON.parse(text);
          if (status !== 200) {
            error = body.code === 'DLP_UNAVAILABLE' ? 'DLP_UNAVAILABLE' : String(status);
            throw new Error();
          }
          const items = list ? body.items : [body];
          assert.deepEqual(items.map((r: TicketRow) => r.id), list ? page.ids : [id]);
          if (list) assert.equal(Boolean(body.nextCursor), page.hasMore);
          for (const item of items) {
            assert.equal(Object.hasOwn(item, 'internal_note'), !live);
            assert.equal(/^.\*{3}@/.test(item.customer_email), live);
            if (live) assert.ok(item.comments.every((c: { is_internal: boolean }) => !c.is_internal));
          }
          if (!live && route === 'httpRead') assert.deepEqual(body.comments.map((c: { is_internal: boolean }) => c.is_internal).sort(), [false, true]);
          if (patch) {
            assert.equal(body.version, version + 1);
            assert.equal(live ? body.title : body.priority, live ? change.title : change.priority);
            version++;
          }
          error = 'provider';
          assert.ok(live ? meter.calls > 0 && meter.calls === meter.analyzer && meter.anonymizer > 0 : meter.calls === 0);
          if (!pair) firstBody = body;
          if (i < warm) sample.warmup++;
          else {
            sample.ms.push(elapsed);
            if (live) sample.dlpMs.push(meter.last - meter.first);
          }
        } catch {
          sample.errors.push((i < warm ? 'warmup-' : '') + error);
        } finally {
          sample.calls += meter.calls;
          sample.analyzer += meter.analyzer;
          sample.anonymizer += meter.anonymizer;
        }
      }
      const audits = await db.query(`SELECT correlation_id, resource_id, action, channel, decision, dlp_applied,
        accessed_fields, redacted_fields FROM audit_outbox WHERE correlation_id=ANY($1::text[]) ORDER BY id`, [ids]);
      sample.audits = audits.rows.length;
      if (audits.rows.length !== ids.length || audits.rows.some((r, i) =>
          r.correlation_id !== ids[i] || r.action !== actions[route] || r.resource_id !== (list ? null : id) ||
          r.channel !== (mcp ? 'mcp' : 'http') || r.decision !== 'allow' || r.dlp_applied !== live)) sample.errors.push('audit');
      const current = (await db.query('SELECT version FROM tickets WHERE id=$1', [TICKETS.alphaA1Patch])).rows[0];
      if (current.version !== version) sample.errors.push('version');
      if (!pair) {
        assert.deepEqual(sample.errors, [], arm + '/' + route + ' preflight ' + sample.errors.join(','));
        return { body: firstBody, accessed: audits.rows[0].accessed_fields.sort(), redacted: audits.rows[0].redacted_fields.sort() };
      }
      save();
      console.log(pair, arm, route, sample.ms.length, sample.errors.length);
    }

    const controls = [];
    report.parity = false;
    for (const arm of ['A', 'D'] as const) {
      await restore();
      for (const route of httpRoutes) controls.push(await measure(0, arm, route));
    }
    report.parity = isDeepStrictEqual(controls.slice(0, 3), controls.slice(3));
    assert.ok(report.parity, 'A/D response or audit parity failed');
    for (const [i, order] of orders.entries()) {
      for (const arm of order) {
        await restore();
        for (const route of httpRoutes) await measure(i + 1, arm === 'A' ? 'A' : 'D', route);
      }
    }
    for (let pair = 1; pair <= 3; pair++) {
      for (const route of routes) {
        await restore();
        await measure(pair, 'dlp', route);
      }
    }
  } finally {
    try { if (ready) await restore(); }
    finally {
      db.release();
      for (const s of Object.values(servers)) s.close();
      await Promise.all([client.close(), server.close(), pool.end()]);
    }
  }
}

writeFileSync(output, JSON.stringify(report) + '\n', { flag: 'wx' });
try {
  await run();
  report.complete = sameCandidate(identifyCandidate(), candidate);
} finally { save(); }
const { evidence, readPairs } = analyzeComparison(report, candidate);
report.readPairs = readPairs;
save();
for (const read of readPairs ?? []) logReadP95('pair ' + read.pair, read);
console.log(evidence);
const results = [evidence.threeAlternatingPairs, evidence.allDlpRoutes];
process.exitCode = results.some((r) => r?.status === 'FAIL') ? 1 : results.every((r) => r?.status === 'PASS') ? 0 : 2;
