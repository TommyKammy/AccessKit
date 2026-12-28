// D1-02: property tests of compileProtectionProfile + protectRead (acceptance D03, with D01/D02
// after the profile; INV-09, INV-10) with fast-check (ADR-020). Random valid policies and requests
// over the example catalog, random protection profiles, and random field values, including any
// well-formed Unicode (control characters, astral code points).
//
// Reproduce a failure with the seed and path that fast-check prints, or with AK_SEED / AK_RUNS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { authorize, compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { compileProtectionProfile, projectRead, protectedSchemaOf, protectRead } from '@accesskit-js/protector-json';
import { catalog, catalogRef, SEED, RUNS } from '../support/fixtures.mjs';
import { validPolicy, request, TICKET } from '../support/arbitraries.mjs';

const params = { seed: SEED, numRuns: RUNS };
const refOf = (p) => ({ id: p.id, revision: p.revision, digest: 'sha256:test-policy', semanticsVersion: 'strict/1' });
const FIELDS = TICKET.fields.map((f) => f.name);
const READ_FIELDS = TICKET.actions.find((a) => a.id === 'read').fields;
const WRITABLE = new Set(TICKET.actions.filter((a) => a.direction === 'write').flatMap((a) => a.fields));

/** Any well-formed string: every code point, control characters and astral ones included. */
const text = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 16 }).filter((s) => !/[\uD800-\uDFFF]/u.test(s)),
  fc.constantFrom('', '"', '\\', '\u0000', '\u001f', ' ', '</script>', '\u{10FFFF}', 'NOTE-SECRET'),
);
const values = fc
  .tuple(...FIELDS.map(() => fc.option(text, { freq: 9, nil: undefined })))
  .map((vs) => Object.fromEntries(FIELDS.map((f, i) => [f, vs[i]]).filter(([, v]) => v !== undefined)));

/** A valid profile for the read action: per field none / remove / block / mask (not on writable fields). */
const profile = fc
  .record({
    effects: fc.tuple(...READ_FIELDS.map((f) => fc.constantFrom(...['none', 'remove', 'block', ...(WRITABLE.has(f) ? [] : ['mask'])]))),
    mask: fc.string({ unit: 'grapheme', minLength: 1, maxLength: 8 }).filter((m) => m.length <= 64),
    revision: fc.integer({ min: 1, max: 1000 }),
  })
  .map(({ effects, mask, revision }) => ({
    profileId: 'ticket-read',
    revision,
    resourceType: 'Ticket',
    action: 'read',
    mask,
    rules: READ_FIELDS.map((field, i) => ({ field, effect: effects[i] })).filter((r) => r.effect !== 'none'),
  }));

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
const decode = (bytes) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);

const allowCase = fc
  .tuple(validPolicy, request, values, profile)
  .map(([p, req, vals, prof]) => {
    const compiled = compiledOf(p);
    const r = { ...req, action: 'read' };
    const c = compileProtectionProfile(compiled, prof);
    assert.equal(c.status, 'ok', JSON.stringify(c));
    return { compiled, protection: c.protection, prof, req: r, decision: authorize(compiled, r), vals };
  })
  .filter(({ decision }) => decision.outcome === 'allow');

/** What the profile should make of the projection: undefined if blocked. */
function expected(dto, prof) {
  const effect = new Map(prof.rules.map((r) => [r.field, r.effect]));
  const names = Object.keys(dto);
  if (names.some((n) => effect.get(n) === 'block')) return undefined;
  const out = {};
  let redacted = false;
  for (const n of names) {
    if (effect.get(n) === 'remove') redacted = true;
    else if (effect.get(n) === 'mask') {
      out[n] = prof.mask;
      redacted = true;
    } else out[n] = dto[n];
  }
  return { out, redacted };
}

test(`D03/D01: blocked iff an allowed present field is blocked; otherwise the bytes are exactly the UTF-8 JSON of the profiled projection (seed ${SEED}, ${RUNS} runs)`, () => {
  const validators = new WeakMap();
  const counts = { protected: 0, blocked: 0, redact: 0 };
  fc.assert(
    fc.property(allowCase, ({ compiled, protection, prof, req, decision, vals }) => {
      const r = protectRead(protection, decision, sourceOf(req, vals));
      const projected = projectRead(compiled, decision, sourceOf(req, vals));
      assert.equal(projected.status, 'ok');
      const want = expected(projected.dto, prof);
      if (want === undefined) {
        assert.deepEqual({ ...r }, { status: 'blocked', reasonCode: 'BLOCKED_FIELD' });
        counts.blocked++;
        return;
      }
      assert.equal(r.status, 'protected', JSON.stringify(r));
      counts.protected++;
      const bytes = r.response.copyBytes();
      // Own serializer and encoder = JSON.stringify + Node's UTF-8 encoder, byte for byte.
      assert.deepEqual(Buffer.from(bytes), Buffer.from(JSON.stringify(want.out), 'utf8'));
      const body = JSON.parse(decode(bytes));
      assert.deepEqual(Object.keys(body), Object.keys(want.out));
      for (const f of FIELDS) if (!decision.fields.includes(f)) assert.ok(!(f in body), f);
      assert.equal(r.response.evidence.outcome, want.redacted ? 'redact' : 'allow');
      if (want.redacted) counts.redact++;
      if (!validators.has(protection)) validators.set(protection, new Ajv2020({ strict: true }).compile(protectedSchemaOf(protection)));
      const validate = validators.get(protection);
      assert.ok(validate(body), JSON.stringify(validate.errors));
    }),
    params,
  );
  assert.ok(counts.protected > RUNS / 10 && counts.blocked > RUNS / 20 && counts.redact > RUNS / 20, JSON.stringify(counts));
});

test(`D03: nothing done after sealing reaches the bytes: not the source, not a returned copy (seed ${SEED}, ${RUNS} runs)`, () => {
  fc.assert(
    fc.property(allowCase, values, ({ protection, req, decision, vals }, other) => {
      const src = sourceOf(req, { ...vals });
      const r = protectRead(protection, decision, src);
      if (r.status !== 'protected') return;
      const first = r.response.copyBytes();
      const before = Buffer.from(first);
      first.fill(0);
      for (const k of Object.keys(src.values)) delete src.values[k];
      Object.assign(src.values, other);
      src.id = 'moved';
      assert.deepEqual(Buffer.from(r.response.copyBytes()), before);
      assert.notEqual(r.response.copyBytes(), r.response.copyBytes());
    }),
    params,
  );
});

test(`D02 after the profile: a key outside the catalog or an allowed value of another type is still refused as a whole (seed ${SEED}, ${RUNS} runs)`, () => {
  fc.assert(
    fc.property(allowCase, fc.constantFrom(...FIELDS), fc.oneof(fc.integer(), fc.boolean(), fc.constant(null), fc.constant('x\uD800')), fc.boolean(),
      ({ protection, req, decision, vals }, field, bad, foreign) => {
        const broken = foreign ? { ...vals, ownerId: 'u' } : { ...vals, [field]: bad };
        const r = protectRead(protection, decision, sourceOf(req, broken));
        if (foreign || decision.fields.includes(field)) assert.deepEqual({ ...r }, { status: 'error', reasonCode: 'INVALID_SOURCE' });
        else assert.notEqual(r.reasonCode, 'INVALID_SOURCE'); // a value that is not allowed is not looked at
      }),
    params,
  );
});

test(`LIMIT_EXCEEDED exactly above the measured size (seed ${SEED}, ${RUNS} runs)`, () => {
  fc.assert(
    fc.property(allowCase, fc.integer({ min: -3, max: 3 }), ({ compiled, prof, req, decision, vals }, delta) => {
      const base = compileProtectionProfile(compiled, prof);
      const r0 = protectRead(base.protection, decision, sourceOf(req, vals));
      if (r0.status !== 'protected') return;
      const n = r0.response.copyBytes().length;
      const max = n + delta;
      if (max < 1) return;
      const limited = compileProtectionProfile(compiled, prof, { maxOutputBytes: max });
      const r = protectRead(limited.protection, decision, sourceOf(req, vals));
      if (delta >= 0) assert.equal(r.status, 'protected');
      else assert.deepEqual({ ...r }, { status: 'error', reasonCode: 'LIMIT_EXCEEDED' });
    }),
    params,
  );
});
