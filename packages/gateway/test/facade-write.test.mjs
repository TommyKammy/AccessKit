// @accesskit-js/gateway/facade writeRoute (G1-03d; ADR-060 §3; contracts/11 §4; ADR-040, ADR-041; INV-09, INV-10,
// INV-11, INV-13, INV-15): a PATCH composed with enforceWrite into a marked Gateway route, contracts/11
// §4's body, the operation's receipt and its replay, and a closed answer table.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { compileProtectionProfile } from '@accesskit-js/protector-json';
import { compileDlpProfile, createScanner } from '@accesskit-js/dlp';
import { createGateway } from '@accesskit-js/gateway';
import * as facade from '@accesskit-js/gateway/facade';
import { COMMIT_REJECTIONS, writeRoute } from '@accesskit-js/gateway/facade';
import { typedCatalog, typedCatalogRef, typedPolicy, typedPolicyRef } from '../../../test/support/typed-catalog.mjs';

const compiled = (() => {
  const r = compilePolicy(typedPolicy, typedPolicyRef, typedCatalog, typedCatalogRef, createCaslProvider());
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.compiled;
})();
const protection = (() => {
  const r = compileProtectionProfile(compiled, { profileId: 'ticket-read', revision: 1, resourceType: 'Ticket', action: 'read', rules: [] });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.protection;
})();

const PRINCIPALS = Object.freeze({
  agent: { id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'], accessEpoch: 'e1' },
  emp: { id: 'u-emp', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee'], accessEpoch: 'e1' },
});
const SECRET = 'SYNTH-INTERNAL-NOTE';
const rowOf = (version = '7', title = 'Printer on fire', status = 'open') => ({
  resource: { type: 'Ticket', id: 't-1', tenantId: 'org-a', version, attributes: { ownerId: 'u-emp', restricted: false, status, priority: 2 } },
  values: { id: 't-1', title, status, internalNote: SECRET, priority: 2, escalated: false, secretKey: 'KEY-SECRET' },
});
const RECEIPT = Object.freeze({ operationId: 'op-1', purpose: 'ticket.update', status: 'committed', resourceType: 'Ticket', resourceId: 't-1', resourceVersion: '8', committedAt: '2026-12-19T00:00:00.000Z' });

const authenticate = async (headers) => {
  const m = /^Bearer ([a-z]+)$/.exec(headers.get('authorization') ?? '');
  return m !== null && Object.hasOwn(PRINCIPALS, m[1]) ? { status: 'authenticated', principal: m[1] } : { status: 'rejected' };
};
const BODY = Object.freeze({ operationId: 'op-1', expectedVersion: '7', patch: { status: 'closed' } });
const patchOf = (gateway, body = BODY, { who = 'agent', path = '/v1/tickets/t-1', headers = {} } = {}) => gateway.fetch(new Request(`http://facade.test${path}`, {
  method: 'PATCH',
  headers: { ...(who === null ? {} : { authorization: `Bearer ${who}` }), 'content-type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
}));
const json = async (r) => JSON.parse(await r.text());

/** A setup whose functions record their calls; `o` overrides any of them. */
function setupOf(who, o = {}, calls = []) {
  return {
    compiled, action: 'update', protection, principal: PRINCIPALS[who], expectedAccessEpoch: PRINCIPALS[who].accessEpoch,
    load: async () => { calls.push('load'); return rowOf(); },
    commit: async (command) => {
      calls.push(['commit', { ...command.changes }, command.target.version, command.accessEpoch]);
      return { status: 'committed', after: rowOf('8', 'Printer on fire', command.changes.status), receipt: RECEIPT };
    },
    finalCheck: async (c) => { calls.push(['finalCheck', c.resourceVersion]); return true; },
    prior: async () => { calls.push('prior'); return undefined; },
    visible: async () => { calls.push('visible'); return true; },
    ...o,
  };
}
/** A gateway with one writeRoute whose prepare gives setupOf(principal, o(request, calls)); outcomes collected. */
function gatewayOf(o = () => ({}), extra = {}) {
  const calls = [];
  const outcomes = [];
  const requests = [];
  const route = writeRoute({
    path: '/v1/tickets/:id',
    prepare: (request) => {
      requests.push(request);
      const s = o(request, calls);
      return s === undefined ? undefined : setupOf(request.principal, { settled: (x) => outcomes.push(x), ...s }, calls);
    },
    ...extra,
  });
  const gateway = createGateway({ routes: [route], authenticate, limits: { deadlineMs: 2000 } });
  return { gateway, route, calls, outcomes, requests };
}
const commits = (calls) => calls.filter((c) => Array.isArray(c) && c[0] === 'commit');

test('the public surface: writeRoute, and the closed commit rejections', () => {
  assert.deepEqual(Object.keys(facade).sort(), ['COMMIT_REJECTIONS', 'MAX_FIXED_BYTES', 'UPSTREAM_USES', 'fixedRoute', 'listRoute', 'readRoute', 'receiptRoute', 'upstreamLoad', 'writeRoute']);
  assert.deepEqual([...COMMIT_REJECTIONS], ['duplicate', 'operation_conflict', 'version_conflict', 'invalid', 'denied', 'stale', 'busy']);
  assert.ok(Object.isFrozen(COMMIT_REJECTIONS));
  const route = writeRoute({ path: '/v1/tickets/:id', prepare: () => undefined });
  assert.deepEqual([route.method, route.path, route.body, Object.isFrozen(route)], ['PATCH', '/v1/tickets/:id', 'json', true]);
});

test('committed: 200 with the receipt and the item authorized again, sealed; ETag = the response decision\'s version (DOC-10 (b))', async () => {
  const { gateway, calls, outcomes, requests } = gatewayOf();
  const res = await patchOf(gateway);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('etag'), '"8"');
  const body = await json(res);
  assert.deepEqual(body.receipt, RECEIPT);
  assert.deepEqual(body.item, { id: 't-1', title: 'Printer on fire', status: 'closed', internalNote: SECRET, priority: 2, escalated: false });
  assert.deepEqual(Object.keys(body), ['receipt', 'item']);
  // Only the validated changes reach the commit, with the decision's version and epoch.
  // The receipt's visibility is asked before the final check, which stays the last call (INV-11).
  assert.deepEqual(calls, ['prior', 'load', ['commit', { status: 'closed' }, '7', 'e1'], 'visible', ['finalCheck', '8']]);
  assert.deepEqual({ ...requests[0], principal: undefined, signal: undefined }, {
    principal: undefined, id: 't-1', operationId: 'op-1', expectedVersion: '7', patch: { status: 'closed' }, signal: undefined, correlationId: requests[0].correlationId, attempt: 1,
  });
  assert.ok(Object.isFrozen(requests[0]));
  assert.equal(outcomes.length, 1);
  assert.deepEqual([outcomes[0].route, outcomes[0].status, outcomes[0].runs.length, outcomes[0].runs[0].status, outcomes[0].runs[0].retried], ['PATCH /v1/tickets/:id', 200, 1, 'committed', false]);
  assert.ok(!JSON.stringify(outcomes).includes(SECRET));
  // The item withheld (the final check refuses): the receipt alone, no ETag; the commit stands.
  const withheld = gatewayOf(() => ({ finalCheck: async () => false }));
  const w = await patchOf(withheld.gateway);
  assert.deepEqual([w.status, w.headers.get('etag'), await json(w)], [200, null, { receipt: RECEIPT }]);
});

test('INV-11: the final check is the last await before the item is delivered, after the receipt\'s visibility (PR #90 review)', async () => {
  // An asynchronous visibility lookup during which the decision goes stale: the final check after it
  // sees the change and withholds the item; the receipt alone is answered.
  for (const [what, o] of [
    ['committed', {}],
    ['replayed', { prior: async () => ({ status: 'replay', receipt: RECEIPT }) }],
  ]) {
    let stale = false;
    const { gateway, calls } = gatewayOf(() => ({
      ...o,
      visible: async () => { calls.push('visible'); await new Promise((r) => setTimeout(r, 5)); stale = true; return true; },
      finalCheck: async (c) => { calls.push(['finalCheck', c.resourceVersion]); return stale ? 'stale' : true; },
    }));
    const res = await patchOf(gateway);
    assert.deepEqual([res.status, res.headers.get('etag'), Object.keys(await json(res))], [200, null, ['receipt']], what);
    // The host's final check came after the visibility lookup (and found the change); with no item, the
    // visibility is asked once more for the receipt alone.
    const order = calls.filter((c) => c === 'visible' || (Array.isArray(c) && c[0] === 'finalCheck')).map((c) => (c === 'visible' ? 'visible' : 'finalCheck'));
    assert.deepEqual(order.slice(-3), ['visible', 'finalCheck', 'visible'], what);
  }
  // The principal leaves during the host's final check, which withholds the item: the receipt's
  // visibility is asked again after it, and the receipt alone is not shown either (PR #90 review).
  for (const [what, o] of [
    ['committed', {}],
    ['replayed', { prior: async () => ({ status: 'replay', receipt: RECEIPT }) }],
  ]) {
    let left = false;
    const { gateway, calls, outcomes } = gatewayOf(() => ({
      ...o,
      visible: async () => { calls.push('visible'); return !left; },
      finalCheck: async () => { left = true; return false; },
    }));
    const res = await patchOf(gateway);
    assert.deepEqual([res.status, (await json(res)).code], [404, 'not_found'], what);
    assert.equal(what === 'committed' ? outcomes[0].withheld : outcomes[0].replay.result, what === 'committed' ? true : 'hidden', what);
  }
  // Not visible: the host's final check is not asked, and the answer is 404 (the commit stands).
  for (const [what, o] of [
    ['committed', {}],
    ['replayed', { prior: async () => ({ status: 'replay', receipt: RECEIPT }) }],
  ]) {
    let n = 0;
    const { gateway, calls } = gatewayOf(() => ({ ...o, visible: async () => { calls.push('visible'); return what === 'replayed' ? ++n === 1 : false; } }));
    const res = await patchOf(gateway);
    assert.equal(res.status, 404, what);
    assert.equal(calls.some((c) => Array.isArray(c) && c[0] === 'finalCheck'), false, what);
  }
});

test('the body is contracts/11 §4\'s, exactly: anything else is 400 with no host call', async () => {
  const { gateway, requests } = gatewayOf(({ operationId }) => ({
    commit: async () => ({ status: 'committed', after: rowOf('8'), receipt: { ...RECEIPT, operationId } }),
  }));
  for (const bad of [
    {}, [], 'null', '"x"', { ...BODY, extra: 1 }, { operationId: 'op-1', patch: {} }, { ...BODY, operationId: '' }, { ...BODY, operationId: 'a b' },
    { ...BODY, operationId: 'x'.repeat(257) }, { ...BODY, operationId: 1 }, { ...BODY, expectedVersion: 7 }, { ...BODY, expectedVersion: 'é' },
    { ...BODY, patch: [] }, { ...BODY, patch: null }, { ...BODY, patch: 'status=closed' },
  ]) {
    const res = await patchOf(gateway, bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
    assert.equal((await json(res)).code, 'bad_request');
  }
  assert.equal(requests.length, 0);
  // The Gateway's own body checks come first (415, 400 for a duplicate key).
  assert.equal((await patchOf(gateway, BODY, { headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await patchOf(gateway, '{"operationId":"a","operationId":"b","expectedVersion":"7","patch":{}}')).status, 400);
  // 256 characters is an ID; 257 is 404 with no host call.
  assert.equal((await patchOf(gateway, { ...BODY, operationId: 'x'.repeat(256) })).status, 200);
  assert.equal((await patchOf(gateway, BODY, { path: `/v1/tickets/${'t'.repeat(257)}` })).status, 404);
  assert.equal(requests.length, 1);
  assert.equal((await patchOf(gateway, BODY, { who: null })).status, 401);
});

test('prepare: undefined is 404; a throw or a setup without a required function is 500; the error text never leaves', async () => {
  assert.equal((await patchOf(gatewayOf(() => undefined).gateway)).status, 404);
  const thrower = createGateway({ routes: [writeRoute({ path: '/v1/tickets/:id', prepare: () => { throw new Error('secret-detail'); } })], authenticate });
  const r = await patchOf(thrower);
  assert.equal(r.status, 500);
  assert.ok(!(await r.text()).includes('secret-detail'));
  for (const missing of ['load', 'commit', 'finalCheck', 'prior', 'visible', 'action', 'protection']) {
    const { gateway, calls } = gatewayOf(() => ({ [missing]: undefined }));
    assert.equal((await patchOf(gateway)).status, 500, missing);
    assert.equal(commits(calls).length, 0, missing);
  }
  for (const odd of ['refreshPrincipal', 'confirm', 'settled']) {
    assert.equal((await patchOf(gatewayOf(() => ({ [odd]: 'not a function' })).gateway)).status, 500, odd);
  }
});

test('an operation committed already is answered from its receipt, before any decision (I07; ADR-041 §4)', async () => {
  // The same content: the receipt as committed and the item as it is now, read as a GET.
  const replay = gatewayOf(() => ({ prior: async () => ({ status: 'replay', receipt: RECEIPT }), load: async () => rowOf('9', 'Moved on') }));
  const res = await patchOf(replay.gateway);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('etag'), '"9"');
  assert.deepEqual(await json(res), { receipt: RECEIPT, item: { id: 't-1', title: 'Moved on', status: 'open', internalNote: SECRET, priority: 2, escalated: false } });
  assert.equal(commits(replay.calls).length, 0);
  assert.deepEqual(replay.calls.filter((c) => c === 'visible').length, 2); // before the content and after the read
  assert.deepEqual([replay.outcomes[0].replay.from, replay.outcomes[0].replay.result, replay.outcomes[0].replay.evidence.outcome, replay.outcomes[0].runs.length], ['prior', 'replayed', 'deliver', 0]);
  // The item not delivered now: the receipt alone.
  const unreadable = gatewayOf(() => ({ prior: async () => ({ status: 'replay', receipt: RECEIPT }), finalCheck: async () => false }));
  const u = await patchOf(unreadable.gateway);
  assert.deepEqual([u.status, u.headers.get('etag'), await json(u)], [200, null, { receipt: RECEIPT }]);
  // Other content: 409 operation_conflict, nothing read.
  const conflict = gatewayOf(() => ({ prior: async () => ({ status: 'conflict' }) }));
  const c = await patchOf(conflict.gateway);
  assert.deepEqual([c.status, (await json(c)).code, conflict.calls.includes('load')], [409, 'operation_conflict', false]);
  // Not visible (checked before the content): 404 for either.
  for (const prior of [{ status: 'replay', receipt: RECEIPT }, { status: 'conflict' }]) {
    const hidden = gatewayOf(() => ({ prior: async () => prior, visible: async () => false }));
    const h = await patchOf(hidden.gateway);
    assert.deepEqual([h.status, (await json(h)).code, hidden.outcomes[0].replay.result], [404, 'not_found', 'hidden'], prior.status);
  }
  // Not visible any more after the read: 404.
  let n = 0;
  const late = gatewayOf(() => ({ prior: async () => ({ status: 'replay', receipt: RECEIPT }), visible: async () => ++n === 1 }));
  assert.equal((await patchOf(late.gateway)).status, 404);
  // A refreshed principal that is gone: 404.
  const gone = gatewayOf(() => ({ prior: async () => ({ status: 'replay', receipt: RECEIPT }), refreshPrincipal: async () => undefined }));
  assert.equal((await patchOf(gone.gateway)).status, 404);
  // A prior of another shape is the host's mistake: 500.
  for (const odd of [{ status: 'replay' }, { status: 'replay', receipt: 'x' }, { status: 'other' }, 'replay', null]) {
    assert.equal((await patchOf(gatewayOf(() => ({ prior: async () => odd })).gateway)).status, 500, JSON.stringify(odd));
  }
});

test('the commit\'s rejections answer from the closed table; a stale or denied transaction is decided once more on a new setup', async () => {
  for (const [reason, want, code, runs] of [
    ['version_conflict', 409, 'version_conflict', 1],
    ['operation_conflict', 409, 'operation_conflict', 1],
    ['invalid', 400, 'bad_request', 1],
    ['denied', 404, 'not_found', 2],
    ['stale', 503, 'unavailable', 2],
    ['busy', 503, 'unavailable', 1],
  ]) {
    // confirm says the decision stands (RV-01: 409 and 400 only then; see below).
    const { gateway, calls, outcomes, requests } = gatewayOf(() => ({ commit: async (command) => { calls.push(['commit', command]); return { status: 'rejected', reason }; }, confirm: async () => true }));
    const res = await patchOf(gateway);
    assert.deepEqual([res.status, (await json(res)).code], [want, code], reason);
    assert.equal(commits(calls).length, runs, reason);
    assert.deepEqual(requests.map((r) => r.attempt), runs === 2 ? [1, 2] : [1], reason);
    assert.deepEqual(outcomes[0].runs.map((r) => [r.status, r.retried, r.rejection]), runs === 2 ? [['rejected', false, reason], ['rejected', true, reason]] : [['rejected', false, reason]], reason);
  }
  // operation_conflict when the receipt is not visible: 404.
  const hidden = gatewayOf(() => ({ commit: async () => ({ status: 'rejected', reason: 'operation_conflict' }), visible: async () => false }));
  assert.equal((await patchOf(hidden.gateway)).status, 404);
  // A duplicate (committed meanwhile by another request of the operation): its replay.
  const dup = gatewayOf(() => ({ commit: async () => ({ status: 'rejected', reason: 'duplicate', receipt: RECEIPT }) }));
  const d = await patchOf(dup.gateway);
  assert.deepEqual([d.status, (await json(d)).receipt, dup.outcomes[0].replay.from], [200, RECEIPT, 'commit']);
  // Stale, then committed on the second attempt (its setup prepared again).
  let n = 0;
  const again = gatewayOf((request) => ({ commit: async () => (++n === 1 ? { status: 'rejected', reason: 'stale' } : { status: 'committed', after: rowOf('8'), receipt: RECEIPT }) }));
  const a = await patchOf(again.gateway);
  assert.deepEqual([a.status, again.requests.map((r) => r.attempt), again.outcomes[0].runs.map((r) => r.status)], [200, [1, 2], ['rejected', 'committed']]);
  // The second prepare giving undefined (the principal is gone): 404.
  const gone = gatewayOf((request) => (request.attempt === 2 ? undefined : { commit: async () => ({ status: 'rejected', reason: 'stale' }) }));
  assert.equal((await patchOf(gone.gateway)).status, 404);
});

test('PATCH deadline is shared by both preparations after a stale decision', async () => {
  let now = 10;
  const { route, requests } = gatewayOf(request => ({
    commit: async () => {
      now += request.attempt === 1 ? 4999 : 1;
      return { status: 'rejected', reason: 'stale' };
    },
  }));
  const gateway = createGateway({ routes: [route], authenticate, monotonicNow: () => now });
  const response = await patchOf(gateway);
  assert.equal(response.status, 503);
  assert.deepEqual(requests.map(r => r.attempt), [1, 2]);
  assert.equal(requests[0].deadlineExpired, requests[1].deadlineExpired);
  assert.equal(requests[1].deadlineExpired(), true);
  assert.equal(requests[1].signal.aborted, false);
});

test('committed but the receipt not visible now: 404, the commit stands (ADR-041 §4); an outcome of another shape or a throw is 503', async () => {
  const withheld = gatewayOf(() => ({ visible: async () => false }));
  const res = await patchOf(withheld.gateway);
  assert.deepEqual([res.status, commits(withheld.calls).length, withheld.outcomes[0].withheld], [404, 1, true]);
  for (const odd of [
    { status: 'committed', after: rowOf('8') }, { status: 'committed', after: rowOf('8'), receipt: 'r' }, { status: 'rejected' }, { status: 'rejected', reason: 'other' },
    { status: 'rejected', reason: 'duplicate' }, { status: 'done' }, undefined,
  ]) {
    const { gateway, outcomes } = gatewayOf(() => ({ commit: async () => odd }));
    const r = await patchOf(gateway);
    assert.deepEqual([r.status, outcomes[0].runs[0].status], [503, 'commit_unknown'], JSON.stringify(odd));
  }
  const thrower = gatewayOf(() => ({ commit: async () => { throw new Error('secret-detail'); } }));
  const t = await patchOf(thrower.gateway);
  assert.equal(t.status, 503);
  assert.ok(!(await t.text()).includes('secret-detail'));
});

test('refusals: validate 400, authorize 404, a load host error 500; a 400 or 404 looks the operation up once more', async () => {
  // A field the decision does not allow refuses the whole patch: 400 (confirmed: RV-01, below), no commit.
  const field = gatewayOf(() => ({ confirm: async () => true }));
  const f = await patchOf(field.gateway, { ...BODY, patch: { status: 'closed', internalNote: 'x' } });
  assert.deepEqual([f.status, commits(field.calls).length, field.outcomes[0].runs[0].evidence.stage], [400, 0, 'validate']);
  // No update grant: 404, as a missing ticket.
  const emp = gatewayOf();
  const e = await patchOf(emp.gateway, BODY, { who: 'emp' });
  assert.deepEqual([e.status, (await json(e)).code, emp.outcomes[0].runs[0].evidence.stage], [404, 'not_found', 'authorize']);
  // No such ticket: 404.
  assert.equal((await patchOf(gatewayOf(() => ({ load: async () => undefined })).gateway)).status, 404);
  // The load throws: 500.
  assert.equal((await patchOf(gatewayOf(() => ({ load: async () => { throw new Error('db'); } })).gateway)).status, 500);
  // The same operation committed meanwhile by another request (the first lookup found nothing): its replay.
  for (const [who, body] of [['emp', BODY], ['agent', { ...BODY, patch: { internalNote: 'x' } }]]) {
    let n = 0;
    const late = gatewayOf(() => ({ prior: async () => (++n === 1 ? undefined : { status: 'replay', receipt: RECEIPT }) }));
    const l = await patchOf(late.gateway, body, { who });
    assert.deepEqual([l.status, (await json(l)).receipt, late.outcomes[0].replay.from], [200, RECEIPT, 'late'], who);
  }
});

test('RV-01 (DOC-17 R-01): a validation refusal is 400 only when confirm says the write decision stands now; else decided once more, then 404', async () => {
  const body = { ...BODY, patch: { status: 'closed', internalNote: 'x' } }; // a field the decision does not allow
  const seen = [];
  // runs: 2 when not confirmed (decided once more on the row as it is); 1 without confirm (nothing can confirm it).
  for (const [what, confirm, want, runs] of [
    ['confirmed', async (c) => { seen.push([c.resourceVersion, c.accessEpoch, c.policyRef.id !== undefined, c.signal instanceof AbortSignal]); return true; }, 400, 1],
    ['not confirmed (the host does not allow the row)', async () => false, 404, 2],
    ['no confirm', undefined, 404, 1],
    ['confirm odd', async () => 'true', 404, 2],
    ['confirm throws', async () => { throw new Error('secret-detail'); }, 404, 2],
  ]) {
    const { gateway, calls, outcomes, requests } = gatewayOf(() => (confirm === undefined ? {} : { confirm }));
    const res = await patchOf(gateway, body);
    const text = await res.text();
    assert.deepEqual([res.status, JSON.parse(text).code], [want, want === 400 ? 'bad_request' : 'not_found'], what);
    assert.ok(!text.includes('secret-detail'), what);
    assert.deepEqual([commits(calls).length, outcomes[0].status, outcomes[0].runs.map((r) => [r.evidence.stage, r.retried])], [0, want, runs === 2 ? [['validate', false], ['validate', true]] : [['validate', false]]], what);
    assert.deepEqual(requests.map((r) => r.attempt), runs === 2 ? [1, 2] : [1], what);
  }
  // N-01: the row changed between the decision and confirm (another update): decided once more on the
  // row as it is, and the refusal confirmed then is 400, not 404.
  const versions = [];
  let loads = 0;
  const raced = gatewayOf(() => ({
    load: async () => rowOf(++loads === 1 ? '7' : '9'),
    confirm: async (c) => { versions.push(c.resourceVersion); return c.resourceVersion === '9'; },
  }));
  const rr = await patchOf(raced.gateway, body);
  assert.deepEqual([rr.status, (await json(rr)).code, versions, raced.requests.map((x) => x.attempt)], [400, 'bad_request', ['7', '9'], [1, 2]]);
  // Changed again before the second answer: 404 (fail closed; documented, RV-01 N-01).
  const twice = gatewayOf(() => ({ load: async () => rowOf(String(7 + ++loads)), confirm: async () => false }));
  assert.equal((await patchOf(twice.gateway, body)).status, 404);
  // confirm was asked for the write decision: its version and epoch, and the request's signal.
  assert.deepEqual(seen, [['7', 'e1', true, true]]);
  // Not confirmed, the operation committed meanwhile by another request of it: still its replay.
  let n = 0;
  const late = gatewayOf(() => ({ confirm: async () => false, prior: async () => (++n === 1 ? undefined : { status: 'replay', receipt: RECEIPT }) }));
  const l = await patchOf(late.gateway, body);
  assert.deepEqual([l.status, (await json(l)).receipt, late.outcomes[0].replay.from], [200, RECEIPT, 'late']);
});

test('RV-01 (DOC-17 R-02): version_conflict (409) and invalid (400) only when confirmed; not confirmed, decided once more, then 404', async () => {
  for (const [reason, want, code] of [['version_conflict', 409, 'version_conflict'], ['invalid', 400, 'bad_request']]) {
    // Never confirmed (the host does not allow the row, or the transaction compared before it checked):
    // 404 after two runs. Without confirm, nothing can confirm it: 404 after one run (N-02).
    for (const [what, confirm, runs] of [['false', async () => false, 2], ['none', undefined, 1], ['odd', async () => 1, 2]]) {
      const { gateway, calls, outcomes, requests } = gatewayOf(() => ({ commit: async (command) => { calls.push(['commit', command]); return { status: 'rejected', reason }; }, ...(confirm === undefined ? {} : { confirm }) }));
      const res = await patchOf(gateway);
      assert.deepEqual([res.status, (await json(res)).code], [404, 'not_found'], `${reason} ${what}`);
      assert.equal(commits(calls).length, runs, `${reason} ${what}`);
      assert.deepEqual(requests.map((r) => r.attempt), runs === 2 ? [1, 2] : [1], `${reason} ${what}`);
      assert.deepEqual(outcomes[0].runs.map((r) => [r.status, r.retried, r.rejection]), runs === 2 ? [['rejected', false, reason], ['rejected', true, reason]] : [['rejected', false, reason]], `${reason} ${what}`);
      assert.equal(outcomes[0].status, 404, `${reason} ${what}`);
    }
    // The row changed between the decision and the transaction (confirm finds another version): decided
    // once more on the row as it is, and the conflict confirmed then is the answer.
    const versions = [];
    let loads = 0;
    const raced = gatewayOf(() => ({
      load: async () => rowOf(++loads === 1 ? '7' : '9'),
      commit: async () => ({ status: 'rejected', reason }),
      confirm: async (c) => { versions.push(c.resourceVersion); return c.resourceVersion === '9'; },
    }));
    const r = await patchOf(raced.gateway);
    assert.deepEqual([r.status, (await json(r)).code], [want, code], reason);
    assert.deepEqual(versions, ['7', '9'], reason);
    assert.deepEqual(raced.requests.map((x) => x.attempt), [1, 2], reason);
  }
});

test('input DLP: the content refused is 400, a scan that could not run 503, each only when confirm says the write decision stands now', async () => {
  const profile = (detector) => {
    const r = compileDlpProfile({ profileId: 'ticket-input', revision: 1, direction: 'input', detectors: [{ id: 'd', version: '1', required: true }], classifications: { 'secret.key': 'block' }, mask: '[REDACTED]' });
    assert.equal(r.status, 'ok', JSON.stringify(r));
    return createScanner(r.profile, [{ id: 'd', version: '1', port: { detect: detector } }]);
  };
  const blocking = profile(async (text) => ({ status: 'ok', findings: text.includes('KEY') ? [{ detectorId: 'd', detectorVersion: '1', classification: 'secret.key', start: 0, end: text.length }] : [] }));
  const failing = profile(async () => ({ status: 'error', code: 'synthetic' }));
  const seen = [];
  for (const [what, inputDlp, confirm, want] of [
    ['blocked, confirmed', blocking, async (c) => { seen.push([c.resourceVersion, c.accessEpoch, c.signal instanceof AbortSignal]); return true; }, 400],
    ['blocked, not confirmed', blocking, async () => false, 404],
    ['blocked, no confirm', blocking, undefined, 404],
    ['failed, confirmed', failing, async () => true, 503],
    ['failed, confirm odd', failing, async () => 'true', 404],
    ['failed, confirm throws', failing, async () => { throw new Error('x'); }, 404],
  ]) {
    const { gateway, calls } = gatewayOf(() => ({ inputDlp, ...(confirm === undefined ? {} : { confirm }) }));
    const res = await patchOf(gateway, { ...BODY, patch: { title: 'KEY-123' } });
    assert.equal(res.status, want, what);
    assert.equal(commits(calls).length, 0, what);
  }
  assert.deepEqual(seen, [['7', 'e1', true]]);
  for (const stop of ['abort', 'deadline']) {
    let expired = false, checks = 0;
    const controller = new AbortController();
    const inputDlp = profile(async () => {
      if (stop === 'abort') controller.abort();
      else expired = true;
      return { status: 'error', code: 'synthetic' };
    });
    const { route, outcomes, calls } = gatewayOf(() => ({ inputDlp, confirm() { checks++; return true; } }));
    const response = await route.handle({ principal: 'agent', params: { id: 't-1' }, query: {}, body: BODY,
      correlationId: 'c-dlp', signal: controller.signal, deadlineExpired: () => expired });
    assert.deepEqual([response.status, checks, commits(calls).length, outcomes.map(o => o.status)], [503, 0, 0, [503]]);
  }
});

test('the request\'s abort before the commit is 503 and calls nothing more; settled that throws changes nothing; metrics reach the port', async () => {
  const ctl = new AbortController();
  const calls = [];
  const route = writeRoute({ path: '/v1/tickets/:id', prepare: () => setupOf('agent', { load: async () => { ctl.abort(); return rowOf(); } }, calls) });
  const answer = await route.handle(Object.freeze({ principal: 'agent', params: { id: 't-1' }, query: {}, body: BODY, signal: ctl.signal, correlationId: 'c-test' }));
  assert.equal(answer.status, 503);
  assert.equal(commits(calls).length, 0);
  const noisy = gatewayOf(() => ({ settled: () => { throw new Error('log down'); } }));
  assert.equal((await patchOf(noisy.gateway)).status, 200);
  const counted = [];
  const metered = gatewayOf(() => ({}), { metrics: { increment: (name) => counted.push(name) } });
  assert.equal((await patchOf(metered.gateway)).status, 200);
  assert.ok(counted.length > 0);
});

test('writeRoute checks its arguments when made', () => {
  for (const bad of [
    undefined, null, {}, { path: '/v1/tickets/:id' }, { path: '/v1/tickets', prepare: () => undefined }, { path: '/v1/:a/:b', prepare: () => undefined },
    { path: '/v1/tickets/:Id', prepare: () => undefined }, { path: 1, prepare: () => undefined }, { path: '/v1/tickets/:id', prepare: 'x' },
    { path: '/v1/tickets/:id', prepare: () => undefined, metrics: {} }, { path: '/v1/tickets/:id', prepare: () => undefined, other: 1 },
  ]) assert.throws(() => writeRoute(bad), TypeError, JSON.stringify(bad));
  // The route is marked: createGateway takes it, and not a copy of it.
  const route = writeRoute({ path: '/v1/tickets/:id', prepare: () => undefined });
  assert.doesNotThrow(() => createGateway({ routes: [route], authenticate }));
  assert.throws(() => createGateway({ routes: [{ ...route }], authenticate }), TypeError);
});

test('receiptRoute confirms membership after lookup and never exposes an unrecognized receipt', async () => {
  for (const [row, visible, status] of [[RECEIPT, true, 200], [RECEIPT, false, 404],
    [undefined, true, 404], [{ ...RECEIPT, fingerprint: 'private' }, true, 503],
    [{ ...RECEIPT, operationId: 'other' }, true, 503], [{ ...RECEIPT, status: 'pending' }, true, 503]]) {
    const calls = [];
    const route = facade.receiptRoute({ path: '/v1/operations/:id', prepare: ({ operationId }) => ({
      lookup() { calls.push(operationId); return row; },
      visible() { calls.push('confirmed'); return visible; },
    }) });
    const gateway = createGateway({ routes: [route], authenticate });
    const r = await gateway.fetch(new Request('http://facade.test/v1/operations/op-1',
      { headers: { authorization: 'Bearer agent' } }));
    assert.equal(r.status, status);
    assert.equal(r.headers.get('etag'), null);
    if (status === 200) assert.deepEqual(await r.json(), { receipt: RECEIPT });
    else assert.deepEqual(Object.keys(await r.json()).sort(), ['code', 'correlationId']);
    assert.deepEqual(calls, row === RECEIPT ? ['op-1', 'confirmed'] : ['op-1']);
  }
});

test('ADR-063: the response budget covers the entire sealed envelope', async () => {
  const title = 'x'.repeat(850);
  const { route } = gatewayOf(() => ({
    prior: () => ({ status: 'replay', receipt: RECEIPT }), load: () => rowOf('8', title),
  }));
  const send = maxResponseBytes => patchOf(createGateway({ routes: [route], authenticate, limits: { maxResponseBytes } }));
  const large = await send(2048);
  assert.equal(large.status, 200);
  const body = await large.json();
  assert.deepEqual(body.receipt, RECEIPT);
  assert.equal(body.item.title, title);
  assert.ok(Buffer.byteLength(JSON.stringify(body.item)) <= 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(body)) > 1024);
  const small = await send(1024);
  assert.equal(small.status, 500);
  assert.equal(small.headers.get('etag'), null);
  assert.equal((await small.json()).code, 'internal_error');
});

test('R-34: PATCH rejects malformed or unrelated receipts before delivery', async () => {
  for (const receipt of [{ ...RECEIPT, fingerprint: 'private' }, { ...RECEIPT, operationId: 'other' },
    { ...RECEIPT, status: 'pending' }, { ...RECEIPT, resourceVersion: 8 }]) {
    for (const [setup, status] of [
      [{ prior: () => ({ status: 'replay', receipt }) }, 500],
      [{ commit: () => ({ status: 'committed', after: rowOf('8'), receipt }) }, 503],
      [{ commit: () => ({ status: 'rejected', reason: 'duplicate', receipt }) }, 503],
    ]) {
      const r = await patchOf(gatewayOf(() => setup).gateway);
      assert.equal(r.status, status);
      assert.deepEqual(Object.keys(await r.json()).sort(), ['code', 'correlationId']);
    }
  }
});

test('V2-18: receipt paths share the Gateway deadline, including a lookup that outlasts it', async () => {
  for (const query of [false, true]) {
    let tick = 0, clock, confirmations = 0;
    const route = facade.receiptRoute({
      ...(query ? { path: '/ops', operationIdInQuery: true } : { path: '/ops/:id' }),
      prepare({ deadlineExpired }) {
        clock = deadlineExpired;
        return {
          lookup() { tick += 1000000; return RECEIPT; },
          visible() { confirmations++; return true; },
        };
      },
    });
    const gateway = createGateway({ routes: [route], authenticate, monotonicNow: () => tick });
    const r = await gateway.fetch(new Request('http://facade.test/ops' + (query ? '?operationId=op-1' : '/op-1'),
      { headers: { authorization: 'Bearer agent' } }));
    assert.equal(clock(), true);
    assert.equal(confirmations, 0);
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('etag'), null);
    assert.deepEqual(Object.keys(await r.json()).sort(), ['code','correlationId']);
  }
});

test('REL-13 R-15: no late prior or retry after a PATCH confirmation runs out of time', async () => {
  for (const confirmed of [true, false]) {
    let now = 0;
    const { route, calls, requests, outcomes } = gatewayOf(() => ({
      confirm() { now = 5000; return confirmed; },
    }));
    const gateway = createGateway({ routes: [route], authenticate, monotonicNow: () => now });
    const response = await patchOf(gateway, { ...BODY, patch: { unknown: 'extra' } });
    assert.equal(response.status, 503);
    assert.deepEqual(calls, ['prior', 'load']);
    assert.equal(requests.length, 1);
    assert.equal(outcomes[0].status, 503);
  }
});

test('R-15 follow-up: settled and HTTP agree when receipt visibility crosses the deadline', async () => {
  for (const phase of ['prior', 'replay fallback', 'commit fallback', 'conflict', 'final check']) {
    for (const answer of [false, true]) {
      let now = 0, checks = 0, late = 0;
      const { route, outcomes } = gatewayOf(() => ({
        ...(['prior', 'replay fallback'].includes(phase)
          ? { prior: () => ({ status: 'replay', receipt: RECEIPT }) } : {}),
        ...(phase === 'conflict' ? { commit: () => ({ status: 'rejected', reason: 'operation_conflict' }) } : {}),
        visible() {
          if (++checks < (phase.endsWith('fallback') ? (phase === 'replay fallback' ? 3 : 2) : 1)) return true;
          now = 5000;
          return answer;
        },
        finalCheck() { if (now) late++; return false; },
      }));
      const gateway = createGateway({ routes: [route], authenticate, monotonicNow: () => now });
      const response = await patchOf(gateway);
      assert.equal(now, 5000, phase);
      assert.deepEqual([response.status, outcomes.map(o => o.status), late], [503, [503], 0], phase);
    }
  }
});

test('REL-14 R-31: a rejected notification cannot change the answer or escape', async () => {
  let notified = 0;
  const { gateway } = gatewayOf(() => ({ async settled() { notified++; throw new Error('log unavailable'); } }));
  assert.equal((await patchOf(gateway)).status, 200);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(notified, 1);
});

test('REL-14 R-21: exceptions settle once, including late failures and a failed second prepare', async () => {
  for (const phase of ['prepare', 'prior', 'refresh', 'visible', 'retry']) {
    for (const expired of [false, true]) {
      let now = 0;
      const fail = () => { if (expired) now = 5000; throw new Error('host failed'); };
      const { route, outcomes } = gatewayOf(({ attempt }) => {
        if (phase === 'prepare' || attempt === 2) return fail();
        if (phase === 'prior') return { prior: fail };
        if (phase === 'refresh') return { prior: () => ({ status: 'replay', receipt: RECEIPT }), refreshPrincipal: fail };
        if (phase === 'visible') return { visible: fail };
        return { confirm: () => false };
      });
      const gateway = createGateway({ routes: [route], authenticate, monotonicNow: () => now });
      const result = await patchOf(gateway, phase === 'retry' ? { ...BODY, patch: { unknown: 'extra' } } : BODY);
      assert.equal(result.status, expired ? 503 : 500, phase);
      assert.deepEqual(outcomes.map(o => o.status), phase === 'prepare' ? [] : [result.status], phase);
      if (phase === 'visible' || phase === 'retry') assert.equal(outcomes[0].runs.length, 1);
    }
  }
});
