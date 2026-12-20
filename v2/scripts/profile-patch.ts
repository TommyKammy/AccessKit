// Serial diagnostics only. Never persist SQL, parameters, identifiers or HTTP bodies.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { serve } from '@hono/node-server';
import { generateKeyPair } from 'jose';
import type { PoolClient } from 'pg';
import { JwtContextFactory } from '@accesskit/contract';
import { createBaselineApp } from '../examples/baseline-casl/src/app.js';
import { createReferenceApp } from '../examples/v2-mvp/src/app.js';
import { TicketContract } from '../examples/v2-mvp/src/ticket.contract.js';
import { manager, Meter } from '../test/gate/d07-host.js';
import { ISSUER, AUDIENCE, mintJwt, TICKETS } from '../test/gate/ticket-identities.js';
import { identifyCandidate } from './candidate.js';
import { openDisposablePool } from './disposable-db.js';
import { orders, p95 } from './d12-results.js';

const statements = ['begin', 'lock', 'update', 'comments', 'audit', 'commit'] as const;
type Statement = typeof statements[number];
type Interval = { start: number; end: number };

function classify(input: string | { text: string }): Statement {
  const sql = typeof input === 'string' ? input : input.text;
  if (/^BEGIN/.test(sql)) return 'begin';
  if (/FOR UPDATE/.test(sql)) return 'lock';
  if (/UPDATE tickets/.test(sql)) return 'update';
  if (/FROM ticket_comments/.test(sql)) return 'comments';
  if (/INSERT INTO audit_outbox/.test(sql)) return 'audit';
  if (/^COMMIT/.test(sql)) return 'commit';
  throw new Error('Unexpected PATCH statement');
}

class Trace {
  start = 0;
  enter = 0;
  verifying = 0;
  verified = 0;
  connecting = 0;
  acquired = 0;
  leave = 0;
  queries = new Map<Statement, Interval>();

  sample(end: number, origin: number) {
    const q = this.queries;
    assert.deepEqual([...q.keys()], statements.filter(k => k !== 'comments' || q.has(k)));
    const begin = q.get('begin')!, lock = q.get('lock')!, update = q.get('update')!;
    const comments = q.get('comments'), audit = q.get('audit')!, commit = q.get('commit')!;
    const sql = {
      begin: begin.end - begin.start,
      lock: lock.end - lock.start,
      update: update.end - update.start,
      comments: comments ? comments.end - comments.start : 0,
      audit: audit.end - audit.start,
      commit: commit.end - commit.start,
    };
    const phases = {
      request: this.enter - this.start,
      dispatch: this.verifying - this.enter,
      jwt: this.verified - this.verifying,
      prepare: this.connecting - this.verified,
      acquire: this.acquired - this.connecting,
      beforeBegin: begin.start - this.acquired,
      afterBegin: lock.start - begin.end,
      beforeUpdate: update.start - lock.end,
      // Includes read authorization on both arms, even when it precedes a separate comments SELECT.
      afterUpdate: (comments ? comments.start - update.end : 0) + audit.start - (comments ?? update).end,
      beforeCommit: commit.start - audit.end,
      respond: this.leave - commit.end,
      receive: end - this.leave,
      ...sql,
    };
    const total = end - this.start;
    const sum = (v: number[]) => v.reduce((a, b) => a + b, 0);
    assert.ok(Object.values(phases).every(v => v >= 0));
    assert.ok(Math.abs(sum(Object.values(phases)) - total) < 1e-6);
    return { offset: this.start - origin, total, database: sum(Object.values(sql)), ...phases };
  }
}

const output = 'docs/measurements/v2-patch-profile.json';
const candidate = identifyCandidate();
const series: { pair: number; arm: string; warmup: number; audits: number; queries: number;
  samples: ReturnType<Trace['sample']>[] }[] = [];
const report = { candidate, started: new Date().toISOString(), unit: 'ms', complete: false, dlpCalls: 0, series };
const origin = performance.now();
writeFileSync(output, JSON.stringify(report) + '\n', { flag: 'wx' });
const save = () => writeFileSync(output, JSON.stringify(report) + '\n');

async function main() {
  const meter = new Meter();
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const common = { issuer: ISSUER, audience: AUDIENCE, policyVersion: TicketContract.version };
  const pool = await openDisposablePool(process.env.DATABASE_URL, 4);
  const seen = new WeakSet<PoolClient>();
  let active: Trace | undefined;
  const original = JwtContextFactory.prototype.fromBearerToken;
  JwtContextFactory.prototype.fromBearerToken = async function (...args) {
    const trace = active;
    if (trace) trace.verifying = performance.now();
    const result = await original.apply(this, args);
    if (trace) trace.verified = performance.now();
    return result;
  };
  pool.connect = new Proxy(pool.connect, {
    apply(fn, self, args) {
      if (active) active.connecting = performance.now();
      return Reflect.apply(fn, self, args);
    },
  });
  pool.on('acquire', client => {
    if (active) active.acquired = performance.now();
    if (seen.has(client)) return;
    seen.add(client);
    client.query = new Proxy(client.query, {
      apply(fn, self, args) {
        if (!active) return Reflect.apply(fn, self, args);
        const kind = classify(args[0]);
        assert.ok(!active.queries.has(kind));
        const interval = { start: performance.now(), end: 0 };
        active.queries.set(kind, interval);
        return Reflect.apply(fn, self, args).finally(() => { interval.end = performance.now(); });
      },
    });
  });
  const a = createBaselineApp({ pool, publicKey, ...common, dlp: meter });
  const d = createReferenceApp(pool, { ...common, keyResolver: publicKey, algorithms: ['EdDSA'] }, meter).app;
  const listen = (app: typeof a | typeof d) => serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      const trace = active!;
      trace.enter = performance.now();
      const response = await app.fetch(req);
      trace.leave = performance.now();
      return response;
    },
  });
  const servers = { A: listen(a), D: listen(d) };
  const id = TICKETS.alphaA1Patch;
  const state = async () => (await pool.query(
    'SELECT priority, version, updated_at::text FROM tickets WHERE id=$1 AND tenant_id=$2', [id, manager.tid])).rows[0];
  try {
    await Promise.all(Object.values(servers).map(s => once(s, 'listening')));
    const initial = await state();
    assert.equal(initial.version, 1);
    for (const [index, order] of orders.entries()) {
      const controls: unknown[] = [];
      for (const arm of order) {
        const address = servers[arm === 'A' ? 'A' : 'D'].address();
        assert.ok(address && typeof address !== 'string');
        const url = 'http://127.0.0.1:' + address.port + '/v1/tickets/' + id;
        const ids: string[] = [];
        const samples: ReturnType<Trace['sample']>[] = [];
        const run = { pair: index + 1, arm, warmup: 0, audits: 0, queries: 0, samples };
        series.push(run);
        try {
          for (let i = 0; i < 330; i++) {
            const correlation = crypto.randomUUID();
            ids.push(correlation);
            const token = await mintJwt(privateKey, manager, '10m', correlation);
            const priority = i % 2 ? 'medium' : 'high';
            const options = { method: 'PATCH', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
              body: JSON.stringify({ version: i + 1, priority }) };
            const trace = new Trace();
            active = trace;
            trace.start = performance.now();
            const response = await fetch(url, options);
            const bytes = await response.arrayBuffer();
            const end = performance.now();
            active = undefined;
            assert.equal(response.status, 200);
            assert.equal(response.headers.get('cache-control'), 'no-store');
            const body = JSON.parse(new TextDecoder().decode(bytes));
            assert.ok(body.version === i + 2 && body.priority === priority && body.id === id, 'Unexpected PATCH response');
            assert.ok(body.comments.length === 1 && body.comments[0].is_internal === false, 'Unexpected seed comments');
            if (arm === order[0]) controls.push(body);
            else assert.ok(isDeepStrictEqual(controls[i], body), 'A/D response mismatch');
            assert.equal(meter.calls, 0);
            const sample = trace.sample(end, origin);
            if (!i) run.queries = trace.queries.size;
            assert.equal(trace.queries.size, run.queries);
            if (i < 30) run.warmup++;
            else samples.push(sample);
          }
          const audit = await pool.query(`SELECT count(DISTINCT correlation_id)::int AS n, count(*)::int AS rows,
            bool_and(decision='allow' AND action='ticket:update' AND resource_id=$2 AND NOT dlp_applied) AS valid
            FROM audit_outbox WHERE correlation_id=ANY($1::text[])`, [ids, id]);
          assert.deepEqual(audit.rows, [{ n: 330, rows: 330, valid: true }]);
          run.audits = audit.rows[0]!.rows;
          assert.equal((await state()).version, 331);
          console.log(run.pair, arm, run.queries, p95(samples.map(s => s.total)));
        } finally {
          active = undefined;
          report.dlpCalls = meter.calls;
          save();
          await pool.query('UPDATE tickets SET priority=$1,version=$2,updated_at=$3 WHERE id=$4 AND tenant_id=$5',
            [initial.priority, initial.version, initial.updated_at, id, manager.tid]);
          await pool.query('DELETE FROM audit_outbox WHERE correlation_id=ANY($1::text[])', [ids]);
          assert.ok(isDeepStrictEqual(await state(), initial));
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
