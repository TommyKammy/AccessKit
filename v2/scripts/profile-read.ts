// Serial diagnostic only. Keep the two real HTTP stacks and their audit sinks.
// Trace boundaries, never retain SQL, credentials, identifiers or response data in reports.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { serve } from '@hono/node-server';
import { generateKeyPair } from 'jose';
import { JwtContextFactory } from '@accesskit/contract';
import { createBaselineApp } from '../examples/baseline-casl/src/app.js';
import { createReferenceApp } from '../examples/v2-mvp/src/app.js';
import { TicketContract } from '../examples/v2-mvp/src/ticket.contract.js';
import { manager, Meter } from '../test/gate/d07-host.js';
import { ISSUER, AUDIENCE, mintJwt, TICKETS } from '../test/gate/ticket-identities.js';
import { identifyCandidate } from './candidate.js';
import { openDisposablePool } from './disposable-db.js';
import { orders, p95 } from './d12-results.js';

type Query = { kind: 'parent' | 'comments' | 'joined' | 'audit'; start: number; acquired: number; end: number };
class Trace {
  start = 0;
  enter = 0;
  verified = 0;
  leave = 0;
  queries: Query[] = [];

  sample(end: number) {
    const [first, second] = this.queries;
    const audit = this.queries.at(-1)!;
    const joined = first?.kind === 'joined';
    assert.deepEqual(this.queries.map(q => q.kind), joined ? ['joined', 'audit'] : ['parent', 'comments', 'audit']);
    const lastRead = joined ? first! : second!;
    const timing = {
      request: this.enter - this.start,
      authn: this.verified - this.enter,
      prepare: first!.start - this.verified,
      acquire: this.queries.reduce((sum, q) => sum + (q.acquired - q.start), 0),
      parent: joined ? 0 : first!.end - first!.acquired,
      between: joined ? 0 : second!.start - first!.end,
      comments: joined ? 0 : second!.end - second!.acquired,
      joined: joined ? first!.end - first!.acquired : 0,
      afterLoad: audit.start - lastRead.end,
      audit: audit.end - audit.acquired,
      respond: this.leave - audit.end,
      receive: end - this.leave,
    };
    const total = end - this.start;
    assert.ok(this.queries.every(q => q.acquired >= q.start && q.end >= q.acquired));
    assert.ok(Object.values(timing).every(ms => ms >= 0));
    assert.ok(Math.abs(total - Object.values(timing).reduce((sum, ms) => sum + ms, 0)) < 1e-6);
    return { total, ...timing };
  }
}

function classify(sql: string): Query['kind'] {
  if (/INSERT INTO audit_outbox/i.test(sql)) return 'audit';
  if (/FROM tickets\b/i.test(sql)) return /FROM ticket_comments\b/i.test(sql) ? 'joined' : 'parent';
  if (/FROM ticket_comments\b/i.test(sql)) return 'comments';
  throw new Error('Unexpected query in detail request');
}

const output = 'docs/measurements/v2-read-profile.json';
const candidate = identifyCandidate();
const series: { pair: number; arm: string; warmup: number; audits: number; queries: number;
  samples: ReturnType<Trace['sample']>[] }[] = [];
const report = { candidate, started: new Date().toISOString(), unit: 'ms', complete: false, series };
writeFileSync(output, JSON.stringify(report) + '\n', { flag: 'wx' });
const save = () => writeFileSync(output, JSON.stringify(report) + '\n');

async function main() {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const common = { issuer: ISSUER, audience: AUDIENCE, policyVersion: TicketContract.version };
  const meter = new Meter();
  const pool = await openDisposablePool(process.env.DATABASE_URL, 10);
  let active: Trace | undefined;
  const original = JwtContextFactory.prototype.fromBearerToken;
  // One process, one outstanding request. Both apps use the same JWT implementation.
  JwtContextFactory.prototype.fromBearerToken = async function (...args) {
    const result = await original.apply(this, args);
    if (active) active.verified = performance.now();
    return result;
  };
  pool.on('acquire', () => {
    if (active) active.queries.at(-1)!.acquired = performance.now();
  });
  pool.query = new Proxy(pool.query, {
    apply(fn, self, args) {
      if (!active) return Reflect.apply(fn, self, args);
      const q = { start: performance.now(), kind: classify(String(args[0])), acquired: 0, end: 0 };
      active.queries.push(q);
      return Reflect.apply(fn, self, args).finally(() => { q.end = performance.now(); });
    },
  });
  const a = createBaselineApp({ pool, publicKey, ...common, dlp: meter });
  const d = createReferenceApp(pool, { ...common, keyResolver: publicKey, algorithms: ['EdDSA'] }, meter).app;
  const listen = (app: typeof a | typeof d) => serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      const trace = active!;
      trace.enter = performance.now();
      const result = await app.fetch(req);
      trace.leave = performance.now();
      return result;
    },
  });
  const servers = { A: listen(a), D: listen(d) };
  const id = TICKETS.alphaA1Read;
  let control: unknown;
  try {
    await Promise.all(Object.values(servers).map(s => once(s, 'listening')));
    for (const [i, order] of orders.entries()) {
      for (const arm of order) {
        const address = servers[arm === 'A' ? 'A' : 'D'].address();
        assert.ok(address && typeof address !== 'string');
        const url = 'http://127.0.0.1:' + address.port + '/v1/tickets/' + id;
        const ids: string[] = [];
        const samples: ReturnType<Trace['sample']>[] = [];
        const run = { pair: i + 1, arm, warmup: 0, audits: 0, queries: 0, samples };
        series.push(run);
        try {
          for (let n = 0; n < 330; n++) {
            const correlation = crypto.randomUUID();
            ids.push(correlation);
            const token = await mintJwt(privateKey, manager, '10m', correlation);
            const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
            const trace = new Trace();
            active = trace;
            trace.start = performance.now();
            const response = await fetch(url, { headers });
            const bytes = await response.arrayBuffer();
            const end = performance.now();
            active = undefined;
            assert.equal(response.status, 200);
            assert.equal(response.headers.get('cache-control'), 'no-store');
            const body = JSON.parse(new TextDecoder().decode(bytes));
            assert.ok(body.id === id && body.tenant_id === manager.tid && body.comments.length === 2);
            control ??= body;
            assert.ok(isDeepStrictEqual(body, control), 'Unexpected detail response');
            assert.equal(meter.calls, 0);
            const sample = trace.sample(end);
            if (!n) run.queries = trace.queries.length;
            assert.equal(trace.queries.length, run.queries);
            if (n < 30) run.warmup++;
            else samples.push(sample);
          }
          const audit = await pool.query(`SELECT count(*)::int AS rows, count(DISTINCT correlation_id)::int AS ids,
            bool_and(action='ticket:read' AND decision='allow' AND NOT dlp_applied AND resource_id=$2) AS valid
            FROM audit_outbox WHERE correlation_id=ANY($1::text[])`, [ids, id]);
          assert.deepEqual(audit.rows, [{ rows: 330, ids: 330, valid: true }]);
          run.audits = audit.rows[0]!.rows;
          console.log(run.pair, arm, run.queries, p95(samples.map(s => s.total)));
        } finally {
          active = undefined;
          save();
          await pool.query('DELETE FROM audit_outbox WHERE correlation_id=ANY($1::text[])', [ids]);
        }
      }
    }
    assert.deepEqual(identifyCandidate(), candidate);
  } finally {
    JwtContextFactory.prototype.fromBearerToken = original;
    servers.A.close();
    servers.D.close();
    await pool.end();
  }
}
await main();
report.complete = true;
save();
