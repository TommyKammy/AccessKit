// ADR-065 §4. A future projector must authorize and inspect each element independently.
// This fixture tests the generated data and schema. No runtime grant is issued here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Ajv from 'ajv';
import { Kind, ReadonlyKind, Type } from '@sinclair/typebox';
import { TypeCompiler } from '@sinclair/typebox/compiler';
import { Value } from '@sinclair/typebox/value';
import { akField, defineResourceContract, stripAkMeta } from '@accesskit-js/contract';

const document = defineResourceContract({
  name: 'Document', version: '1', tenantColumn: 'tenant_id', versionColumn: 'revision',
  readSchema: Type.Object({
    entries: Type.Array(Type.Object({
      body: akField(Type.String(), { sensitivity: 'INTERNAL', freeText: true }),
      count: Type.Optional(akField(Type.Integer(), { sensitivity: 'PUBLIC' })),
      privateNote: akField(Type.String(), { sensitivity: 'RESTRICTED' }),
    })),
    tags: Type.Array(akField(Type.String(), { sensitivity: 'INTERNAL', freeText: true })),
    settings: Type.Object({ ready: akField(Type.Boolean(), { sensitivity: 'PUBLIC' }) }),
    hidden: Type.Object({ secret: akField(Type.String(), { sensitivity: 'RESTRICTED' }) }),
  }),
  fieldMappings: [
    { id: 'body', path: 'entries[].body', column: 'lines' },
    { id: 'count', path: 'entries[].count', column: 'lines' },
    { id: 'note', path: 'entries[].privateNote', column: 'lines' },
    { id: 'tag', path: 'tags[]', column: 'tags' },
    { id: 'ready', path: 'settings.ready', column: 'settings' },
    { id: 'secret', path: 'hidden.secret', column: 'private_data' },
  ],
});

test('V2-14 scalar paths, catalog IDs and inspection scope exclude implicit parent grants', () => {
  assert.deepEqual(document.catalogFields, [
    { name: 'body', type: 'string' }, { name: 'count', type: 'integer' },
    { name: 'tag', type: 'string' }, { name: 'ready', type: 'boolean' },
  ]);
  assert.deepEqual(document.readFields, ['body', 'count', 'tag', 'ready']);
  assert.deepEqual(document.writeFields, []);
  assert.deepEqual(Object.values(document.index).filter(field => field.meta.freeText)
    .map(field => [field.path, field.id]), [['entries[].body', 'body'], ['tags[]', 'tag']]);
  assert.equal(document.index['entries[].privateNote'].meta.mask, 'remove');
  assert.doesNotMatch(JSON.stringify(document.publicSchemas), /x-ak|RESTRICTED|privateNote|hidden|secret|private_data/);
});

test('V2-14 required and unknown properties are checked at each element, including the last', () => {
  const validate = new Ajv().compile(document.publicSchemas.read);
  const base = { entries: [], tags: [], settings: { ready: false } };
  const item = { body: 'ok' };
  const row = { ...base, entries: [item, { body: 'also', count: 2 }], tags: ['a', 'b'] };
  assert.ok(validate(base));
  assert.ok(validate(row));
  for (const last of [{}, { ...item, extra: true }, { ...item, privateNote: 'hidden' }, { ...item, count: null }]) {
    assert.equal(validate({ ...row, entries: [item, last] }), false);
  }
  assert.equal(validate({ ...row, tags: ['a', false] }), false);
  assert.equal(validate({ ...row, settings: { ready: true, extra: 1 } }), false);
  assert.equal(Value.Check(document.readSchema, row), false);
  const internal = { ...base, entries: [{ ...item, privateNote: 'x' }], hidden: { secret: 'y' } };
  assert.ok(Value.Check(document.readSchema, internal));
  assert.equal(validate(internal), false);
});

test('R-01: bounded array elements preserve optionality and a pre-existing search pattern', () => {
  const meta = { sensitivity: 'PUBLIC', writable: true };
  const labels = Type.Array(akField(Type.String({ pattern: '(a)\\1', maxLength: 3 }), meta));
  const contract = defineResourceContract({
    name: 'Labels', version: '1', tenantColumn: 'tenant_id', versionColumn: 'revision',
    readSchema: Type.Object({ labels: Type.Optional(akField(labels, meta)) }),
    fieldMappings: [{ path: 'labels[]', id: 'label', column: 'labels' }],
  });
  assert.ok(Value.Check(contract.readSchema, {}));
  const validate = new Ajv().compile(contract.publicSchemas.patch);
  for (const [value, valid] of [['📕aa', true], ['📕ab', false], ['aabc', false]]) {
    const body = { operationId: 'one', expectedVersion: '1', patch: { labels: ['aa', value] } };
    assert.equal(Value.Check(contract.patchSchema, body), valid);
    assert.equal(validate(body), valid);
  }
});

test('R-05: Unicode patterns agree across read, list and PATCH without coercion', () => {
  for (const [options, cases] of [
    [{ maxLength: 5, pattern: '^..-[0-9]+$' }, [
      ['📕-123', false], ['📕A-12', true], ['AB-12', true], ['📕A-123', false], [['AB-12'], false],
    ]],
    [{ pattern: '^\\p{Letter}+$' }, [['漢字', true], ['𠮷', true], ['a1', false], [null, false], [true, false]]],
    [{ minLength: 2, pattern: '(.)\\1' }, [['a📕📕', true], ['📕📘', false], ['📕', false], [11, false]]],
    [{ pattern: '^.+$' }, ['ok', 123, false, {}, ['ok'], null].map(value => [value, value === 'ok'])],
  ]) {
    const contract = defineResourceContract({
      name: 'Code', version: '1', tenantColumn: 'tenant_id', versionColumn: 'revision',
      readSchema: Type.Object({ code: Type.Optional(akField(Type.String(options),
        { sensitivity: 'INTERNAL', writable: true })) }),
      fieldMappings: [{ path: 'code', id: 'code', column: 'code' }],
    });
    assert.ok(Value.Check(contract.readSchema, {}));
    assert.equal(contract.readSchema.properties.code['x-ak'].sensitivity, 'INTERNAL');
    assert.equal(contract.readProtection.schema.properties.code.pattern, options.pattern);
    for (const [key, schema, wrap] of [
      ['read', contract.readSchema, row => row],
      ['list', contract.listEnvelopeSchema, row => ({ items: [row] })],
      ['patch', contract.patchSchema, row => ({ operationId: 'op', expectedVersion: '1', patch: row })],
    ]) {
      const external = contract.publicSchemas[key];
      const ajv = new Ajv().compile(external);
      const compiled = TypeCompiler.Compile(schema);
      for (const [code, expected] of cases) {
        const input = wrap({ code });
        assert.equal(ajv(input), expected, key + ' public');
        assert.equal(Value.Check(schema, input), expected, key + ' internal');
        assert.equal(compiled.Check(input), expected, key + ' compiled');
      }
      assert.deepEqual(stripAkMeta(schema), external);
      assert.doesNotMatch(JSON.stringify(external), /RegExp|x-ak|INTERNAL/);
    }
  }
});

test('R-05: array and nullable union members retain their Unicode pattern and type', () => {
  const meta = { sensitivity: 'PUBLIC', writable: true };
  const entry = akField(Type.Union([Type.String({ pattern: '^.$', maxLength: 1 }), Type.Null()]), meta);
  const c = defineResourceContract({
    name: 'Labels', version: '1', tenantColumn: 'tenant_id', versionColumn: 'revision',
    readSchema: Type.Object({ labels: akField(Type.Array(entry), meta) }),
    fieldMappings: [{ path: 'labels[]', id: 'label', column: 'labels' }],
  });
  const validate = new Ajv().compile(c.publicSchemas.read);
  const compiled = TypeCompiler.Compile(c.readSchema);
  for (const [last, valid] of [['📕', true], [null, true], ['📕a', false], [1, false]]) {
    const row = { labels: ['a', null, last] };
    assert.equal(Value.Check(c.readSchema, row), valid);
    assert.equal(compiled.Check(row), valid);
    assert.equal(validate(row), valid);
  }
  assert.deepEqual(stripAkMeta(c.readSchema), c.publicSchemas.read);
});

test('R-07/R-08: TypeBox derivatives keep validation kinds and restore JSON string constraints', () => {
  const meta = { sensitivity: 'INTERNAL' };
  const options = { minLength: 4, maxLength: 5, pattern: '^..-[0-9]+$' };
  const { readSchema } = defineResourceContract({
    name: 'Code', version: '1', tenantColumn: 'tenant_id', versionColumn: 'revision',
    readSchema: Type.Object({
      code: akField(Type.String(options), meta),
      note: Type.ReadonlyOptional(akField(Type.String({ maxLength: 1 }), meta)),
    }),
    fieldMappings: ['code', 'note'].map(path => ({ path, id: path, column: path })),
  });
  assert.equal(readSchema.properties.code[Kind], 'Intersect');
  assert.equal(readSchema.properties.code.type, undefined);
  assert.equal(readSchema.properties.note[Kind], 'String');
  assert.equal(readSchema.properties.note[ReadonlyKind], 'Readonly');
  const partial = Type.Partial(readSchema);
  for (const [schema, required] of [[partial, undefined], [Type.Required(partial), ['code', 'note']]]) {
    const json = stripAkMeta(schema);
    assert.deepEqual(json.required, required);
    assert.deepEqual(json.properties.code, { type: 'string', ...options });
    assert.deepEqual(json.properties.note, { type: 'string', maxLength: 1 });
    assert.doesNotMatch(JSON.stringify(json), /RegExp|x-ak|INTERNAL/);
    const validate = new Ajv().compile(json);
    const compiled = TypeCompiler.Compile(schema);
    for (const [row, valid] of [
      [{}, !required], [{ code: '📕A-12', note: '📕' }, true],
      [{ code: '📕-123', note: 'a' }, false], [{ code: 'AB-123', note: 'a' }, false],
      [{ code: 'AB-1', note: 'ab' }, false], [{ code: 123, note: 'a' }, false],
    ]) {
      assert.equal(validate(row), valid);
      assert.equal(Value.Check(schema, row), valid);
      assert.equal(compiled.Check(row), valid);
    }
  }
});

test('R-10: changed bounds and current classification survive conversion and redefinition', () => {
  const define = readSchema => defineResourceContract({
    name: 'Code', version: '1', tenantColumn: 'tenant_id', versionColumn: 'revision', readSchema,
    fieldMappings: [{ path: 'code', id: 'code', column: 'code' }],
  });
  const first = define(Type.Object({
    code: akField(Type.String({ maxLength: 5 }), { sensitivity: 'PUBLIC', writable: true }),
  }));
  const node = first.readSchema.properties.code;
  const meta = { ...node['x-ak'], sensitivity: 'INTERNAL' };
  const derived = Type.Object({ code: { ...node, maxLength: 1, 'x-ak': meta } });
  const expected = { type: 'string', maxLength: 1 };
  assert.deepEqual(stripAkMeta(derived).properties.code, expected);
  const second = define(derived);
  assert.deepEqual(second.readProtection.schema.properties.code, { ...expected, 'x-ak': meta });
  assert.deepEqual(second.index.code.meta, meta);
  assert.deepEqual(second.publicSchemas.read.properties.code, expected);
  assert.equal(first.publicSchemas.read.properties.code.maxLength, 5);
  for (const [kind, schema, wrap] of [
    ['read', second.readSchema, row => row],
    ['list', second.listEnvelopeSchema, row => ({ items: [row] })],
    ['patch', second.patchSchema, row => ({ operationId: 'op', expectedVersion: '1', patch: row })],
  ]) {
    assert.deepEqual(stripAkMeta(schema), second.publicSchemas[kind]);
    const external = new Ajv().compile(second.publicSchemas[kind]);
    const compiled = TypeCompiler.Compile(schema);
    for (const [code, valid] of [['A', true], ['📕', true], ['AB', false], ['📕a', false], [1, false]]) {
      const row = wrap({ code });
      assert.equal(external(row), valid);
      assert.equal(Value.Check(schema, row), valid);
      assert.equal(compiled.Check(row), valid);
    }
  }
  const third = define(Type.Partial(second.readSchema));
  assert.equal(third.readSchema.required, undefined);
  assert.deepEqual(third.readProtection.schema.properties.code, second.readProtection.schema.properties.code);
  assert.deepEqual(stripAkMeta(third.readSchema), third.publicSchemas.read);
});

test('R-10: array and union strings retain their source on repeated compilation', () => {
  const define = readSchema => defineResourceContract({
    name: 'Codes', version: '1', tenantColumn: 'tenant_id', versionColumn: 'revision', readSchema,
    fieldMappings: [{ path: 'codes[]', id: 'code', column: 'codes' }],
  });
  const item = akField(Type.Union([Type.String({ pattern: '^.$', maxLength: 1 }), Type.Null()]),
    { sensitivity: 'PUBLIC' });
  const first = define(Type.Object({ codes: Type.Array(item) }));
  const second = define(Type.Required(Type.Partial(first.readSchema)));
  assert.deepEqual(second.readProtection, first.readProtection);
  assert.deepEqual(second.publicSchemas, first.publicSchemas);
  assert.deepEqual(stripAkMeta(second.readSchema), first.publicSchemas.read);
  assert.ok(Value.Check(second.readSchema, { codes: [null, '📕'] }));
  assert.ok(!Value.Check(second.readSchema, { codes: ['AB'] }));
});

test('R-10: derived limits intersect and incompatible validation edits fail at both entry points', () => {
  const define = code => defineResourceContract({
    name: 'Code', version: '1', tenantColumn: 'tenant_id', versionColumn: 'revision',
    readSchema: Type.Object({ code }), fieldMappings: [{ path: 'code', id: 'code', column: 'code' }],
  });
  const field = options => define(akField(Type.String(options), { sensitivity: 'PUBLIC' })).readSchema.properties.code;
  const limited = field({ minLength: 1, maxLength: 5 });
  const tighter = { ...limited, minLength: 2, maxLength: 8 };
  const expected = { type: 'string', minLength: 2, maxLength: 5 };
  assert.deepEqual(stripAkMeta(tighter), expected);
  assert.deepEqual(define(tighter).publicSchemas.read.properties.code, expected);
  const pattern = field({ pattern: '^.$' });
  const [text, regex] = pattern.allOf;
  for (const invalid of [
    { ...limited, maxLength: 0 }, { ...limited, minLength: 1.5 }, { ...limited, pattern: '^.*$' },
    { ...pattern, allOf: [text, { ...regex, flags: '' }] },
    { ...pattern, allOf: [{ ...text, maxLength: 2 }, regex] },
  ]) {
    assert.throws(() => stripAkMeta(invalid), TypeError);
    assert.throws(() => define(invalid), TypeError);
  }
});

for (const [shape, wrap] of [
  ['original', schema => schema],
  ['partial', schema => Type.Partial(schema)],
  ['required', schema => Type.Required(Type.Partial(schema))],
]) {
  test('R-11: bounds added to an unconstrained string agree at both entry points (' + shape + ')', () => {
    const define = readSchema => defineResourceContract({
      name: 'Code', version: '1', tenantColumn: 'tenant_id', versionColumn: 'revision', readSchema,
      fieldMappings: [{ path: 'code', id: 'code', column: 'code' }],
    });
    const first = define(Type.Object({ code: akField(Type.String(), { sensitivity: 'PUBLIC' }) }));
    const node = first.readSchema.properties.code;
    const derive = bounds => wrap(Type.Object({ code: { ...node, ...bounds } }));
    for (const bounds of [
      { minLength: 3, maxLength: 1 }, { minLength: -1 }, { maxLength: 1.5 },
      { maxLength: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      const invalid = derive(bounds);
      assert.throws(() => define(invalid), TypeError);
      assert.throws(() => stripAkMeta(invalid), TypeError);
    }
    const valid = derive({ minLength: 1, maxLength: 1 });
    const second = define(valid);
    const json = stripAkMeta(valid);
    assert.deepEqual(json.properties.code, { type: 'string', minLength: 1, maxLength: 1 });
    assert.deepEqual(second.publicSchemas.read.properties, json.properties);
    assert.deepEqual(second.readProtection.schema.properties.code['x-ak'], node['x-ak']);
    const check = new Ajv().compile(json);
    for (const [row, expected] of [[{}, shape === 'partial'], [{ code: '📕' }, true], [{ code: 'AB' }, false]]) {
      assert.equal(check(row), expected);
      assert.equal(Value.Check(second.readSchema, row), expected);
    }
  });
}
