// I1-08e: the list measurement of the I1 Gate (08 §2 DB一覧: 100,000 synthetic rows, pages of 100,
// the same tenant filter, an appropriate index, each row checked as a single read; initial budget
// p95 ≤ 100 ms). Run through `pnpm run bench:list`, which first builds the packages (tsc -b).
//
// The parent starts `--runs` independent child processes (default 3), one after the other. A child:
//   - builds two databases in a temporary directory, with synthetic rows from a fixed seed:
//     tickets (100,000 in org-a, 10,000 in org-b) and projects (100,000 in ws-a, 10,000 in ws-b, with
//     per-project members for the existing host's authorization, I1-08c);
//   - serves them with the reference host on loopback HTTP: the Ticket host (policy.example.json)
//     and the Project host with the existing host's authorization composed by AND (ADR-045);
//   - for each scenario (a principal, and an optional filter) walks the list page by page with the
//     cursor (pages of 100), starting again from the first page when the list ends: `--warmup`
//     requests, then `--samples` timed requests (default 1000). Each request is timed from fetch to
//     the end of the body. Every answer must be 200 with at most 100 items, or the run fails;
//   - counts the database lookups of one page (the N+1 of I1-02 #4): the plan's ID query and each
//     row lookup (the single-read path's load and final check, and the page's confirmation);
//   - reports the query plan (EXPLAIN QUERY PLAN) of each scenario's first page.
//
// The timings depend on the machine; they are not a budget for every environment (08 §2).
//
// Usage: node examples/reference-host/bench/list.mjs [--runs N] [--samples N] [--warmup N] [--rows N] [--raw <file>] [--json <file>]
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, release, tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const RUNS = Number(opt('--runs', '3'));
const SAMPLES = Number(opt('--samples', '1000'));
const WARMUP = Number(opt('--warmup', '100'));
const ROWS = Number(opt('--rows', '100000'));
const LIMIT = 100;
const BUDGET_P95_MS = 100;
const CHILD_TIMEOUT_MS = 1_800_000;

if (args.includes('--child')) await child();
else parent();

function statsOf(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
  const round = (x) => Math.round(x * 1000) / 1000;
  return { n: s.length, p50: round(q(0.5)), p95: round(q(0.95)), p99: round(q(0.99)), max: round(s.at(-1)), mean: round(s.reduce((a, b) => a + b, 0) / s.length) };
}

function parent() {
  const self = fileURLToPath(import.meta.url);
  const runs = [];
  const failures = [];
  for (let i = 0; i < RUNS; i++) {
    let out;
    try {
      out = execFileSync(process.execPath, [self, '--child', '--samples', String(SAMPLES), '--warmup', String(WARMUP), '--rows', String(ROWS)], {
        encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'],
      });
    } catch (e) {
      failures.push(`run ${i + 1}: child failed (${e.signal ?? `exit ${e.status}`})`);
      continue;
    }
    runs.push(JSON.parse(out));
  }
  const summary = {
    node: process.version, platform: platform(), osRelease: release(), arch: arch(),
    runs: runs.length, samples: SAMPLES, warmup: WARMUP, rows: ROWS, pageLimit: LIMIT, budgetP95Ms: BUDGET_P95_MS,
    setup: runs.map((r) => r.setup), scenarios: {},
  };
  for (const [i, run] of runs.entries()) {
    for (const [name, s] of Object.entries(run.scenarios)) {
      const stats = statsOf(s.samples);
      const entry = (summary.scenarios[name] ??= { detail: s.detail, lookups: s.lookups, queryPlan: s.queryPlan, runs: [] });
      entry.runs.push({ ...stats, pagesWalked: s.pagesWalked, restarts: s.restarts });
      if (!(stats.p95 <= BUDGET_P95_MS)) failures.push(`run ${i + 1}: ${name} p95 ${stats.p95} ms > ${BUDGET_P95_MS} ms`);
      for (const f of s.failures) failures.push(`run ${i + 1}: ${name}: ${f}`);
    }
  }
  summary.failures = failures;
  console.log(JSON.stringify(summary, null, 2));
  const raw = opt('--raw');
  if (raw !== undefined) writeFileSync(raw, `${JSON.stringify({ ...summary, raw: runs.map((r) => Object.fromEntries(Object.entries(r.scenarios).map(([k, v]) => [k, v.samples.map((x) => Math.round(x * 1000) / 1000)]))) })}\n`);
  const json = opt('--json');
  if (json !== undefined) writeFileSync(json, `${JSON.stringify(summary, null, 2)}\n`);
  console.error(failures.length === 0 ? `bench:list: ok (${runs.length} runs)` : `bench:list: ${failures.length} failure(s)`);
  process.exit(failures.length === 0 && runs.length === RUNS ? 0 : 1);
}

async function child() {
  const here = dirname(fileURLToPath(import.meta.url));
  const fixtures = join(here, '../../../docs/plan/v0.1/fixtures');
  const project = join(here, '../fixtures/workspace-project');
  const config = join(here, '../config');
  const { Database } = await import('node:sqlite');
  const { createDatabase, openTicketStore } = await import('../src/db.mjs');
  const { openDirectory, principalRecords } = await import('../src/directory.mjs');
  const { activatePolicy, activateProtection, readDocument } = await import('../src/policy.mjs');
  const { createHost } = await import('../test/fixture-host.mjs');
  const { ticketResource } = await import('../src/resources.mjs');
  const { openPolicySource } = await import('../src/pap.mjs');
  const { openProjectStore, projectResource, PROJECT } = await import('../src/projects.mjs');
  const { openProjectMembershipAuthorization } = await import('../src/host-authz.mjs');
  const { TICKET } = await import('../src/snapshot.mjs');
  const { pageQueryOf } = await import('../src/plan-sql.mjs');
  const { planAccess } = await import('@accesskit-js/core');

  // A fixed-seed generator (xorshift32): the same rows in every run.
  let seed = 0x2468ace1;
  const rand = () => {
    seed ^= seed << 13; seed >>>= 0;
    seed ^= seed >>> 17;
    seed ^= seed << 5; seed >>>= 0;
    return seed / 0x100000000;
  };
  const pick = (xs) => xs[Math.floor(rand() * xs.length)];
  const pad = (n) => String(n).padStart(6, '0');
  const dir = mkdtempSync(join(tmpdir(), 'ak-bench-list-'));
  const setup = {};
  try {
    // ---- tickets ----
    const EMPLOYEES = Array.from({ length: 100 }, (_, i) => `u-emp-${String(i).padStart(3, '0')}`);
    const ticketPrincipals = [
      ...EMPLOYEES.map((id) => ({ id, kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'] })),
      { id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'] },
      { id: 'u-auditor', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['auditor'] },
      { id: 'svc-l1', kind: 'service', tenantId: 'org-a', active: true, membershipActive: true, roles: ['l1-responder'] },
      { id: 'u-agent-b', kind: 'human', tenantId: 'org-b', active: true, membershipActive: true, roles: ['agent'] },
    ];
    const ticketRows = [];
    for (const [tenant, n] of [['org-a', ROWS], ['org-b', Math.round(ROWS / 10)]]) {
      for (let i = 0; i < n; i++) {
        ticketRows.push({
          tenant_id: tenant, id: `t-${pad(i)}`, version: 1, owner_id: pick(EMPLOYEES), restricted: rand() < 0.05 ? 1 : 0,
          status: pick(['open', 'resolved', 'closed']), priority: 1 + Math.floor(rand() * 4),
          title: `title ${i}`, internal_note: `note ${i}`,
        });
      }
    }
    const ticketPath = join(dir, 'tickets.sqlite');
    let t0 = performance.now();
    createDatabase(ticketPath, { tickets: ticketRows, tenants: { 'org-a': 1, 'org-b': 1 }, principals: principalRecords(ticketPrincipals) });
    setup.ticketsMs = Math.round(performance.now() - t0);

    // ---- projects ----
    const LEADS = Array.from({ length: 100 }, (_, i) => `u-lead-${String(i).padStart(3, '0')}`);
    const projectPrincipals = [
      ...LEADS.map((id) => ({ id, kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['member'] })),
      { id: 'u-maint', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['maintainer'] },
      { id: 'u-guest', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['guest'] },
      { id: 'u-maint-b', kind: 'human', tenantId: 'ws-b', active: true, membershipActive: true, roles: ['maintainer'] },
    ];
    const projectRows = [];
    const members = [];
    for (const [tenant, n] of [['ws-a', ROWS], ['ws-b', Math.round(ROWS / 10)]]) {
      for (let i = 0; i < n; i++) {
        const id = `p-${pad(i)}`;
        projectRows.push({
          tenant_id: tenant, id, version: 1, lead_id: pick(LEADS), visibility: rand() < 0.8 ? 'workspace' : 'private',
          archived: rand() < 0.1 ? 1 : 0, status: pick(['planned', 'active', 'done']), name: `name ${i}`, description: `description ${i}`,
        });
        // The guest is a project member (viewer) of about 1% of the projects: the existing host lets it read them.
        if (tenant === 'ws-a' && rand() < 0.01) members.push({ tenantId: tenant, projectId: id, principalId: 'u-guest', role: 'viewer' });
        if (tenant === 'ws-a' && rand() < 0.02) members.push({ tenantId: tenant, projectId: id, principalId: 'u-lead-007', role: 'editor' });
      }
    }
    const projectPath = join(dir, 'projects.sqlite');
    const policyDoc = readDocument(join(project, 'policy.json'));
    t0 = performance.now();
    createDatabase(projectPath, {
      projects: projectRows, projectMembers: members, tenants: { 'ws-a': 1, 'ws-b': 1 }, principals: principalRecords(projectPrincipals),
      policies: [{ tenantId: 'ws-a', policyId: 'project-policy', revision: 1, document: JSON.stringify(policyDoc.value), catalogDigest: readDocument(join(project, 'catalog.json')).digest, active: true }],
    });
    setup.projectsMs = Math.round(performance.now() - t0);
    setup.projectMembers = members.length;

    // ---- hosts, with lookups counted ----
    let lookups = { plan: 0, row: 0 };
    const counting = (store) => ({
      find: (tenantId, id) => { lookups.row++; return store.find(tenantId, id); },
      listIds: (plan, page) => { lookups.plan++; return store.listIds(plan, page); },
    });
    const ticketStore = openTicketStore(ticketPath);
    const ticketDirectory = openDirectory(ticketPath);
    const policy = activatePolicy(join(fixtures, 'policy.example.json'), join(fixtures, 'catalog.example.json'));
    const ticketProtections = new Map([[policy.tenantId, activateProtection(policy.compiled, join(config, 'ticket-read.profile.json'))]]);
    const ticketPolicies = new Map([[policy.tenantId, policy.compiled]]);
    const ticketHost = createHost({
      policies: ticketPolicies, store: ticketStore, directory: ticketDirectory,
      resources: [ticketResource({ store: counting(ticketStore), protections: ticketProtections })],
    });
    const projectStore = openProjectStore(projectPath);
    const projectDirectory = openDirectory(projectPath);
    const source = openPolicySource(projectPath, { catalogPath: join(project, 'catalog.json'), profiles: { 'ws-a': join(config, 'project-read.profile.json') } });
    const authz = openProjectMembershipAuthorization(projectPath);
    const projectHost = createHost({
      policies: source.policies, store: projectStore, directory: projectDirectory,
      resources: [projectResource({ store: counting(projectStore), protections: source.protectionsOf('Project'), hostAuthorization: authz })],
    });
    const ticketBase = await ticketHost.listen();
    const projectBase = await projectHost.listen();

    const SCENARIOS = [
      // name, host, directory, principal, path, the plan's mapping and policies (for the query plan), host condition
      { name: 'ticket.agent', detail: 'agent: every non-restricted ticket (about 95%)', base: ticketBase, dir: ticketDirectory, who: 'u-agent', path: '/v1/tickets' },
      { name: 'ticket.agent.status', detail: 'agent with the status filter (open, about 32%)', base: ticketBase, dir: ticketDirectory, who: 'u-agent', path: '/v1/tickets', query: 'status=open' },
      { name: 'ticket.employee', detail: 'an employee: own tickets only (about 1%)', base: ticketBase, dir: ticketDirectory, who: 'u-emp-007', path: '/v1/tickets' },
      { name: 'ticket.auditor', detail: 'auditor: resolved or closed with priority 1 (about 16%)', base: ticketBase, dir: ticketDirectory, who: 'u-auditor', path: '/v1/tickets' },
      { name: 'ticket.l1', detail: 'L1 service: open tickets (about 32%)', base: ticketBase, dir: ticketDirectory, who: 'svc-l1', path: '/v1/tickets' },
      { name: 'project.maintainer', detail: 'maintainer: every project; the existing host allows all (AND)', base: projectBase, dir: projectDirectory, who: 'u-maint', path: '/v1/projects' },
      { name: 'project.member', detail: 'a member: workspace-visible or led (about 80%), AND the existing host (workspace-visible or project member)', base: projectBase, dir: projectDirectory, who: 'u-lead-007', path: '/v1/projects' },
      { name: 'project.guest', detail: 'a guest: projects it leads (none) AND the host (its 1% memberships): an empty list', base: projectBase, dir: projectDirectory, who: 'u-guest', path: '/v1/projects' },
    ];

    const scenarios = {};
    for (const sc of SCENARIOS) {
      const token = sc.dir.createSession(sc.who);
      const failures = [];
      let cursor;
      let pagesWalked = 0;
      let restarts = 0;
      const once = async () => {
        const q = [`limit=${LIMIT}`, ...(sc.query === undefined ? [] : [sc.query]), ...(cursor === undefined ? [] : [`cursor=${cursor}`])].join('&');
        const res = await fetch(`${sc.base}${sc.path}?${q}`, { headers: { authorization: `Bearer ${token}` } });
        const text = await res.text();
        if (res.status !== 200) {
          if (failures.length < 5) failures.push(`status ${res.status} ${text.slice(0, 80)}`);
          cursor = undefined;
          return;
        }
        const body = JSON.parse(text);
        if (!Array.isArray(body.items) || body.items.length > LIMIT) failures.push('a page of more than the limit');
        pagesWalked++;
        cursor = body.nextCursor;
        if (cursor === undefined) restarts++;
      };
      // One page's lookups, from the first page.
      cursor = undefined;
      lookups = { plan: 0, row: 0 };
      const firstRes = await fetch(`${sc.base}${sc.path}?limit=${LIMIT}${sc.query === undefined ? '' : `&${sc.query}`}`, { headers: { authorization: `Bearer ${token}` } });
      const first = JSON.parse(await firstRes.text());
      const pageLookups = { rows: first.items?.length ?? 0, planQueries: lookups.plan, rowLookups: lookups.row };
      cursor = undefined;
      for (let i = 0; i < WARMUP; i++) await once();
      cursor = undefined;
      pagesWalked = 0;
      restarts = 0;
      const samples = [];
      for (let i = 0; i < SAMPLES; i++) {
        const s = performance.now();
        await once();
        samples.push(performance.now() - s);
      }
      // The first page's query plan, as the store runs it.
      const isTicket = sc.path === '/v1/tickets';
      const snapshot = sc.dir.snapshotOf(sc.who, isTicket ? 'org-a' : 'ws-a');
      const compiled = isTicket ? ticketPolicies.get('org-a') : source.policies.get('ws-a');
      const plan = planAccess(compiled, snapshot, isTicket ? 'Ticket' : 'Project', 'read', snapshot.accessEpoch);
      let queryPlan = [plan.status];
      if (plan.status === 'ok') {
        const filters = sc.query === undefined ? [] : [{ field: sc.query.split('=')[0], attribute: sc.query.split('=')[0], value: sc.query.split('=')[1] }];
        const host = isTicket ? undefined : authz.listClause({ principal: snapshot, action: 'read' });
        const pq = pageQueryOf(plan, isTicket ? TICKET.planMapping : PROJECT.planMapping, { filters, limit: LIMIT + 1, host });
        if (pq.status === 'ok') {
          const db = new Database(isTicket ? ticketPath : projectPath, { readOnly: true });
          try {
            queryPlan = db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM ${isTicket ? 'tickets' : 'projects'} ${pq.sql}`).all(...pq.params).map((r) => r.detail);
          } finally {
            db.close();
          }
        } else {
          queryPlan = [`page query: ${pq.reason}`];
        }
      }
      scenarios[sc.name] = { detail: sc.detail, samples, failures, pagesWalked, restarts, lookups: pageLookups, queryPlan };
    }
    await ticketHost.close();
    await projectHost.close();
    for (const c of [ticketStore, ticketDirectory, projectStore, projectDirectory, source, authz]) c.close();
    process.stdout.write(JSON.stringify({ setup, scenarios }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
