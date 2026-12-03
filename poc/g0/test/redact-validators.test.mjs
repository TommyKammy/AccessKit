// G0-04: Ajv standalone validators and @pinojs/redact suitability (02 §2.3-2.4, ADR-004/005).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import slowRedact from '@pinojs/redact';
import { validators, policy, applyPatch } from './support/fixtures.mjs';

test('generated validators contain no require() and only allow-listed runtime helpers', () => {
  const src = readFileSync(fileURLToPath(new URL('../out/validators.mjs', import.meta.url)), 'utf8');
  assert.equal(/require\(/.test(src), false);
  const imports = [...src.matchAll(/from "([^"]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual([...new Set(imports)], ['ajv/dist/runtime/equal.js', 'ajv/dist/runtime/ucs2length.js']);
  assert.equal(/new Function|eval\(/.test(src), false, 'no dynamic code generation in consumer');
});

test('maxLength counts code points, not UTF-8 bytes (byte limit must be semantic)', () => {
  const p = applyPatch(policy, [{ op: 'replace', path: '/grants/4/conditions/0/value', value: 'あ'.repeat(2048) }]);
  assert.equal(validators.validatePolicy(p), true, '2048 CJK chars (6144 bytes) pass the schema');
  const q = applyPatch(policy, [{ op: 'replace', path: '/grants/4/conditions/0/value', value: 'あ'.repeat(2049) }]);
  assert.equal(validators.validatePolicy(q), false);
});

test('schema rejects reserved identifiers and unknown properties', () => {
  assert.equal(validators.validatePolicy(applyPatch(policy, [{ op: 'replace', path: '/grants/1/action', value: 'constructor' }])), false);
  assert.equal(validators.validatePolicy({ ...policy, extra: 1 }), false);
});

const dto = () => ({ id: 't-1', title: 'hello', status: 'open', internalNote: 'secret', nested: { keep: 1 } });

test('redact (serialize default) does not mutate input and masks fixed paths', () => {
  const src = dto();
  const redact = slowRedact({ paths: ['internalNote'], censor: '***' });
  const out = redact(src);
  assert.equal(typeof out, 'string');
  assert.deepEqual(JSON.parse(out), { ...dto(), internalNote: '***' });
  assert.deepEqual(src, dto());
});

test('redact remove:true removes keys from serialized output', () => {
  const out = slowRedact({ paths: ['internalNote'], remove: true })(dto());
  assert.equal('internalNote' in JSON.parse(out), false);
});

test('redact serialize:false exposes restore() and shares unchanged references — must not cross the boundary', () => {
  const src = dto();
  const out = slowRedact({ paths: ['internalNote'], serialize: false })(src);
  assert.equal(out.internalNote, '[REDACTED]');
  assert.equal(typeof out.restore, 'function', 'restore() can recover the original value');
  assert.equal(out.restore().internalNote, 'secret');
  assert.equal(out.nested, src.nested, 'unchanged subtrees are shared by reference with the raw input');
});
