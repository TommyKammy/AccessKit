// DEL-05. Only this test composition loads the private SDK and synthetic host together.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emailDetector } from '@accesskit-js/dlp-detectors/email';
import { assessDelegatedRead, prepareDelegatedRead } from '../../packages/core/internal/delegated-read.ts';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { compile, compiled, fixture } from '../../packages/core/test/delegation/fixture.mjs';
import { createReadHost } from '../../examples/reference-host/test/delegation/host.mjs';

const expected = '{"title":"Alpha","contact":"a***@example.test"}';
const values = { title: 'Alpha', contact: 'alice@example.test', memo: 'memo-A' };
const events = h => h.host.operator.records().map(r => r.event);
const count = (h, name) => events(h).filter(event => event === name).length;

// Authoritative fixture. Attempt and reservation state belong only to the host.
function facts(id = 'A') {
  const x = fixture(id);
  delete x.execution.attempt;
  delete x.current.owner;
  delete x.current.reservation;
  return x;
}

function setup(options = {}) {
  const input = options.input ?? facts();
  const { attributes, ...identity } = input.current.resource;
  const source = { ...identity, values: { ...values } };
  const sent = [];
  const inspected = [];
  const loads = [];
  const email = emailDetector();
  const host = createReadHost({
    policy: options.policy ?? compiled, assess: assessDelegatedRead,
    resolve: options.resolve ?? (() => input),
    load(resource, tenant) {
      loads.push({ ...resource, tenant });
      return options.load ? options.load(source) : source;
    },
    detectors: options.detectors ?? [{ ...email, port: { detect(text, context) {
      inspected.push(text);
      return options.detect ? options.detect(text, context) : email.port.detect(text, context);
    } } }],
    recordReady: options.recordReady, afterConsume: options.afterConsume, reconcile: options.reconcile,
    send(bytes) {
      sent.push(bytes);
      return options.ack ? options.ack() : true;
    },
  });
  return { host, input, source, sent, inspected, loads };
}

function delivered(h, body = expected) {
  assert.deepEqual(h.sent, [new TextEncoder().encode(body)]);
  assert.equal(count(h, 'consumed'), 1);
  assert.equal(count(h, 'dispatch'), 1);
}

async function withheld(h, ticket, consumed = 0, signal) {
  assert.equal(await h.host.run(ticket, signal), false);
  assert.deepEqual(h.sent, []);
  assert.equal(count(h, 'received'), 0);
  assert.equal(count(h, 'consumed'), consumed);
  assert.equal(count(h, 'dispatch'), 0);
}

test('D02: seal and deliver the exact masked bytes once, with separate restricted records', async () => {
  const h = setup();
  const t = h.host.accept('J');
  assert.deepEqual(t, {});
  await withheld(h, { ...t }); // An opaque ticket cannot be copied.
  assert.equal(await h.host.run(t), true);
  assert.deepEqual(h.loads, [{ type: 'Case', id: 'A', version: '7', tenant: 'T' }]);
  assert.deepEqual(h.inspected, ['Alpha']);
  delivered(h);
  assert.deepEqual(events(h), ['reserved', 'authorized', 'consumed', 'dispatch', 'received']);
  for (const r of h.host.operator.records()) {
    assert.deepEqual(r, { tenant: 'T', human: 'H', service: 'S', delegationId: 'D', revision: '1',
      generation: 'g4', operationId: 'R', job: 'J', step: 'readA', attempt: 'a1', resourceId: 'A',
      resourceVersion: '7', event: r.event });
    assert.ok(Object.isFrozen(r));
  }
  assert.equal(h.host.accept('J'), undefined);
  assert.equal(await h.host.run(t), false);
  delivered(h);
});

test('D03: both authorizations and each ceiling limit the projection even if S can see memo', async () => {
  for (const id of ['B', 'C']) {
    const h = setup({ input: facts(id) });
    assert.equal(h.host.accept('J'), undefined);
    assert.deepEqual(h.loads, []);
  }
  for (const narrow of [
    x => { x.binding.requested = ['title', 'memo']; },
    x => { x.current.requester.roles = ['title']; },
    x => { x.current.delegate.roles = ['title']; },
    x => { x.current.delegable = ['title']; },
    x => { x.issued.steps[0].readFields = ['title']; },
    x => { x.current.hostFields = ['title']; },
    x => { x.current.audienceFields = ['title']; },
  ]) {
    const h = setup();
    h.input.current.delegate.roles.push('memo');
    narrow(h.input);
    assert.equal(await h.host.run(h.host.accept('J')), true);
    delivered(h, '{"title":"Alpha"}');
    assert.deepEqual(h.inspected, ['Alpha']);
  }
  const h = setup();
  h.input.binding.requested = ['memo'];
  assert.equal(h.host.accept('J'), undefined);
  assert.deepEqual(h.loads, []);
});

test('D04/D08: no credential, mode, role or action substitution, even with a legitimate reservation', async () => {
  const jobs = new Map([['J', facts()]]);
  const h = setup({ resolve: job => jobs.get(job) });
  const t = h.host.accept('J');
  for (const invalid of [null, 'missing', { job: 'J', roles: ['title'] }, { job: 'J', act: {} }]) {
    assert.equal(h.host.accept(invalid), undefined);
  }
  const original = jobs.get('J');
  for (const change of [
    x => { x.roles = ['title']; }, x => { Object.defineProperty(x.execution, 'extra', { value: true }); },
    x => { x.issued.versions.protection = x.current.versions.protection = 'unknown'; },
    x => { delete x.issued; }, x => { x.execution.mode = 'direct'; },
    x => { x.execution.semanticsVersion = 'strict/1'; }, x => { x.execution.roles = ['title']; },
    x => { x.current.delegate.kind = 'human'; }, x => { x.current.delegate.id = 'other'; },
    // A foreign route or a different subject cannot stop the real reservation.
    // A directory move of the very same subject is covered separately by R-06.
    x => { x.execution.tenant = 'U'; },
    x => { x.current.requester.tenantId = 'U'; x.current.requester.id = 'other'; },
    x => { x.issued.delegate.act = {}; },
    x => { x.execution.audience = x.issued.steps[0].audience = 'model'; },
    x => { x.execution.attempt = 'a1'; }, x => { x.current.reservation = 'reserved'; },
    x => { x.issued.steps.push({ ...x.issued.steps[0], action: 'write' }); },
    ...['approve', 'send', 'grant', 'write', 'aggregate'].map(action => x => {
      x.execution.action = x.issued.steps[0].action = action;
    }),
  ]) {
    const bad = facts();
    change(bad);
    const isolated = setup({ input: bad });
    assert.equal(isolated.host.accept('J'), undefined);
    jobs.set('J', bad);
    assert.equal(h.host.accept('J'), undefined);
  }
  assert.deepEqual(events(h), ['reserved']);
  jobs.set('J', original);
  assert.equal(await h.host.run(t), true);
  delivered(h);
});

test('D04: consumption confirmation is bound to the original operation, owner and field set', () => {
  const x = fixture();
  const read = prepareDelegatedRead(compiled, x);
  assert.equal(read.confirmConsumed(x.current), false);
  x.current.reservation = 'consumed';
  assert.equal(prepareDelegatedRead(compiled, x), undefined);
  assert.equal(read.confirmConsumed(x.current), true);
  for (const override of [
    { owner: 'a2' }, { operationId: 'R2' }, { delegationId: 'D2' }, { reservation: 'unknown' },
    { active: false }, { audienceFields: ['title'] }, { now: 2000 }, { now: undefined },
  ]) assert.equal(read.confirmConsumed({ ...x.current, ...override }), false);
});

test('D05: half-open interval, explicit clock, and expiry after consumption', async () => {
  for (const now of [999, 1000, 1999, 2000, undefined]) {
    const h = setup();
    h.input.current.now = now;
    const t = h.host.accept('J');
    if (now === 1000 || now === 1999) {
      assert.equal(await h.host.run(t), true);
      delivered(h);
    } else assert.equal(t, undefined);
  }
  const h = setup({ afterConsume() { h.input.current.now = 2000; } });
  h.input.current.now = 1999;
  const t = h.host.accept('J');
  await withheld(h, t, 1);
  assert.deepEqual(events(h), ['reserved', 'authorized', 'consumed', 'withheld']);
  h.input.current.now = 1999;
  await withheld(h, t, 1);
  assert.equal(h.host.accept('J'), undefined);
});

test('D06/D07: queued work is reauthorized before loading; old work cannot revive on regrant', async () => {
  for (const key of Object.keys(facts().current.versions)) {
    const h = setup();
    const t = h.host.accept('J');
    h.input.current.versions[key] += '2';
    await withheld(h, t);
    assert.deepEqual(h.loads, []);
    assert.deepEqual(h.inspected, []);
  }
  const h = setup();
  const t = h.host.accept('J');
  h.input.current.active = false;
  h.input.current.generation = 'g5';
  await withheld(h, t);
  h.input.current.active = true;
  await withheld(h, t);
  assert.equal(h.host.accept('J'), undefined);
  assert.deepEqual(h.loads, []);
});

const changes = [
  x => { x.current.now = 2000; },
  x => { x.current.active = false; },
  x => { x.current.generation = 'g6'; }, // regrant
  x => { x.current.versions.requester = 'h4'; },
  x => { x.current.versions.delegate = 's6'; },
  x => { x.current.resource.version = '8'; },
  x => { x.current.resource.attributes.serviceBlocked = true; },
  x => { x.current.requester.roles = ['title']; },
  x => { x.current.delegate.roles = []; },
  x => { x.current.protection.contact = 'none'; },
  x => { x.current.businessAllowed = false; },
  x => { x.execution.audience = 'another'; },
  x => { x.binding.requested = ['title']; },
  x => { x.issued.expiresAt = 3000; },
];
test('D05–D07: invalidate after load, during inspection or after consumption, including a narrower allow', async () => {
  for (const change of changes) {
    for (const phase of ['load', 'scan', 'consumed']) {
      const h = setup({
        load(source) { if (phase === 'load') change(h.input); return source; },
        detect() { if (phase === 'scan') change(h.input); return { status: 'ok', findings: [] }; },
        afterConsume() { if (phase === 'consumed') change(h.input); },
      });
      await withheld(h, h.host.accept('J'), phase === 'consumed' ? 1 : 0);
      assert.equal(h.inspected.length, phase === 'load' ? 0 : 1);
    }
  }
});

test('D09: one slot per issued step and one binding per operation, even with valid competing jobs', async () => {
  const jobs = new Map([['J', facts()]]);
  const h = setup({ resolve: job => jobs.get(job) });
  const t = h.host.accept('J');
  const other = facts();
  other.issued.job = other.execution.job = 'other';
  other.issued.steps[0].operationId = other.execution.operationId = other.current.operationId = 'R2';
  jobs.set('other', other);
  assert.equal(h.host.accept('other'), undefined); // different operation, same issued step
  other.issued.steps[0].operationId = other.execution.operationId = other.current.operationId = 'R';
  other.issued.delegationId = other.execution.delegationId = other.current.delegationId = 'D2';
  assert.equal(h.host.accept('other'), undefined); // same operation, different delegation
  const results = await Promise.all(Array.from({ length: 20 }, () => h.host.run(t)));
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(h.loads.length, 1);
  delivered(h);
  assert.equal(h.host.accept('other'), undefined);
  other.issued.steps[0].operationId = other.execution.operationId = other.current.operationId = 'R2';
  assert.equal(await h.host.run(h.host.accept('other')), true); // new issue AND new operation
  assert.equal(count(h, 'consumed'), 2);
});

test('D09: a delayed owner is fenced out; recovery needs proof, identical content and fresh authority', async () => {
  const waiting = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let proof = 'unknown';
  const h = setup({
    reconcile: () => proof,
    async detect() {
      if (h.inspected.length === 1) {
        entered.resolve();
        await waiting.promise;
      }
      return { status: 'ok', findings: [] };
    },
  });
  const a = h.host.accept('J');
  const stale = h.host.run(a);
  await entered.promise;
  assert.equal(h.host.operator.suspend(a), true);
  assert.equal(h.host.operator.recover(a), undefined);
  assert.equal(h.host.accept('J'), undefined);
  proof = 'unused-no-effects';
  h.input.binding.requested = ['title'];
  assert.equal(h.host.operator.recover(a), undefined);
  h.input.binding.requested = ['contact', 'title']; // same set, different order
  const b = h.host.operator.recover(a);
  assert.ok(b);
  assert.equal(h.host.operator.recover(a), undefined);
  assert.equal(await h.host.run(b), true);
  waiting.resolve();
  assert.equal(await stale, false);
  assert.equal(h.host.operator.suspend(b), false);
  assert.equal(h.host.operator.recover(b), undefined);
  delivered(h);
  const log = h.host.operator.records();
  assert.notEqual(log[0].attempt, log.at(-1).attempt);
  assert.ok(log.filter(r => r.event === 'consumed').every(r => r.attempt === log.at(-1).attempt));
});

test('D09: loss before dispatch or loss of acknowledgement never reopens a consumed slot', async () => {
  for (const before of [true, false]) {
    const h = setup({
      afterConsume() { if (before) throw new Error('private'); },
      ack() { throw new Error('private'); },
      reconcile: () => 'unused-no-effects',
    });
    const t = h.host.accept('J');
    assert.equal(await h.host.run(t), false);
    assert.equal(events(h).at(-1), before ? 'withheld' : 'unknown');
    assert.equal(h.host.operator.suspend(t), false);
    assert.equal(h.host.operator.recover(t), undefined);
    assert.equal(h.host.accept('J'), undefined);
    assert.equal(await h.host.run(t), false);
    if (before) await withheld(h, t, 1);
    else delivered(h);
    assert.equal(count(h, 'received'), 0);
  }
});

test('Protection: source identity and schema, detector failure, blocked title, audit or load failure release zero bytes', async () => {
  for (const change of [
    s => { s.id = 'B'; }, s => { s.version = '8'; }, s => { s.tenantId = 'U'; },
    s => { s.values.extra = true; }, s => { delete s.values.title; },
    s => { s.values.contact = 42; }, s => { s.values.memo = {}; },
    s => { s.values.title = 'private@example.test'; },
    s => { Object.defineProperty(s.values, 'contact', { get() { throw new Error('private'); } }); },
  ]) {
    const h = setup();
    change(h.source);
    await withheld(h, h.host.accept('J'));
  }
  // Missing mandatory detector is rejected at construction, before the route exists.
  assert.throws(() => setup({ detectors: [] }), /exactly the detectors/);
  for (const options of [
    { detect: () => { throw new Error('private'); } },
    { detect: () => ({ status: 'ok', findings: [{}] }) },
    { recordReady: () => false }, { recordReady: () => { throw new Error('private'); } },
    { load: () => { throw new Error('private'); } },
  ]) {
    const h = setup(options);
    await withheld(h, h.host.accept('J'));
    assert.equal(events(h).at(-1), 'stopped');
  }
});

test('Protection: inspection sees only the projected title and cannot mutate the sealed source', async () => {
  const h = setup({ detect() {
    h.source.values.title = 'changed';
    h.source.values.contact = 'other@example.test';
    return { status: 'ok', findings: [] };
  } });
  assert.equal(await h.host.run(h.host.accept('J')), true);
  delivered(h);
  assert.deepEqual(h.inspected, ['Alpha']);
});

test('Protection: abort and mandatory inspection timeout with no detector response', async () => {
  for (const abort of [true, false]) {
    const controller = new AbortController();
    const h = setup({ detect() {
      if (abort) controller.abort();
      return new Promise(() => {});
    } });
    // AbortSignal.timeout alone does not keep the Node test process alive.
    const guard = setTimeout(() => controller.abort(), 3000);
    try {
      await withheld(h, h.host.accept('J'), 0, controller.signal);
      assert.deepEqual(h.inspected, ['Alpha']);
      assert.equal(controller.signal.aborted, abort);
    } finally {
      clearTimeout(guard);
    }
  }
});

test('R-02 D: a denied admission is separate from success and never trusts an unverified identity', async () => {
  const h = setup();
  h.input.current.delegate.roles = [];
  assert.equal(h.host.accept('J'), undefined);
  assert.deepEqual(events(h), []);
  const [denial] = h.host.operator.refusals();
  assert.deepEqual(denial, { tenant: 'T', human: 'H', service: 'S', delegationId: 'D',
    revision: '1', operationId: 'R', attempt: 'a1', stage: 'admit', reason: 'denied' });
  assert.ok(Object.isFrozen(denial));
  h.input.current.delegate.id = 'unverified';
  assert.equal(h.host.accept('J'), undefined);
  assert.deepEqual(h.host.operator.refusals()[1], { stage: 'admit', reason: 'unverified', attempt: 'a2' });
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.loads, []);
});

test('R-01 D: a pending owner cannot recover after a confirmed loss of authority and restoration', async () => {
  const h = setup({ reconcile: () => 'unused-no-effects' });
  const a = h.host.accept('J');
  assert.equal(h.host.operator.suspend(a), true);
  h.input.current.delegate.active = false;
  assert.equal(h.host.operator.recover(a), undefined);
  h.input.current.delegate.active = true;
  assert.equal(h.host.operator.recover(a), undefined);
  assert.equal(h.host.accept('J'), undefined);
  await withheld(h, a);
  assert.deepEqual(events(h), ['reserved', 'pending', 'stopped']);
});

for (const state of ['consumed', 'stopped', 'superseded', 'pending', 'unknown']) {
  test('R-05 D: one protected refusal per run of a ticket in state ' + state, async () => {
    const h = setup({ reconcile: () => 'unused-no-effects' });
    const ticket = h.host.accept('J');
    if (state === 'consumed') assert.equal(await h.host.run(ticket), true);
    if (['stopped', 'superseded', 'pending'].includes(state)) assert.ok(h.host.operator.suspend(ticket));
    if (state === 'stopped') {
      h.input.current.delegate.active = false;
      assert.equal(h.host.operator.recover(ticket), undefined);
    }
    if (state === 'superseded') assert.ok(h.host.operator.recover(ticket));
    const before = events(h);
    const sent = h.sent.length;
    const start = h.host.operator.refusals().length;
    const target = state === 'unknown' ? { attempt: 'a1', human: 'H' } : ticket;
    for (let i = 1; i <= 2; i++) {
      assert.equal(await h.host.run(target), false);
      const rows = h.host.operator.refusals();
      assert.equal(rows.length, start + i);
      assert.deepEqual(rows.at(-1), state === 'unknown'
        ? { stage: 'run', reason: 'unverified', attempt: 'a' + (i + 1) }
        : { stage: 'run', reason: 'denied', attempt: 'a1', tenant: 'T', human: 'H',
            service: 'S', delegationId: 'D', revision: '1', operationId: 'R' });
      assert.deepEqual(events(h), before);
      assert.equal(h.sent.length, sent);
    }
  });
}

for (const [name, revoke] of [
  ['service status', c => { c.delegate.active = false; }],
  ['generation', c => { c.generation = 'g5'; }],
  ['access epoch', c => { c.requester.accessEpoch = 't2:h4'; }],
  ['H tenant', c => { c.requester.tenantId = 'U'; }],
  ['S tenant', c => { c.delegate.tenantId = 'U'; }],
]) {
  test('R-06 D: observed loss of ' + name + ' retires only the matching operation', async () => {
    for (const mode of ['recover', 'accept-pending', 'accept-reserved']) {
      const h = setup({ reconcile: () => 'unused-no-effects' });
      const ticket = h.host.accept('J');
      if (mode !== 'accept-reserved') assert.ok(h.host.operator.suspend(ticket));
      const old = structuredClone(h.input.current);
      revoke(h.input.current);
      assert.equal(mode === 'recover' ? h.host.operator.recover(ticket) : h.host.accept('J'), undefined);
      h.input.current = old;
      assert.equal(h.host.operator.recover(ticket), undefined, mode);
      await withheld(h, ticket);
      assert.equal(h.host.accept('J'), undefined);
      assert.equal(count(h, 'stopped'), 1);
      assert.equal(h.host.operator.refusals()[0].reason, name.endsWith('tenant') ? 'unverified' : 'denied');
    }
  });
}

test('R-06 D: a rejected duplicate during inspection also fences the running owner', async () => {
  const h = setup({ detect() {
    h.input.current.delegate.active = false;
    assert.equal(h.host.accept('J'), undefined);
    h.input.current.delegate.active = true;
    return { status: 'ok', findings: [] };
  } });
  await withheld(h, h.host.accept('J'));
  assert.equal(count(h, 'stopped'), 1);
});

test('R-06 D: another request with the same keys cannot stop the original reservation', async () => {
  const h = setup();
  const ticket = h.host.accept('J');
  h.input.binding.requested = ['title'];
  h.input.current.delegate.active = false;
  assert.equal(h.host.accept('J'), undefined);
  h.input.current.delegate.active = true;
  h.input.binding.requested = ['contact', 'title'];
  assert.equal(await h.host.run(ticket), true);
  delivered(h);
});

test('R-06 D: a malformed duplicate cannot invoke an accessor or erase extra keys to match an owner', async () => {
  const h = setup();
  const t = h.host.accept('J');
  const original = h.input.binding;
  let called = false;
  h.input.binding = { ...original, get requested() { called = true; return original.requested; } };
  assert.equal(h.host.accept('J'), undefined);
  assert.equal(called, false);
  h.input.binding = Object.defineProperty({ ...original }, 'extra', { value: true });
  assert.equal(h.host.accept('J'), undefined);
  h.input.binding = original;
  assert.deepEqual(events(h), ['reserved']);
  assert.equal(await h.host.run(t), true);
  delivered(h);
});

for (const fault of ['clock', 'malformed current', 'provider']) {
  test('R-09 D: ' + fault + ' error rejects only the failing admission or recovery', async () => {
    for (const state of ['reserved', 'pending', 'recover']) {
      let unavailable = false;
      const casl = createCaslProvider();
      const policy = compile({ ...casl, matchRules(...args) {
        if (unavailable) throw new Error('synthetic evaluator outage');
        return casl.matchRules(...args);
      } });
      const h = setup({ policy, reconcile: () => 'unused-no-effects' });
      const ticket = h.host.accept('J');
      assert.ok(ticket);
      if (state !== 'reserved') assert.ok(h.host.operator.suspend(ticket));
      const current = structuredClone(h.input.current);
      if (fault === 'clock') h.input.current.now = undefined;
      if (fault === 'malformed current') h.input.current.extra = true;
      if (fault === 'provider') unavailable = true;
      assert.equal(state === 'recover' ? h.host.operator.recover(ticket) : h.host.accept('J'), undefined);
      assert.deepEqual(h.host.operator.refusals().map(r => [r.stage, r.reason]), [['admit', 'error']]);
      assert.equal(count(h, 'stopped'), 0);
      assert.deepEqual(h.loads, []);
      h.input.current = current;
      unavailable = false;
      const next = state === 'reserved' ? ticket : h.host.operator.recover(ticket);
      assert.ok(next);
      assert.equal(await h.host.run(next), true);
      assert.equal(await h.host.run(ticket), false);
      delivered(h);
    }
  });
}

for (const [name, revoke] of [
  ['service', c => { c.delegate.active = false; }],
  ['generation', c => { c.generation = 'g5'; }],
  ['tenant', c => { c.requester.tenantId = 'U'; }],
  ['epoch', c => { c.requester.accessEpoch = 't2:h4'; }],
]) {
  test('R-11 D: observed loss of ' + name + ' after consumption permanently withholds the result', async () => {
    const admissions = [];
    const h = setup({ afterConsume() {
      const original = structuredClone(h.input.current);
      revoke(h.input.current);
      admissions.push(h.host.accept('J'));
      h.input.current = original;
    } });
    const ticket = h.host.accept('J');
    await withheld(h, ticket, 1);
    assert.deepEqual(admissions, [undefined]);
    assert.deepEqual(h.host.operator.refusals().map(r => r.stage), ['admit', 'run']);
    await withheld(h, ticket, 1);
    assert.equal(h.host.accept('J'), undefined);
    assert.deepEqual(events(h), ['reserved', 'authorized', 'consumed', 'withheld']);
  });
}

test('R-11 D: harmless duplicates and other identities cannot suppress a valid dispatch', async () => {
  const h = setup({ afterConsume() {
    assert.equal(h.host.accept('J'), undefined);
    h.input.current.delegate.id = 'other';
    assert.equal(h.host.accept('J'), undefined);
    h.input.current.delegate.id = 'S';
  }, ack() {
    h.input.current.delegate.active = false;
    assert.equal(h.host.accept('J'), undefined);
    return true;
  } });
  assert.equal(await h.host.run(h.host.accept('J')), true);
  delivered(h);
  assert.deepEqual(events(h), ['reserved', 'authorized', 'consumed', 'dispatch', 'received']);
});

test('R-09/R-11 D: a transient error on a duplicate does not invalidate a fresh final check', async () => {
  const h = setup({ afterConsume() {
    const now = h.input.current.now;
    h.input.current.now = undefined;
    const duplicate = h.host.accept('J');
    h.input.current.now = now;
    assert.equal(duplicate, undefined);
  } });
  assert.equal(await h.host.run(h.host.accept('J')), true);
  delivered(h);
  assert.deepEqual(h.host.operator.refusals().map(r => r.reason), ['error']);
});

for (const [name, change] of [
  ['missing version', c => { delete c.resource.version; }],
  ['missing tenant', c => { delete c.resource.tenantId; }],
  ['invalid active', c => { c.active = 'unknown'; }],
  ['invalid business approval', c => { c.businessAllowed = 'unknown'; }],
]) {
  test('R-09 D: ' + name + ' cannot retire another attempt', async () => {
    for (const phase of ['reserved', 'pending', 'recover', 'running', 'consumed']) {
      const rejected = [];
      function retry() {
        const original = structuredClone(h.input.current);
        change(h.input.current);
        rejected.push(phase === 'recover' ? h.host.operator.recover(ticket) : h.host.accept('J'));
        h.input.current = original;
      }
      const h = setup({
        reconcile: () => 'unused-no-effects',
        detect() {
          if (phase === 'running') retry();
          return { status: 'ok', findings: [] };
        },
        afterConsume() { if (phase === 'consumed') retry(); },
      });
      const ticket = h.host.accept('J');
      const pending = phase === 'pending' || phase === 'recover';
      if (pending) assert.equal(h.host.operator.suspend(ticket), true);
      if (!['running', 'consumed'].includes(phase)) retry();
      const owner = pending ? h.host.operator.recover(ticket) : ticket;
      assert.ok(owner);
      assert.equal(await h.host.run(owner), true, phase);
      assert.deepEqual(rejected, [undefined]);
      assert.deepEqual(h.host.operator.refusals().map(r => [r.stage, r.reason]), [['admit', 'error']]);
      delivered(h);
    }
  });
}

for (const source of ['delegable', 'requester', 'delegate', 'hostFields', 'audienceFields']) {
  test('R-11 D: reduced ' + source + ' during execution survives restoration', async () => {
    for (const phase of ['running', 'consumed']) {
      const attempts = [];
      function reduce() {
        const c = h.input.current;
        const original = structuredClone(c);
        if (source === 'requester' || source === 'delegate') c[source].roles = ['title'];
        else c[source] = ['title'];
        attempts.push(h.host.accept('J'));
        h.input.current = original;
      }
      const h = setup({
        detect() {
          if (phase === 'running') reduce();
          return { status: 'ok', findings: [] };
        },
        afterConsume() { if (phase === 'consumed') reduce(); },
      });
      const ticket = h.host.accept('J');
      const consumed = Number(phase === 'consumed');
      await withheld(h, ticket, consumed);
      assert.deepEqual(attempts, [undefined]);
      assert.equal(events(h).at(-1), consumed ? 'withheld' : 'stopped');
      assert.deepEqual(h.host.operator.refusals().map(r => [r.stage, r.reason]),
        [['admit', 'denied'], ['run', 'denied']]);
      await withheld(h, ticket, consumed);
    }
  });
}

test('R-11 D: another request with fewer fields cannot retire the running decision', async () => {
  const attempts = [];
  const h = setup({ afterConsume() {
    h.input.binding.requested = ['title'];
    attempts.push(h.host.accept('J'));
    h.input.binding.requested = ['title', 'contact'];
  } });
  assert.equal(await h.host.run(h.host.accept('J')), true);
  assert.deepEqual(attempts, [undefined]);
  delivered(h);
});

test('R-11 D: a reserved ticket can start with fewer fields', async () => {
  const h = setup();
  const ticket = h.host.accept('J');
  h.input.current.delegable = ['title'];
  assert.equal(h.host.accept('J'), undefined);
  assert.equal(await h.host.run(ticket), true);
  delivered(h, '{"title":"Alpha"}');
});

for (const fault of ['clock', 'provider', 'load', 'detector', 'record', 'record exception', 'final clock']) {
  test('R-12 D: classify ' + fault + ' failure as one execution error', async () => {
    let offline = false;
    const casl = createCaslProvider();
    const policy = compile({ ...casl, matchRules(...args) {
      if (offline) throw new Error('unavailable');
      return casl.matchRules(...args);
    } });
    const h = setup({
      policy,
      load(source) { if (fault === 'load') throw new Error(); return source; },
      detect() { if (fault === 'detector') throw new Error(); return { status: 'ok', findings: [] }; },
      recordReady() { if (fault === 'record exception') throw new Error(); return fault !== 'record'; },
      afterConsume() { if (fault === 'final clock') h.input.current.now = undefined; },
    });
    const t = h.host.accept('J');
    if (fault === 'clock') h.input.current.now = undefined;
    if (fault === 'provider') offline = true;
    const spent = fault === 'final clock';
    await withheld(h, t, Number(spent));
    assert.deepEqual(h.host.operator.refusals().map(r => [r.stage, r.reason]), [['run', 'error']]);
    assert.equal(events(h).at(-1), spent ? 'withheld' : 'stopped');
    assert.equal(h.host.operator.recover(t), undefined);
    await withheld(h, t, Number(spent));
    assert.equal(h.host.operator.refusals().at(-1).reason, 'denied');
  });
}

test('R-12 D: revoked, aborted and explicitly blocked reads are denials', async () => {
  for (const cause of ['revoked', 'aborted', 'blocked', 'final revocation']) {
    const h = setup({ afterConsume() {
      if (cause === 'final revocation') h.input.current.active = false;
    } });
    const t = h.host.accept('J');
    if (cause === 'revoked') h.input.current.delegate.active = false;
    if (cause === 'blocked') h.source.values.title = 'private@example.test';
    await withheld(h, t, Number(cause === 'final revocation'), cause === 'aborted' ? AbortSignal.abort() : undefined);
    assert.deepEqual(h.host.operator.refusals().map(r => [r.stage, r.reason]), [['run', 'denied']], cause);
  }
});
