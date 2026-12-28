// ADR-063 expectations. Neither the build command nor the resource definition writes this table.
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { test } from 'node:test';
import Ajv from 'ajv';
import { Value } from '@sinclair/typebox/value';
import { ticketContract as contract } from '../../examples/reference-host/config/ticket-contract.mjs';

const fixture = path => JSON.parse(readFileSync(new URL(path, import.meta.url)));
const catalog = fixture('../../examples/reference-host/config/ticket-catalog.json');
const detail = fixture('../../examples/reference-host/config/ticket-detail.generated.json');
const row = { id: 'ticket-1', title: 'Repair', status: 'open' };
const valid = { operationId: 'op-1', expectedVersion: 'v1', patch: { title: 'New' } };
const read = ['id', 'title', 'status'];
const write = ['title', 'status'];

test('V2-14 uses the root generator and matches Ticket classification, mapping and independent catalog', () => {
  assert.equal(realpathSync(new URL(import.meta.resolve('@accesskit-js/contract'))),
    realpathSync(new URL('../../packages/contract/dist/index.js', import.meta.url)));
  assert.deepEqual([contract.name, contract.version, contract.tenantColumn, contract.versionColumn],
    ['Ticket', 'detail/1', 'tenant_id', 'version']);
  assert.deepEqual(Object.keys(contract.index), read);
  assert.deepEqual(contract.readFields, read);
  assert.deepEqual(contract.writeFields, write);
  assert.deepEqual(contract.writableKeys, write);
  assert.deepEqual(contract.catalogFields, catalog.resourceTypes[0].fields);
  assert.deepEqual(detail.catalog, catalog);
  assert.deepEqual(detail.schema, contract.publicSchemas.read);
  assert.deepEqual(detail.schema.required, read);
  for (const id of read) {
    assert.deepEqual(contract.index[id], {
      id, path: id, column: id, type: 'string',
      meta: { sensitivity: 'INTERNAL', writable: id !== 'id', freeText: id === 'title', mask: 'none', auditAccess: false },
    });
  }
  assert.doesNotMatch(JSON.stringify(contract.publicSchemas), /x-ak|INTERNAL|PII|RESTRICTED|tenant_id|internalNote/);
});

const cases = {
  read: [
    [true, row], [false, { ...row, title: '' }], [false, { ...row, internalNote: 'hidden' }],
    [false, { id: '1', title: 'Repair' }], [false, { ...row, status: 'pending' }],
  ],
  list: [
    [true, { items: [] }], [true, { items: [row] }], [true, { items: [row], nextCursor: 'opaque' }],
    [false, { items: [], nextCursor: null }], [false, { items: [], nextCursor: '' }],
    [false, { items: [], total: 0 }], [false, { items: [row, { ...row, ownerId: 'a' }] }],
  ],
  patch: [
    [true, valid], [true, { ...valid, patch: { title: '📚'.repeat(200), status: 'open' } }],
    ...['resolved', 'closed'].map(status => [true, { ...valid, patch: { status } }]),
    [false, { patch: { title: 'No preconditions' } }], [false, { ...valid, extra: true }],
    ...[{}, { status: 'pending' }, { title: '' }, { title: 'a'.repeat(201) }, { title: '📚'.repeat(201) },
      { title: '📚'.repeat(200) + 'a' }, { title: 'a\n' },
      { title: '\x7f' }, { title: '\0' }, { id: '1' }, { version: '2' }, { title: 'x', internalNote: 'y' },
      { tenantId: 'x' }, { operationId: 'op' }, { expectedVersion: '2' }].map(patch => [false, { ...valid, patch }]),
    ...['operationId', 'expectedVersion'].flatMap(key => [
      [true, { ...valid, [key]: '!'.repeat(256) }],
      ...[1, '', null, 'a b', 'a\n', '文', 'a'.repeat(257)].map(value => [false, { ...valid, [key]: value }]),
    ]),
  ],
};

for (const [name, schema] of Object.entries({
  read: contract.readSchema, list: contract.listEnvelopeSchema, patch: contract.patchSchema,
})) {
  test('V2-14 Ticket ' + name + ' matches both internal and public validators', () => {
    const validate = new Ajv().compile(contract.publicSchemas[name]);
    for (const [expected, value] of cases[name]) {
      assert.equal(Value.Check(schema, value), expected, 'TypeBox ' + JSON.stringify(value));
      assert.equal(validate(value), expected, 'JSON Schema ' + JSON.stringify(value));
    }
  });
}
