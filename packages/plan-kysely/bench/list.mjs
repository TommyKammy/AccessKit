// I3-01d: the list measurement on PostgreSQL (08 §2 DB一覧 on the I3-01 adapter; ADR-037, ADR-047;
// I1-08e §3.4, the N+1). Run through `pnpm run bench:postgres` (run-postgres.mjs --run), which starts
// a throwaway PostgreSQL container and passes its connection in AK_PG_*.
//
// The parent:
//   - builds one database with synthetic rows from a fixed seed (as I1-08e §3.1): 100,000 tickets in
//     org-a, 10,000 in org-b; owners from 100 employees, restricted 5%, status open/resolved/closed,
//     priority 1-4; the schema of pg-host.mjs with the shared cursor store (pg-cursor.mjs);
//   - for each scenario's first page, the query plan and its execution time (EXPLAIN ANALYZE) in
//     three states: the primary key only, the COLLATE "C" indexes without the guards' statistics, and
//     the full list schema (pg-list.mjs LIST_SCHEMA); and a short timing of pages in each state;
//   - then starts `--runs` independent child processes (default 3), one after the other, on the full
//     schema. A child walks each scenario's list page by page with the cursor (pages of 100, the
//     shared store), starting again from the first page when the list ends, in two modes: batched
//     (`--warmup` then `--samples` pages, default 100 and 1000) and per_row (the SQLite host's N+1:
//     `--per-row-warmup` then `--per-row-samples`, default 20 and 200: each of its pages is ~300
//     statements). Each page is timed from the call to its result (listPage: one READ COMMITTED
//     transaction; the rows decided by authorize; the epoch confirmed; the next cursor stored). The
//     statements of a page (round trips, BEGIN and COMMIT included) are counted.
// Every page must be ok with at most 100 items, else the run fails. The batched p95 is compared with
// the initial budget of 100 ms (08 §2). The timings depend on the machine and the container; they are
// not a budget for every environment.
//
// Usage: pnpm run bench:postgres [-- --runs N] [--samples N] [--warmup N] [--per-row-samples N]
//          [--per-row-warmup N] [--rows N] [--json <file>] [--raw <file>]
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { arch, platform, release } from 'node:os';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import { CompiledQuery, sql } from 'kysely';
import { compilePolicy, planAccess } from '@accesskit/core';
import { createCaslProvider } from '@accesskit/provider-casl';
import { pageOf, withAuthzContext } from '@accesskit/plan-kysely';
import { catalog, catalogRef, policy } from '../../../test/support/fixtures.mjs';
import { SCHEMA, TICKET_MAPPING, grantsTo, snapshotOf } from '../test/pg-host.mjs';
import { CURSOR_SCHEMA, cursorGrantsTo } from '../test/pg-cursor.mjs';
import { LIST_INDEXES, LIST_STATISTICS, TICKET_FILTERS, listPage } from '../test/pg-list.mjs';
import { connect, createDatabase, createRole } from '../test/pg-support.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const RUNS = Number(opt('--runs', '3'));
const SAMPLES = Number(opt('--samples', '1000'));
const WARMUP = Number(opt('--warmup', '100'));
const PER_ROW_SAMPLES = Number(opt('--per-row-samples', '200'));
const PER_ROW_WARMUP = Number(opt('--per-row-warmup', '20'));
const ROWS = Number(opt('--rows', '100000'));
const PRE_SAMPLES = 100; // pages per scenario in each state of the schema (a short timing; the plan is the point)
const LIMIT = 100;
const BUDGET_P95_MS = 100;
const DATABASE = 'bench_list';
const APP = 'ak_bench_app';
const CHILD_TIMEOUT_MS = 3_600_000;

const SCENARIOS = [
  { name: 'ticket.agent', detail: 'agent: every non-restricted ticket (about 95%)', who: 'u-agent' },
  { name: 'ticket.agent.status', detail: 'agent with the status filter (open, about 32%)', who: 'u-agent', filters: [{ name: 'status', value: 'open' }] },
  { name: 'ticket.employee', detail: 'an employee: own tickets only (about 1%)', who: 'u-emp-007' },
  { name: 'ticket.auditor', detail: 'auditor: resolved or closed with priority 1 (about 16%)', who: 'u-auditor' },
  { name: 'ticket.l1', detail: 'L1 service: open tickets (about 32%)', who: 'svc-l1' },
];

const compiled = (() => {
  const r = compilePolicy(policy, { id: policy.id, revision: policy.revision, digest: 'sha256:test-policy', semanticsVersion: 'strict/1' }, catalog, catalogRef, createCaslProvider());
  assert.equal(r.status, 'ok');
  return r.compiled;
})();

function statsOf(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
  const round = (x) => Math.round(x * 1000) / 1000;
  return { n: s.length, p50: round(q(0.5)), p95: round(q(0.95)), p99: round(q(0.99)), max: round(s.at(-1)), mean: round(s.reduce((a, b) => a + b, 0) / s.length) };
}

/** Walks a scenario's list: `warmup` pages, then `samples` timed pages; the timings, statements and failures. */
async function walk(db, count, sc, mode, warmup, samples) {
  const failures = [];
  let cursor;
  let restarts = 0;
  const times = [];
  const statements = [];
  for (let i = 0; i < warmup + samples; i++) {
    count.n = 0;
    const t0 = performance.now();
    const page = await listPage(db, { compiled, policyEpoch: 1, tenantId: 'org-a', principalId: sc.who, filters: sc.filters ?? [], cursor, limit: LIMIT, mode });
    const ms = performance.now() - t0;
    if (page.status !== 'ok' || page.items.length > LIMIT) {
      if (failures.length < 5) failures.push(`${mode}: ${JSON.stringify(page).slice(0, 120)}`);
      cursor = undefined;
      continue;
    }
    cursor = page.nextCursor;
    if (i >= warmup) {
      times.push(ms);
      statements.push(count.n);
      if (cursor === undefined) restarts++;
    }
  }
  return { times, statements: [Math.min(...statements), Math.max(...statements)], restarts, failures };
}

/** The first page's query plan as the application role runs it: the node types, the indexes, the execution time. */
async function firstPagePlan(db, sc) {
  return withAuthzContext(db, { 'accesskit.tenant_id': 'org-a' }, async (t) => {
    const principal = await snapshotOf(t, sc.who, 'org-a');
    const plan = planAccess(compiled, principal, 'Ticket', 'read', principal.accessEpoch);
    const filters = (sc.filters ?? []).map((f) => ({ ...TICKET_FILTERS[f.name], value: f.value }));
    const page = pageOf(t.selectFrom('tickets').selectAll(), plan, TICKET_MAPPING, { filters, limit: LIMIT + 1 });
    const c = page.query.compile();
    const r = await t.executeQuery(CompiledQuery.raw(`explain (analyze, format json) ${c.sql}`, [...c.parameters]));
    const [explained] = r.rows[0]['QUERY PLAN'];
    const nodes = [];
    const visit = (n) => { nodes.push(n['Index Name'] === undefined ? n['Node Type'] : `${n['Node Type']} ${n['Index Name']}`); for (const k of n.Plans ?? []) visit(k); };
    visit(explained.Plan);
    return { nodes, executionMs: Math.round(explained['Execution Time'] * 1000) / 1000 };
  });
}

async function child() {
  const count = { n: 0 };
  const db = connect({ database: DATABASE, user: APP, password: process.env.AK_BENCH_APP_PASSWORD, max: 1, count });
  try {
    const scenarios = {};
    for (const sc of SCENARIOS) {
      const batched = await walk(db, count, sc, 'batched', WARMUP, SAMPLES);
      const perRow = await walk(db, count, sc, 'per_row', PER_ROW_WARMUP, PER_ROW_SAMPLES);
      scenarios[sc.name] = { batched, per_row: perRow };
    }
    process.stdout.write(JSON.stringify({ scenarios }));
  } finally {
    await db.destroy();
  }
}

async function parent() {
  const failures = [];
  const owner = await createDatabase(DATABASE);
  const appPassword = await createRole(owner, APP, 'nosuperuser nobypassrls');
  const setup = {};
  const states = {};
  try {
    for (const s of [...SCHEMA, ...CURSOR_SCHEMA, ...grantsTo(APP), ...cursorGrantsTo(APP)]) await sql.raw(s).execute(owner);
    await sql`insert into tenants (tenant_id) values ('org-a'), ('org-b')`.execute(owner);
    const principals = [
      ...Array.from({ length: 100 }, (_, i) => [`u-emp-${String(i).padStart(3, '0')}`, 'human', 'employee']),
      ['u-agent', 'human', 'agent'], ['u-auditor', 'human', 'auditor'], ['svc-l1', 'service', 'l1-responder'],
    ];
    for (const [id, kind, role] of principals) {
      await sql`insert into principals (id, kind, active) values (${id}, ${kind}, true)`.execute(owner);
      await sql`insert into memberships (principal_id, tenant_id, active) values (${id}, 'org-a', true)`.execute(owner);
      await sql`insert into role_assignments (principal_id, tenant_id, role) values (${id}, 'org-a', ${role})`.execute(owner);
    }
    // Synthetic rows from a fixed seed, in one session (setseed, then random() in order).
    const t0 = performance.now();
    await owner.connection().execute(async (c) => {
      await sql`select setseed(0.2468)`.execute(c);
      for (const [tenant, n] of [['org-a', ROWS], ['org-b', Math.round(ROWS / 10)]]) {
        await sql`insert into tickets (tenant_id, id, owner_id, restricted, status, title, priority)
          select ${tenant}, 't-' || lpad(i::text, 6, '0'), 'u-emp-' || lpad(floor(random() * 100)::int::text, 3, '0'), random() < 0.05,
            (array['open', 'resolved', 'closed'])[1 + floor(random() * 3)::int], 'title ' || i, 1 + floor(random() * 4)::int
          from generate_series(0, ${n - 1}) as i order by i`.execute(c);
      }
    });
    // VACUUM as well: autovacuum after the bulk insert would otherwise run during the timings.
    await sql`vacuum (analyze)`.execute(owner);
    setup.rowsMs = Math.round(performance.now() - t0);
    setup.share = (await sql`select count(*) filter (where restricted)::float / count(*) as restricted, count(*)::int as n from tickets where tenant_id = 'org-a'`.execute(owner)).rows[0];

    // The states before the full schema, and the full schema.
    const app = connect({ database: DATABASE, user: APP, password: appPassword, max: 1, count: { n: 0 } });
    const count = { n: 0 };
    const timed = connect({ database: DATABASE, user: APP, password: appPassword, max: 1, count });
    try {
      const stateOf = async (name) => {
        states[name] = {};
        for (const sc of SCENARIOS) {
          const plan = await firstPagePlan(app, sc);
          const w = await walk(timed, count, sc, 'batched', 20, PRE_SAMPLES);
          for (const f of w.failures) failures.push(`${name}: ${sc.name}: ${f}`);
          states[name][sc.name] = { firstPage: plan, batched: statsOf(w.times) };
        }
      };
      await stateOf('primary_key_only');
      for (const s of LIST_INDEXES) await sql.raw(s).execute(owner);
      await sql`analyze tickets`.execute(owner);
      await stateOf('indexes_without_statistics');
      for (const s of LIST_STATISTICS) await sql.raw(s).execute(owner);
      await sql`analyze tickets`.execute(owner);
      await stateOf('list_schema');
    } finally {
      await app.destroy();
      await timed.destroy();
    }
    await sql`delete from list_cursors`.execute(owner);
  } finally {
    await owner.destroy();
  }

  const runs = [];
  const self = fileURLToPath(import.meta.url);
  for (let i = 0; i < RUNS; i++) {
    try {
      const out = execFileSync(process.execPath, [self, '--child', '--samples', String(SAMPLES), '--warmup', String(WARMUP), '--per-row-samples', String(PER_ROW_SAMPLES), '--per-row-warmup', String(PER_ROW_WARMUP)], {
        encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'],
        env: { ...process.env, AK_BENCH_APP_PASSWORD: appPassword },
      });
      runs.push(JSON.parse(out));
    } catch (e) {
      failures.push(`run ${i + 1}: child failed (${e.signal ?? `exit ${e.status}`})`);
    }
  }
  const pg = connect({ database: DATABASE });
  const server = (await sql`select version() as v`.execute(pg)).rows[0].v.split(' ').slice(0, 2).join(' ');
  await pg.destroy();
  const summary = {
    node: process.version, platform: platform(), osRelease: release(), arch: arch(), server,
    runs: runs.length, samples: SAMPLES, warmup: WARMUP, perRowSamples: PER_ROW_SAMPLES, perRowWarmup: PER_ROW_WARMUP,
    rows: ROWS, pageLimit: LIMIT, budgetP95Ms: BUDGET_P95_MS, setup, states, scenarios: {},
  };
  for (const [i, run] of runs.entries()) {
    for (const sc of SCENARIOS) {
      const r = run.scenarios[sc.name];
      const entry = (summary.scenarios[sc.name] ??= { detail: sc.detail, batched: { statements: r.batched.statements, runs: [] }, per_row: { statements: r.per_row.statements, runs: [] } });
      for (const mode of ['batched', 'per_row']) {
        const stats = statsOf(r[mode].times);
        entry[mode].runs.push({ ...stats, restarts: r[mode].restarts });
        for (const f of r[mode].failures) failures.push(`run ${i + 1}: ${sc.name}: ${f}`);
      }
      const p95 = entry.batched.runs.at(-1).p95;
      if (!(p95 <= BUDGET_P95_MS)) failures.push(`run ${i + 1}: ${sc.name} batched p95 ${p95} ms > ${BUDGET_P95_MS} ms`);
    }
  }
  summary.failures = failures;
  console.log(JSON.stringify(summary, null, 2));
  const json = opt('--json');
  if (json !== undefined) writeFileSync(json, `${JSON.stringify(summary, null, 2)}\n`);
  const raw = opt('--raw');
  if (raw !== undefined) {
    writeFileSync(raw, `${JSON.stringify({ ...summary, raw: runs.map((r) => Object.fromEntries(SCENARIOS.map((sc) => [sc.name, {
      batched: r.scenarios[sc.name].batched.times.map((x) => Math.round(x * 1000) / 1000),
      per_row: r.scenarios[sc.name].per_row.times.map((x) => Math.round(x * 1000) / 1000),
    }]))) })}\n`);
  }
  console.error(failures.length === 0 && runs.length === RUNS ? `bench:postgres: ok (${runs.length} runs)` : `bench:postgres: ${failures.length} failure(s)`);
  process.exit(failures.length === 0 && runs.length === RUNS ? 0 : 1);
}

if (args.includes('--child')) await child();
else await parent();
