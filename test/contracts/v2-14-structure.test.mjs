// ADR-065 §4. A future projector must authorize and inspect each element independently.
// This fixture tests the generated data and schema. No runtime grant is issued here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Ajv from 'ajv';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { akField, defineResourceContract } from '@accesskit/contract';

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
