// I3-02c: the request-path latency of Shadow Evaluation on PostgreSQL (ADR-054, its residual risk
// "shadow makes the request path slower"; DOC-01 D17). Run through `pnpm run bench:shadow`
// (run-postgres.mjs --run), which starts a throwaway PostgreSQL container and passes its connection in
// AK_PG_*.
//
// The paths are those of the stand-in of an existing host (test/pg-shadow.mjs), in three modes:
//   off    the host alone (AccessKit not evaluated): the baseline;
//   shadow the host's answer, AccessKit evaluated beside it in the same transaction under a savepoint,
//          the differences delivered after the commit (here to a sink that only counts);
//   dual   both must allow (read: the confirmation; list: pg-list.mjs listPage with the host's clause
//          and the shared cursor store; update: pg-host.mjs updateTicket with its receipt and event).
// shadow − off is the cost of Shadow Evaluation on the request path. dual is shown beside them; its
// update writes AccessKit's receipt and event, which off and shadow do not, so it is not the same work.
//
// The parent builds one database from a fixed seed: ROWS tickets in org-a (default 100,000) and a tenth
// of that in org-b, as bench/list.mjs (owners from 100 employees, restricted 5%, status
// open/resolved/closed, priority 1-4); the host's own data: 1% of org-a's tickets assigned to an
// employee who does not own them; the list schema (pg-list.mjs). Then it starts `--runs` independent
// child processes (default 3), one after the other. A child, on one connection of the application
// role (RLS applies):
//   - read: for each principal, `--read-warmup` then `--read-samples` IDs (default 50 and 500) drawn
//     from a fixed seed over org-a's tickets; each ID is read in the three modes;
//   - list: for each principal, `--list-warmup` then `--list-samples` pages (default 30 and 300) of 100;
//     each mode walks its own list (off and shadow by the host's keyset, dual by its cursor), starting
//     again at the end;
//   - update: the agent, `--update-warmup` then `--update-samples` (default 20 and 200) tickets drawn
//     from those both sides let it update (not restricted, not closed); each is updated in the three
//     modes (status open or resolved, so it stays updatable). dual's version and epoch are read before
//     its call and not timed (a client holds them from its read).
//   - evaluation: for each lister, the part of a shadow page that runs in the process, without the
//     database: the plan (planAccess, whereOf) and authorize on each of the page's 100 rows, on the
//     first page of the host's list; `--list-warmup` then `--list-samples` times.
// In each sample the modes run in a rotating order, so that a drift of the machine falls on all three.
// A call is timed from the call to its result; its statements (round trips, BEGIN and COMMIT included)
// are counted. Every answer is checked: off and shadow answer the same (read, page), off and shadow
// commit, dual answers ok, not_found or committed; anything else fails the run.
// The timings depend on the machine and the container; they are not a budget for every environment.
//
// Usage: pnpm run bench:shadow [-- --runs N] [--rows N] [--read-samples N] [--read-warmup N]
//          [--list-samples N] [--list-warmup N] [--update-samples N] [--update-warmup N]
//          [--json <file>] [--raw <file>]
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { arch, platform, release } from 'node:os';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { authorize, compilePolicy, planAccess } from '@accesskit/core';
import { createCaslProvider } from '@accesskit/provider-casl';
import { catalog, catalogRef, policy } from '../../../test/support/fixtures.mjs';
import { attributesOf, whereOf } from '@accesskit/plan-kysely';
import { SCHEMA, TICKET_MAPPING, grantsTo, snapshotOf } from '../test/pg-host.mjs';
import { CURSOR_SCHEMA, cursorGrantsTo } from '../test/pg-cursor.mjs';
import { LIST_SCHEMA } from '../test/pg-list.mjs';
import { HOST_SCHEMA, dualUpdate, hostGrantsTo, hostListClause, listTickets, readTicket, shadowUpdate } from '../test/pg-shadow.mjs';
import { connect, createDatabase, createRole } from '../test/pg-support.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const num = (name, fallback) => {
  const v = Number(opt(name, fallback));
  if (!Number.isSafeInteger(v) || v < 0) throw new TypeError(`${name}: a non-negative integer`);
  return v;
};
const RUNS = num('--runs', '3');
const ROWS = num('--rows', '100000');
const READ = { warmup: num('--read-warmup', '50'), samples: num('--read-samples', '500') };
const LIST = { warmup: num('--list-warmup', '30'), samples: num('--list-samples', '300') };
const UPDATE = { warmup: num('--update-warmup', '20'), samples: num('--update-samples', '200') };
const LIMIT = 100;
const DATABASE = 'bench_shadow';
const APP = 'ak_bench_shadow_app';
const CHILD_TIMEOUT_MS = 3_600_000;
const MODES = ['off', 'shadow', 'dual'];
const POLICY_EPOCH = 1;

const READERS = [
  { name: 'agent', who: 'u-agent', detail: 'the host and AccessKit read every non-restricted ticket; the host also the restricted' },
  { name: 'employee', who: 'u-emp-007', detail: 'own tickets (about 1%); the host also its assignments' },
  { name: 'auditor', who: 'u-auditor', detail: 'the host reads nothing; AccessKit resolved or closed with priority 1' },
  { name: 'l1', who: 'svc-l1', detail: 'open tickets (about 32%)' },
];
const LISTERS = READERS.filter((r) => r.name !== 'auditor');
const UPDATER = 'u-agent';

const compiled = (() => {
  const r = compilePolicy(policy, { id: policy.id, revision: policy.revision, digest: 'sha256:test-policy', semanticsVersion: 'strict/1' }, catalog, catalogRef, createCaslProvider());
  assert.equal(r.status, 'ok');
  return r.compiled;
})();

/** A fixed-seed generator (mulberry32): the same IDs in every run of the same seed. */
function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const round = (x) => Math.round(x * 1000) / 1000;
function statsOf(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
  return { n: s.length, p50: round(q(0.5)), p95: round(q(0.95)), p99: round(q(0.99)), max: round(s.at(-1)), mean: round(s.reduce((a, b) => a + b, 0) / s.length) };
}

/** One sample of each mode, in an order that rotates with the sample. */
async function rotate(i, fn) {
  for (let k = 0; k < MODES.length; k++) await fn(MODES[(i + k) % MODES.length]);
}

function recorder() {
  return { times: Object.fromEntries(MODES.map((m) => [m, []])), statements: Object.fromEntries(MODES.map((m) => [m, []])) };
}

async function child() {
  const count = { n: 0 };
  const db = connect({ database: DATABASE, user: APP, password: process.env.AK_BENCH_APP_PASSWORD, max: 1, count });
  const run = Number(opt('--run-index', '0'));
  const failures = [];
  const fail = (m) => { if (failures.length < 20) failures.push(m); };
  let delivered = 0;
  const recordDifference = () => { delivered++; };
  const timed = async (rec, mode, measuring, call) => {
    count.n = 0;
    const t0 = performance.now();
    const r = await call();
    const ms = performance.now() - t0;
    if (measuring) {
      rec.times[mode].push(ms);
      rec.statements[mode].push(count.n);
    }
    return r;
  };
  const base = { compiled, policyEpoch: POLICY_EPOCH, tenantId: 'org-a', recordDifference };
  const out = { read: {}, list: {}, update: {} };
  try {
    const ids = (await db.transaction().execute(async (trx) => {
      await sql`select set_config('accesskit.tenant_id', 'org-a', true)`.execute(trx);
      return (await sql`select id, restricted, status from tickets order by id collate "C"`.execute(trx)).rows;
    }));
    const updatable = ids.filter((r) => !r.restricted && r.status !== 'closed').map((r) => r.id);

    // read
    for (const reader of READERS) {
      const rec = recorder();
      const next = random(0x5eed0000 + run * 16 + READERS.indexOf(reader));
      for (let i = 0; i < READ.warmup + READ.samples; i++) {
        const id = ids[Math.floor(next() * ids.length)].id;
        const answers = {};
        await rotate(i, async (mode) => {
          answers[mode] = await timed(rec, mode, i >= READ.warmup, () => readTicket(db, { ...base, mode, principalId: reader.who, id }));
        });
        if (!isDeepStrictEqual(answers.off, answers.shadow)) fail(`read ${reader.name} ${id}: off and shadow differ`);
        if (!['ok', 'not_found'].includes(answers.dual?.status)) fail(`read ${reader.name} ${id}: dual ${JSON.stringify(answers.dual).slice(0, 80)}`);
      }
      out.read[reader.name] = rec;
    }

    // list
    for (const lister of LISTERS) {
      const rec = recorder();
      const position = { off: undefined, shadow: undefined, dual: undefined };
      const restarts = { off: 0, shadow: 0, dual: 0 };
      for (let i = 0; i < LIST.warmup + LIST.samples; i++) {
        const pages = {};
        await rotate(i, async (mode) => {
          const page = await timed(rec, mode, i >= LIST.warmup, () => listTickets(db, {
            ...base, mode, principalId: lister.who, limit: LIMIT, ...(mode === 'dual' ? { cursor: position.dual } : { after: position[mode] }),
          }));
          pages[mode] = page;
          if (page.status !== 'ok' || page.items.length > LIMIT) {
            fail(`list ${lister.name} ${mode}: ${JSON.stringify(page).slice(0, 120)}`);
            position[mode] = undefined;
            return;
          }
          position[mode] = mode === 'dual' ? page.nextCursor : page.next;
          if (position[mode] === undefined && i >= LIST.warmup) restarts[mode]++;
        });
        if (!isDeepStrictEqual(pages.off, pages.shadow)) fail(`list ${lister.name} page ${i}: off and shadow differ`);
      }
      out.list[lister.name] = { ...rec, restarts };
    }

    // update
    {
      const rec = recorder();
      const next = random(0x0b5e0000 + run);
      for (let i = 0; i < UPDATE.warmup + UPDATE.samples; i++) {
        const id = updatable[Math.floor(next() * updatable.length)];
        const status = next() < 0.5 ? 'open' : 'resolved';
        await rotate(i, async (mode) => {
          const measuring = i >= UPDATE.warmup;
          if (mode === 'dual') {
            // What a client holds from its read: not timed.
            const held = await db.transaction().execute(async (trx) => {
              await sql`select set_config('accesskit.tenant_id', 'org-a', true)`.execute(trx);
              const principal = await snapshotOf(trx, UPDATER, 'org-a');
              const row = (await sql`select version from tickets where id = ${id}`.execute(trx)).rows[0];
              return { accessEpoch: principal.accessEpoch, version: String(row.version) };
            });
            const n = `${run}-${i}`;
            const r = await timed(rec, mode, measuring, () => dualUpdate(db, {
              compiled, policyEpoch: POLICY_EPOCH, recordDifference,
              tenantId: 'org-a', id, principalId: UPDATER, ...held, changes: { status },
              operation: { operationId: `op-${n}`, purpose: 'ticket.update', fingerprint: `sha256:${n}` },
              record: { decisionId: `decision-${n}`, eventId: `event-${n}`, at: new Date().toISOString() },
            }));
            if (r.status !== 'committed') fail(`update ${id} dual: ${JSON.stringify(r).slice(0, 80)}`);
          } else {
            const r = await timed(rec, mode, measuring, () => shadowUpdate(db, { ...base, mode, principalId: UPDATER, id, status }));
            if (r.status !== 'committed') fail(`update ${id} ${mode}: ${JSON.stringify(r).slice(0, 80)}`);
          }
        });
      }
      out.update.agent = rec;
    }
    // evaluation: AccessKit's work on a shadow page in the process (no statement).
    out.evaluation = {};
    for (const lister of LISTERS) {
      const { principal, rows } = await db.transaction().execute(async (trx) => {
        await sql`select set_config('accesskit.tenant_id', 'org-a', true)`.execute(trx);
        const p = await snapshotOf(trx, lister.who, 'org-a');
        const r = (await sql`select * from tickets where tenant_id collate "C" = 'org-a' and ${hostListClause({ principal: p, action: 'read' })}
          order by id collate "C" limit ${LIMIT}`.execute(trx)).rows;
        return { principal: p, rows: r };
      });
      const times = [];
      let allowed = 0;
      for (let i = 0; i < LIST.warmup + LIST.samples; i++) {
        const t0 = performance.now();
        const plan = planAccess(compiled, principal, 'Ticket', 'read', principal.accessEpoch);
        if (plan.status === 'ok') whereOf(plan, TICKET_MAPPING);
        let n = 0;
        for (const row of rows) {
          const d = authorize(compiled, {
            principal,
            resource: { type: 'Ticket', id: row.id, tenantId: row.tenant_id, version: String(row.version), attributes: attributesOf(row, TICKET_MAPPING) },
            action: 'read',
            expectedAccessEpoch: principal.accessEpoch,
          });
          if (d.outcome === 'allow') n++;
        }
        const ms = performance.now() - t0;
        if (i >= LIST.warmup) times.push(ms);
        allowed = n;
      }
      out.evaluation[lister.name] = { times, rows: rows.length, allowed };
    }
    // Let the shadow deliveries (microtasks after each commit) finish before reporting them.
    await new Promise((resolve) => setImmediate(resolve));
    process.stdout.write(JSON.stringify({ out, delivered, failures }));
  } finally {
    await db.destroy();
  }
}

async function parent() {
  const failures = [];
  const owner = await createDatabase(DATABASE);
  const appPassword = await createRole(owner, APP, 'nosuperuser nobypassrls');
  const setup = {};
  try {
    for (const s of [...SCHEMA, ...CURSOR_SCHEMA, ...LIST_SCHEMA, ...HOST_SCHEMA, ...grantsTo(APP), ...cursorGrantsTo(APP), ...hostGrantsTo(APP)]) await sql.raw(s).execute(owner);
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
    const t0 = performance.now();
    await owner.connection().execute(async (c) => {
      await sql`select setseed(0.2468)`.execute(c);
      for (const [tenant, n] of [['org-a', ROWS], ['org-b', Math.round(ROWS / 10)]]) {
        await sql`insert into tickets (tenant_id, id, owner_id, restricted, status, title, priority)
          select ${tenant}, 't-' || lpad(i::text, 6, '0'), 'u-emp-' || lpad(floor(random() * 100)::int::text, 3, '0'), random() < 0.05,
            (array['open', 'resolved', 'closed'])[1 + floor(random() * 3)::int], 'title ' || i, 1 + floor(random() * 4)::int
          from generate_series(0, ${n - 1}) as i order by i`.execute(c);
      }
      // The host's own data: 1% of org-a's tickets assigned to an employee who does not own them.
      await sql`insert into ticket_assignees (tenant_id, ticket_id, principal_id)
        select tenant_id, id, 'u-emp-' || lpad(((substr(owner_id, 7)::int + 1 + floor(random() * 99)::int) % 100)::text, 3, '0')
        from tickets where tenant_id = 'org-a' and random() < 0.01 order by id`.execute(c);
    });
    await sql`vacuum (analyze)`.execute(owner);
    setup.rowsMs = Math.round(performance.now() - t0);
    setup.share = (await sql`select count(*)::int as n, count(*) filter (where restricted)::float / count(*) as restricted,
      count(*) filter (where status = 'closed')::float / count(*) as closed,
      (select count(*)::int from ticket_assignees) as assignments,
      (select count(*)::int from ticket_assignees where principal_id = 'u-emp-007') as "employeeAssignments"
      from tickets where tenant_id = 'org-a'`.execute(owner)).rows[0];
  } finally {
    await owner.destroy();
  }

  const runs = [];
  const self = fileURLToPath(import.meta.url);
  for (let i = 0; i < RUNS; i++) {
    try {
      const out = execFileSync(process.execPath, [self, '--child', '--run-index', String(i),
        '--read-samples', String(READ.samples), '--read-warmup', String(READ.warmup),
        '--list-samples', String(LIST.samples), '--list-warmup', String(LIST.warmup),
        '--update-samples', String(UPDATE.samples), '--update-warmup', String(UPDATE.warmup)], {
        encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'],
        env: { ...process.env, AK_BENCH_APP_PASSWORD: appPassword },
      });
      const r = JSON.parse(out);
      for (const f of r.failures) failures.push(`run ${i + 1}: ${f}`);
      runs.push(r);
    } catch (e) {
      failures.push(`run ${i + 1}: child failed (${e.signal ?? `exit ${e.status}`})`);
    }
  }
  const pg = connect({ database: DATABASE });
  const server = (await sql`select version() as v`.execute(pg)).rows[0].v.split(' ').slice(0, 2).join(' ');
  await pg.destroy();

  const summary = {
    node: process.version, platform: platform(), osRelease: release(), arch: arch(), server,
    runs: runs.length, rows: ROWS, pageLimit: LIMIT, read: READ, list: LIST, update: UPDATE, setup,
    paths: {},
  };
  for (const path of ['read', 'list', 'update']) {
    const who = path === 'read' ? READERS : path === 'list' ? LISTERS : [{ name: 'agent', detail: 'not restricted, not closed; status open or resolved' }];
    summary.paths[path] = {};
    for (const w of who) {
      const entry = { detail: w.detail, statements: {}, runs: [] };
      for (const run of runs) {
        const r = run.out[path][w.name];
        const stats = Object.fromEntries(MODES.map((m) => [m, statsOf(r.times[m])]));
        for (const m of MODES) entry.statements[m] = [Math.min(...r.statements[m], entry.statements[m]?.[0] ?? Infinity), Math.max(...r.statements[m], entry.statements[m]?.[1] ?? -Infinity)];
        entry.runs.push({
          ...stats,
          shadowMinusOff: { p50: round(stats.shadow.p50 - stats.off.p50), p95: round(stats.shadow.p95 - stats.off.p95), mean: round(stats.shadow.mean - stats.off.mean) },
          ...(r.restarts === undefined ? {} : { restarts: r.restarts }),
        });
      }
      summary.paths[path][w.name] = entry;
    }
  }
  summary.evaluation = {};
  for (const w of LISTERS) {
    summary.evaluation[w.name] = { rows: runs[0]?.out.evaluation[w.name].rows, allowed: runs[0]?.out.evaluation[w.name].allowed, runs: runs.map((run) => statsOf(run.out.evaluation[w.name].times)) };
  }
  summary.delivered = runs.map((r) => r.delivered);
  summary.failures = failures;
  console.log(JSON.stringify(summary, null, 2));
  const json = opt('--json');
  if (json !== undefined) writeFileSync(json, `${JSON.stringify(summary, null, 2)}\n`);
  const raw = opt('--raw');
  if (raw !== undefined) {
    const rounded = (r) => Object.fromEntries(MODES.map((m) => [m, r.times[m].map(round)]));
    writeFileSync(raw, `${JSON.stringify({ ...summary, raw: runs.map((run) => Object.fromEntries(['read', 'list', 'update'].map((path) => [path, Object.fromEntries(Object.entries(run.out[path]).map(([w, r]) => [w, rounded(r)]))]))) })}\n`);
  }
  const ok = failures.length === 0 && runs.length === RUNS;
  console.error(ok ? `bench:shadow: ok (${runs.length} runs)` : `bench:shadow: ${failures.length} failure(s)`);
  process.exit(ok ? 0 : 1);
}

if (args.includes('--child')) await child();
else await parent();
