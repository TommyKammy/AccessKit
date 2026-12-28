// D1-01: property tests of projectRead (acceptance D01, D02; INV-09) with fast-check (ADR-020).
// Random valid policies and requests over the example catalog (test/support/arbitraries.mjs), and
// random field values: well-typed, or with one value or key broken.
//
// Reproduce a failure with the seed and path that fast-check prints, or with AK_SEED / AK_RUNS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { authorize, compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { outputSchemaOf, projectRead } from '@accesskit-js/protector-json';
import { catalog, catalogRef, SEED, RUNS } from '../support/fixtures.mjs';
import { validPolicy, request, TICKET } from '../support/arbitraries.mjs';

const params = { seed: SEED, numRuns: RUNS };
const refOf = (p) => ({ id: p.id, revision: p.revision, digest: 'sha256:test-policy', semanticsVersion: 'strict/1' });
const FIELDS = TICKET.fields.map((f) => f.name); // all strings in the example catalog
const READ_FIELDS = TICKET.actions.find((a) => a.id === 'read').fields;

/** Well-formed strings, including astral and non-ASCII ones. */
const text = fc.oneof(fc.string({ unit: 'grapheme', maxLength: 12 }), fc.constantFrom('', 'NOTE-SECRET', 'あ', '\u{1F600}', '"\\', ' '));
/** Each catalog field present about 9 times in 10. */
const values = fc
  .tuple(...FIELDS.map(() => fc.option(text, { freq: 9, nil: undefined })))
  .map((vs) => Object.fromEntries(FIELDS.map((f, i) => [f, vs[i]]).filter(([, v]) => v !== undefined)));
/** Anything a string field must not hold. */
const notAString = fc.oneof(
  fc.integer(), fc.double(), fc.boolean(), fc.constant(null), fc.constant(undefined), fc.bigInt(),
  fc.array(text, { maxLength: 2 }), fc.dictionary(text, text, { maxKeys: 2 }),
  fc.constantFrom('x\uD800', '\uDC00', 'a\uDBFF\uDBFF'),
);
/** Keys that are not catalog fields of Ticket. */
const foreignKey = fc.oneof(
  fc.constantFrom('ownerId', 'restricted', 'priority', '__proto__', 'constructor', 'Title', 'internal_note', ''),
  fc.string({ maxLength: 8 }).filter((k) => !FIELDS.includes(k)),
);

const cache = new Map();
const compiledOf = (p) => {
  const key = JSON.stringify(p);
  if (!cache.has(key)) {
    const r = compilePolicy(p, refOf(p), catalog, catalogRef, createCaslProvider());
    assert.equal(r.status, 'ok', JSON.stringify(r));
    if (cache.size > 500) cache.clear();
    cache.set(key, r.compiled);
  }
  return cache.get(key);
};
const sourceOf = (req, vals) => ({ type: req.resource.type, id: req.resource.id, tenantId: req.resource.tenantId, version: req.resource.version, values: vals });

/** An allow decision for a read, with its compiled policy (fast-check retries the rest). */
const allowCase = fc
  .tuple(validPolicy, request, values)
  .map(([p, req, vals]) => {
    const compiled = compiledOf(p);
    const r = { ...req, action: 'read' };
    return { compiled, req: r, decision: authorize(compiled, r), vals };
  })
  .filter(({ decision }) => decision.outcome === 'allow');

test(`D01: the output holds exactly the allowed fields present in the source, in action order, with their values (seed ${SEED}, ${RUNS} runs)`, () => {
  const validators = new WeakMap();
  fc.assert(
    fc.property(allowCase, ({ compiled, req, decision, vals }) => {
      const r = projectRead(compiled, decision, sourceOf(req, vals));
      assert.equal(r.status, 'ok', JSON.stringify(r));
      const expected = READ_FIELDS.filter((f) => decision.fields.includes(f) && f in vals);
      assert.deepEqual(Object.keys(r.dto), expected);
      for (const f of expected) assert.equal(r.dto[f], vals[f]);
      for (const f of FIELDS) if (!decision.fields.includes(f)) assert.ok(!(f in r.dto), f);
      assert.ok(Object.isFrozen(r.dto));
      if (!validators.has(compiled)) validators.set(compiled, new Ajv2020({ strict: true }).compile(outputSchemaOf(compiled, 'Ticket', 'read')));
      const validate = validators.get(compiled);
      assert.ok(validate(JSON.parse(JSON.stringify(r.dto))), JSON.stringify(validate.errors));
    }),
    params,
  );
});

test(`D02: a key outside the catalog fields rejects the whole response, whatever is allowed (seed ${SEED}, ${RUNS} runs)`, () => {
  fc.assert(
    fc.property(allowCase, foreignKey, text, ({ compiled, req, decision, vals }, key, v) => {
      const broken = { ...vals };
      Object.defineProperty(broken, key, { value: v, enumerable: true, writable: true, configurable: true });
      assert.deepEqual({ ...projectRead(compiled, decision, sourceOf(req, broken)) }, { status: 'error', reasonCode: 'INVALID_SOURCE' });
    }),
    params,
  );
});

test(`D02: an allowed value of another type or ill-formed rejects the whole response; a value that is not allowed is never looked at (seed ${SEED}, ${RUNS} runs)`, () => {
  fc.assert(
    fc.property(allowCase, fc.constantFrom(...FIELDS), notAString, ({ compiled, req, decision, vals }, field, bad) => {
      const r = projectRead(compiled, decision, sourceOf(req, { ...vals, [field]: bad }));
      if (decision.fields.includes(field)) {
        assert.deepEqual({ ...r }, { status: 'error', reasonCode: 'INVALID_SOURCE' });
      } else {
        assert.equal(r.status, 'ok');
        assert.deepEqual(r.dto, projectRead(compiled, decision, sourceOf(req, vals)).dto);
      }
    }),
    params,
  );
});

test(`only an allow for the same resource version projects (seed ${SEED}, ${RUNS} runs)`, () => {
  fc.assert(
    fc.property(validPolicy, request, values, fc.constantFrom('id', 'version', 'tenantId', 'type'), (p, req, vals, key) => {
      const compiled = compiledOf(p);
      const d = authorize(compiled, req);
      const r = projectRead(compiled, d, sourceOf(req, vals));
      if (d.outcome !== 'allow') {
        assert.deepEqual({ ...r }, { status: 'error', reasonCode: 'NOT_ALLOWED' });
        return;
      }
      if (req.action !== 'read') {
        assert.deepEqual({ ...r }, { status: 'error', reasonCode: 'BINDING_MISMATCH' }); // update fields are not disclosure
        return;
      }
      assert.equal(r.status, 'ok');
      const moved = { ...sourceOf(req, vals), [key]: `${sourceOf(req, vals)[key]}-other` };
      assert.deepEqual({ ...projectRead(compiled, d, moved) }, { status: 'error', reasonCode: 'BINDING_MISMATCH' });
    }),
    params,
  );
});
