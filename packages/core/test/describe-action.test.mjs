// describeAction (D1-01, ADR-025): the compiled catalog's view of one resource type and action.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compilePolicy, describeAction } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { typedCatalog, typedCatalogRef, typedPolicy, typedPolicyRef } from '../../../test/support/typed-catalog.mjs';

const compiled = (() => {
  const r = compilePolicy(typedPolicy, typedPolicyRef, typedCatalog, typedCatalogRef, createCaslProvider());
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.compiled;
})();

test('read: every type field with its type in catalog order, and the action fields minus hard-prohibited', () => {
  const d = describeAction(compiled, 'Ticket', 'read');
  assert.deepEqual(JSON.parse(JSON.stringify(d)), {
    catalogRef: { ...typedCatalogRef },
    resourceType: 'Ticket',
    action: 'read',
    direction: 'read',
    typeFields: typedCatalog.resourceTypes[0].fields,
    actionFields: ['id', 'title', 'status', 'internalNote', 'priority', 'escalated'],
    writableFields: ['title', 'status'],
  });
  assert.equal(d.catalogRef, compiled.catalogRef);
});

test('write: direction and fields of the write action', () => {
  const d = describeAction(compiled, 'Ticket', 'update');
  assert.equal(d.direction, 'write');
  assert.deepEqual(d.actionFields, ['title', 'status']);
  assert.deepEqual(d.writableFields, ['title', 'status']); // the same for every action of the type
});

test('writableFields: catalog order, every write action, without hard-prohibited fields (ADR-026)', () => {
  const t = typedCatalog.resourceTypes[0];
  const catalog = {
    ...typedCatalog,
    resourceTypes: [{
      ...t,
      actions: [...t.actions,
        { id: 'escalate', direction: 'write', fields: ['secretKey', 'escalated', 'priority'] },
        { id: 'audit', direction: 'read', fields: ['internalNote'] }],
    }],
  };
  const r = compilePolicy(typedPolicy, typedPolicyRef, catalog, typedCatalogRef, createCaslProvider());
  assert.equal(r.status, 'ok', JSON.stringify(r));
  assert.deepEqual(describeAction(r.compiled, 'Ticket', 'read').writableFields, ['title', 'status', 'priority', 'escalated']);
});

test('unknown type or action, non-strings, and a CompiledPolicy that compilePolicy did not return: undefined', () => {
  assert.equal(describeAction(compiled, 'Project', 'read'), undefined);
  assert.equal(describeAction(compiled, 'Ticket', 'delete'), undefined);
  assert.equal(describeAction(compiled, 'Ticket', 'manage'), undefined);
  assert.equal(describeAction(compiled, undefined, 'read'), undefined);
  assert.equal(describeAction(compiled, 'Ticket', { toString: () => 'read' }), undefined);
  assert.equal(describeAction({ ...compiled }, 'Ticket', 'read'), undefined);
  assert.equal(describeAction(null, 'Ticket', 'read'), undefined);
  assert.equal(describeAction(undefined, 'Ticket', 'read'), undefined);
});

test('the description is deeply frozen and shares nothing mutable with the compiled state', () => {
  const a = describeAction(compiled, 'Ticket', 'read');
  for (const o of [a, a.typeFields, a.actionFields, a.writableFields, ...a.typeFields]) assert.ok(Object.isFrozen(o));
  assert.throws(() => a.actionFields.push('secretKey'), TypeError);
  const b = describeAction(compiled, 'Ticket', 'read');
  assert.notEqual(a.actionFields, b.actionFields);
  assert.deepEqual(a, b);
});
