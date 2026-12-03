// A1-02 / ADR-021: the generated schema validators of @accesskit/core.
// - The committed file is exactly what scripts/build-validators.mjs generates (no drift, no edits).
// - core's replacements for Ajv's runtime helpers agree with the Ajv originals.
// - The generated validators agree with validators that Ajv compiles at test time from the same
//   frozen schemas, on the fixtures and on seeded random mutations of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import ajvEqual from 'ajv/dist/runtime/equal.js';
import ajvUcs2length from 'ajv/dist/runtime/ucs2length.js';
import { generate, OUT_FILE, AJV_OPTIONS, loadSchema } from '../../scripts/build-validators.mjs';
import { validatePolicy, validateCatalog } from '../../packages/core/dist/generated/schema-validators.js';
import { jsonEqual, codePointLength, utf8ByteLength } from '../../packages/core/dist/schema-runtime.js';
import { policy, catalog, invalidCases, applyPatch, prng, SEED, RUNS } from '../../packages/core/test/support/fixtures.mjs';

const equal = ajvEqual.default;
const ucs2length = ajvUcs2length.default;

test('the committed generated validators match a fresh generation', () => {
  assert.equal(readFileSync(OUT_FILE, 'utf8'), generate());
});

test('the generated module imports only core helpers and has no dynamic code', () => {
  const src = readFileSync(OUT_FILE, 'utf8');
  const specifiers = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
  assert.deepEqual([...new Set(specifiers)], ['../schema-runtime.js']);
  for (const re of [/\brequire\s*\(/, /\beval\s*\(/, /\bFunction\s*\(/, /\bimport\s*\(/]) assert.doesNotMatch(src, re);
});

// --- helpers vs Ajv originals ---

const rand = prng(SEED);
const pick = (xs) => xs[Math.floor(rand() * xs.length)];
const UNITS = ['a', 'Z', '0', '-', 'あ', 'é', '\u{1F600}', '\ud800', '\udc00', '\udbff', '\udfff', '\u0000', '"'];
const randomString = (max = 12) => Array.from({ length: Math.floor(rand() * max) }, () => pick(UNITS)).join('');

function randomJson(depth = 0) {
  const r = rand();
  if (depth > 3 || r < 0.5) return pick([null, true, false, 0, 1, -1, 2 ** 53 - 1, 1.5, '', 'a', '1', randomString(4)]);
  if (r < 0.75) return Array.from({ length: Math.floor(rand() * 4) }, () => randomJson(depth + 1));
  return Object.fromEntries(Array.from({ length: Math.floor(rand() * 4) }, () => [pick(['a', 'b', 'c', '__proto__']), randomJson(depth + 1)]));
}

test(`jsonEqual agrees with ajv/dist/runtime/equal (seed ${SEED}, ${RUNS} pairs + reflexive)`, () => {
  let equalPairs = 0;
  for (let i = 0; i < RUNS; i++) {
    const a = JSON.parse(JSON.stringify(randomJson()));
    const b = rand() < 0.3 ? JSON.parse(JSON.stringify(a)) : JSON.parse(JSON.stringify(randomJson()));
    assert.equal(jsonEqual(a, b), equal(a, b), JSON.stringify([a, b]));
    assert.equal(jsonEqual(a, structuredClone(a)), true);
    if (equal(a, b)) equalPairs++;
  }
  assert.ok(equalPairs > RUNS / 10, 'generator must produce equal pairs too');
  assert.equal(jsonEqual([1, 2], { 0: 1, 1: 2 }), false);
  assert.equal(jsonEqual({ a: 1 }, { a: 1, b: undefined }), equal({ a: 1 }, { a: 1, b: undefined }));
});

test(`codePointLength agrees with ajv ucs2length; utf8ByteLength with Buffer (seed ${SEED})`, () => {
  for (let i = 0; i < RUNS; i++) {
    const s = randomString(20);
    assert.equal(codePointLength(s), ucs2length(s), JSON.stringify(s));
    assert.equal(utf8ByteLength(s), Buffer.byteLength(s, 'utf8'), JSON.stringify(s));
  }
  assert.equal(codePointLength('\u{1F600}'.repeat(3)), 3);
  assert.equal(utf8ByteLength('\u{1F600}'), 4);
  assert.equal(utf8ByteLength('\ud800'), 3);
});

// --- generated validators vs Ajv compiled at test time ---

const ajv = new Ajv2020({ ...structuredClone(AJV_OPTIONS), code: { optimize: true } });
const policySchema = loadSchema('policy.schema.json');
const catalogSchema = loadSchema('catalog.schema.json');
const refPolicy = ajv.compile(policySchema);
const refCatalog = ajv.compile(catalogSchema);

const VALUES = [
  null, true, false, 0, 1, -1, 1.5, 2 ** 53, 2 ** 53 - 1, '', 'a', 'open', 'employee', 'Ticket', 'read', 'manage', 'all',
  '__proto__', 'constructor', 'owner.id', '-x', 'x'.repeat(128), 'x'.repeat(129), 'あ'.repeat(2048), 'a'.repeat(2049),
  '\u{1F600}'.repeat(2048), 'human', 'service', 'robot', 'eq', 'in', 'eqPrincipalId', 'regex', 'string', 'integer', 'write',
  [], ['human'], ['human', 'human'], ['employee'], ['a', 1], [1, 1], ['x', 'y'], {}, { field: 'status', op: 'eq', value: 'x' },
  { field: 'status', op: 'in', values: ['a', 'a'] }, { id: 'r' }, { name: 'n', type: 'string' },
];

/** All JSON paths of a document (as key arrays), including the root. */
function paths(doc, prefix = []) {
  const out = [prefix];
  if (doc && typeof doc === 'object') for (const k of Object.keys(doc)) out.push(...paths(doc[k], [...prefix, k]));
  return out;
}

/** 1-3 random edits: replace a node, delete a key/element, add a key, or duplicate an element. */
function mutate(doc) {
  const d = structuredClone(doc);
  for (let n = 1 + Math.floor(rand() * 3); n > 0; n--) {
    const all = paths(d).filter((p) => p.length > 0);
    const path = pick(all);
    const parent = path.slice(0, -1).reduce((o, k) => o[k], d);
    const key = path.at(-1);
    const r = rand();
    if (r < 0.6) parent[key] = structuredClone(pick(VALUES));
    else if (r < 0.75) Array.isArray(parent) ? parent.splice(Number(key), 1) : delete parent[key];
    else if (r < 0.85 && !Array.isArray(parent)) {
      // defineProperty, so that '__proto__' becomes an own key as JSON.parse would make it.
      Object.defineProperty(parent, pick(['extra', 'inverted', '__proto__', key]), { value: structuredClone(pick(VALUES)), enumerable: true, writable: true, configurable: true });
    }
    else if (Array.isArray(parent)) parent.push(structuredClone(parent[key]));
  }
  return JSON.parse(JSON.stringify(d));
}

function compare(validate, reference, doc, label) {
  assert.equal(validate(doc), reference(doc), `${label}: ${JSON.stringify(doc).slice(0, 300)}`);
}

test('fixtures: the generated validators agree with runtime Ajv (base, P01-P16)', () => {
  compare(validatePolicy, refPolicy, policy, 'policy');
  compare(validateCatalog, refCatalog, catalog, 'catalog');
  assert.equal(validatePolicy(JSON.parse(JSON.stringify(policy))), true);
  assert.equal(validateCatalog(JSON.parse(JSON.stringify(catalog))), true);
  for (const c of invalidCases) {
    const doc = applyPatch(policy, c.patch);
    compare(validatePolicy, refPolicy, doc, c.id);
    assert.equal(validatePolicy(doc), c.expected.stage !== 'schema', c.id);
  }
});

test(`mutations: the generated validators agree with runtime Ajv (seed ${SEED}, ${RUNS} each)`, () => {
  for (const [name, base, validate, reference] of [['policy', policy, validatePolicy, refPolicy], ['catalog', catalog, validateCatalog, refCatalog]]) {
    let valid = 0;
    for (let i = 0; i < RUNS; i++) {
      const doc = mutate(base);
      compare(validate, reference, doc, `${name} #${i}`);
      if (reference(doc)) valid++;
    }
    // Both outcomes must be exercised, or the comparison says little.
    assert.ok(valid > RUNS / 50 && valid < RUNS - RUNS / 50, `${name}: ${valid}/${RUNS} valid`);
  }
});
