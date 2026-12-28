// Independent expectations carried from v2 contract.test.ts (definition subset).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { akField, defineResourceContract, stripAkMeta } from '@accesskit-js/contract';

const read = { sensitivity: 'INTERNAL' };
const write = { ...read, writable: true };
const text = meta => akField(Type.String(), meta ?? read);
const field = (path, id = path, column = id) => ({ path, id, column });
const compile = (props, fieldMappings = [field('label')], options = {}) => defineResourceContract({
  name: 'Document', version: '1', tenantColumn: 'tenant_id', versionColumn: 'revision',
  readSchema: Type.Object(props), fieldMappings, ...options,
});

test('every leaf requires its own valid classification', () => {
  for (const value of [Type.String(), Type.Array(Type.String()), akField(Type.Object({ name: Type.String() }), read)]) {
    assert.throws(() => compile({ label: value }), /Unclassified/);
  }
  for (const meta of [{}, { sensitivity: 'internal' }, { ...read, writable: 1 }, { ...read, freeText: null },
    { ...read, mask: 'unknown' }, { ...read, dbColumn: 'label' }, { sensitivity: 'RESTRICTED', mask: 'none' },
    { ...write, mask: 'remove' }]) assert.throws(() => text(meta), TypeError);
  assert.throws(() => akField(text(), write), /Duplicate/);
  assert.throws(() => compile({ label: { ...text(), 'x-ak': {} } }), /sensitivity/);
  assert.throws(() => compile({ label: akField(Type.Integer(), { ...read, freeText: true }) }), /String/);
});

test('two named levels plus arrays, closed objects and supported scalar unions only', () => {
  const deep = Type.Object({ child: Type.Array(Type.Object({ label: text() })) });
  assert.throws(() => compile({ rows: Type.Array(deep) }), /too deep/);
  assert.throws(() => compile({ rows: Type.Array(Type.Array(text())) }), /array/);
  assert.throws(() => compile({ label: Type.Object({ child: text() }, { additionalProperties: true }) }), /Open/);
  const object = Type.Object({ name: text() });
  for (const variant of [object, Type.Array(text()), Type.Union([Type.String(), object]), Type.Boolean()]) {
    const value = akField(Type.Union([Type.String(), variant]), read);
    assert.throws(() => compile({ label: value }), /Unsupported|Incompatible/);
    assert.throws(() => compile({ rows: Type.Array(value) }, [field('rows[]', 'element')]), /Unsupported|Incompatible/);
  }
  for (const schema of [Type.Intersect([object, object]), Type.Record(Type.String(), Type.String()),
    Type.Number(), Type.Any(), Type.Ref('unknown'), Type.String({ description: 'internal' })]) {
    assert.throws(() => compile({ label: akField(schema, read) }), /Unsupported/);
  }
  const nullable = akField(Type.Union([Type.String(), Type.Null()]), { ...read, freeText: true });
  const result = compile({ label: nullable });
  assert.equal(result.index.label.meta.freeText, true);
  assert.deepEqual(result.catalogFields, [{ name: 'label', type: 'string' }]);
  assert.ok(Value.Check(result.readSchema, { label: null }));
});

test('mappings are total, one-to-one and disjoint from system columns', () => {
  const props = { label: text(), other: text() };
  for (const mappings of [[], [field('label')], [field('label'), field('label')], [field('label'), field('other', 'label', 'other')],
    [field('label'), field('other', 'other', 'label')], [field('label'), field('other'), field('unknown')]]) {
    assert.throws(() => compile(props, mappings), TypeError);
  }
  for (const db of ['revision', 'tenant_id', 'Label', 'bad.name', 'a'.repeat(64), '__proto__', 'constructor']) {
    assert.throws(() => compile({ label: text() }, [field('label', 'label', db)]), TypeError);
  }
  for (const key of ['__proto__', 'constructor', 'prototype', 'all', 'manage', 'a.b', 'x-ak', 'expectedVersion',
    'operationId', 'patch', 'tenantId', 'version', 'revision']) {
    assert.throws(() => compile({ [key]: text(write) }, [field(key, 'value')]), TypeError);
  }
  for (const id of ['expectedVersion', 'tenant_id', 'revision', 'x-ak', 'constructor']) {
    assert.throws(() => compile({ label: text() }, [field('label', id, 'label')]), TypeError);
  }
  for (const opt of [{ versionColumn: 'tenant_id' }, { channelDefaults: {} }, { patchRequiredFields: {} }]) {
    assert.throws(() => compile({ label: text() }, undefined, opt), TypeError);
  }
  assert.throws(() => compile({ id: text(write) }, [field('id')]), /Writable/);
});

test('replacement roots cannot include read-only or implicitly writable children', () => {
  for (const value of [
    akField(Type.Object({ label: text(write), stamp: Type.Optional(text()) }), write),
    akField(Type.Array(Type.Object({ label: text(write), stamp: text() })), write),
    akField(Type.Array(text()), write),
    akField(Type.Array(akField(Type.Object({ label: text(write) }), read)), write),
    Type.Object({ label: text(write) }),
  ]) {
    assert.throws(() => compile({ rows: value }, [
      field('rows.label', 'label', 'rows'), field('rows[].label', 'item', 'rows'),
    ]), /writable/);
  }
});

test('only the complete writable subtree can be replaced, every object is closed', () => {
  const item = Type.Object({ label: text(write), note: Type.Optional(text(write)) });
  const props = { rows: akField(Type.Array(item), write) };
  const fields = [field('rows[].label', 'label', 'rows'), field('rows[].note', 'note', 'rows')];
  const result = compile(props, fields);
  assert.throws(() => compile(props, [fields[0], field('rows[].note', 'note', 'notes')]), /Ambiguous/);
  assert.deepEqual(result.writeFields, ['label', 'note']);
  assert.deepEqual(result.writableKeys, ['rows']);
  assert.equal(item.additionalProperties, undefined);
  const valid = patch => Value.Check(result.patchSchema, { operationId: 'x', expectedVersion: '1', patch });
  assert.ok(valid({ rows: [{ label: 'ok' }] }));
  for (const patch of [{ label: 'x' }, { rows: [{}] }, { rows: [{ label: 'x', stamp: 'y' }] }]) assert.ok(!valid(patch));
  assert.doesNotMatch(JSON.stringify(result.publicSchemas), /x-ak|INTERNAL/);
});

test('classification changes propagate to all ceilings, required lists and public schemas', () => {
  const build = meta => compile({ label: text(), note: text(meta) }, [field('label'), field('note')]);
  const writable = build(write);
  assert.deepEqual(writable.writeFields, ['note']);
  const hidden = build({ sensitivity: 'RESTRICTED' });
  assert.deepEqual(hidden.readFields, ['label']);
  assert.deepEqual(hidden.writeFields, []);
  assert.deepEqual(hidden.publicSchemas.read.required, ['label']);
  assert.equal(hidden.index.note.meta.auditAccess, true);
  assert.doesNotMatch(JSON.stringify(hidden.publicSchemas), /note|RESTRICTED|x-ak/);
  assert.equal(Value.Check(hidden.patchSchema, { operationId: 'x', expectedVersion: '1', patch: { note: 'x' } }), false);
  const pii = build({ sensitivity: 'PII' });
  assert.equal(pii.index.note.meta.mask, 'redact_fixed');
  assert.equal(pii.index.note.meta.auditAccess, true);
});

test('compiled schemas and data are detached and immutable, stripAkMeta alone preserves property names', () => {
  const label = akField(Type.Union([Type.Literal('a'), Type.Literal('b')]), read);
  const result = compile({ label });
  const plain = stripAkMeta(result.readSchema);
  assert.doesNotMatch(JSON.stringify(plain), /x-ak|INTERNAL/);
  plain.properties.label.anyOf[0].const = 'other';
  label.anyOf[0].const = 'changed';
  assert.equal(result.readSchema.properties.label.anyOf[0].const, 'a');
  assert.throws(() => { result.index.label.meta.writable = true; }, TypeError);
  assert.throws(() => { result.publicSchemas.read.required.push('extra'); }, TypeError);
  assert.throws(() => { result.writeFields.push('extra'); }, TypeError);
});
