// E1-04: the D1/E1 Gate's negative test over real loopback HTTP and a real SQLite file (08 §4
// "D1/E1: 出力閉鎖・エラー時非配送。未許可field漏えい0、未検査データ配送0"; acceptance D01-D04,
// E01-E05). Every session x every requested row x three protection profiles x every injected
// fault. Each answer is checked against two expectations:
//
//   - the library's: core's authorize and protectRead on the same row, computed here, independently
//     of the host's composition. A 200 body is exactly those sealed bytes (nothing unchecked is
//     delivered);
//   - the policy's, written out by hand from the example policy and the profiles, without the
//     library (`model`): which answers are 200 and which fields with which values they show. A
//     field or value outside it is a leak (counted over all answers: must be 0), so a fault in
//     authorize or protectRead that both the host and the library oracle share is still seen.
//
// Any other answer is a fixed body of `code` and `correlationId` and holds no row value. The host
// log of each request is its evidence, with no row value and no ID; a block is recorded as one.
//
// Synthetic principals and tickets only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { authorize } from '@accesskit-js/core';
import { compileProtectionProfile, protectRead } from '@accesskit-js/protector-json';
import { createDatabase, openTicketStore } from '../src/db.mjs';
import { openDirectory, principalRecords } from '../src/directory.mjs';
import { activatePolicy } from '../src/policy.mjs';
import { createHost } from './fixture-host.mjs';
import { fieldSourceOf, resourceOf } from '../src/snapshot.mjs';
import { forGateway, gatewayToken, testIdentity } from './idp.mjs';
// G1-02d: a GET under /v1/tickets/ is the Gateway's: the session's principal sends a bearer token (JWT) there.
const bearerOf = async (method, path, token) => (forGateway(method, path) ? gatewayToken(directory, token) : token);

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../../../docs/plan/v0.1/fixtures');

const PRINCIPALS = [
  { id: 'u-emp-a', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'] },
  { id: 'u-emp-b', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'] },
  { id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'] },
  { id: 'u-admin', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['admin', 'ghost-role'] },
  { id: 'u-auditor', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['auditor'] },
  { id: 'svc-l1', kind: 'service', tenantId: 'org-a', active: true, membershipActive: true, roles: ['l1-responder'] },
  { id: 'u-left', kind: 'human', tenantId: 'org-a', active: true, membershipActive: false, roles: ['agent'] },
  { id: 'u-gone', kind: 'human', tenantId: 'org-a', active: false, membershipActive: true, roles: ['admin'] },
  { id: 'u-other', kind: 'human', tenantId: 'org-b', active: true, membershipActive: true, roles: ['admin'] },
];
const row = (tenant_id, id, o) => ({
  tenant_id, id, version: 1, owner_id: 'u-emp-a', restricted: 0, status: 'open', priority: 2,
  title: `TITLE-${tenant_id}-${id}`, internal_note: `NOTE-${tenant_id}-${id}`, ...o,
});
const ROWS = [
  row('org-a', 't-1', {}),
  row('org-a', 't-2', { owner_id: 'u-emp-b', status: 'resolved', priority: 1 }),
  row('org-a', 't-3', { restricted: 1 }),
  row('org-a', 't-4', { owner_id: null }),
  row('org-a', 't-5', { priority: 2 ** 60 }),
  row('org-a', 't-6', { status: 'closed', priority: 1, owner_id: 'u-other' }),
  row('org-b', 't-1', { owner_id: 'u-other' }),
  row('org-b', 't-9', { owner_id: 'u-other' }),
];
const IDS = [...new Set(ROWS.map((r) => r.id)), 't-404'];
/** Every row value that must never be outside a 200 body that allows it. */
const VALUES = ROWS.flatMap((r) => [r.title, r.internal_note]);

let dir, store, directory, policy, tokens;
const PROFILES = {};

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'ak-gate-'));
  createDatabase(join(dir, 'tickets.sqlite'), { tickets: ROWS, tenants: { 'org-a': 1, 'org-b': 1 }, principals: principalRecords(PRINCIPALS) });
  store = openTicketStore(join(dir, 'tickets.sqlite'));
  directory = openDirectory(join(dir, 'tickets.sqlite'));
  policy = activatePolicy(join(fixtures, 'policy.example.json'), join(fixtures, 'catalog.example.json'));
  const profile = (rules, mask) => {
    const r = compileProtectionProfile(policy.compiled, { profileId: 'ticket-read', revision: 1, resourceType: 'Ticket', action: 'read', ...(mask ? { mask } : {}), rules });
    assert.equal(r.status, 'ok', JSON.stringify(r));
    return r.protection;
  };
  PROFILES.plain = profile([]);
  PROFILES.mask = profile([{ field: 'internalNote', effect: 'mask' }], '[withheld]');
  PROFILES.block = profile([{ field: 'internalNote', effect: 'block' }]);
  tokens = Object.fromEntries(PRINCIPALS.map((p) => [p.id, directory.createSession(p.id)]));
});
after(() => {
  store.close();
  directory.close();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * The injected faults: what the store does on the n-th lookup of one request (1: the load, 2: the
 * final check, 3-4: the one retry), and the host's options. `expect` overrides the answer a
 * fault-free host would give.
 */
const changed = (r) => ({ ...r, version: r.version + 1n, title: `${r.title}-v2` });
const FAULTS = {
  none: {},
  // The metrics port throws on every counter: no answer changes (E05).
  'metrics throws': { host: { metrics: { increment: () => { throw new Error('metrics down'); } } } },
  // The load fails: 500 before any row is known (E01: nothing delivered).
  'load throws': { find: (n, r) => { if (n === 1) throw new Error('db'); return r; }, expect: () => ({ status: 500 }) },
  // The final check's lookup fails: HOST_ERROR at final_check, never a delivery.
  'final check throws': { find: (n, r) => { if (n === 2) throw new Error('db'); return r; }, expect: (want) => (want.status === 200 ? { status: 404 } : want) },
  // A row the projection rejects (title not a string): never delivered (D01, D02).
  'bad row': { find: (n, r) => (r === undefined ? r : { ...r, title: 42 }) },
  // The row changes once between the load and the answer: the answer is the new row (E02).
  'changed once': { find: (n, r) => (r === undefined || n === 1 ? r : changed(r)), retried: true },
  // The row changes on every lookup: refused after the one retry (E02).
  changing: { find: (n, r) => (r === undefined ? r : { ...r, version: n }), expect: (want) => (want.status === 200 ? { status: 404 } : want) },
  // The load outlives the deadline: 503, the late row is not used (E04).
  'deadline': { find: async (n, r) => { if (n === 1) await new Promise((resolve) => setTimeout(resolve, 300)); return r; }, host: { deadlineMs: 100 }, expect: () => ({ status: 503 }) },
  // No active policy for the tenant: the same 404.
  'no policy': { host: { policies: new Map() }, expect: () => ({ status: 404 }) },
};

/** What a fault-free host must answer: authorize and protectRead on the same row, here. */
function expected(principalId, id, protection, find) {
  const tenantId = PRINCIPALS.find((x) => x.id === principalId).tenantId;
  const principal = directory.snapshotOf(principalId, tenantId);
  const r = find(principal.tenantId, id);
  if (r === undefined) return { status: 404 };
  const decision = authorize(policy.compiled, { principal, resource: resourceOf(r), action: 'read', expectedAccessEpoch: directory.currentAccessEpoch(principalId, tenantId) });
  if (decision.outcome !== 'allow') return { status: 404, decision };
  const p = protectRead(protection, decision, fieldSourceOf(r));
  if (p.status !== 'protected') return { status: 404, decision };
  return { status: 200, decision, bytes: Buffer.from(p.response.copyBytes()) };
}

/**
 * The example policy and the three profiles, by hand (policy.example.json, 02/03 semantics), for a
 * row as the store returns it: the body a host must send, or undefined (404), or BLOCKED (404, the
 * profile blocks an allowed field). Independent of
 * @accesskit-js/core and @accesskit-js/protector-json.
 */
const BLOCKED = Symbol('blocked');
function model(p, r, profileName) {
  if (r === undefined || !p.active || !p.membershipActive || p.tenantId !== r.tenant_id || p.tenantId !== 'org-a') return undefined;
  // restricted-read (mandatory deny); an attribute out of its type (a priority beyond the safe integers) is an error.
  if (r.restricted !== 0n || typeof r.priority !== 'bigint' || r.priority > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  const fields = new Set();
  const add = (...names) => names.forEach((n) => fields.add(n));
  const has = (role) => p.roles.includes(role);
  if (p.kind === 'human' && has('employee') && r.owner_id === p.id) add('id', 'title', 'status');
  if (p.kind === 'human' && (has('agent') || has('admin'))) add('id', 'title', 'status', 'internalNote');
  if (p.kind === 'human' && has('auditor') && (r.status === 'resolved' || r.status === 'closed') && r.priority === 1n) add('id', 'title', 'status');
  if (p.kind === 'service' && has('l1-responder') && r.status === 'open') add('id', 'title');
  if (fields.size === 0) return undefined;
  const value = { id: r.id, title: r.title, status: r.status, internalNote: r.internal_note };
  // A projection rejects a value that is not of its field's type: nothing is delivered.
  if (Object.keys(value).some((k) => fields.has(k) && typeof value[k] !== 'string')) return undefined;
  if (profileName === 'block' && fields.has('internalNote')) return BLOCKED;
  if (profileName === 'mask' && fields.has('internalNote')) value.internalNote = '[withheld]';
  return Object.fromEntries(Object.entries(value).filter(([k]) => fields.has(k)));
}

async function withHost(options, run) {
  const logs = [];
  const h = createHost({ identity: testIdentity(), policies: new Map([[policy.tenantId, policy.compiled]]), protections: new Map(), store, directory, log: (e) => logs.push(e), ...options });
  const url = await h.listen();
  try {
    return await run(url, logs);
  } finally {
    await h.close();
  }
}

test('D1/E1 Gate: every session, row, profile and fault: only the sealed bytes of an allowed row, nothing else (08 §4)', { timeout: 120_000 }, async (t) => {
  const tally = { requests: 0, delivered: 0, refused: 0, leaks: 0, uncheckedDeliveries: 0 };
  const byFault = {};
  for (const [profileName, protection] of Object.entries(PROFILES)) {
    for (const [faultName, fault] of Object.entries(FAULTS)) {
      let n = 0;
      const find = fault.find === undefined ? (t, id) => store.find(t, id) : (t, id) => fault.find(++n, store.find(t, id));
      const options = { protections: new Map([[policy.tenantId, protection], ['org-b', protection]]), store: { find }, ...fault.host };
      await withHost(options, async (url, logs) => {
        for (const p of PRINCIPALS) {
          for (const id of IDS) {
            // The oracles read the store as the host's final answer would see it: after a change, the changed row.
            const oracleFind = fault.retried
              ? (t, i) => { const r = store.find(t, i); return r === undefined ? r : changed(r); }
              : faultName === 'bad row' ? (t, i) => { const r = store.find(t, i); return r === undefined ? r : { ...r, title: 42 }; } : (t, i) => store.find(t, i);
            const clean = expected(p.id, id, protection, oracleFind);
            // A tenant without an active policy (org-b here) gets the same 404 before any lookup.
            const want = p.tenantId !== policy.tenantId ? { status: 404 } : fault.expect === undefined ? clean : fault.expect(clean);
            const modelledBody = model(p, oracleFind(p.tenantId, id), profileName);
            const body = modelledBody === BLOCKED ? undefined : modelledBody;
            const modelled = p.tenantId !== 'org-a' ? 404 : fault.expect === undefined ? (body === undefined ? 404 : 200) : fault.expect(body === undefined ? { status: 404 } : { status: 200 }).status;
            n = 0;
            const res = await fetch(`${url}/v1/tickets/${id}`, { headers: { authorization: `Bearer ${await bearerOf('GET', '/v1/tickets/', tokens[p.id])}` } });
            const bytes = Buffer.from(await res.arrayBuffer());
            const text = bytes.toString('utf8');
            const where = `${profileName} / ${faultName} / ${p.id} / ${id}`;
            tally.requests++;
            assert.equal(res.status, want.status, where);
            if (res.status === 200) {
              tally.delivered++;
              // E01: the body is exactly the sealed bytes of the allowed row; nothing unchecked.
              if (want.bytes === undefined || !bytes.equals(want.bytes)) tally.uncheckedDeliveries++;
              assert.deepEqual(bytes, want.bytes, where);
            } else {
              tally.refused++;
              assert.deepEqual(Object.keys(JSON.parse(text)), ['code', 'correlationId'], where);
            }
            // D01, by the hand-written policy: a 200 shows exactly the fields and values it allows, and
            // no answer holds any other row value (a refusal none at all).
            const shown = res.status === 200 ? JSON.parse(text) : {};
            const allowed = modelled === 200 ? body : {};
            for (const [k, v] of Object.entries(shown)) if (allowed[k] !== v) tally.leaks++;
            for (const v of VALUES) if (text.includes(v) && !Object.values(allowed).some((x) => typeof x === 'string' && x.startsWith(v))) tally.leaks++;
            assert.equal(tally.leaks, 0, `${where}: ${text}`);
            assert.equal(res.status, modelled, `${where}: the policy's answer`);
            if (res.status === 200) assert.deepEqual(shown, body, where);
            // E03: the log of this request is its evidence, with no row value and no ID.
            const entry = logs.at(-1);
            const logText = JSON.stringify(entry);
            for (const v of [...VALUES, p.id, p.tenantId, 'u-emp-a', 'u-other', `"${id}"`]) assert.ok(!logText.includes(v), `${where}: log holds ${v}`);
            if (entry.evidence !== undefined) assert.equal(entry.evidence.outcome === 'deliver', res.status === 200, where);
            // E03, E05: a profile that blocks an allowed field is recorded as that block (not as another error).
            if (modelledBody === BLOCKED && p.tenantId === 'org-a' && (faultName === 'none' || faultName === 'metrics throws')) {
              assert.deepEqual([entry.evidence.stage, entry.evidence.reasonCode, entry.evidence.protection.reasonCode], ['protect', 'BLOCKED_FIELD', 'BLOCKED_FIELD'], where);
            }
            byFault[faultName] = byFault[faultName] ?? {};
            byFault[faultName][res.status] = (byFault[faultName][res.status] ?? 0) + 1;
          }
        }
      });
    }
  }
  // 08 §4: 未許可field漏えい0、未検査データ配送0.
  assert.equal(tally.leaks, 0);
  assert.equal(tally.uncheckedDeliveries, 0);
  // The matrix reached deliveries and refusals; each fault was exercised on allowed rows.
  assert.equal(tally.requests, Object.keys(PROFILES).length * Object.keys(FAULTS).length * PRINCIPALS.length * IDS.length);
  assert.ok(byFault.none[200] >= 20 && byFault.none[404] >= 20, JSON.stringify(byFault));
  assert.ok(byFault['changed once'][200] >= 20, JSON.stringify(byFault));
  for (const f of ['load throws', 'final check throws', 'bad row', 'changing', 'deadline', 'no policy']) assert.equal(byFault[f][200] ?? 0, 0, f);
  t.diagnostic(JSON.stringify({ tally, byFault }));
});

test('D1/E1 Gate: a client that goes away while the row loads gets nothing; the run stops as ABORTED and the host keeps serving (E04)', { timeout: 20_000 }, async () => {
  let release;
  const slow = { find: async (t, id) => { await new Promise((resolve) => { release = resolve; }); return store.find(t, id); } };
  await withHost({ protections: new Map([[policy.tenantId, PROFILES.plain]]), store: slow }, async (url, logs) => {
    const ctl = new AbortController();
    const pending = fetch(`${url}/v1/tickets/t-1`, { headers: { authorization: `Bearer ${await bearerOf('GET', '/v1/tickets/', tokens['u-agent'])}` }, signal: ctl.signal }).catch((e) => e.name);
    for (let i = 0; i < 200 && release === undefined; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    ctl.abort();
    assert.equal(await pending, 'AbortError');
    for (let i = 0; i < 400 && logs.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    const { evidence } = logs.at(-1);
    assert.deepEqual([evidence.outcome, evidence.stage, evidence.reasonCode], ['refused', 'load', 'ABORTED']);
    release();
    // The late row reaches nothing; the next request is answered.
    const next = fetch(`${url}/v1/tickets/t-1`, { headers: { authorization: `Bearer ${await bearerOf('GET', '/v1/tickets/', tokens['u-agent'])}` } });
    for (let i = 0; i < 200 && logs.length < 2; i++) { await new Promise((resolve) => setTimeout(resolve, 5)); release?.(); }
    assert.equal((await next).status, 200);
    assert.equal(logs.length, 2);
  });
});
