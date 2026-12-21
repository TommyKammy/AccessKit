// D2-03c (ADR-008 "Detectorを必要としない操作は、Detectorの停止の影響を受けない。D2-03で、任意・必須・
// 不要の3経路それぞれについて停止を注入して確かめる"; INV-16; L01, L02, L04): stops injected into the
// detectors of the reference host, over real loopback HTTP on a real SQLite file. One host serves two
// types: Ticket, with DLP (config/ticket-*.dlp.json), and Project, without DLP.
//
// The stops (STOPS): a detector that answers error, timeout or unsupported, throws, rejects, answers
// a result of another shape, or never answers (the request's deadline ends the wait). Paths:
//   - 必須: the Ticket profiles as configured (every detector required). A stop of any one detector,
//     in any way, refuses the read, the list page and the update (503) and commits nothing; a clean
//     row that a healthy host delivers is not delivered (a stop is not "no finding", L01).
//   - 任意: an explicit output profile in which `phone` is optional. A stop of `phone` that answers
//     delivers the read with the other detectors' result, records the skip in the evidence and counts
//     it; the update, under the input profile that requires `phone`, is still refused. A stop of a
//     detector that profile requires is refused there too.
//   - 不要: every detector of the host stopped. The Project routes (no DLP) and the Ticket requests
//     that end before DLP (no session, an unknown ID, a bad query, a bad body) answer as on a healthy
//     host, never call a detector, and are not held up by a Ticket request waiting on a detector.
// Synthetic principals, rows and contact data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Database } from 'node:sqlite';
import { createDatabase, openTicketStore } from '../src/db.mjs';
import { openDirectory, principalRecords } from '../src/directory.mjs';
import { activatePolicy, activateProtection } from '../src/policy.mjs';
import { createHost } from './fixture-host.mjs';
import { openTicketWriter } from '../src/write.mjs';
import { dlpScanners, fixedDetectors } from '../src/dlp.mjs';
import { ticketResource } from '../src/resources.mjs';
import { openProjectStore, openProjectWriter, projectResource } from '../src/projects.mjs';
import { forGateway, gatewayToken, testIdentity } from './idp.mjs';
// G1-02d: a GET under /v1/tickets/ is the Gateway's: the session's principal sends a bearer token (JWT) there.
const bearerOf = async (method, path, token) => (forGateway(method, path) ? gatewayToken(directory, token) : token);

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, '../../../docs/plan/v0.1/fixtures');
const workspace = join(here, '../fixtures/workspace-project');
const config = join(here, '../config');
const OUTPUT = join(config, 'ticket-output.dlp.json');
const INPUT = join(config, 'ticket-input.dlp.json');
const DEADLINE_MS = 500;

const PHONE = '090-1234-5678';
const EMAIL = 'taro@example.jp';
const PRINCIPALS = [
  { id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'] },
  { id: 'u-emp', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'] },
  { id: 'u-maint', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['maintainer'] },
];
const ticket = (id, o = {}) => ({
  tenant_id: 'org-a', id, version: 1, owner_id: 'u-emp', restricted: 0, status: 'open', priority: 2,
  title: `title ${id}`, internal_note: `note ${id}`, ...o,
});
const TICKETS = [
  ticket('s-clean'),
  ticket('s-contact', { internal_note: `連絡: ${PHONE} / ${EMAIL}` }),
  ticket('s-patch'),
  ticket('s-other', { owner_id: 'u-agent' }), // not the employee's: refused to u-emp before any DLP
];
const PROJECTS = [
  { tenant_id: 'ws-a', id: 'p-1', version: 1, lead_id: 'u-maint', visibility: 'workspace', archived: 0, status: 'active', name: 'name p-1', description: `連絡: ${PHONE} / ${EMAIL}` },
  { tenant_id: 'ws-a', id: 'p-2', version: 1, lead_id: 'u-maint', visibility: 'workspace', archived: 0, status: 'active', name: 'name p-2', description: 'desc p-2' },
];

/**
 * The stops: each one the port of a detector that is down in that way, the outcome the scanner gives
 * it (its dlp_result label), and the reason of a required stop. A detector that never answers ends
 * at the request's deadline: the run is halted there (DEADLINE_EXCEEDED, no DLP record), as any
 * stage that outlives the deadline.
 */
const STOPS = Object.freeze({
  error: { detect: async () => ({ status: 'error', code: 'STOPPED' }), outcome: 'error' },
  timeout: { detect: async () => ({ status: 'timeout', code: 'STOPPED' }), outcome: 'timeout' },
  unsupported: { detect: async () => ({ status: 'unsupported', code: 'STOPPED' }), outcome: 'unsupported' },
  throw: { detect: () => { throw new Error('stopped'); }, outcome: 'error' },
  reject: { detect: async () => { throw new Error('stopped'); }, outcome: 'error' },
  invalid: { detect: async () => ({ status: 'ok', findings: 'none' }), outcome: 'invalid' },
  hang: { detect: () => new Promise(() => {}), outcome: 'timeout', reason: 'DEADLINE_EXCEEDED' },
});

let dir, path, tickets, ticketWriter, projects, projectWriter, directory, policies, ticketProtections, projectProtections, optionalOutput;
const tokens = {};

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'ak-reference-host-dlp-stop-'));
  path = join(dir, 'host.sqlite');
  createDatabase(path, { tickets: TICKETS, projects: PROJECTS, tenants: { 'org-a': 1, 'ws-a': 1 }, principals: principalRecords(PRINCIPALS) });
  tickets = openTicketStore(path);
  ticketWriter = openTicketWriter(path);
  projects = openProjectStore(path);
  projectWriter = openProjectWriter(path);
  directory = openDirectory(path);
  const t = activatePolicy(join(fixtures, 'policy.example.json'), join(fixtures, 'catalog.example.json'));
  const p = activatePolicy(join(workspace, 'policy.json'), join(workspace, 'catalog.json'));
  policies = new Map([[t.tenantId, t.compiled], [p.tenantId, p.compiled]]);
  ticketProtections = new Map([[t.tenantId, activateProtection(t.compiled, join(config, 'ticket-read.profile.json'))]]);
  projectProtections = new Map([[p.tenantId, activateProtection(p.compiled, join(config, 'project-read.profile.json'))]]);
  // The explicit profile of the 任意 path: the Ticket output profile with `phone` optional.
  const doc = JSON.parse(readFileSync(OUTPUT, 'utf8'));
  optionalOutput = join(dir, 'ticket-output-phone-optional.dlp.json');
  writeFileSync(optionalOutput, JSON.stringify({
    ...doc, profileId: 'ticket-output-phone-optional',
    detectors: doc.detectors.map((d) => ({ ...d, required: d.id !== 'phone' })),
  }));
  for (const x of PRINCIPALS) tokens[x.id] = directory.createSession(x.id);
});

after(() => {
  for (const c of [tickets, ticketWriter, projects, projectWriter, directory]) c.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The fixed detectors with the given ones stopped (`{ id: mode }`), and a count of the stopped ports' calls. */
function detectorsWith(stopped) {
  const calls = { n: 0 };
  const detectors = fixedDetectors().map((d) => {
    const mode = stopped[d.id];
    if (mode === undefined) return d;
    const stop = STOPS[mode];
    return Object.freeze({ id: d.id, version: d.version, port: Object.freeze({ detect: (...a) => { calls.n += 1; return stop.detect(...a); } }) });
  });
  return { detectors, calls };
}

/** A host serving Ticket (with these DLP profiles and detectors) and Project (no DLP). */
async function withHost({ stopped = {}, output = OUTPUT, input = INPUT } = {}, fn) {
  const logs = [];
  const counted = [];
  const metrics = { increment: (name, labels) => { counted.push([name, labels]); } };
  const { detectors, calls } = detectorsWith(stopped);
  const host = createHost({ identity: testIdentity(),
    policies, directory, store: tickets, log: (e) => logs.push(e), metrics, deadlineMs: DEADLINE_MS,
    resources: [
      ticketResource({ store: tickets, writer: ticketWriter, protections: ticketProtections, dlp: dlpScanners({ output, input, metrics, detectors }) }),
      projectResource({ store: projects, writer: projectWriter, protections: projectProtections }),
    ],
  });
  const base = await host.listen();
  try {
    return await fn({ base, logs, counted, calls });
  } finally {
    await host.close();
  }
}

async function call(base, p, who, { method = 'GET', body, raw } = {}) {
  const headers = who === undefined ? {} : { authorization: `Bearer ${await bearerOf(method, p, tokens[who])}` };
  if (body !== undefined || raw !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${p}`, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify({ operationId: `op-${randomUUID()}`, ...body })) });
  const text = await res.text();
  return { status: res.status, text, body: text === '' ? undefined : JSON.parse(text) };
}
const lastLog = (logs, route) => logs.filter((e) => e.route === route).at(-1);
const stored = (table, tenantId, id) => {
  const db = new Database(path, { readOnly: true });
  try {
    return db.prepare(`SELECT * FROM ${table} WHERE tenant_id = ? AND id = ?`).get(tenantId, id);
  } finally {
    db.close();
  }
};
/** A response without its correlation ID (each request has its own). */
const answer = (r) => ({ status: r.status, body: r.body === undefined ? undefined : Object.fromEntries(Object.entries(r.body).filter(([k]) => k !== 'correlationId')) });

test('the stops are distinct from "no finding": on a healthy host the clean row is delivered (L01 baseline)', async () => {
  await withHost({}, async ({ base, logs }) => {
    const r = await call(base, '/v1/tickets/s-clean', 'u-agent');
    assert.deepEqual([r.status, r.body.internalNote], [200, 'note s-clean']);
    assert.equal(lastLog(logs, 'GET /v1/tickets/:id').evidence.dlp.outcome, 'allow');
  });
});

test('必須: any one detector stopped in any way refuses the read, the list page and the update (503); nothing is delivered or committed (INV-16, L01)', async () => {
  for (const id of ['email', 'phone', 'secretlint']) {
    for (const [mode, stop] of Object.entries(STOPS)) {
      const label = `${id} ${mode}`;
      await withHost({ stopped: { [id]: mode } }, async ({ base, logs, counted, calls }) => {
        const started = Date.now();
        const read = await call(base, '/v1/tickets/s-clean', 'u-agent');
        assert.deepEqual([read.status, read.body.code], [503, 'unavailable'], label);
        assert.ok(!read.text.includes('note s-clean'), label);
        const reason = stop.reason ?? 'DETECTOR_FAILED';
        const entry = lastLog(logs, 'GET /v1/tickets/:id');
        assert.deepEqual([entry.evidence.stage, entry.evidence.reasonCode, entry.evidence.dlp?.outcome], ['dlp_output', reason, reason === 'DETECTOR_FAILED' ? 'blocked' : undefined], label);

        const page = await call(base, '/v1/tickets?limit=100', 'u-agent');
        assert.deepEqual([page.status, page.body.code, page.body.items], [503, 'unavailable', undefined], label);
        assert.ok(!page.text.includes('note s-'), label);

        const write = await call(base, '/v1/tickets/s-patch', 'u-agent', { method: 'PATCH', body: { expectedVersion: '1', patch: { title: 'never' } } });
        assert.deepEqual([write.status, write.body.code], [503, 'unavailable'], label);
        const w = lastLog(logs, 'PATCH /v1/tickets/:id');
        assert.deepEqual([w.evidence.stage, w.evidence.reasonCode], ['dlp_input', reason], label);
        assert.deepEqual([stored('tickets', 'org-a', 's-patch').version, stored('tickets', 'org-a', 's-patch').title], [1, 'title s-patch'], label);

        // Counted with fixed codes: the stopped detector's outcome, and the block.
        assert.ok(counted.some(([n, l]) => n === 'dlp_result' && l.detectorId === id && l.outcome === stop.outcome), label);
        assert.ok(counted.some(([n, l]) => n === 'protection_blocked' && l.reasonCode === 'DETECTOR_FAILED'), label);
        assert.ok(calls.n >= 3, label);
        // A detector that never answers holds each request until the deadline, not longer.
        assert.ok(Date.now() - started < 3 * DEADLINE_MS + 2000, `${label}: ${Date.now() - started} ms`);
      });
    }
  }
});

test('任意: an optional detector that is stopped but the scan ends is skipped: the read is delivered with the other detectors\' result, the skip recorded and counted; the update (phone required there) is refused', async () => {
  for (const [mode, stop] of Object.entries(STOPS)) {
    if (mode === 'hang') continue; // below: a detector that never answers holds the request to its deadline
    await withHost({ stopped: { phone: mode }, output: optionalOutput }, async ({ base, logs, counted }) => {
      const read = await call(base, '/v1/tickets/s-contact', 'u-agent');
      assert.equal(read.status, 200, mode);
      // phone was not checked, and the profile says the read may go without it; email was checked.
      assert.equal(read.body.internalNote, `連絡: ${PHONE} / [REDACTED]`, mode);
      const entry = lastLog(logs, 'GET /v1/tickets/:id');
      assert.deepEqual([entry.result, entry.evidence.dlp.outcome, entry.evidence.dlp.skipped], ['deliver', 'redact', ['phone']], mode);
      assert.ok(counted.some(([n, l]) => n === 'dlp_result' && l.detectorId === 'phone' && l.outcome === stop.outcome), mode);
      // The evidence and the counters hold no text, even of what went unchecked (INV-14, L05).
      for (const v of [PHONE, EMAIL, '5678']) assert.ok(!JSON.stringify(logs).includes(v) && !JSON.stringify(counted).includes(v), mode);

      const page = await call(base, '/v1/tickets?limit=100', 'u-agent');
      assert.equal(page.status, 200, mode);
      assert.equal(page.body.items.find((i) => i.id === 's-contact').internalNote, `連絡: ${PHONE} / [REDACTED]`, mode);

      // The same stop on the input profile, where phone is required: refused, nothing committed.
      const write = await call(base, '/v1/tickets/s-patch', 'u-agent', { method: 'PATCH', body: { expectedVersion: '1', patch: { title: 'never' } } });
      assert.deepEqual([write.status, lastLog(logs, 'PATCH /v1/tickets/:id').evidence.reasonCode], [503, 'DETECTOR_FAILED'], mode);
      assert.equal(stored('tickets', 'org-a', 's-patch').version, 1, mode);
    });
  }
  // A detector the optional profile requires: refused as on the 必須 path.
  await withHost({ stopped: { email: 'error' }, output: optionalOutput }, async ({ base, logs }) => {
    const read = await call(base, '/v1/tickets/s-contact', 'u-agent');
    assert.deepEqual([read.status, lastLog(logs, 'GET /v1/tickets/:id').evidence.reasonCode], [503, 'DETECTOR_FAILED']);
    assert.ok(!read.text.includes(PHONE));
  });
});

test('任意: an optional detector that never answers holds the request to its deadline, and then nothing is delivered (503): the request\'s deadline is the only one (D2-03b §4)', async () => {
  await withHost({ stopped: { phone: 'hang' }, output: optionalOutput }, async ({ base, logs }) => {
    const started = Date.now();
    const read = await call(base, '/v1/tickets/s-contact', 'u-agent');
    const ms = Date.now() - started;
    assert.deepEqual([read.status, read.body.code], [503, 'unavailable']);
    assert.ok(!read.text.includes(PHONE) && !read.text.includes(EMAIL));
    assert.ok(ms >= DEADLINE_MS - 50 && ms < DEADLINE_MS + 2000, `${ms} ms`);
    assert.equal(lastLog(logs, 'GET /v1/tickets/:id').evidence.stage, 'dlp_output');
  });
});

test('不要: with every detector stopped, the Project routes (no DLP) answer as on a healthy host and never call a detector', async () => {
  const run = async (stopped) => withHost({ stopped }, async ({ base, logs, counted, calls }) => {
    const item = await call(base, '/v1/projects/p-1', 'u-maint');
    const list = await call(base, '/v1/projects?limit=10', 'u-maint');
    const before_ = stored('projects', 'ws-a', 'p-2').version;
    const write = await call(base, '/v1/projects/p-2', 'u-maint', { method: 'PATCH', body: { expectedVersion: String(before_), patch: { name: `name ${randomUUID()}` } } });
    assert.equal(write.status, 200);
    assert.equal(stored('projects', 'ws-a', 'p-2').version, before_ + 1);
    assert.equal(calls.n, 0);
    assert.ok(!counted.some(([n]) => n === 'dlp_result'));
    assert.ok(logs.filter((e) => e.route.includes('/v1/projects')).every((e) => e.evidence?.dlp === undefined));
    // p-2's name changes with each run's update: compare the list by its IDs and p-1.
    return { item: answer(item), list: { status: list.status, ids: list.body.items.map((x) => x.id), p1: list.body.items.find((x) => x.id === 'p-1') } };
  });
  const healthy = await run({});
  assert.equal(healthy.item.status, 200);
  assert.equal(healthy.list.status, 200);
  for (const mode of Object.keys(STOPS)) {
    assert.deepEqual(await run({ email: mode, phone: mode, secretlint: mode }), healthy, mode);
  }
});

test('不要: Ticket requests that end before DLP (no session, an unknown ID, a row the principal may not read, a bad query, a bad body) answer as on a healthy host and never call a detector', async () => {
  const run = async (stopped) => withHost({ stopped }, async ({ base, calls }) => {
    const out = [
      answer(await call(base, '/v1/tickets/s-clean')),
      answer(await call(base, '/v1/tickets/no-such', 'u-agent')),
      answer(await call(base, '/v1/tickets/s-other', 'u-emp')),
      answer(await call(base, '/v1/tickets?limit=0', 'u-agent')),
      answer(await call(base, '/v1/tickets/s-patch', 'u-agent', { method: 'PATCH', raw: '{"not":"an update"}' })),
    ];
    assert.equal(calls.n, 0);
    return out;
  });
  const healthy = await run({});
  assert.deepEqual(healthy.map((a) => a.status), [401, 404, 404, 400, 400]);
  for (const mode of Object.keys(STOPS)) {
    assert.deepEqual(await run({ email: mode, phone: mode, secretlint: mode }), healthy, mode);
  }
  assert.equal(stored('tickets', 'org-a', 's-patch').version, 1);
});

test('不要: a Ticket request waiting on a detector that never answers does not hold up the Project routes of the same host', async () => {
  await withHost({ stopped: { email: 'hang', phone: 'hang', secretlint: 'hang' } }, async ({ base }) => {
    const order = [];
    const waiting = call(base, '/v1/tickets/s-clean', 'u-agent').then((r) => { order.push('ticket'); return r; });
    const projectsDone = (async () => {
      const out = [];
      for (let i = 0; i < 5; i++) out.push((await call(base, '/v1/projects/p-1', 'u-maint')).status);
      order.push('projects');
      return out;
    })();
    const [ticketRead, statuses] = await Promise.all([waiting, projectsDone]);
    assert.deepEqual(statuses, [200, 200, 200, 200, 200]);
    assert.equal(ticketRead.status, 503);
    assert.deepEqual(order, ['projects', 'ticket']);
  });
});
