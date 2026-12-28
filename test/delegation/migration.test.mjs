// DEL-08. Independent expectations for synthetic Case only. Host credentials
// and the registration of strictly separate worker pools are not queue data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authorize } from '@accesskit-js/core';
import { compiled, fixture } from '../../packages/core/test/delegation/fixture.mjs';
import { assessDelegatedRead, decideDelegatedRead } from '../../packages/core/internal/delegated-read.ts';
import { migrationHost } from '../../examples/reference-host/test/delegation/migration.mjs';
import { createObserver, PATHS, summarize } from '../../packages/plan-kysely/test/observation.mjs';

const keys = Object.freeze({ human: Symbol(), report: Symbol(), delegated: Symbol(),
  humanWorker: Symbol(), reportWorker: Symbol(), delegatedWorker: Symbol() });
const empty = { held: 0, withheld: 0, received: 0, unknown: 0 };

function setup(overrides = {}, credentials = keys, facts = fixture(), retire = () => {
  facts.current.active = false;
  facts.current.generation = 'g5';
  return true;
}) {
  delete facts.execution.attempt;
  delete facts.current.owner;
  delete facts.current.reservation;
  const sent = [];
  const calls = [];
  function strict(who, action, ids) {
    return {
      registered: job => ids.includes(job),
      execute(job) {
        calls.push(action);
        const { current, binding } = fixture(job);
        if (who === 'delegate') current.delegate.roles = ['report'];
        return authorize(compiled, { principal: current[who], action,
          resource: current.resource, expectedAccessEpoch: binding[who + 'Epoch'] }).outcome === 'allow';
      },
    };
  }
  const host = migrationHost({
    keys: credentials, retire, pair: { tenant: 'T', humanId: 'H', serviceId: 'S' },
    personal: strict('requester', 'read', ['A', 'C']),
    scheduled: strict('delegate', 'aggregate', ['A']),
    read: { policy: compiled, assess: assessDelegatedRead, resolve: () => facts,
      load(resource, tenantId) {
        calls.push('load');
        return { ...resource, tenantId, values: { title: 'Alpha', contact: 'alice@example.test', memo: 'memo-A' } };
      },
      send(bytes) { sent.push(bytes); return true; }, ...overrides },
  });
  return { ...host, facts, sent, calls };
}

test('DEL-08 D01/D04: separate strict and delegated queues, even when S has both jobs', async () => {
  const h = setup();
  const routes = [
    [h.personal, keys.human, keys.humanWorker, 'A'],
    [h.scheduled, keys.report, keys.reportWorker, 'A'],
    [h.delegated, keys.delegated, keys.delegatedWorker, 'J'],
  ];
  for (const [lane, credential, worker, job] of routes) {
    const ref = lane.submit(credential, job);
    assert.ok(ref);
    for (const [other, wrong, wrongWorker] of routes) {
      if (lane === other) continue;
      assert.equal(lane.submit(wrong, job), undefined);
      assert.equal(await lane.consume(wrongWorker, ref), false);
      assert.equal(await other.consume(wrongWorker, ref), false);
    }
    assert.equal(await lane.consume(worker, ref), true);
    assert.equal(await lane.consume(worker, ref), false);
  }
  assert.deepEqual(h.calls, ['read', 'aggregate', 'load']);
  assert.deepEqual(h.sent, [new TextEncoder().encode('{"title":"Alpha","contact":"a***@example.test"}')]);
  assert.deepEqual(h.operator.inventory(), { ...empty, received: 1 });
  assert.throws(() => setup({}, { ...keys, delegatedWorker: keys.reportWorker }));
  assert.throws(() => setup({}, { ...keys, delegated: undefined }));
});

test('DEL-08 D04: unknown versions, missing verifier, claims or queue overrides never fall back', async () => {
  for (const edit of [x => { delete x.issued; }, x => { delete x.execution.delegationId; },
    x => { x.execution.mode = 'independent'; }, x => { x.current.delegate.id = 'other'; },
    x => { x.issued.delegate.id = x.current.delegate.id = x.current.resource.attributes.worker = 'other'; },
    x => { x.issued.semanticsVersion = x.execution.semanticsVersion = 'strict/1'; },
    x => { x.issued.semanticsVersion = x.execution.semanticsVersion = 'delegated/2'; },
    x => { x.execution.roles = ['report']; }, x => { x.execution.audience = 'model'; }]) {
    const h = setup();
    edit(h.facts);
    assert.equal(h.delegated.submit(keys.delegated, 'J'), undefined);
    assert.deepEqual(h.calls, []);
    assert.deepEqual(h.operator.inventory(), empty);
  }
  const missing = setup({ assess: undefined });
  assert.equal(missing.delegated.submit(keys.delegated, 'J'), undefined);
  assert.deepEqual(missing.calls, []);
  const h = setup();
  assert.equal(h.personal.submit(keys.human, 'J'), undefined);
  assert.equal(h.scheduled.submit(keys.report, 'J'), undefined);
  const ref = h.delegated.submit(keys.delegated, 'J');
  for (const forged of [{ ref, mode: 'personal' }, { ref, roles: ['report'] },
    { ref, semanticsVersion: 'strict/1' }, { ref, stage: 'shadow' }, null, 'J']) {
    assert.equal(await h.delegated.consume(keys.delegatedWorker, forged), false);
  }
  assert.deepEqual(h.calls, []);
  assert.equal(await h.delegated.consume(keys.delegatedWorker, ref), true);
  assert.deepEqual(h.calls, ['load']);
});

test('DEL-08 D06: version drift while queued stops execution before load, no recovery by restoring the version', async () => {
  const h = setup();
  const ref = h.delegated.submit(keys.delegated, 'J');
  h.facts.execution.semanticsVersion = 'strict/1';
  assert.equal(await h.delegated.consume(keys.delegatedWorker, ref), false);
  h.facts.execution.semanticsVersion = 'delegated/1';
  assert.equal(await h.delegated.consume(keys.delegatedWorker, ref), false);
  assert.equal(h.delegated.submit(keys.delegated, 'J'), undefined);
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.operator.inventory(), { ...empty, withheld: 1 });
});

test('DEL-08: stop holds reservations, old workers and replacement queues cannot reuse a reference', async () => {
  const h = setup();
  const ref = h.delegated.submit(keys.delegated, 'J');
  assert.equal(h.operator.stop(), true);
  assert.equal(h.operator.stop(), true);
  assert.equal(h.delegated.submit(keys.delegated, 'J'), undefined);
  assert.equal(await h.delegated.consume(keys.delegatedWorker, ref), false);
  const replacement = setup({}, keys, h.facts);
  assert.equal(await replacement.delegated.consume(keys.delegatedWorker, ref), false);
  assert.equal(replacement.delegated.submit(keys.delegated, 'J'), undefined);
  assert.deepEqual(h.operator.inventory(), { ...empty, held: 1 });
  assert.deepEqual(h.sent, []);
  for (const [id, allowed] of [['A', true], ['C', false]])
    assert.equal(await h.personal.consume(keys.humanWorker, h.personal.submit(keys.human, id)), allowed);
  assert.equal(await h.scheduled.consume(keys.reportWorker, h.scheduled.submit(keys.report, 'A')), true);
  assert.deepEqual(h.calls, ['read', 'read', 'aggregate']);
});

test('DEL-08: stop while awaiting data or after consumption releases no bytes', async () => {
  for (const phase of ['load', 'afterConsume']) {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const h = setup({ [phase]: async () => {
      entered.resolve();
      await resume.promise;
      return { id: 'A', type: 'Case', tenantId: 'T', version: '7', values: { title: 'Alpha' } };
    } });
    const ref = h.delegated.submit(keys.delegated, 'J');
    const running = h.delegated.consume(keys.delegatedWorker, ref);
    await Promise.race([entered.promise, running.then(() => assert.fail('did not reach ' + phase))]);
    h.operator.stop();
    resume.resolve();
    assert.equal(await running, false);
    assert.equal(await h.delegated.consume(keys.delegatedWorker, ref), false);
    assert.deepEqual(h.sent, []);
    assert.deepEqual(h.operator.inventory(), { ...empty, [phase === 'load' ? 'held' : 'withheld']: 1 });
  }
});

test('DEL-08: a lost response stays unknown after stop and is never treated as an unused slot', async () => {
  let attempts = 0;
  const h = setup({ send() { attempts++; throw new Error('lost'); } });
  const ref = h.delegated.submit(keys.delegated, 'J');
  assert.equal(await h.delegated.consume(keys.delegatedWorker, ref), false);
  h.operator.stop();
  assert.deepEqual(h.operator.inventory(), { ...empty, unknown: 1 });
  assert.equal(await h.delegated.consume(keys.delegatedWorker, ref), false);
  assert.equal(attempts, 1);
});

test('DEL-08: if retirement cannot be confirmed, keep admission closed and retry only the stop', async () => {
  let calls = 0;
  const facts = fixture();
  const h = setup({}, keys, facts, () => {
    if (++calls === 1) throw new Error('unavailable');
    facts.current.active = false;
    return true;
  });
  assert.equal(h.operator.stop(), false);
  assert.equal(h.delegated.submit(keys.delegated, 'J'), undefined);
  assert.equal(h.operator.stop(), true);
  assert.equal(h.operator.stop(), true);
  assert.equal(calls, 2);
  assert.equal(h.delegated.submit(keys.delegated, 'J'), undefined);
  assert.deepEqual(h.calls, []);
});

// ADR-054 rehearsal only: the left side is a hand-written expectation, not
// the production Ticket host. There is no loader, queue, output or write port.
function rehearse(rows) {
  const counts = Object.fromEntries(PATHS.map(path =>
    [path, { evaluated: 0, evaluationErrors: 0, pendingRecords: 0, recordFailures: 0 }]));
  let tick = 0;
  const observer = createObserver({ counts: () => structuredClone(counts), sampleLimit: 0,
    now: () => new Date(++tick * 1000).toISOString() });
  const start = observer.snapshot();
  const previews = [];
  for (const [id, hostFields, policy = compiled] of rows) {
    const left = hostFields === null ? 'deny' : 'allow';
    const input = fixture(id);
    const prior = structuredClone(input);
    const right = decideDelegatedRead(policy, input);
    assert.deepEqual(input, prior);
    counts.read.evaluated++;
    if (right.outcome === 'error') counts.read.evaluationErrors++;
    const both = left === 'allow' && right.outcome === 'allow';
    const shared = both ? hostFields.filter(field => right.fields.includes(field)) : [];
    if (left !== right.outcome || (both && (shared.length !== hostFields.length || shared.length !== right.fields.length))) {
      observer.record({ path: 'read', mode: 'shadow', resourceType: 'Case', action: 'read',
        host: left, accesskit: right.outcome, fields: both ? {
          hostOnly: hostFields.filter(f => !shared.includes(f)),
          accesskitOnly: right.fields.filter(f => !shared.includes(f)),
        } : undefined });
    }
    previews.push({ shadow: hostFields, dual: shared.includes('title') ? shared : null });
  }
  const middle = observer.snapshot();
  const end = observer.snapshot({ final: true });
  const window = { from: start.at, to: end.at, paths: ['read'] };
  return { previews, report: summarize([start, middle, end], window), gap: summarize([start, end], window) };
}

test('DEL-08: synthetic comparison preserves host outcomes, dual preview can only narrow, no raw samples', () => {
  const fields = ['title', 'contact'];
  const { previews, report } = rehearse([['A', fields], ['B', fields], ['A', null],
    ['A', ['title']], ['A', ['contact']], ['C', null], ['A', fields, {}]]);
  assert.deepEqual(previews, [
    { shadow: fields, dual: fields }, { shadow: fields, dual: null }, { shadow: null, dual: null },
    { shadow: ['title'], dual: ['title'] }, { shadow: ['contact'], dual: null },
    { shadow: null, dual: null }, { shadow: fields, dual: null },
  ]);
  assert.equal(report.counts.read.evaluated, 7);
  assert.equal(report.counts.read.evaluationErrors, 1);
  assert.deepEqual(report.totals, { host_only: 1, accesskit_only: 1, fields: 2, error: 1, plan_mismatch: 0, invalid: 0 });
  assert.ok(report.differences.every(row => row.sampleIds.length === 0));
  assert.equal(report.gate.ready, false);
});

test('DEL-08: missing snapshots, absent evaluations or unexplained differences block the observation gate', () => {
  const { report, gap } = rehearse([['A', ['title', 'contact']], ['B', null]]);
  assert.equal(report.gate.ready, true); // synthetic read counts only, no deployment decision
  assert.equal(gap.gate.ready, false);
  assert.ok(gap.problems.some(x => x.kind === 'missing_exports'));
  assert.equal(rehearse([]).report.gate.ready, false);
  assert.equal(rehearse([['A', null]]).report.gate.ready, false);
});

test('R-08: each early queue refusal is anonymous and leaves the legitimate reference alone', async () => {
  const h = setup();
  const { delegated: q, operator } = h;
  const ref = q.submit(keys.delegated, 'J');
  assert.ok(ref);
  const seen = new Set();
  async function denied(stage, call) {
    const before = operator.inventory();
    const sent = h.sent.length;
    assert.equal(await call(), stage === 'submit' ? undefined : false);
    const journal = operator.refusals();
    assert.equal(journal.length, seen.size + 1);
    const entry = journal.at(-1);
    assert.ok(Object.isFrozen(entry));
    assert.deepEqual(entry, { stage, reason: 'unverified', attempt: entry.attempt });
    assert.match(entry.attempt, /^a[0-9]+$/);
    seen.add(entry.attempt);
    assert.equal(seen.size, journal.length);
    assert.equal(h.sent.length, sent);
    assert.deepEqual(operator.inventory(), before);
  }
  await denied('submit', () => q.submit(keys.human, 'wrong-issuer'));
  await denied('submit', () => q.submit(keys.delegated, { job: 'J' }));
  await denied('consume', () => q.consume(keys.reportWorker, ref));
  await denied('consume', () => q.consume(keys.delegatedWorker, 'unknown'));
  assert.equal(await q.consume(keys.delegatedWorker, ref), true);
  await denied('consume', () => q.consume(keys.delegatedWorker, ref));
  assert.equal(operator.stop(), true);
  await denied('submit', () => q.submit(keys.delegated, 'J'));
  await denied('consume', () => q.consume(keys.delegatedWorker, ref));
  assert.equal(h.sent.length, 1);
  assert.equal(q.refusals, undefined);
  operator.refusals().pop();
  assert.equal(operator.refusals().length, 7);
});

test('R-08: queue exposes each inner refusal once to the operator, legacy traffic stays separate', async () => {
  const h = setup();
  assert.equal(h.personal.submit(keys.delegated, 'J'), undefined);
  assert.equal(await h.scheduled.consume(keys.reportWorker, 'unknown'), false);
  const ref = h.delegated.submit(keys.delegated, 'J');
  h.facts.current.delegate.active = false;
  assert.equal(await h.delegated.consume(keys.delegatedWorker, ref), false);
  assert.equal(h.delegated.submit(keys.delegated, 'J'), undefined);
  assert.deepEqual(h.operator.refusals().map(r => [r.stage, r.reason, r.operationId]),
    [['run', 'denied', 'R'], ['admit', 'denied', 'R']]);
  assert.deepEqual(h.sent, []);
});
