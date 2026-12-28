// G1-02b: strict JSON for request bodies (ADR-059 §4, §5). Duplicate keys, depth and values are
// compared with an independent computation on the parsed value; the scan must also refuse what it
// cannot follow, and JSON.parse what is not JSON.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { params } from '../../../test/support/runs.mjs';
import { parseStrictJson, withinJsonLimits } from '../dist/json.js';

const LIMITS = Object.freeze({ maxDepth: 16, maxNodes: 10000 });
const enc = (s) => new TextEncoder().encode(s);

/** The reference host's counting (04 §5): every value counts, the top value has depth 1. */
function measure(value) {
  let nodes = 0;
  let depth = 0;
  const stack = [[value, 1]];
  while (stack.length > 0) {
    const [v, d] = stack.pop();
    nodes++;
    depth = Math.max(depth, d);
    if (typeof v === 'object' && v !== null) for (const c of Object.values(v)) stack.push([c, d + 1]);
  }
  return { nodes, depth };
}

test('any JSON text within the limits parses to the same value, and outside them is refused', () => {
  fc.assert(fc.property(fc.jsonValue({ maxDepth: 20 }), fc.integer({ min: 1, max: 24 }), fc.integer({ min: 1, max: 200 }), (value, maxDepth, maxNodes) => {
    const text = JSON.stringify(value);
    const { nodes, depth } = measure(JSON.parse(text));
    const r = parseStrictJson(enc(text), { maxDepth, maxNodes });
    if (depth <= maxDepth && nodes <= maxNodes) {
      assert.equal(r.status, 'ok');
      assert.deepEqual(r.value, JSON.parse(text));
    } else assert.equal(r.status, 'invalid');
  }), params(400));
});

test('a duplicate key anywhere is refused, also when the keys are spelled differently', () => {
  fc.assert(fc.property(fc.jsonValue({ maxDepth: 4 }), fc.string({ minLength: 1, maxLength: 6 }), fc.boolean(), (value, key, escape) => {
    const spelled = escape
      ? `"${[...key].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')}"`
      : JSON.stringify(key);
    const inner = `{${JSON.stringify(key)}:${JSON.stringify(value)},${spelled}:1}`;
    for (const text of [inner, `[1,${inner}]`, `{"outer":${inner}}`]) {
      assert.equal(parseStrictJson(enc(text), LIMITS).status, 'invalid', text);
    }
    // The same key in sibling objects is not a duplicate.
    assert.equal(parseStrictJson(enc(`[{${JSON.stringify(key)}:1},{${spelled}:2}]`), LIMITS).status, 'ok');
  }), params(300));
});

test('the limits at their boundaries: depth 16 and 10,000 values pass, one more is refused', () => {
  const nest = (n) => '['.repeat(n - 1) + '0' + ']'.repeat(n - 1); // n levels of values
  assert.equal(parseStrictJson(enc(nest(16)), LIMITS).status, 'ok');
  assert.equal(parseStrictJson(enc(nest(17)), LIMITS).status, 'invalid');
  const list = (n) => `[${Array(n - 1).fill(0).join(',')}]`; // the array and n-1 numbers
  assert.equal(parseStrictJson(enc(list(10000)), LIMITS).status, 'ok');
  assert.equal(parseStrictJson(enc(list(10001)), LIMITS).status, 'invalid');
  // Keys do not count; strings, numbers, literals and containers do.
  assert.equal(parseStrictJson(enc('{"a":"x","b":-1.5e+3,"c":true,"d":null,"e":{}}'), { maxDepth: 2, maxNodes: 6 }).status, 'ok');
  assert.equal(parseStrictJson(enc('{"a":"x","b":-1.5e+3,"c":true,"d":null,"e":{}}'), { maxDepth: 2, maxNodes: 5 }).status, 'invalid');
  // A million open brackets are refused by the scan, before JSON.parse.
  assert.equal(withinJsonLimits('['.repeat(1000000), LIMITS), false);
});

test('bytes that are not strict JSON are refused, and none of it throws', () => {
  const cases = [
    new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]), // a BOM, then {}
    new Uint8Array([0x22, 0xff, 0x22]), // invalid UTF-8 inside a string
    new Uint8Array([0x22, 0xed, 0xa0, 0x80, 0x22]), // an encoded surrogate
    enc(''), enc(' '), enc('{'), enc('{"a":1'), enc('"abc'), enc('{"a" 1}'), enc('[1,]'), enc('{"a":1,}'),
    enc('NaN'), enc("{'a':1}"), enc('{"a":1}x'), enc('}{'), enc('[}'), enc('{]'), enc('01'),
  ];
  for (const bytes of cases) assert.equal(parseStrictJson(bytes, LIMITS).status, 'invalid', Buffer.from(bytes).toString('hex'));
  // A key "__proto__" is an own property of the parsed object, as JSON.parse makes it.
  const r = parseStrictJson(enc('{"__proto__":{"x":1}}'), LIMITS);
  assert.equal(r.status, 'ok');
  assert.equal(Object.hasOwn(r.value, '__proto__'), true);
  assert.equal({}.x, undefined);
});

test('./json is the public entry (DOC-10 (c)): arguments of the wrong type are a TypeError, the limits are read once', async () => {
  const entry = await import('@accesskit-js/gateway/json');
  assert.deepEqual(Object.keys(entry).sort(), ['parseStrictJson', 'withinJsonLimits']);
  assert.equal(entry.parseStrictJson, parseStrictJson);
  for (const bytes of ['{}', new ArrayBuffer(2), [0x7b, 0x7d], null, undefined]) {
    assert.throws(() => parseStrictJson(bytes, LIMITS), TypeError, String(bytes));
  }
  for (const text of [enc('{}'), null, 1, undefined]) assert.throws(() => withinJsonLimits(text, LIMITS), TypeError, String(text));
  for (const limits of [undefined, null, 16, {}, { maxDepth: 16 }, { maxNodes: 1 }, { maxDepth: 0, maxNodes: 1 }, { maxDepth: 65, maxNodes: 1 },
    { maxDepth: 1, maxNodes: 0 }, { maxDepth: 1, maxNodes: 1000001 }, { maxDepth: 1.5, maxNodes: 1 }, { maxDepth: '16', maxNodes: 1 }, { maxDepth: NaN, maxNodes: 1 }]) {
    assert.throws(() => parseStrictJson(enc('{}'), limits), TypeError, JSON.stringify(limits));
    assert.throws(() => withinJsonLimits('{}', limits), TypeError, JSON.stringify(limits));
  }
  // The bounds themselves are limits.
  assert.equal(parseStrictJson(enc('1'), { maxDepth: 1, maxNodes: 1 }).status, 'ok');
  assert.equal(withinJsonLimits('[[1]]', { maxDepth: 64, maxNodes: 1000000 }), true);
  // A getter is read once: a limit that changes after the check cannot widen the scan.
  let reads = 0;
  const shifty = { get maxDepth() { reads++; return reads === 1 ? 1 : 64; }, maxNodes: 10 };
  assert.equal(parseStrictJson(enc('[[1]]'), shifty).status, 'invalid');
  assert.equal(reads, 1);
});
