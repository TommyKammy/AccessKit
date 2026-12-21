// I1-08d (04 §4 運用指標; 05 §3; ADR-018, ADR-046): the reference host's own counters and the outbox
// delivery loop, over real loopback HTTP on real SQLite files. Every outcome the host logs is one
// counter of the host port, with fixed-code labels only (no ID, no value); a failing port changes
// no answer; the loop runs one delivery at a time, back to back while batches are full, stops
// cleanly, and sets the backlog gauges. Synthetic data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Database } from 'node:sqlite';
import { createDatabase } from '../src/db.mjs';
import { openDirectory, principalRecords } from '../src/directory.mjs';
import { createHost } from './fixture-host.mjs';
import { openProjectMembershipAuthorization } from '../src/host-authz.mjs';
import { openPolicySource } from '../src/pap.mjs';
import { readDocument } from '../src/policy.mjs';
import { openProjectStore, openProjectWriter, projectResource } from '../src/projects.mjs';
import { BACKLOG_SQL, openOutboxDelivery, startDeliveryLoop } from '../src/audit.mjs';
import { HOST_GAUGE_NAMES, HOST_METRIC_NAMES, metricOf } from '../src/metrics.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, '../fixtures/workspace-project');
const catalogPath = join(fixture, 'catalog.json');
const policyPath = join(fixture, 'policy.json');
const profilePath = join(here, '../config/project-read.profile.json');

const PRINCIPALS = [
  { id: 'u-lead', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['member'] },
  { id: 'u-mem', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['member'] },
  { id: 'u-maint', kind: 'human', tenantId: 'ws-a', active: true, membershipActive: true, roles: ['maintainer'] },
  { id: 'u-other', kind: 'human', tenantId: 'ws-b', active: true, membershipActive: true, roles: ['member'] },
];
const project = (id, o = {}) => ({
  tenant_id: 'ws-a', id, version: 1, lead_id: 'u-maint', visibility: 'workspace', archived: 0, status: 'active',
  name: `name ${id}`, description: `DESC-SECRET ${id}`, ...o,
});
const PROJECTS = [
  project('p-01', { lead_id: 'u-lead' }),
  project('p-02'),
  project('p-03', { visibility: 'private' }), // u-mem is its viewer: the host alone allows
  project('p-04', { lead_id: 'u-lead', visibility: 'private' }), // AccessKit alone allows u-lead
];
const MEMBERS = [
  { tenantId: 'ws-a', projectId: 'p-01', principalId: 'u-lead', role: 'editor' },
  { tenantId: 'ws-a', projectId: 'p-03', principalId: 'u-mem', role: 'viewer' },
];

/** A port that records every call. */
function recorder() {
  const counts = [];
  const gauges = [];
  return {
    counts, gauges,
    increment: (name, labels) => { counts.push([name, labels]); },
    gauge: (name, value, labels) => { gauges.push([name, value, labels]); },
    of: (name) => counts.filter(([n]) => n === name).map(([, l]) => l),
    lastGauge: (name) => gauges.filter(([n]) => n === name).at(-1)?.[1],
  };
}
const LABEL = /^[A-Za-z0-9_]{1,64}$|^(?:GET|PATCH|POST|PUT) \/v1\/[a-z0-9/:-]{1,80}$|^audit_outbox(?:_loop)?$/;

let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'ak-reference-host-metrics-'));
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

function projectDb() {
  const path = join(dir, `${randomUUID()}.sqlite`);
  createDatabase(path, {
    projects: PROJECTS, projectMembers: MEMBERS, tenants: { 'ws-a': 1, 'ws-b': 1 }, principals: principalRecords(PRINCIPALS),
    policies: [{ tenantId: 'ws-a', policyId: 'project-policy', revision: 1, document: JSON.stringify(readDocument(policyPath).value), catalogDigest: readDocument(catalogPath).digest, active: true }],
  });
  return path;
}

/** A Project host (with the host authorization) on a new database; `fn(call, logs)`. */
async function withHost(fn, { hostMetrics, path = projectDb() } = {}) {
  const logs = [];
  const log = (e) => logs.push(e);
  const store = openProjectStore(path);
  const writer = openProjectWriter(path);
  const directory = openDirectory(path);
  const source = openPolicySource(path, { catalogPath, profiles: { 'ws-a': profilePath }, log, hostMetrics });
  const authz = openProjectMembershipAuthorization(path);
  const host = createHost({
    policies: source.policies, store, directory, log, hostMetrics,
    resources: [projectResource({ store, writer, protections: source.protectionsOf('Project'), hostAuthorization: authz })],
  });
  const base = await host.listen();
  const tokens = Object.fromEntries(PRINCIPALS.map((p) => [p.id, directory.createSession(p.id)]));
  const call = async (p, who, { method = 'GET', body } = {}) => {
    const headers = { authorization: `Bearer ${tokens[who]}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${base}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text === '' ? undefined : JSON.parse(text) };
  };
  try {
    return await fn(call, logs, tokens);
  } finally {
    await host.close();
    for (const c of [store, writer, directory, source, authz]) c.close();
  }
}

/** The same requests on any host: their statuses. */
async function scenario(call) {
  const op = { operationId: `op-${randomUUID()}`, expectedVersion: '1', patch: { description: 'changed' } };
  const out = [];
  out.push((await call('/v1/projects/p-01', 'u-mem')).status); // both allow
  out.push((await call('/v1/projects/p-03', 'u-mem')).status); // the host alone allows
  out.push((await call('/v1/projects/p-04', 'u-lead')).status); // AccessKit alone allows
  out.push((await call('/v1/projects/p-01', 'u-other')).status); // a tenant with no policy
  const page = await call('/v1/projects?limit=1', 'u-maint');
  out.push(page.status);
  out.push((await call(`/v1/projects?limit=1&cursor=${'A'.repeat(43)}`, 'u-maint')).status); // well formed, never issued
  out.push((await call('/v1/projects/p-01', 'u-lead', { method: 'PATCH', body: { ...op, expectedVersion: '9' } })).status); // version conflict
  out.push((await call('/v1/projects/p-01', 'u-lead', { method: 'PATCH', body: op })).status); // committed
  out.push((await call('/v1/projects/p-01', 'u-lead', { method: 'PATCH', body: op })).status); // replayed
  out.push((await call('/v1/projects/p-01', 'u-lead', { method: 'PATCH', body: { ...op, patch: { description: 'other' } } })).status); // other content
  return out;
}

test('each log entry of an outcome maps to one counter with fixed-code labels; anything else to none', () => {
  const cases = [
    [{ correlationId: 'c1', route: 'GET /v1/projects/:id', result: 'no_policy' }, ['host_request', { route: 'GET /v1/projects/:id', result: 'no_policy' }]],
    [{ correlationId: 'c1', route: 'GET /v1/projects', result: 'unsupported', reason: 'filter_not_shown' }, ['host_request', { route: 'GET /v1/projects', result: 'unsupported', reason: 'filter_not_shown' }]],
    [{ correlationId: 'c1', route: 'GET /v1/projects', result: 'unsupported', reason: 'host_condition' }, ['host_request', { route: 'GET /v1/projects', result: 'unsupported', reason: 'host_condition' }]],
    [{ correlationId: 'c1', route: 'GET /v1/projects', result: 'page_refused', row: 3, rows: 5, evidence: {} }, ['host_request', { route: 'GET /v1/projects', result: 'page_refused' }]],
    [{ correlationId: 'c1', route: 'PATCH /v1/tickets/:id', result: 'rejected', reason: 'busy', retried: true }, ['host_request', { route: 'PATCH /v1/tickets/:id', result: 'rejected', reason: 'busy' }]],
    [{ correlationId: 'c1', route: 'PATCH /v1/tickets/:id', result: 'commit_unknown', error: 'Error' }, ['host_request', { route: 'PATCH /v1/tickets/:id', result: 'commit_unknown' }]],
    [{ correlationId: 'c1', route: 'POST /v1/policies', result: 'invalid_policy', reason: 'tenant_mismatch' }, ['host_request', { route: 'POST /v1/policies', result: 'invalid_policy', reason: 'tenant_mismatch' }]],
    [{ correlationId: 'c1', route: 'GET /v1/projects/:id', result: 'shadow_diff', resourceType: 'Project', resourceId: 'p-1', principalId: 'u-1', action: 'read', accesskit: 'allow', host: 'error' },
      ['shadow_diff', { resourceType: 'Project', action: 'read', direction: 'accesskit_only', host: 'error' }]],
    [{ route: 'x', result: 'shadow_diff', resourceType: 'Project', action: 'update', accesskit: 'NO_GRANT', host: 'allow' },
      ['shadow_diff', { resourceType: 'Project', action: 'update', direction: 'host_only', host: 'allow' }]],
    [{ result: 'policy_refused', reason: 'digest_mismatch' }, ['policy_refused', { reason: 'digest_mismatch' }]],
    [{ route: 'audit_outbox', eventId: 'e-1', result: 'retry', reason: 'timeout', attempt: 2, nextAttemptAt: 'x' }, ['audit_delivery', { result: 'retry', reason: 'timeout' }]],
    [{ route: 'audit_outbox', eventId: 'e-1', result: 'delivered', attempt: 1 }, ['audit_delivery', { result: 'delivered' }]],
    [{ route: 'audit_outbox_loop', result: 'run_error', error: 'Error' }, ['audit_delivery_loop', { result: 'run_error' }]],
    // A value that is not a short code is sent as `other`: never an ID or a URL of a request.
    [{ route: 'GET /v1/projects/p-01?secret=1', result: 'deliver' }, ['host_request', { route: 'other', result: 'deliver' }]],
    [{ route: 'GET /v1/projects', result: 'unsupported', reason: 'a reason with spaces' }, ['host_request', { route: 'GET /v1/projects', result: 'unsupported', reason: 'other' }]],
  ];
  for (const [entry, want] of cases) assert.deepEqual(metricOf(entry), want, JSON.stringify(entry));
  // Not an outcome: an alert line (its dead letter is counted already), a metrics error, no result.
  for (const e of [{ route: 'audit_outbox', alert: 'audit_dead_letter', eventId: 'e-1', reason: 'client_error' }, { result: 'metrics_error', metric: 'x' }, { route: 'GET /v1/projects' }, null, 'x']) {
    assert.equal(metricOf(e), undefined, JSON.stringify(e));
  }
  for (const [, [name]] of cases) assert.ok(HOST_METRIC_NAMES.includes(name));
});

test('the host counts every logged outcome once (no_policy, refused reads, shadow differences, cursors, conflicts, replays), with no ID in any label', async () => {
  const m = recorder();
  await withHost(async (call, logs, tokens) => {
    assert.deepEqual(await scenario(call), [200, 404, 404, 404, 200, 400, 409, 200, 200, 409]);
    // One host_request per logged outcome, in the same order and with the same codes.
    const outcomes = logs.filter((e) => typeof e.route === 'string' && typeof e.result === 'string' && e.result !== 'shadow_diff');
    assert.deepEqual(m.of('host_request'), outcomes.map((e) => ({ route: e.route, result: e.result, ...(e.reason === undefined ? {} : { reason: e.reason }) })));
    const has = (labels) => m.of('host_request').some((l) => JSON.stringify(l) === JSON.stringify(labels));
    assert.ok(has({ route: 'GET /v1/projects/:id', result: 'deliver' }));
    assert.ok(has({ route: 'GET /v1/projects/:id', result: 'no_policy' }));
    assert.deepEqual(m.of('host_request').filter((l) => l.result === 'cursor_refused'), [{ route: 'GET /v1/projects', result: 'cursor_refused', reason: 'unknown' }]);
    assert.ok(has({ route: 'PATCH /v1/projects/:id', result: 'rejected', reason: 'conflict' }));
    assert.ok(has({ route: 'PATCH /v1/projects/:id', result: 'committed' }));
    assert.ok(has({ route: 'PATCH /v1/projects/:id', result: 'replayed' }));
    assert.ok(has({ route: 'PATCH /v1/projects/:id', result: 'operation_conflict' }));
    // The shadow differences: one counter each, by direction.
    assert.deepEqual(m.of('shadow_diff'), [
      { resourceType: 'Project', action: 'read', direction: 'host_only', host: 'allow' },
      { resourceType: 'Project', action: 'read', direction: 'accesskit_only', host: 'deny' },
    ]);
    // Labels: fixed codes only, never a token, a correlation ID, an ID of a project, principal or operation, or a value.
    const secrets = [...Object.values(tokens), ...logs.map((e) => e.correlationId).filter(Boolean), ...PROJECTS.map((p) => p.id), ...PRINCIPALS.map((p) => p.id), 'ws-a', 'ws-b', 'DESC-SECRET', 'changed'];
    for (const [name, labels] of m.counts) {
      assert.ok(HOST_METRIC_NAMES.includes(name), name);
      for (const v of Object.values(labels)) {
        assert.match(v, LABEL);
        assert.ok(!secrets.some((s) => v.includes(s)), `${name}: ${v}`);
      }
      assert.ok(Object.isFrozen(labels));
    }
  }, { hostMetrics: m });
});

test('a stored policy refused at load is counted (policy_refused) with its reason code', async () => {
  const path = join(dir, `${randomUUID()}.sqlite`);
  createDatabase(path, {
    projects: PROJECTS, projectMembers: MEMBERS, tenants: { 'ws-a': 1, 'ws-b': 1 }, principals: principalRecords(PRINCIPALS),
    // Compiled against another catalog: never used (fail closed).
    policies: [{ tenantId: 'ws-a', policyId: 'project-policy', revision: 1, document: JSON.stringify(readDocument(policyPath).value), catalogDigest: `sha256:${'0'.repeat(64)}`, active: true }],
  });
  const m = recorder();
  await withHost(async (call) => {
    assert.equal((await call('/v1/projects/p-01', 'u-maint')).status, 404);
    assert.ok(m.of('policy_refused').length >= 1);
    assert.ok(m.of('policy_refused').every((l) => JSON.stringify(l) === JSON.stringify({ reason: 'catalog_changed' })));
    assert.ok(m.of('host_request').some((l) => l.result === 'no_policy'));
  }, { hostMetrics: m, path });
});

test('a port that throws or rejects changes no answer; the failure is logged, not raised; a malformed port is refused at creation', { timeout: 20_000 }, async () => {
  let plain;
  await withHost(async (call) => { plain = await scenario(call); });
  for (const port of [
    { increment: () => { throw new Error('metrics down'); } },
    { increment: () => Promise.reject(new Error('metrics down')) },
  ]) {
    await withHost(async (call, logs) => {
      assert.deepEqual(await scenario(call), plain);
      await new Promise((r) => setImmediate(r)); // let a rejection be seen
      assert.ok(logs.some((e) => e.result === 'metrics_error' && e.metric === 'host_request'));
      assert.ok(!logs.some((e) => e.result === 'host_error'));
      assert.ok(!JSON.stringify(logs.filter((e) => e.result === 'metrics_error')).includes('metrics down'));
    }, { hostMetrics: port });
  }
  const path = projectDb();
  const store = openProjectStore(path);
  const directory = openDirectory(path);
  try {
    for (const bad of [{}, { increment: 1 }, { increment() {}, gauge: 'x' }, null]) {
      assert.throws(() => createHost({ policies: new Map(), protections: new Map(), store, directory, hostMetrics: bad }), TypeError);
    }
  } finally {
    store.close();
    directory.close();
  }
});

// ---- the delivery loop ----

const DIGEST = `sha256:${'a'.repeat(64)}`;
const event = (eventId) => ({
  eventId, type: 'ticket.update', occurredAt: '2026-12-05T00:00:00.000Z',
  scope: { tenantId: 'org-a', resourceType: 'Ticket', resourceId: 't-1' },
  decision: { subjectId: 'u-agent', subjectKind: 'human', action: 'update', policyRef: { id: 'p', revision: 1, digest: DIGEST }, outcome: 'allow' },
  operation: { operationId: `op-${eventId}`, decisionId: `d-${eventId}`, status: 'committed', resourceVersion: '2', changedFields: ['title'] },
});
function outboxDb(n) {
  const path = join(dir, `${randomUUID()}.sqlite`);
  createDatabase(path, { tenants: { 'org-a': 1 } });
  const db = new Database(path);
  try {
    const insert = db.prepare('INSERT INTO audit_outbox (event_id, tenant_id, created_at, event) VALUES (?, ?, ?, ?)');
    for (let i = 0; i < n; i++) insert.run(`e-${i}`, 'org-a', `2026-12-05T00:00:0${i}.000Z`, JSON.stringify(event(`e-${i}`)));
  } finally {
    db.close();
  }
  return path;
}
const until = async (pred, ms = 3000) => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
};
const T0 = Date.parse('2026-12-05T00:01:00.000Z');

test('the loop delivers back to back while batches are full, one run at a time, then waits; stop ends it; the gauges show the backlog', async () => {
  const path = outboxDb(5);
  let inFlight = 0;
  let most = 0;
  const sent = [];
  const sink = {
    async deliver(e) {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      sent.push(e.eventId);
      inFlight--;
      return { status: 'delivered', receipt: { id: `r-${e.eventId}` } };
    },
  };
  const m = recorder();
  const logs = [];
  const delivery = openOutboxDelivery(path, { sink, batchSize: 2, hostMetrics: m, log: (e) => logs.push(e) });
  // A long interval: only full batches can explain delivering all five quickly.
  const loop = startDeliveryLoop(delivery, { intervalMs: 60_000, now: () => T0, hostMetrics: m, log: (e) => logs.push(e) });
  try {
    await until(() => sent.length === 5 && m.lastGauge('audit_outbox_pending') === 0);
    assert.equal(most, 1);
    assert.deepEqual(sent, ['e-0', 'e-1', 'e-2', 'e-3', 'e-4']);
    assert.deepEqual(m.of('audit_delivery'), Array(5).fill({ result: 'delivered' }));
    assert.equal(m.lastGauge('audit_outbox_dead'), 0);
    assert.equal(m.lastGauge('audit_outbox_oldest_pending_ms'), 0);
    for (const [name] of m.gauges) assert.ok(HOST_GAUGE_NAMES.includes(name));
  } finally {
    await loop.stop();
  }
  await loop.stop(); // idempotent
  const runs = m.gauges.length;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(m.gauges.length, runs); // no run after stop
  assert.deepEqual(delivery.counts(), { delivered: 5, dead: 0, pending: 0 });
  delivery.close();
});

test('stop during a send gives the claim back (released, no dead letter) and waits for the run to end', { timeout: 10_000 }, async () => {
  const path = outboxDb(1);
  let calls = 0;
  const sink = {
    deliver: (e, { signal }) => new Promise((resolve) => {
      calls++;
      signal.addEventListener('abort', () => resolve({ status: 'retry', reason: 'aborted' }), { once: true });
    }),
  };
  const m = recorder();
  const delivery = openOutboxDelivery(path, { sink, hostMetrics: m });
  const loop = startDeliveryLoop(delivery, { intervalMs: 5, now: () => T0, hostMetrics: m });
  await until(() => calls === 1);
  await loop.stop();
  assert.deepEqual(m.of('audit_delivery'), [{ result: 'released', reason: 'aborted' }]);
  const db = new Database(path, { readOnly: true });
  try {
    const r = db.prepare('SELECT attempts, lease_until, dead_at, delivered_at FROM audit_outbox').get();
    assert.deepEqual({ ...r }, { attempts: 1, lease_until: null, dead_at: null, delivered_at: null });
  } finally {
    db.close();
  }
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls, 1);
  assert.deepEqual(delivery.backlog(), { pending: 1, dead: 0, oldestPendingAt: '2026-12-05T00:00:00.000Z' });
  delivery.close();
});

test('dead letters and retries are counted; the gauges show the dead letters and the oldest open event\'s age', async () => {
  const path = outboxDb(2);
  const sink = { deliver: (e) => (e.eventId === 'e-0' ? { status: 'rejected', reason: 'client_error' } : { status: 'retry', reason: 'unavailable', retryAfterMs: 0 }) };
  const m = recorder();
  const logs = [];
  const delivery = openOutboxDelivery(path, { sink, hostMetrics: m, log: (e) => logs.push(e), now: () => T0, random: () => 0 });
  const loop = startDeliveryLoop(delivery, { intervalMs: 60_000, now: () => T0, hostMetrics: m });
  try {
    await until(() => m.lastGauge('audit_outbox_dead') === 1);
    assert.deepEqual(m.of('audit_delivery'), [{ result: 'dead_letter', reason: 'client_error' }, { result: 'retry', reason: 'unavailable' }]);
    assert.ok(logs.some((e) => e.alert === 'audit_dead_letter'));
    assert.equal(m.lastGauge('audit_outbox_pending'), 1);
    // e-1, created at 00:00:01, still open at 00:01:00.
    assert.equal(m.lastGauge('audit_outbox_oldest_pending_ms'), 59_000);
  } finally {
    await loop.stop();
    delivery.close();
  }
});

test('a run that throws is logged and counted, and the loop goes on; a malformed loop is refused', async () => {
  const path = outboxDb(0);
  const real = openOutboxDelivery(path, { sink: { deliver: () => ({ status: 'delivered' }) } });
  let runs = 0;
  const flaky = {
    batchSize: real.batchSize,
    backlog: () => real.backlog(),
    async runOnce(o) {
      runs++;
      if (runs === 1) throw new Error('SQLITE_IOERR /some/path');
      return real.runOnce(o);
    },
  };
  const m = recorder();
  const logs = [];
  const loop = startDeliveryLoop(flaky, { intervalMs: 5, hostMetrics: m, log: (e) => logs.push(e) });
  try {
    await until(() => runs >= 3);
  } finally {
    await loop.stop();
  }
  assert.deepEqual(m.of('audit_delivery_loop'), [{ result: 'run_error' }]);
  const err = logs.find((e) => e.result === 'run_error');
  assert.deepEqual(err, { route: 'audit_outbox_loop', result: 'run_error', error: 'Error' });
  for (const bad of [[{}, {}], [real, { intervalMs: 0 }], [real, { intervalMs: 1.5 }], [null, {}]]) {
    assert.throws(() => startDeliveryLoop(...bad), TypeError);
  }
  real.close();
});

test('the backlog reads only the open and dead-lettered events, by their partial indexes', () => {
  const path = outboxDb(0);
  const db = new Database(path, { readOnly: true });
  try {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${BACKLOG_SQL}`).all().map((r) => r.detail);
    const scans = plan.filter((d) => /audit_outbox/.test(d));
    assert.equal(scans.length, 3);
    assert.ok(scans.every((d) => /USING (?:COVERING )?INDEX audit_outbox_(?:pending|dead)\b/.test(d)), plan.join(' | '));
  } finally {
    db.close();
  }
});

test('a compiler refusal keeps its fixed `<code>/<stage>` reason in the labels (PR #29 review)', () => {
  const path = projectDb();
  const source = openPolicySource(path, { catalogPath, profiles: { 'ws-a': profilePath } });
  try {
    // Real refusals of the host's compiler, as the PAP routes and the load log them.
    const reasons = [source.compileBytes(Buffer.from('{}')), source.compileBytes(Buffer.from(JSON.stringify({ id: 'x', revision: 1 })))].map((r) => r.reason);
    assert.ok(reasons.every((r) => /^[A-Z_]+\/[a-z_]+$/.test(r)), reasons.join());
    for (const reason of reasons) {
      assert.deepEqual(metricOf({ correlationId: 'c', route: 'POST /v1/policies', result: 'invalid_policy', reason }), ['host_request', { route: 'POST /v1/policies', result: 'invalid_policy', reason }]);
      assert.deepEqual(metricOf({ result: 'policy_refused', reason }), ['policy_refused', { reason }]);
    }
  } finally {
    source.close?.();
  }
  for (const reason of ['LIMIT_EXCEEDED/semantic', 'INVALID_POLICY/schema']) assert.equal(metricOf({ result: 'policy_refused', reason })[1].reason, reason);
  for (const reason of ['a/b/c', 'X/Stage', '/schema', 'X/', 'X/p-01 secret']) assert.equal(metricOf({ result: 'policy_refused', reason })[1].reason, 'other', reason);
});

test('the loop reads the backlog only for a port with gauges, and while draining at most once per interval (PR #29 review)', async () => {
  for (const [port, want] of [[undefined, 0], [{ increment() {} }, 0], [recorder(), 2]]) {
    const path = outboxDb(5);
    const real = openOutboxDelivery(path, { sink: { deliver: () => ({ status: 'delivered' }) }, batchSize: 1 });
    let reads = 0;
    const counted = { batchSize: real.batchSize, runOnce: (o) => real.runOnce(o), backlog: () => { reads++; return real.backlog(); } };
    const loop = startDeliveryLoop(counted, { intervalMs: 60_000, now: () => T0, hostMetrics: port });
    try {
      await until(() => real.counts().delivered === 5);
      if (want > 0) await until(() => port.lastGauge('audit_outbox_pending') === 0); // the last, empty run
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      await loop.stop();
    }
    // Six runs (five full batches of one, then an empty one): with gauges, the first and the last read it.
    assert.equal(reads, want, String(port && Object.keys(port)));
    if (want > 0) assert.equal(port.lastGauge('audit_outbox_pending'), 0);
    real.close();
  }
});
