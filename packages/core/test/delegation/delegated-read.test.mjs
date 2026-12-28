import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { authorize } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { decideDelegatedRead } from '../../internal/delegated-read.ts';
import { params } from '../../../../test/support/runs.mjs';
import { compile, compiled, fixture } from './fixture.mjs';

const decide = (x, policy = compiled) => decideDelegatedRead(policy, x);
function blocked(result, outcome) {
  assert.ok(['deny', 'error'].includes(result.outcome));
  if (outcome) assert.equal(result.outcome, outcome);
  assert.deepEqual(result, {
    semanticsVersion: 'delegated/1', outcome: result.outcome, reasonCode: result.reasonCode, fields: [],
  });
  assert.match(result.reasonCode, /^[A-Z_]+$/);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.fields));
}
function direct(x, who, action = 'read') {
  return authorize(compiled, { principal: x.current[who], resource: x.current.resource, action,
    expectedAccessEpoch: x.binding[who + 'Epoch'] });
}

test('D01/D03: direct H and independent S keep their own actions and rows', () => {
  for (const [id, h, s] of [['A', 'allow', 'allow'], ['B', 'allow', 'deny'], ['C', 'deny', 'allow']]) {
    const x = fixture(id);
    assert.equal(direct(x, 'requester').outcome, h);
    assert.equal(direct(x, 'delegate').outcome, s);
    if (id !== 'A') blocked(decide(x), 'deny');
  }
  const x = fixture();
  x.current.delegate.roles = ['report'];
  assert.equal(direct(x, 'delegate', 'aggregate').outcome, 'allow');
  blocked(decide(x), 'deny');
  assert.equal(compiled.policyRef.semanticsVersion, 'strict/1');
});

test('D02: issued input matches DEL-02; the allow contains only the common fields and their obligations', () => {
  const doc = readFileSync(new URL('../../../../docs/plan/del-02/README.md', import.meta.url), 'utf8');
  const x = fixture();
  assert.deepEqual(x.issued, JSON.parse(doc.split('```json')[1].split('```')[0]));
  const before = structuredClone(x);
  const result = decide(x);
  assert.deepEqual(x, before);
  assert.deepEqual(result, { outcome: 'allow', semanticsVersion: 'delegated/1',
    fields: ['title', 'contact'], protection: { title: 'dlp', contact: 'mask_email' } });
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.fields) && Object.isFrozen(result.protection));
  x.current.protection.contact = 'raw';
  assert.equal(result.protection.contact, 'mask_email');
  blocked(decide(x), 'error');
});

test('D03: no row substitution, unrequested leaves, missing title or relaxation of protection', () => {
  const x = fixture();
  x.current.resource = fixture('B').current.resource;
  blocked(decide(x), 'deny');
  const y = fixture();
  y.binding.requested = ['memo', 'title'];
  assert.deepEqual(decide(y), { outcome: 'allow', semanticsVersion: 'delegated/1',
    fields: ['title'], protection: { title: 'dlp' } });
  y.binding.requested = ['memo'];
  blocked(decide(y), 'deny');
  y.binding.requested = ['contact'];
  blocked(decide(y), 'deny');
  const writable = compile(undefined, t => t.actions.push({ id: 'change', direction: 'write', fields: ['contact'] }));
  blocked(decide(fixture(), writable), 'error');
  const wrongType = compile(undefined, t => { t.fields[0].type = 'integer'; });
  blocked(decide(fixture(), wrongType), 'error');
});

test('D04: missing, malformed, repeated, extra and ambiguous input is closed at every layer', () => {
  const original = fixture();
  function* paths(obj, path = []) {
    if (typeof obj !== 'object') return;
    for (const [k, v] of Object.entries(obj)) {
      const next = path.concat(k);
      yield next;
      yield* paths(v, next);
    }
  }
  for (const path of paths(original)) {
    const x = fixture();
    const parent = path.slice(0, -1).reduce((v, key) => v[key], x);
    delete parent[path.at(-1)];
    blocked(decide(x));
  }
  for (const change of [
    x => { x.issued.act = {}; }, x => { x.current.delegate.act = {}; },
    x => { x.execution.roles = ['title']; }, x => { x.issued.steps.push(x.issued.steps[0]); },
    x => { x.issued.steps[0].maxUses = 2; }, x => { x.issued.steps[0].writeFields = ['title']; },
    x => { x.binding.requested = ['title', 'title']; }, x => { x.current.delegable.push('unknown'); },
    x => { x.issued.requester.kind = 'service'; }, x => { x.current.requester.kind = 'service'; },
    x => { x.issued.delegate.kind = 'human'; }, x => { x.current.delegate.kind = 'human'; },
    x => { x.current.delegate.id = x.issued.delegate.id = 'H'; }, x => { x.current.delegate.id = 'S2'; },
    x => { x.current.resource.tenantId = 'U'; }, x => { x.current.requester.tenantId = 'U'; },
    x => { x.current.delegate.tenantId = 'U'; }, x => { x.issued.job = x.execution.job = ''; },
    x => { x.issued.mode = x.execution.mode = 'direct'; },
    x => { x.issued.semanticsVersion = x.execution.semanticsVersion = 'strict/1'; },
    x => { x.issued.steps[0].audience = x.execution.audience = 'model'; },
    x => { x.issued.purpose = x.execution.purpose = 'aggregate'; },
    x => { x.current.protection.title = 'raw'; }, x => { x.current.businessAllowed = false; },
    x => { x.current.requester.membershipActive = false; }, x => { x.current.delegate.active = false; },
    x => { x.current.requester.roles = []; }, x => { x.current.delegate.roles = []; },
    x => { x.current.delegate.roles = new Array(257).fill('title'); },
    x => { x.issued.steps[0].readFields = Object.create({ title: true }); },
    x => { x.current.now = new Proxy({}, { ownKeys() { throw new Error('private'); } }); },
    x => { x.execution[Symbol()] = true; },
  ]) {
    const x = fixture();
    change(x);
    blocked(decide(x));
  }
  let getters = 0;
  const x = fixture();
  Object.defineProperty(x.current, 'now', { get() { getters++; return 1500; } });
  blocked(decide(x), 'error');
  assert.equal(getters, 0);
  blocked(decide(fixture(), { ...compiled }), 'error');
});

test('D04–D07: bind every route, version, source, epoch, reservation and target before returning fields', () => {
  for (const key of Object.keys(fixture().execution)) {
    const x = fixture();
    x.execution[key] += '2';
    blocked(decide(x));
  }
  for (const key of Object.keys(fixture().current.versions)) {
    const x = fixture();
    x.current.versions[key] += '2';
    blocked(decide(x), 'deny');
  }
  for (const key of ['policyRef', 'catalogRef']) {
    for (const field of Object.keys(fixture().binding[key])) {
      const x = fixture();
      x.binding[key][field] += 1;
      blocked(decide(x), 'error');
    }
  }
  for (const [key, value] of Object.entries({
    delegationId: 'other', revision: '2', operationId: 'Q',
    active: false, generation: 'g5', owner: 'a2', reservation: 'consumed',
  })) {
    const x = fixture();
    x.current[key] = value;
    blocked(decide(x), 'deny');
  }
  const pending = fixture();
  pending.current.reservation = 'unknown';
  blocked(decide(pending), 'deny');
  for (const who of ['requester', 'delegate']) {
    const x = fixture();
    x.current[who].accessEpoch += '2';
    blocked(decide(x), 'deny');
  }
  const x = fixture();
  x.current.resource.version = '8';
  blocked(decide(x), 'deny');
});

test('D05: use the supplied safe clock and the half-open interval only', () => {
  for (const [now, outcome] of [[999, 'deny'], [1000, 'allow'], [1999, 'allow'], [2000, 'deny'],
    [undefined, 'error'], [NaN, 'error'], [1500.1, 'error'], [2 ** 53, 'error'], ['1500', 'error']]) {
    const x = fixture();
    x.current.now = now;
    assert.equal(decide(x).outcome, outcome);
  }
  for (const end of [999, 1000]) {
    const x = fixture();
    x.issued.expiresAt = end;
    blocked(decide(x), 'error');
  }
});

test('D08: approval, dispatch, privilege changes and all unsupported operations stay closed', () => {
  for (const action of ['approve', 'send', 'grant', 'draft', 'write', 'list', 'aggregate']) {
    const x = fixture();
    x.execution.action = x.issued.steps[0].action = action;
    blocked(decide(x), 'deny');
  }
});

test('Both subjects see one isolated row, even on mandatory deny, provider failure or source mutation', () => {
  for (const kind of ['human', 'service']) {
    const x = fixture();
    x.current.resource.attributes[kind + 'Blocked'] = true;
    blocked(decide(x), 'deny');
    const casl = createCaslProvider();
    const calls = new Set();
    const faulty = compile({ ...casl, matchRules(handle, ids, req) {
      calls.add(req.principal.kind);
      if (req.principal.kind === kind) throw new Error('private');
      return casl.matchRules(handle, ids, req);
    } });
    blocked(decide(fixture(), faulty), 'error');
    assert.deepEqual([...calls], ['human', 'service']);
  }
  const x = fixture();
  x.current.resource.attributes.worker = 'other';
  const casl = createCaslProvider();
  const mutating = compile({ ...casl, matchRules(handle, ids, req) {
    x.current.resource.attributes.worker = 'S';
    return casl.matchRules(handle, ids, req);
  } });
  blocked(decide(x, mutating), 'deny');
});

// Only this fixture has one grant per field and role-independent denies. Check actual
// effective permissions before claiming that a change to roles is a reduction.
const limitsOf = x => [
  x.current.requester.roles, x.current.delegate.roles, x.current.delegable, x.issued.steps[0].readFields,
  x.current.hostFields, x.current.audienceFields, x.binding.requested,
];
function effective(x) {
  const result = decide(x);
  assert.notEqual(result.outcome, 'error');
  return {
    rows: result.outcome === 'allow' ? [x.current.resource.id] : [],
    operations: result.outcome === 'allow' ? ['read'] : [],
    fields: result.fields,
  };
}
const subset = (a, b) => a.every(field => b.includes(field));

test('D12: tightening each effective permission cannot add a row, leaf or operation', () => {
  const all = ['title', 'contact', 'memo'];
  const set = fc.subarray(all);
  const ceiling = fc.oneof({ weight: 3, arbitrary: fc.constant(all) }, { weight: 1, arbitrary: set });
  fc.assert(fc.property(fc.array(ceiling, { minLength: 7, maxLength: 7 }), set,
    fc.constantFrom('A', 'A', 'A', 'B', 'C'), fc.constantFrom('none', 'none', 'none', 'human', 'service'),
    (limits, keep, row, deny) => {
      const x = fixture(row);
      if (deny !== 'none') x.current.resource.attributes[deny + 'Blocked'] = true;
      limitsOf(x).forEach((list, i) => list.splice(0, list.length, ...limits[i]));
      const before = effective(x);
      // Independent truth table for this profile. The memo cannot be released even
      // if every adjustable limit includes it.
      const visible = row === 'A' && deny === 'none' && limits.every(list => list.includes('title'));
      assert.deepEqual(before, {
        rows: visible ? ['A'] : [], operations: visible ? ['read'] : [],
        fields: visible ? (limits.every(list => list.includes('contact')) ? ['title', 'contact'] : ['title']) : [],
      });
      for (let i = 0; i < limits.length; i++) {
        const smaller = structuredClone(x);
        const list = limitsOf(smaller)[i];
        list.splice(0, list.length, ...list.filter(f => keep.includes(f)));
        if (i < 2) {
          const who = i === 0 ? 'requester' : 'delegate';
          const first = direct(x, who);
          const second = direct(smaller, who);
          assert.notEqual(first.outcome, 'error');
          assert.notEqual(second.outcome, 'error');
          if (second.outcome === 'allow') {
            assert.equal(first.outcome, 'allow');
            assert.ok(subset(second.fields, first.fields));
          }
        }
        const after = effective(smaller);
        for (const key of ['rows', 'operations', 'fields']) assert.ok(subset(after[key], before[key]));
        if (visible) {
          assert.deepEqual(after.fields, before.fields.filter(f => keep.includes('title') && keep.includes(f)));
        }
      }
    }), params(2000));
});

test('R-09 D: invalid current data is an error, a verified change is a denial', () => {
  for (const change of [
    c => { delete c.resource.id; }, c => { delete c.resource.type; },
    c => { delete c.resource.version; }, c => { delete c.resource.tenantId; },
    c => { c.resource.version = 8; }, c => { c.resource.id = ''; },
    c => { c.active = 'unknown'; }, c => { c.businessAllowed = 0; },
    c => { c.generation = 5; }, c => { c.versions.requester = false; },
  ]) {
    const x = fixture();
    change(x.current);
    blocked(decide(x), 'error');
  }
  for (const change of [
    c => { c.resource.version = '8'; }, c => { c.resource.tenantId = 'U'; },
    c => { c.active = false; }, c => { c.businessAllowed = false; },
  ]) {
    const x = fixture();
    change(x.current);
    blocked(decide(x), 'deny');
  }
});
