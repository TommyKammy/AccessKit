// D1-03: property tests of validateWrite (acceptance D04; INV-08; S07, S08) with fast-check (ADR-020).
// Random policies over the write test catalog (each grant allows a random subset of its action's
// fields), random principals and resources, random targets and random inputs: keys from the
// type's fields, its attributes and unknown names; values of every JSON type and ill-formed strings.
// The expected result comes from an independent model of D04, and the write schema must agree.
//
// Reproduce a failure with the seed and path that fast-check prints, or with AK_SEED / AK_RUNS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { authorize, compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { projectRead, validateWrite, WRITE_ERROR_CODES, writeSchemaOf } from '@accesskit-js/protector-json';
import { SEED, RUNS } from '../support/fixtures.mjs';
import { writeCatalog, writeCatalogRef, writePolicy } from '../support/write-catalog.mjs';

const params = { seed: SEED, numRuns: RUNS };
const TICKET = writeCatalog.resourceTypes[0];
const TYPES = new Map(TICKET.fields.map((f) => [f.name, f.type]));
const ACTIONS = new Map(TICKET.actions.map((a) => [a.id, a]));
const HARD = new Set(TICKET.hardProhibitedFields);
const grantable = (action) => ACTIONS.get(action).fields.filter((f) => !HARD.has(f));
const subset = (fields) => fc.subarray(fields, { minLength: 1 }).chain((fs) => fc.shuffledSubarray(fs, { minLength: fs.length, maxLength: fs.length }));

/** The write test policy with random fields in each write grant. */
const policy = fc
  .record({ update: subset(grantable('update')), employee: subset(grantable('update')), escalate: subset(grantable('escalate')), revision: fc.integer({ min: 1, max: 3 }) })
  .map(({ update, employee, escalate, revision }) => ({
    ...writePolicy,
    revision,
    grants: writePolicy.grants.map((g) =>
      g.id === 'g-agent-update' ? { ...g, fields: update } : g.id === 'g-emp-update' ? { ...g, fields: employee } : g.id === 'g-admin-escalate' ? { ...g, fields: escalate } : g),
  }));

const cache = new Map();
const compiledOf = (p) => {
  const key = JSON.stringify(p);
  if (!cache.has(key)) {
    const ref = { id: p.id, revision: p.revision, digest: 'sha256:write-policy', semanticsVersion: 'strict/1' };
    const r = compilePolicy(p, ref, writeCatalog, writeCatalogRef, createCaslProvider());
    assert.equal(r.status, 'ok', JSON.stringify(r));
    if (cache.size > 500) cache.clear();
    cache.set(key, r.compiled);
  }
  return cache.get(key);
};

/** Mostly a principal with a grant for the action (so that the input checks are reached), else any. */
const scenario = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom(
    { who: 'u-agent', roles: ['agent'], action: 'update' }, { who: 'u-emp', roles: ['employee'], action: 'update' },
    { who: 'u-admin', roles: ['admin'], action: 'escalate' }, { who: 'u-agent', roles: ['agent', 'admin'], action: 'escalate' },
    { who: 'u-agent', roles: ['agent'], action: 'read' },
  ) },
  { weight: 1, arbitrary: fc.record({
    who: fc.constantFrom('u-emp', 'u-agent', 'u-admin', 'u-other'),
    roles: fc.subarray(['employee', 'agent', 'admin', 'auditor'], { minLength: 1 }),
    action: fc.constantFrom('update', 'escalate', 'read'),
  }) },
);
const request = fc
  .tuple(scenario, fc.oneof({ weight: 6, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }))
  .map(([s, restricted]) => ({ ...s, restricted }));

const WRITABLE = [...new Set(TICKET.actions.filter((a) => a.direction === 'write').flatMap((a) => a.fields))];
const OTHER_KEYS = [...[...TYPES.keys()].filter((k) => !WRITABLE.includes(k)), 'ownerId', 'restricted', 'bogus', 'constructor', 'toJSON', '__proto__'];
const value = fc.oneof(
  fc.string({ maxLength: 8 }),
  fc.constantFrom('x\uD800', '\uDC00y', '', '\u{1F600}'),
  fc.integer(),
  fc.constantFrom(-0, 1.5, 2 ** 53, -(2 ** 53), NaN, Infinity),
  fc.boolean(),
  fc.constant(null),
  fc.array(fc.integer(), { maxLength: 2 }),
  fc.dictionary(fc.string({ maxLength: 3 }), fc.integer(), { maxKeys: 2 }),
);
/** Mostly well-typed values of known fields, so that every outcome is reached. */
const typedValue = (name) => (TYPES.get(name) === 'integer' ? fc.integer() : TYPES.get(name) === 'boolean' ? fc.boolean() : fc.string({ maxLength: 8 }));
const key = fc.oneof({ weight: 12, arbitrary: fc.constantFrom(...WRITABLE) }, { weight: 1, arbitrary: fc.constantFrom(...OTHER_KEYS) });
const entry = key.chain((k) => fc.tuple(fc.constant(k), TYPES.has(k) ? fc.oneof({ weight: 4, arbitrary: typedValue(k) }, { weight: 1, arbitrary: value }) : value));
// Built as parsed JSON would be: an own "__proto__" key is a data property.
const input = fc.uniqueArray(entry, { selector: ([k]) => k, minLength: 0, maxLength: 3 }).map((es) => {
  const o = {};
  for (const [k, v] of es) Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
  return o;
});

const targetFor = (action, mismatch) => ({ type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', action, ...mismatch });
const mismatch = fc.oneof(
  { weight: 12, arbitrary: fc.constant({}) },
  { weight: 1, arbitrary: fc.constantFrom({ id: 't-2' }, { version: '8' }, { tenantId: 'org-b' }, { action: 'escalate' }, { action: 'update' }, { action: 'read' }) },
);

const wellTyped = (name, v) => {
  switch (TYPES.get(name)) {
    case 'string': return typeof v === 'string' && !/[\uD800-\uDFFF]/u.test(v);
    case 'integer': return Number.isSafeInteger(v);
    default: return typeof v === 'boolean';
  }
};

/** D04 as a model, independent of the implementation's order of checks within a class. */
function expected(decision, target, input) {
  if (decision.outcome !== 'allow') return 'NOT_ALLOWED';
  if (ACTIONS.get(decision.evidence.action).direction !== 'write') return 'BINDING_MISMATCH';
  if (target.id !== 't-1' || target.version !== '7' || target.tenantId !== 'org-a' || target.action !== decision.evidence.action) return 'BINDING_MISMATCH';
  const keys = Object.keys(input);
  if (keys.length === 0) return 'INVALID_INPUT';
  if (keys.some((k) => !TYPES.has(k))) return 'UNKNOWN_FIELD';
  if (keys.some((k) => !decision.fields.includes(k))) return 'FIELD_NOT_ALLOWED';
  if (keys.some((k) => !wellTyped(k, input[k]))) return 'INVALID_VALUE';
  return 'ok';
}

test(`D04: a write input is accepted iff every key is a field the write decision allows and every value has its type (seed ${SEED}, ${RUNS} runs)`, () => {
  const counts = Object.fromEntries(['ok', ...WRITE_ERROR_CODES].map((c) => [c, 0]));
  const validators = new Map();
  fc.assert(
    fc.property(policy, request, input, mismatch, (p, req, inp, mis) => {
      const compiled = compiledOf(p);
      const resource = { type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', attributes: { ownerId: 'u-emp', restricted: req.restricted, status: 'open', priority: 2 } };
      const decision = authorize(compiled, {
        principal: { id: req.who, kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: req.roles, accessEpoch: 'e1' },
        resource, action: req.action, expectedAccessEpoch: 'e1',
      });
      const target = targetFor(req.action, mis);
      const r = validateWrite(compiled, decision, target, inp);
      const want = expected(decision, target, inp);
      assert.ok(Object.isFrozen(r));
      if (want !== 'ok') {
        assert.deepEqual({ ...r }, { status: 'error', reasonCode: want }, JSON.stringify({ fields: decision.fields, target, inp }));
        counts[want]++;
      } else {
        assert.equal(r.status, 'ok', JSON.stringify(r));
        counts.ok++;
        // Exactly the input, in the action's field order; -0 becomes 0.
        const order = ACTIONS.get(req.action).fields.filter((f) => Object.hasOwn(inp, f));
        assert.deepEqual(Object.keys(r.changes), order);
        for (const f of order) assert.ok(Object.is(r.changes[f], inp[f] === 0 ? 0 : inp[f]), f);
        assert.ok(Object.isFrozen(r.changes) && Object.getPrototypeOf(r.changes) === null);
      }
      // The write schema of the target action: never stricter than validateWrite for well-formed
      // strings, and anything it rejects is rejected.
      if (ACTIONS.get(target.action)?.direction === 'write') {
        if (!validators.has(target.action)) validators.set(target.action, new Ajv2020({ strict: true }).compile(writeSchemaOf(compiled, 'Ticket', target.action)));
        const valid = validators.get(target.action)(inp);
        if (r.status === 'ok') assert.ok(valid, JSON.stringify(inp));
        if (!valid) assert.equal(r.status, 'error');
      }
      // A write decision never projects a read (INV-08, the other direction).
      if (decision.outcome === 'allow' && ACTIONS.get(req.action).direction === 'write') {
        const pr = projectRead(compiled, decision, { type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', values: { title: 'x' } });
        assert.deepEqual({ ...pr }, { status: 'error', reasonCode: 'BINDING_MISMATCH' });
      }
    }),
    params,
  );
  // Every outcome is reached (INVALID_TARGET: the unit tests, and the property below for any target).
  for (const c of ['ok', 'NOT_ALLOWED', 'BINDING_MISMATCH', 'INVALID_INPUT', 'UNKNOWN_FIELD', 'FIELD_NOT_ALLOWED', 'INVALID_VALUE']) {
    assert.ok(counts[c] > RUNS / 100, JSON.stringify(counts));
  }
});

test(`validateWrite never throws: any decision, target and input give a frozen result with a known reason (seed ${SEED}, ${RUNS} runs)`, () => {
  const compiled = compiledOf(writePolicy);
  const allow = authorize(compiled, {
    principal: { id: 'u-agent', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['agent'], accessEpoch: 'e1' },
    resource: { type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', attributes: { ownerId: 'u-emp', restricted: false, status: 'open', priority: 2 } },
    action: 'update', expectedAccessEpoch: 'e1',
  });
  const anything = fc.anything({ withNullPrototype: true, withBigInt: true, withMap: true, withSet: true, withObjectString: true, withBoxedValues: true, withSparseArray: true });
  fc.assert(
    fc.property(fc.oneof(fc.constant(allow), anything), fc.oneof(fc.constant(targetFor('update', {})), anything), anything, (decision, target, inp) => {
      const r = validateWrite(compiled, decision, target, inp);
      assert.ok(Object.isFrozen(r));
      if (r.status === 'error') assert.ok(WRITE_ERROR_CODES.includes(r.reasonCode), r.reasonCode);
      else assert.equal(r.status, 'ok');
      if (decision === allow && target !== null && typeof target === 'object' && !Object.hasOwn(target, 'action')) assert.notEqual(r.status, 'ok');
    }),
    params,
  );
});
