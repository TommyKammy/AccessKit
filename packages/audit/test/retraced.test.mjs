// I1-07: the Retraced adapter against the mock of the Publisher API (test/support/retraced-mock.mjs,
// held to swagger.json at v1.13.1). The mapping is exact, every answer is classified, and nothing the
// backend or the network says (body, header values, error messages) or the token reaches the result.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { validateAuditEvent } from '@accesskit-js/audit';
import { createRetracedSink, retracedEventOf, retracedTargetIdOf, DEFAULT_CRUD, RETRACED_API } from '../../../test/support/retraced.ts';
import { startRetracedMock, createEventRequestProblem } from '../../../test/support/retraced-mock.mjs';
import { ticketEvent, publishEvent, activateEvent, DIGEST_A, DIGEST_B } from './support.mjs';

const TOKEN = 'publisher-token-0123456789';
const mock = await startRetracedMock({ projectId: 'proj/1', token: TOKEN });
after(() => mock.close());

const valid = (e) => {
  const r = validateAuditEvent(e);
  assert.equal(r.status, 'ok');
  return r.event;
};
const sinkOf = (overrides = {}) => createRetracedSink({ baseUrl: mock.url, allowHttp: true, projectId: 'proj/1', token: TOKEN, fetch: globalThis.fetch, ...overrides });
const live = () => AbortSignal.timeout(5000);
const leaks = (result) => {
  const s = JSON.stringify(result);
  return [TOKEN, 'secret', 'stack', 'ECONNREFUSED', 'fetch failed', 'quota'].filter((x) => s.includes(x));
};

test('the adapter is pinned to the Retraced API it was tested against', () => {
  assert.deepEqual({ ...RETRACED_API }, { release: 'v1.13.1', swaggerBlob: 'ee54480a9d4153aafaad2efe12a9cf850a7ddd73' });
  assert.deepEqual({ ...DEFAULT_CRUD }, { create: 'c', read: 'r', update: 'u', delete: 'd', publish: 'c', activate: 'u' });
});

test('a ticket update maps exactly: scope to group and target, the subject ID to the actor, the rest to string fields', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(retracedEventOf(valid(ticketEvent()), { component: 'reference-host', version: '0.0.0' }))), {
    action: 'ticket.update', crud: 'u',
    group: { id: 'tenant-a' },
    actor: { id: 'u-agent', name: 'u-agent' },
    target: { id: 'tenant-a/Ticket/t-1', type: 'Ticket' },
    created: '2026-12-05T01:02:03.456Z',
    is_anonymous: false, is_failure: false,
    fields: {
      eventId: '6f1c1f0e-8a52-4a8e-9c1c-0d1f3a2b4c5d', decisionId: 'd-1', operationId: 'op-1', outcome: 'allow', status: 'committed', resourceVersion: '2', subjectKind: 'human',
      policyId: 'p-tickets', policyRevision: '1', policyDigest: DIGEST_A, changedFields: 'title,status',
    },
    component: 'reference-host', version: '0.0.0',
  });
});

test('the target ID is qualified by tenant and type, so distinct scopes never share a Retraced target (I1-09: Retraced keeps one target per ID in an environment, with the first type)', () => {
  const id = (tenantId, resourceType, resourceId) => retracedTargetIdOf({ tenantId, resourceType, resourceId });
  assert.equal(id('org-a', 'Ticket', 't-1'), 'org-a/Ticket/t-1');
  const distinct = [id('org-a', 'Ticket', 't-1'), id('org-b', 'Ticket', 't-1'), id('org-a', 'Project', 't-1'), id('org-a/Ticket', 't-1', 'x'), id('org-a', 'Ticket/t-1', 'x'), id('org-a', 'Ticket', 't-1/x'), id('org-a%2FTicket', 't-1', 'x')];
  assert.equal(new Set(distinct).size, distinct.length);
  assert.equal(id('a/b', 'T%', 'c'), 'a%2Fb/T%25/c');
  assert.equal(retracedEventOf(valid(ticketEvent())).target.id, id('tenant-a', 'Ticket', 't-1'));
});

test('PAP publish and activate map with the host\'s permission and the revisions by ID, revision and digest', () => {
  const pub = retracedEventOf(valid(publishEvent()));
  assert.deepEqual([pub.action, pub.crud, pub.target, pub.group], ['policy.publish', 'c', { id: 'tenant-a/Policy/p-tickets', type: 'Policy' }, { id: 'tenant-a' }]);
  assert.deepEqual({ ...pub.fields }, {
    eventId: 'e-publish-1', decisionId: 'd-2', operationId: 'op-pub', outcome: 'allow', status: 'committed', resourceVersion: '2', subjectKind: 'human',
    authority: 'host', permission: 'policy.publish', targetPolicyId: 'p-tickets', targetPolicyRevision: '2', targetPolicyDigest: DIGEST_B,
  });
  const act = retracedEventOf(valid(activateEvent()));
  assert.equal(act.crud, 'u');
  assert.deepEqual([act.fields.previousPolicyId, act.fields.previousPolicyRevision, act.fields.previousPolicyDigest, act.fields.policyEpoch], ['p-tickets', '1', DIGEST_A, '3']);
  const first = retracedEventOf(valid(activateEvent(null)));
  assert.deepEqual([first.fields.previousPolicyId, first.fields.previousPolicyRevision, first.fields.previousPolicyDigest], ['', '', '']);
  // A failed or denied operation is a failure in Retraced's terms.
  const denied = structuredClone(ticketEvent());
  denied.decision.outcome = 'deny';
  denied.operation.status = 'denied';
  assert.equal(retracedEventOf(valid(denied)).is_failure, true);
});

test('every mapped body satisfies the mock\'s CreateEventRequest check; an action with no crud is not mapped', () => {
  for (const e of [ticketEvent(), publishEvent(), activateEvent(), activateEvent(null)]) assert.equal(createEventRequestProblem(JSON.parse(JSON.stringify(retracedEventOf(valid(e))))), undefined);
  const other = structuredClone(ticketEvent());
  other.decision.action = 'approve';
  assert.equal(retracedEventOf(valid(other)), undefined);
  assert.equal(retracedEventOf(valid(other), { crud: { approve: 'u' } }).crud, 'u');
  assert.equal(retracedEventOf(valid(other), { crud: { approve: 'x' } }), undefined);
  assert.equal(retracedEventOf(valid(ticketEvent()), { crud: Object.create({ update: 'u' }) }), undefined); // inherited entries do not count
});

test('the mock is strict where the adapter could drift', () => {
  const ok = JSON.parse(JSON.stringify(retracedEventOf(valid(ticketEvent()))));
  assert.equal(createEventRequestProblem({ ...ok, extra: 'x' }), 'unknown property extra');
  assert.equal(createEventRequestProblem({ ...ok, crud: 'x' }), 'crud');
  assert.equal(createEventRequestProblem({ ...ok, fields: { n: 1 } }), 'fields');
  assert.equal(createEventRequestProblem({ ...ok, actor: { id: 'u' } }), 'actor');
  const { actor, ...anonymous } = ok;
  void actor;
  assert.equal(createEventRequestProblem(anonymous), 'is_anonymous');
  assert.equal(createEventRequestProblem({ ...anonymous, is_anonymous: true }), undefined);
  assert.equal(createEventRequestProblem({ ...ok, target: { ...ok.target, email: 'x' } }), 'unknown property target.email');
  assert.equal(createEventRequestProblem({ ...ok, created: 'yesterday' }), 'created');
});

test('delivery: one POST to the project\'s event path with the token header; the receipt is the backend\'s id and hash', async () => {
  const before = mock.events.length;
  const r = await sinkOf({ component: 'reference-host' }).deliver(valid(ticketEvent()), { signal: live() });
  assert.equal(r.status, 'delivered');
  assert.match(r.receipt.id, /^[0-9a-f]{32}$/);
  assert.match(r.receipt.hash, /^[0-9a-f]{64}$/);
  assert.ok(Object.isFrozen(r) && Object.isFrozen(r.receipt));
  assert.equal(mock.events.length, before + 1);
  const got = mock.events.at(-1);
  assert.equal(got.authorization, `token=${TOKEN}`);
  assert.equal(got.id, r.receipt.id);
  assert.deepEqual(got.body, JSON.parse(JSON.stringify(retracedEventOf(valid(ticketEvent()), { component: 'reference-host' }))));
  const req = mock.requests.at(-1);
  assert.deepEqual([req.method, req.url, req.headers['content-type']], ['POST', '/publisher/v1/project/proj%2F1/event', 'application/json']);
  // A base URL with a path prefix and a trailing slash.
  const prefixed = createRetracedSink({ baseUrl: `${mock.url}/audit/`, allowHttp: true, projectId: 'p', token: TOKEN, fetch: async (url) => { assert.equal(url, `${mock.url}/audit/publisher/v1/project/p/event`); return { status: 201, headers: { get: () => null }, text: async () => '{}' }; } });
  assert.deepEqual({ ...(await prefixed.deliver(valid(ticketEvent()), { signal: live() })) }, { status: 'delivered' });
});

test('the same event delivered twice is two Retraced events with the same fields.eventId (receivers deduplicate on it)', async () => {
  const sink = sinkOf();
  const e = valid(publishEvent());
  const a = await sink.deliver(e, { signal: live() });
  const b = await sink.deliver(e, { signal: live() });
  assert.notEqual(a.receipt.id, b.receipt.id);
  const same = mock.events.filter((x) => x.body.fields.eventId === 'e-publish-1');
  assert.ok(same.length >= 2);
  assert.equal(new Set(same.map((x) => JSON.stringify(x.body))).size, 1); // the same bytes each time
  assert.equal(new Set(same.map((x) => x.hash)).size, same.length); // as in Retraced, the hash covers the new event's ID (I1-09)
});

test('answers are classified; no body, header value or token reaches the result', async () => {
  const table = [
    [{ status: 429, headers: { 'retry-after': '7' }, body: 'secret quota' }, { status: 'retry', reason: 'rate_limited', retryAfterMs: 7000 }],
    [{ status: 429, headers: { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' } }, { status: 'retry', reason: 'rate_limited' }],
    [{ status: 429, headers: { 'retry-after': '999999' } }, { status: 'retry', reason: 'rate_limited', retryAfterMs: 86400000 }],
    [{ status: 503, headers: { 'retry-after': '2' }, body: 'secret' }, { status: 'retry', reason: 'unavailable', retryAfterMs: 2000 }],
    [{ status: 500, body: '{"stack":"secret"}' }, { status: 'retry', reason: 'unavailable' }],
    [{ status: 408 }, { status: 'retry', reason: 'unavailable' }],
    [{ status: 401 }, { status: 'retry', reason: 'unauthorized' }],
    [{ status: 403 }, { status: 'retry', reason: 'unauthorized' }],
    [{ status: 404 }, { status: 'retry', reason: 'not_found' }],
    [{ status: 413 }, { status: 'rejected', reason: 'too_large' }],
    [{ status: 400, body: '{"error":"secret"}' }, { status: 'rejected', reason: 'invalid_event' }],
    [{ status: 422 }, { status: 'rejected', reason: 'invalid_event' }],
    [{ status: 409 }, { status: 'rejected', reason: 'client_error' }],
    [{ status: 304 }, { status: 'retry', reason: 'unknown_response' }],
    [{ status: 202, body: '{"id":"x"}' }, { status: 'retry', reason: 'unknown_response' }],
    [{ status: 201, body: 'not json secret' }, { status: 'delivered' }],
    [{ status: 201, body: '{"id":"a b","hash":"h"}' }, { status: 'delivered' }],
    [{ status: 201, body: JSON.stringify({ id: 'i', hash: 'h', pad: 'x'.repeat(70000) }) }, { status: 'delivered' }],
    [{ status: 200, body: '{"id":"i","hash":"h"}' }, { status: 'delivered', receipt: { id: 'i', hash: 'h' } }],
  ];
  const sink = sinkOf();
  for (const [fault, expected] of table) {
    mock.fault(fault);
    const r = await sink.deliver(valid(ticketEvent()), { signal: live() });
    assert.deepEqual(JSON.parse(JSON.stringify(r)), expected, JSON.stringify(fault).slice(0, 80));
    assert.ok(Object.isFrozen(r));
    assert.deepEqual(leaks(r), [], JSON.stringify(fault).slice(0, 80));
  }
});

test('the mock\'s own refusals: a wrong token or project is retried, never dropped', async () => {
  assert.deepEqual({ ...(await sinkOf({ token: 'other-token' }).deliver(valid(ticketEvent()), { signal: live() })) }, { status: 'retry', reason: 'unauthorized' });
  assert.deepEqual({ ...(await sinkOf({ projectId: 'other' }).deliver(valid(ticketEvent()), { signal: live() })) }, { status: 'retry', reason: 'not_found' });
});

test('a redirect is refused (the token is not sent elsewhere)', async () => {
  const other = await startRetracedMock({ projectId: 'proj/1', token: TOKEN });
  try {
    mock.fault({ redirect: `${other.url}/publisher/v1/project/proj%2F1/event` });
    const r = await sinkOf().deliver(valid(ticketEvent()), { signal: live() });
    assert.deepEqual({ ...r }, { status: 'retry', reason: 'network' });
    assert.equal(other.requests.length, 0);
  } finally {
    await other.close();
  }
});

test('the deadline, a cancel and a dropped or refused connection', async () => {
  const sink = sinkOf();
  mock.fault({ delayMs: 500 });
  assert.deepEqual({ ...(await sink.deliver(valid(ticketEvent()), { signal: AbortSignal.timeout(50) })) }, { status: 'retry', reason: 'timeout' });
  const c = new AbortController();
  mock.fault({ delayMs: 500 });
  const pending = sink.deliver(valid(ticketEvent()), { signal: c.signal });
  setTimeout(() => c.abort(new Error('secret shutdown')), 30);
  const cancelled = await pending;
  assert.deepEqual({ ...cancelled }, { status: 'retry', reason: 'aborted' });
  assert.deepEqual(leaks(cancelled), []);
  // Already aborted: nothing is sent.
  const n = mock.requests.length;
  assert.deepEqual({ ...(await sink.deliver(valid(ticketEvent()), { signal: AbortSignal.abort() })) }, { status: 'retry', reason: 'aborted' });
  assert.equal(mock.requests.length, n);
  mock.fault({ drop: true });
  assert.deepEqual({ ...(await sink.deliver(valid(ticketEvent()), { signal: live() })) }, { status: 'retry', reason: 'network' });
  const closed = await startRetracedMock();
  const url = closed.url;
  await closed.close();
  const refused = await createRetracedSink({ baseUrl: url, allowHttp: true, projectId: 'p', token: TOKEN, fetch: globalThis.fetch }).deliver(valid(ticketEvent()), { signal: live() });
  assert.deepEqual({ ...refused }, { status: 'retry', reason: 'network' });
  assert.deepEqual(leaks(refused), []);
});

test('a fetch or response that misbehaves is a sink error or a classified answer, never a throw', async () => {
  const event = valid(ticketEvent());
  const throwingHeaders = createRetracedSink({ baseUrl: mock.url, allowHttp: true, projectId: 'p', token: TOKEN, fetch: async () => ({ status: 429, headers: { get() { throw new Error('secret'); } }, text: async () => '' }) });
  assert.deepEqual({ ...(await throwingHeaders.deliver(event, { signal: live() })) }, { status: 'retry', reason: 'rate_limited' });
  const throwingBody = createRetracedSink({ baseUrl: mock.url, allowHttp: true, projectId: 'p', token: TOKEN, fetch: async () => ({ status: 201, headers: { get: () => null }, text: async () => { throw new Error('secret'); } }) });
  assert.deepEqual({ ...(await throwingBody.deliver(event, { signal: live() })) }, { status: 'delivered' });
  const throwingCancel = createRetracedSink({ baseUrl: mock.url, allowHttp: true, projectId: 'p', token: TOKEN, fetch: async () => ({ status: 500, headers: { get: () => null }, text: async () => '', body: { cancel: async () => { throw new Error('secret'); } } }) });
  assert.deepEqual({ ...(await throwingCancel.deliver(event, { signal: live() })) }, { status: 'retry', reason: 'unavailable' });
  const badStatus = createRetracedSink({ baseUrl: mock.url, allowHttp: true, projectId: 'p', token: TOKEN, fetch: async () => ({ get status() { throw new Error('secret'); } }) });
  assert.deepEqual({ ...(await badStatus.deliver(event, { signal: live() })) }, { status: 'retry', reason: 'sink_error' });
  const syncThrow = createRetracedSink({ baseUrl: mock.url, allowHttp: true, projectId: 'p', token: TOKEN, fetch: () => { throw new Error('secret'); } });
  assert.deepEqual({ ...(await syncThrow.deliver(event, { signal: live() })) }, { status: 'retry', reason: 'network' });
  const noCrud = structuredClone(ticketEvent());
  noCrud.decision.action = 'approve';
  let called = false;
  const unmapped = createRetracedSink({ baseUrl: mock.url, allowHttp: true, projectId: 'p', token: TOKEN, fetch: async () => { called = true; } });
  assert.deepEqual({ ...(await unmapped.deliver(valid(noCrud), { signal: live() })) }, { status: 'rejected', reason: 'invalid_event' });
  assert.equal(called, false);
});

test('configuration that is not well formed fails at creation, without echoing the token', () => {
  const base = { baseUrl: 'https://audit.example.invalid', projectId: 'p', token: TOKEN, fetch: globalThis.fetch };
  for (const bad of [
    { baseUrl: 'ftp://audit.example.invalid' }, { baseUrl: 'https://user:pw@audit.example.invalid' }, { baseUrl: 'https://audit.example.invalid/?q=1' },
    { baseUrl: 'https://audit.example.invalid/#f' }, { baseUrl: 'audit.example.invalid' }, { projectId: '' }, { projectId: 'p q' },
    { token: '' }, { token: 'tok en' }, { token: 'x'.repeat(257) }, { fetch: undefined }, { component: 'a b' }, { version: '' },
  ]) {
    assert.throws(() => createRetracedSink({ ...base, ...bad }), (e) => e instanceof TypeError && !e.message.includes(TOKEN), JSON.stringify(Object.keys(bad)));
  }
  assert.ok(Object.isFrozen(createRetracedSink(base)));
});

test('RV-06 (DOC-17 R-08): https by default; plain http only when the host chooses allowHttp: true', () => {
  const base = { projectId: 'p', token: TOKEN, fetch: globalThis.fetch };
  for (const baseUrl of ['http://audit.example.invalid', 'http://127.0.0.1:8080/audit', 'HTTPS://audit.example.invalid']) {
    assert.throws(() => createRetracedSink({ ...base, baseUrl }), (e) => e instanceof TypeError && !e.message.includes(TOKEN), baseUrl);
  }
  for (const allowHttp of ['yes', 1, null]) {
    assert.throws(() => createRetracedSink({ ...base, baseUrl: 'https://audit.example.invalid', allowHttp }), TypeError, String(allowHttp));
  }
  assert.ok(createRetracedSink({ ...base, baseUrl: 'https://audit.example.invalid' }));
  assert.ok(createRetracedSink({ ...base, baseUrl: 'https://audit.example.invalid', allowHttp: false }));
  assert.ok(createRetracedSink({ ...base, baseUrl: 'http://127.0.0.1:8080/audit', allowHttp: true }));
  assert.ok(createRetracedSink({ ...base, baseUrl: 'https://audit.example.invalid', allowHttp: true }));
});

test('RV-06 (DOC-17 R-08): deliver validates the event first; one that is not an audit event is rejected (invalid_event) without a request', async () => {
  let called = 0;
  const bodies = [];
  const sink = createRetracedSink({ baseUrl: 'https://audit.example.invalid', projectId: 'p', token: TOKEN, fetch: async (url, init) => { called++; bodies.push(JSON.parse(init.body)); return { status: 201, headers: { get: () => null } }; } });
  const good = valid(ticketEvent());
  const extra = structuredClone(good);
  extra.decision.reason = 'free text';
  const badTime = structuredClone(good);
  badTime.occurredAt = 'yesterday';
  const noScope = structuredClone(good);
  delete noScope.scope;
  for (const event of [extra, badTime, noScope, null, 'event', { ...good, eventId: '' }]) {
    assert.deepEqual({ ...(await sink.deliver(event, { signal: live() })) }, { status: 'rejected', reason: 'invalid_event' }, JSON.stringify(event)?.slice(0, 80));
  }
  // An event whose getter answers differently on each read is sent as validated (a frozen copy), or rejected.
  let reads = 0;
  const shifty = { ...structuredClone(good) };
  Object.defineProperty(shifty, 'eventId', { enumerable: true, get: () => (reads++ === 0 ? good.eventId : 'other id with spaces') });
  const r = await sink.deliver(shifty, { signal: live() });
  assert.equal(r.status, 'delivered');
  assert.equal(called, 1);
  assert.equal(bodies[0].fields.eventId, good.eventId, 'the validated copy is sent');
  assert.equal(reads, 1, 'the event is read once, by the validation');
  // A well-formed event is still sent once.
  called = 0;
  assert.equal((await sink.deliver(good, { signal: live() })).status, 'delivered');
  assert.equal(called, 1);
});

test('a large success body is read only up to the receipt limit, then cancelled (delivered without a receipt)', async () => {
  let reads = 0;
  let cancelled = 0;
  const chunk = new Uint8Array(16 * 1024).fill(0x20);
  const endless = {
    getReader: () => ({
      read: async () => { reads++; return { done: false, value: chunk }; },
      cancel: async () => { cancelled++; },
      releaseLock: () => {},
    }),
    cancel: async () => { cancelled++; },
  };
  const sink = createRetracedSink({ baseUrl: mock.url, allowHttp: true, projectId: 'p', token: TOKEN, fetch: async () => ({ status: 201, headers: { get: () => null }, body: endless }) });
  assert.deepEqual({ ...(await sink.deliver(valid(ticketEvent()), { signal: live() })) }, { status: 'delivered' });
  assert.ok(reads <= 5, `read ${reads} chunks`);
  assert.equal(cancelled, 1);
  // A real response: the receipt is read from the stream.
  const real = createRetracedSink({ baseUrl: mock.url, allowHttp: true, projectId: 'p', token: TOKEN, fetch: async () => new Response('{"id":"i","hash":"h","note":"é"}', { status: 201 }) });
  assert.deepEqual(JSON.parse(JSON.stringify(await real.deliver(valid(ticketEvent()), { signal: live() }))), { status: 'delivered', receipt: { id: 'i', hash: 'h' } });
  // A response with no body stream gives no receipt (nothing is buffered without a limit).
  const noStream = createRetracedSink({ baseUrl: mock.url, allowHttp: true, projectId: 'p', token: TOKEN, fetch: async () => ({ status: 201, headers: { get: () => null }, text: async () => '{"id":"i","hash":"h"}' }) });
  assert.deepEqual({ ...(await noStream.deliver(valid(ticketEvent()), { signal: live() })) }, { status: 'delivered' });
});

test('a receipt whose ID or hash is not ASCII is dropped, never rewritten', async () => {
  const sinkAnswering = (body) => createRetracedSink({ baseUrl: mock.url, allowHttp: true, projectId: 'p', token: TOKEN, fetch: async () => new Response(body, { status: 201 }) });
  for (const body of ['{"id":"é","hash":"h"}', '{"id":"i","hash":"ハッシュ"}', '{"id":"a\u00e9","hash":"h"}']) {
    assert.deepEqual({ ...(await sinkAnswering(body).deliver(valid(ticketEvent()), { signal: live() })) }, { status: 'delivered' }, body);
  }
  // Non-ASCII elsewhere in the body does not cost the receipt.
  assert.deepEqual(JSON.parse(JSON.stringify(await sinkAnswering('{"id":"i","hash":"h","note":"é"}').deliver(valid(ticketEvent()), { signal: live() }))), { status: 'delivered', receipt: { id: 'i', hash: 'h' } });
});
