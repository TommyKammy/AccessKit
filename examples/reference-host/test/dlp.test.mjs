// D2-02c (ADR-053; 04 §4 D and G; ADR-049, ADR-050; INV-16; L01, L02, L03 on the host's routes):
// the reference host with the Ticket DLP profiles (config/ticket-*.dlp.json) and the fixed detectors
// (email, Japanese phone, Secretlint), over real loopback HTTP on a real SQLite file.
// Synthetic principals, tickets, contact data and credentials only; credentials are assembled at run
// time from pieces, so that no literal in the repository has the shape of one.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Database } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { createDatabase, openTicketStore } from '../src/db.mjs';
import { openDirectory, principalRecords } from '../src/directory.mjs';
import { activatePolicy, activateProtection } from '../src/policy.mjs';
import { createHost } from './fixture-host.mjs';
import { openTicketWriter } from '../src/write.mjs';
import { dlpScanners, fixedDetectors, loadDlpProfile } from '../src/dlp.mjs';
import { ticketResource } from '../src/resources.mjs';
import { forGateway, gatewayToken, testIdentity } from './idp.mjs';
// G1-02d: a GET under /v1/tickets/ is the Gateway's: the session's principal sends a bearer token (JWT) there.
const bearerOf = async (method, path, token) => (forGateway(method, path) ? gatewayToken(directory, token) : token);

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, '../../../docs/plan/v0.1/fixtures');
const config = join(here, '../config');
const PROFILES = { output: join(config, 'ticket-output.dlp.json'), input: join(config, 'ticket-input.dlp.json') };

const TOKEN = ['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join(''); // synthetic
const PHONE = '090-1234-5678';
const EMAIL = 'taro@example.jp';

const PRINCIPALS = [
  { id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'] },
  { id: 'u-emp-a', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'] },
  { id: 'u-agent-2', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'] }, // its roles change during a scan
];
const row = (id, o = {}) => ({
  tenant_id: 'org-a', id, version: 1, owner_id: 'u-emp-a', restricted: 0, status: 'open', priority: 2,
  title: `title ${id}`, internal_note: `note ${id}`, ...o,
});
const ROWS = [
  row('d-clean'),
  row('d-contact', { internal_note: `連絡: ${PHONE} / ${EMAIL}` }),
  row('d-secret', { status: 'closed', internal_note: `key ${TOKEN}` }),
  row('d-title', { status: 'resolved', title: `call ${PHONE}` }), // a legacy row: contact data in a writable field
  row('d-patch', { internal_note: `mail ${EMAIL}` }),
  row('d-patch-secret', { status: 'closed', internal_note: `key ${TOKEN}` }),
  row('d-refused'),
  row('d-fail'),
  row('d-restrict', { status: 'resolved' }), // becomes restricted during a scan
];

let dir, path, store, directory, writer, policy, policies, protections, host, base, logs, counted;
const tokens = {};

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ak-reference-host-dlp-'));
  path = join(dir, 'tickets.sqlite');
  createDatabase(path, { tickets: ROWS, tenants: { 'org-a': 1 }, principals: principalRecords(PRINCIPALS) });
  store = openTicketStore(path);
  directory = openDirectory(path);
  writer = openTicketWriter(path);
  policy = activatePolicy(join(fixtures, 'policy.example.json'), join(fixtures, 'catalog.example.json'));
  policies = new Map([[policy.tenantId, policy.compiled]]);
  protections = new Map([[policy.tenantId, activateProtection(policy.compiled, join(config, 'ticket-read.profile.json'))]]);
  logs = [];
  counted = [];
  const metrics = { increment: (name, labels) => { counted.push([name, labels]); } };
  host = createHost({ identity: testIdentity(), policies, protections, store, directory, writer, metrics, log: (e) => logs.push(e), dlp: dlpScanners({ ...PROFILES, metrics }) });
  base = await host.listen();
  for (const p of PRINCIPALS) tokens[p.id] = directory.createSession(p.id);
});

after(async () => {
  await host.close();
  store.close();
  writer.close();
  directory.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(url, path_, who, { method = 'GET', body } = {}) {
  const init = { method, headers: { authorization: `Bearer ${await bearerOf(method, path_, tokens[who])}` } };
  if (body !== undefined) {
    init.body = JSON.stringify({ operationId: `op-${randomUUID()}`, ...body });
    init.headers['content-type'] = 'application/json';
  }
  const res = await fetch(`${url}${path_}`, init);
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, body: text === '' ? undefined : JSON.parse(text) };
}
const get = (id, who = 'u-agent', url = base) => call(url, `/v1/tickets/${id}`, who);
const patch = (id, body, url = base) => call(url, `/v1/tickets/${id}`, 'u-agent', { method: 'PATCH', body });
const stored = (id) => {
  const db = new Database(path, { readOnly: true });
  try {
    return db.prepare('SELECT * FROM tickets WHERE tenant_id = ? AND id = ?').get('org-a', id);
  } finally {
    db.close();
  }
};
const lastLog = (route) => logs.filter((e) => e.route === route).at(-1);
/** A change of a row by another writer (its version moves, as any change of a row). */
const changeRow = (id, restricted) => {
  const db = new Database(path);
  try {
    db.prepare('UPDATE tickets SET restricted = ?, version = version + 1 WHERE tenant_id = ? AND id = ?').run(restricted, 'org-a', id);
  } finally {
    db.close();
  }
};

/** Another host on the same store with these detectors (each one registered under its own ID and version). */
async function withDetectors(detectors, run, o = {}) {
  const h = createHost({ identity: testIdentity(), policies, protections, store, directory, writer, log: (e) => logs.push(e), dlp: dlpScanners({ ...PROFILES, detectors }), ...o });
  const url = await h.listen();
  try {
    return await run(url);
  } finally {
    await h.close();
  }
}
const replacing = (id, port) => fixedDetectors().map((d) => (d.id === id ? Object.freeze({ id: d.id, version: d.version, port }) : d));

test('the profiles: the output profile redacts contact data and blocks credentials; the input profile blocks all three; every detector required', () => {
  const out = loadDlpProfile(PROFILES.output);
  const inp = loadDlpProfile(PROFILES.input);
  assert.deepEqual([out.direction, inp.direction], ['output', 'input']);
  for (const p of [out, inp]) {
    assert.deepEqual(p.detectors.map((d) => [d.id, d.version, d.required]), fixedDetectors().map((d) => [d.id, d.version, true]));
  }
  const effects = (p) => ['contact.email', 'contact.phone', 'secret.credential', 'other'].map((c) => p.effectOf(c));
  assert.deepEqual(effects(out), ['redact', 'redact', 'block', undefined]);
  assert.deepEqual(effects(inp), ['block', 'block', 'block', undefined]);
  // A scanner of the wrong direction fails when the host is made, never per request.
  const wrong = dlpScanners({ output: PROFILES.output });
  assert.throws(() => createHost({ identity: testIdentity(), policies, protections, store, directory, resources: [ticketResource({ store, protections, dlp: { input: wrong.output } })] }), TypeError);
  assert.throws(() => dlpScanners({ output: PROFILES.input }), /not an output profile/);
});

test('GET: clean text is delivered as it is; contact data in internalNote is masked; the evidence and the metrics have no text (L02, L03)', async () => {
  const clean = await get('d-clean');
  assert.equal(clean.status, 200);
  assert.deepEqual(clean.body, { id: 'd-clean', title: 'title d-clean', status: 'open', internalNote: 'note d-clean' });
  assert.equal(lastLog('GET /v1/tickets/:id').evidence.dlp.outcome, 'allow');

  const contact = await get('d-contact');
  assert.equal(contact.status, 200);
  assert.equal(contact.body.internalNote, '連絡: [REDACTED] / [REDACTED]');
  assert.ok(!contact.text.includes(PHONE) && !contact.text.includes(EMAIL) && !contact.text.includes('5678'));
  const entry = lastLog('GET /v1/tickets/:id');
  assert.deepEqual([entry.result, entry.evidence.dlp.outcome], ['deliver', 'redact']);
  assert.ok(!JSON.stringify(entry).includes(PHONE) && !JSON.stringify(entry).includes('example.jp'));
  // The scanner counts through the host's metrics port, with the profile's ID and fixed codes only:
  // one dlp_result per detector that ran.
  const dlpCounts = counted.filter(([name, l]) => name === 'dlp_result' && l.profileId === 'ticket-output');
  assert.deepEqual([...new Set(dlpCounts.map(([, l]) => l.detectorId))].sort(), ['email', 'phone', 'secretlint']);
  assert.ok(dlpCounts.every(([, l]) => l.outcome === 'ok'));
  assert.ok(!JSON.stringify(counted).includes(PHONE));

  // The owner's read has no internalNote (the read profile's fields): nothing of it is scanned or shown.
  const own = await get('d-contact', 'u-emp-a');
  assert.deepEqual([own.status, own.body.internalNote], [200, undefined]);
});

test('GET: a credential withholds the whole read (404, as any refusal); contact data in a writable field withholds it too (REDACT_WRITABLE)', async () => {
  const secret = await get('d-secret');
  assert.deepEqual([secret.status, secret.body.code], [404, 'not_found']);
  assert.ok(!secret.text.includes('ghp_'));
  const entry = lastLog('GET /v1/tickets/:id');
  assert.deepEqual([entry.result, entry.evidence.stage, entry.evidence.reasonCode, entry.evidence.dlp.outcome], ['refused', 'dlp_output', 'BLOCK_FINDING', 'blocked']);
  assert.ok(!JSON.stringify(logs).includes(TOKEN));

  const title = await get('d-title');
  assert.equal(title.status, 404);
  assert.equal(lastLog('GET /v1/tickets/:id').evidence.reasonCode, 'REDACT_WRITABLE');
});

test('the list: rows are masked like a single GET; a page with a withheld row is refused as a whole (503), no partial page', async () => {
  const open = await call(base, '/v1/tickets?status=open&limit=100', 'u-agent');
  assert.equal(open.status, 200);
  const contact = open.body.items.find((i) => i.id === 'd-contact');
  assert.equal(contact.internalNote, '連絡: [REDACTED] / [REDACTED]');
  assert.ok(!open.text.includes(PHONE) && !open.text.includes(EMAIL));
  const closed = await call(base, '/v1/tickets?status=closed&limit=100', 'u-agent');
  assert.deepEqual([closed.status, closed.body.code], [503, 'unavailable']);
  assert.ok(!closed.text.includes('ghp_') && closed.body.items === undefined);
});

test('PATCH: contact data or a credential in the input refuses the update (400) and commits nothing; clean input commits and the response item is masked', async () => {
  for (const title of [`call ${PHONE}`, `mail ${EMAIL}`, `key ${TOKEN}`, `０９０－１２３４－５６７８`]) {
    const r = await patch('d-refused', { expectedVersion: '1', patch: { title } });
    assert.deepEqual([r.status, r.body.code], [400, 'bad_request'], title);
    const entry = lastLog('PATCH /v1/tickets/:id');
    assert.deepEqual([entry.result, entry.evidence.stage, entry.evidence.reasonCode], ['refused', 'dlp_input', 'BLOCK_FINDING'], title);
    assert.ok(!JSON.stringify(entry).includes(title));
  }
  assert.deepEqual([stored('d-refused').version, stored('d-refused').title], [1, 'title d-refused']);

  const ok = await patch('d-patch', { expectedVersion: '1', patch: { title: 'renamed', status: 'resolved' } });
  assert.equal(ok.status, 200);
  assert.deepEqual([ok.body.receipt.status, ok.body.item.title, ok.body.item.internalNote], ['committed', 'renamed', 'mail [REDACTED]']);
  assert.ok(!ok.text.includes(EMAIL));
  assert.equal(stored('d-patch').internal_note, `mail ${EMAIL}`); // the stored row is never changed by DLP
  const entry = lastLog('PATCH /v1/tickets/:id');
  assert.deepEqual([entry.evidence.dlp.outcome, entry.evidence.response.dlp.outcome], ['allow', 'redact']);

  // The same operation again is answered from its receipt; its item is read (and masked) again.
  const opId = `op-${randomUUID()}`;
  const first = await call(base, '/v1/tickets/d-clean', 'u-agent', { method: 'PATCH', body: { operationId: opId, expectedVersion: '1', patch: { title: 'clean again' } } });
  const again = await call(base, '/v1/tickets/d-clean', 'u-agent', { method: 'PATCH', body: { operationId: opId, expectedVersion: '1', patch: { title: 'clean again' } } });
  assert.deepEqual([first.status, again.status, again.body.receipt.operationId], [200, 200, opId]);
});

test('PATCH: a credential in the committed row withholds the response item; the commit stands and the receipt is answered', async () => {
  const r = await patch('d-patch-secret', { expectedVersion: '1', patch: { title: 'renamed' } });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.receipt.status, r.body.item], ['committed', undefined]);
  assert.ok(!r.text.includes('ghp_'));
  assert.deepEqual([stored('d-patch-secret').version, stored('d-patch-secret').title], [2, 'renamed']);
  const entry = lastLog('PATCH /v1/tickets/:id');
  assert.deepEqual([entry.result, entry.evidence.response.stage, entry.evidence.response.reasonCode], ['committed', 'dlp_output', 'BLOCK_FINDING']);
});

test('a required detector that fails refuses with 503 (INV-16, L01): no read is delivered and no update is committed', async () => {
  const failing = Object.freeze({ detect: async () => ({ status: 'error', code: 'SYNTHETIC' }) });
  await withDetectors(replacing('phone', failing), async (url) => {
    const r = await get('d-clean', 'u-agent', url);
    assert.deepEqual([r.status, r.body.code], [503, 'unavailable']);
    assert.deepEqual([lastLog('GET /v1/tickets/:id').evidence.stage, lastLog('GET /v1/tickets/:id').evidence.reasonCode], ['dlp_output', 'DETECTOR_FAILED']);
    const w = await patch('d-fail', { expectedVersion: '1', patch: { title: 'never' } }, url);
    assert.deepEqual([w.status, w.body.code], [503, 'unavailable']);
    assert.deepEqual([lastLog('PATCH /v1/tickets/:id').evidence.stage, lastLog('PATCH /v1/tickets/:id').evidence.reasonCode], ['dlp_input', 'DETECTOR_FAILED']);
    assert.deepEqual([stored('d-fail').version, stored('d-fail').title], [1, 'title d-fail']);
  });
});

test('the deadline passing during a scan is 503; nothing is delivered (04 §6, E1-02)', async () => {
  // A detector that answers only when the signal aborts (the request's deadline).
  const hanging = Object.freeze({ detect: (_text, _ctx, signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({ status: 'timeout', code: 'ABORTED' }), { once: true })) });
  await withDetectors(replacing('email', hanging), async (url) => {
    const r = await get('d-clean', 'u-agent', url);
    assert.deepEqual([r.status, r.body.code], [503, 'unavailable']);
    assert.equal(lastLog('GET /v1/tickets/:id').evidence.stage, 'dlp_output');
  }, { deadlineMs: 300 });
});

test('with the host\'s own authorization, a DLP answer other than 404 is given only to a caller the host allows (PR #36 review: no existence oracle)', async () => {
  // The existing host refuses d-clean and d-fail to everyone; AccessKit allows the agent on both.
  const hostAuthorization = Object.freeze({ check: ({ row: r }) => (r.id === 'd-clean' || r.id === 'd-fail' ? 'deny' : 'allow'), listClause: () => undefined });
  const typed = (detectors) => ({ ...ticketResource({ store, writer, protections, dlp: dlpScanners({ ...PROFILES, detectors }) }), hostAuthorization });
  const failing = Object.freeze({ detect: async () => ({ status: 'error', code: 'SYNTHETIC' }) });
  await withDetectors(undefined, async (url) => {
    // A failing required detector: 503 only where the host allows; a refused row answers as a missing one.
    assert.equal((await get('d-contact', 'u-agent', url)).status, 503);
    const denied = await get('d-clean', 'u-agent', url);
    assert.equal(lastLog('GET /v1/tickets/:id').evidence.reasonCode, 'DETECTOR_FAILED'); // the log keeps the cause
    const missing = await get('d-none', 'u-agent', url);
    assert.deepEqual([denied.status, denied.text], [missing.status, missing.text.replace(missing.body.correlationId, denied.body.correlationId)]);
    assert.equal(denied.status, 404);
    assert.deepEqual([(await patch('d-refused', { expectedVersion: '1', patch: { title: 'never' } }, url)).status, (await patch('d-fail', { expectedVersion: '1', patch: { title: 'never' } }, url)).status], [503, 404]);
    assert.equal(lastLog('PATCH /v1/tickets/:id').evidence.reasonCode, 'DETECTOR_FAILED');
  }, { resources: [typed(replacing('phone', failing))] });
  await withDetectors(undefined, async (url) => {
    // Input content refused by DLP: 400 only where the host allows the update.
    assert.deepEqual([(await patch('d-refused', { expectedVersion: '1', patch: { title: `call ${PHONE}` } }, url)).status, (await patch('d-fail', { expectedVersion: '1', patch: { title: `call ${PHONE}` } }, url)).status], [400, 404]);
    assert.deepEqual([lastLog('PATCH /v1/tickets/:id').evidence.stage, lastLog('PATCH /v1/tickets/:id').evidence.reasonCode], ['dlp_input', 'BLOCK_FINDING']);
  }, { resources: [typed(fixedDetectors())] });
  for (const id of ['d-refused', 'd-fail']) assert.deepEqual([stored(id).version, stored(id).title], [1, `title ${id}`]);

  // That extra lookup is bounded by the request's deadline (PR #36 review): one that never answers
  // (each request's second lookup here) confirms nothing. G1-02d: on the Gateway's routes the deadline
  // itself is the answer, 503 (ADR-059 §4), as for any request that outlives it; G1-03d: the PATCH is
  // the Gateway's too (on the node:http routes it was the indistinguishable 404).
  let calls = 0;
  const stalling = { ...typed(replacing('phone', failing)), find: (t, i) => (++calls % 2 === 0 ? new Promise(() => {}) : store.find(t, i)) };
  await withDetectors(undefined, async (url) => {
    const started = Date.now();
    const r = await get('d-contact', 'u-agent', url);
    const w = await patch('d-refused', { expectedVersion: '1', patch: { title: 'never' } }, url);
    assert.deepEqual([r.status, w.status, calls], [503, 503, 4]);
    assert.ok(Date.now() - started < 5000);
  }, { resources: [stalling], deadlineMs: 300 });
  assert.deepEqual([stored('d-refused').version, stored('d-refused').title], [1, 'title d-refused']);
});

test('the host\'s check before a DLP answer uses the principal as the directory has it now, not the session\'s cached snapshot (PR #36 review)', async () => {
  // The existing host allows agents only. The detector fails, and while it runs the principal stops being an agent.
  const hostAuthorization = Object.freeze({ check: ({ principal }) => (principal.roles.includes('agent') ? 'allow' : 'deny'), listClause: () => undefined });
  const demoting = Object.freeze({ detect: async () => { directory.update('u-agent-2', { roles: ['employee'] }); return { status: 'error', code: 'SYNTHETIC' }; } });
  const typed = { ...ticketResource({ store, writer, protections, dlp: dlpScanners({ ...PROFILES, detectors: replacing('phone', demoting) }) }), hostAuthorization };
  try {
    await withDetectors(undefined, async (url) => {
      const r = await call(url, '/v1/tickets/d-contact', 'u-agent-2');
      assert.deepEqual([r.status, lastLog('GET /v1/tickets/:id').evidence.reasonCode], [404, 'DETECTOR_FAILED']);
      directory.update('u-agent-2', { roles: ['agent'] });
      const w = await call(url, '/v1/tickets/d-refused', 'u-agent-2', { method: 'PATCH', body: { expectedVersion: '1', patch: { title: 'never' } } });
      assert.deepEqual([w.status, lastLog('PATCH /v1/tickets/:id').evidence.reasonCode], [404, 'DETECTOR_FAILED']);
    }, { resources: [typed] });
  } finally {
    directory.update('u-agent-2', { roles: ['agent'] });
  }
  assert.deepEqual([stored('d-refused').version, stored('d-refused').title], [1, 'title d-refused']);
});

test('without host authorization too, a DLP answer other than 404 needs the principal\'s authorization to stand now (PR #36 review)', async () => {
  // While a detector runs, the principal is deactivated (or loses its membership): the default Ticket type, no host check.
  const phone = fixedDetectors().find((d) => d.id === 'phone');
  for (const change of [{ active: false }, { membershipActive: false }, { roles: ['employee'] }]) {
    const revoking = (port) => Object.freeze({ detect: async (...a) => { directory.update('u-agent-2', change); return port.detect(...a); } });
    const failing = { detect: async () => ({ status: 'error', code: 'SYNTHETIC' }) };
    try {
      await withDetectors(replacing('phone', revoking(failing)), async (url) => {
        const r = await call(url, '/v1/tickets/d-contact', 'u-agent-2');
        assert.deepEqual([r.status, lastLog('GET /v1/tickets/:id').evidence.reasonCode], [404, 'DETECTOR_FAILED'], JSON.stringify(change));
        directory.update('u-agent-2', { active: true, membershipActive: true, roles: ['agent'] });
        const w = await call(url, '/v1/tickets/d-refused', 'u-agent-2', { method: 'PATCH', body: { expectedVersion: '1', patch: { title: 'never' } } });
        assert.deepEqual([w.status, lastLog('PATCH /v1/tickets/:id').evidence.reasonCode], [404, 'DETECTOR_FAILED'], JSON.stringify(change));
      });
      directory.update('u-agent-2', { active: true, membershipActive: true, roles: ['agent'] });
      await withDetectors(replacing('phone', revoking(phone.port)), async (url) => {
        const w = await call(url, '/v1/tickets/d-refused', 'u-agent-2', { method: 'PATCH', body: { expectedVersion: '1', patch: { title: `call ${PHONE}` } } });
        assert.deepEqual([w.status, lastLog('PATCH /v1/tickets/:id').evidence.reasonCode], [404, 'BLOCK_FINDING'], JSON.stringify(change));
      });
    } finally {
      directory.update('u-agent-2', { active: true, membershipActive: true, roles: ['agent'] });
    }
  }
  // Unrevoked, the same principal still gets the 503 and the 400.
  const failing = { detect: async () => ({ status: 'error', code: 'SYNTHETIC' }) };
  await withDetectors(replacing('phone', failing), async (url) => assert.equal((await call(url, '/v1/tickets/d-contact', 'u-agent-2')).status, 503));
  assert.equal((await call(base, '/v1/tickets/d-refused', 'u-agent-2', { method: 'PATCH', body: { expectedVersion: '1', patch: { title: `call ${PHONE}` } } })).status, 400);
  assert.deepEqual([stored('d-refused').version, stored('d-refused').title], [1, 'title d-refused']);
});

test('a DLP answer other than 404 needs the row unchanged since the decision: a row made restricted during the scan is 404 (PR #36 review)', async () => {
  const phone = fixedDetectors().find((d) => d.id === 'phone');
  const failing = { detect: async () => ({ status: 'error', code: 'SYNTHETIC' }) };
  const restricting = (port) => Object.freeze({ detect: async (...a) => { if (stored('d-restrict').restricted === 0) changeRow('d-restrict', 1); return port.detect(...a); } });
  try {
    await withDetectors(replacing('phone', restricting(failing)), async (url) => {
      const r = await get('d-restrict', 'u-agent', url);
      assert.deepEqual([r.status, lastLog('GET /v1/tickets/:id').evidence.reasonCode], [404, 'DETECTOR_FAILED']);
      changeRow('d-restrict', 0);
      const w = await patch('d-restrict', { expectedVersion: String(stored('d-restrict').version), patch: { title: 'never' } }, url);
      assert.deepEqual([w.status, lastLog('PATCH /v1/tickets/:id').evidence.reasonCode], [404, 'DETECTOR_FAILED']);
    });
    changeRow('d-restrict', 0);
    await withDetectors(replacing('phone', restricting(phone.port)), async (url) => {
      const w = await patch('d-restrict', { expectedVersion: String(stored('d-restrict').version), patch: { title: `call ${PHONE}` } }, url);
      assert.deepEqual([w.status, lastLog('PATCH /v1/tickets/:id').evidence.reasonCode], [404, 'BLOCK_FINDING']);
    });
  } finally {
    changeRow('d-restrict', 0);
  }
  assert.equal(stored('d-restrict').title, 'title d-restrict');
});

test('with the host\'s authorization, the principal\'s epoch and the policy are confirmed after the row lookup, not before it (PR #36 review)', async () => {
  // The host allows everyone; the principal stops being an agent while the confirming lookup runs.
  const hostAuthorization = Object.freeze({ check: () => 'allow', listClause: () => undefined });
  const failing = Object.freeze({ detect: async () => ({ status: 'error', code: 'SYNTHETIC' }) });
  let calls = 0;
  const base_ = ticketResource({ store, writer, protections, dlp: dlpScanners({ ...PROFILES, detectors: replacing('phone', failing) }) });
  const typed = {
    ...base_, hostAuthorization,
    find: async (t, i) => {
      if (++calls % 2 === 0) directory.update('u-agent-2', { roles: ['employee'] }); // the confirming lookup
      return store.find(t, i);
    },
  };
  try {
    await withDetectors(undefined, async (url) => {
      const r = await call(url, '/v1/tickets/d-contact', 'u-agent-2');
      assert.deepEqual([r.status, lastLog('GET /v1/tickets/:id').evidence.reasonCode], [404, 'DETECTOR_FAILED']);
      directory.update('u-agent-2', { roles: ['agent'] });
      const w = await call(url, '/v1/tickets/d-refused', 'u-agent-2', { method: 'PATCH', body: { expectedVersion: '1', patch: { title: 'never' } } });
      assert.deepEqual([w.status, lastLog('PATCH /v1/tickets/:id').evidence.reasonCode, calls], [404, 'DETECTOR_FAILED', 4]);
    }, { resources: [typed] });
  } finally {
    directory.update('u-agent-2', { roles: ['agent'] });
  }
});

test('a host without DLP is unchanged: no scan, no DLP record (the ADR-008 path "不要")', async () => {
  const h = createHost({ identity: testIdentity(), policies, protections, store, directory, log: (e) => logs.push(e) });
  const url = await h.listen();
  try {
    const r = await get('d-contact', 'u-agent', url);
    assert.equal(r.status, 200);
    assert.equal(r.body.internalNote, `連絡: ${PHONE} / ${EMAIL}`);
    assert.equal(lastLog('GET /v1/tickets/:id').evidence.dlp, undefined);
  } finally {
    await h.close();
  }
});
