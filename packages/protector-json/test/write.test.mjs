// validateWrite and writeSchemaOf (D1-03; acceptance D04; INV-08; S07, S08). Unit cases over the
// write test catalog: two write actions of every field type, a hard-prohibited field in `update`,
// a read-only field, and grants that allow different write fields.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { authorize, compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { validateWrite, WRITE_ERROR_CODES, writeSchemaOf } from '@accesskit-js/protector-json';
import { writeCatalog, writeCatalogRef, writePolicy, writePolicyRef } from '../../../test/support/write-catalog.mjs';

const compileWith = (policyRef = writePolicyRef) => {
  const r = compilePolicy(writePolicy, policyRef, writeCatalog, writeCatalogRef, createCaslProvider());
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.compiled;
};
const compiled = compileWith();

const principal = (id, roles) => ({ id, kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles, accessEpoch: 'e1' });
const RESOURCE = Object.freeze({ type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', attributes: { ownerId: 'u-emp', restricted: false, status: 'open', priority: 2 } });
const decideOn = (c, who, roles, action, resource = RESOURCE) => authorize(c, { principal: principal(who, roles), resource, action, expectedAccessEpoch: 'e1' });
const agentUpdate = decideOn(compiled, 'u-agent', ['agent'], 'update');
const agentRead = decideOn(compiled, 'u-agent', ['agent'], 'read');
const employeeUpdate = decideOn(compiled, 'u-emp', ['employee'], 'update');
const adminEscalate = decideOn(compiled, 'u-admin', ['admin'], 'escalate');

const target = (action = 'update', o = {}) => ({ type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', action, ...o });
const changesOf = (r) => {
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.changes;
};
const refused = (r, reasonCode, msg) => assert.deepEqual({ ...r }, { status: 'error', reasonCode }, msg);

test('setup: the decisions are the allows the cases assume', () => {
  assert.deepEqual([agentUpdate.outcome, agentRead.outcome, employeeUpdate.outcome, adminEscalate.outcome], ['allow', 'allow', 'allow', 'allow']);
  assert.deepEqual(agentUpdate.fields, ['title', 'status', 'priority', 'escalated']);
  assert.deepEqual(employeeUpdate.fields, ['title']);
  assert.deepEqual(adminEscalate.fields, ['escalated', 'priority']);
  assert.deepEqual(WRITE_ERROR_CODES, ['NOT_ALLOWED', 'BINDING_MISMATCH', 'INVALID_TARGET', 'INVALID_INPUT', 'UNKNOWN_FIELD', 'FIELD_NOT_ALLOWED', 'INVALID_VALUE']);
  assert.ok(Object.isFrozen(WRITE_ERROR_CODES));
});

test('D04: the allowed changes, in the action order, as a new frozen null-prototype object of primitives', () => {
  const input = { escalated: true, status: 'closed', priority: -0 };
  const r = validateWrite(compiled, agentUpdate, target(), input);
  assert.ok(Object.isFrozen(r));
  const changes = changesOf(r);
  assert.deepEqual(Object.keys(changes), ['status', 'priority', 'escalated']);
  assert.equal(JSON.stringify(changes), '{"status":"closed","priority":0,"escalated":true}');
  assert.ok(Object.is(changes.priority, 0));
  assert.equal(Object.getPrototypeOf(changes), null);
  assert.ok(Object.isFrozen(changes));
  input.status = 'changed later';
  assert.equal(changes.status, 'closed');
  // A partial update: any non-empty subset of the allowed fields; parsed JSON is accepted as is.
  assert.deepEqual({ ...changesOf(validateWrite(compiled, employeeUpdate, target(), JSON.parse('{"title":"Printer fixed \\u00e9\\ud83d\\ude00"}'))) }, { title: 'Printer fixed é😀' });
  assert.deepEqual({ ...changesOf(validateWrite(compiled, adminEscalate, target('escalate'), Object.assign(Object.create(null), { priority: 1 }))) }, { priority: 1 });
});

test('D04: a read allow never stands for a write, and an allow of one write action never for another', () => {
  // The agent may read title and status, but a read decision cannot validate their write.
  for (const action of ['read', 'update']) refused(validateWrite(compiled, agentRead, target(action), { status: 'closed' }), 'BINDING_MISMATCH', action);
  // The escalate allow names escalated and priority, which update also accepts: still another action.
  refused(validateWrite(compiled, adminEscalate, target('update'), { priority: 1 }), 'BINDING_MISMATCH');
  refused(validateWrite(compiled, agentUpdate, target('escalate'), { priority: 1 }), 'BINDING_MISMATCH');
  // A field of the type that this action does not accept.
  refused(validateWrite(compiled, adminEscalate, target('escalate'), { title: 'x' }), 'FIELD_NOT_ALLOWED');
});

test('D04: an unknown key rejects the whole input, even beside valid changes', () => {
  for (const key of ['bogus', 'ownerId', 'restricted', 'constructor', 'toJSON', 'hasOwnProperty', 'Title', 'title ']) {
    refused(validateWrite(compiled, agentUpdate, target(), { status: 'closed', [key]: 'x' }), 'UNKNOWN_FIELD', key);
  }
  refused(validateWrite(compiled, agentUpdate, target(), JSON.parse('{"status":"closed","__proto__":{"title":"x"}}')), 'UNKNOWN_FIELD');
});

test('D04/INV-08: a field the decision does not allow rejects the whole input: hard-prohibited, read-only, identifier, not granted', () => {
  for (const key of ['secretKey', 'internalNote', 'id']) {
    refused(validateWrite(compiled, agentUpdate, target(), { status: 'closed', [key]: 'x' }), 'FIELD_NOT_ALLOWED', key);
  }
  // The employee may retitle their own ticket, nothing else that update accepts.
  for (const [key, value] of [['status', 'closed'], ['priority', 1], ['escalated', true]]) {
    refused(validateWrite(compiled, employeeUpdate, target(), { title: 'x', [key]: value }), 'FIELD_NOT_ALLOWED', key);
  }
});

test('D04: the reason does not depend on the order of the keys (unknown, then not allowed, then the value)', () => {
  const cases = [
    [{ secretKey: 'k', bogus: 'x' }, 'UNKNOWN_FIELD'],
    [{ priority: 'high', bogus: 'x' }, 'UNKNOWN_FIELD'],
    [{ priority: 'high', secretKey: 'k' }, 'FIELD_NOT_ALLOWED'],
    [{ priority: 'high', status: 1 }, 'INVALID_VALUE'],
  ];
  for (const [input, reason] of cases) {
    const reversed = Object.fromEntries(Object.entries(input).reverse());
    refused(validateWrite(compiled, agentUpdate, target(), input), reason, JSON.stringify(input));
    refused(validateWrite(compiled, agentUpdate, target(), reversed), reason, JSON.stringify(reversed));
  }
});

test('D04: each value has its catalog type; no null, no conversion, no ill-formed string', () => {
  const bad = [
    ['title', null], ['title', 1], ['title', true], ['title', 'x\uD800'], ['title', '\uDC00'], ['title', ['x']], ['title', { v: 'x' }],
    ['priority', '1'], ['priority', 1.5], ['priority', 2 ** 53], ['priority', NaN], ['priority', Infinity], ['priority', null], ['priority', true], ['priority', 1n],
    ['escalated', 'true'], ['escalated', 1], ['escalated', null], ['escalated', undefined],
  ];
  for (const [key, value] of bad) refused(validateWrite(compiled, agentUpdate, target(), { [key]: value }), 'INVALID_VALUE', `${key}=${String(value)}`);
  assert.equal(changesOf(validateWrite(compiled, agentUpdate, target(), { priority: Number.MIN_SAFE_INTEGER })).priority, Number.MIN_SAFE_INTEGER);
  assert.equal(changesOf(validateWrite(compiled, agentUpdate, target(), { title: '' })).title, '');
});

test('D04: the input is a non-empty plain record of own data properties; accessors are never called', () => {
  let called = false;
  const getter = Object.defineProperty({}, 'title', { enumerable: true, get: () => { called = true; return 'x'; } });
  const hidden = Object.defineProperty({}, 'title', { enumerable: false, value: 'x' });
  class Dto { constructor() { this.title = 'x'; } }
  const { proxy, revoke } = Proxy.revocable({ title: 'x' }, {});
  revoke();
  const tooMany = Object.fromEntries(['title', 'status', 'priority', 'escalated', 'a', 'b', 'c', 'd'].map((k) => [k, 'x']));
  const inputs = [
    ['empty', {}], ['null', null], ['undefined', undefined], ['string', '{"title":"x"}'], ['array', ['x']], ['map', new Map([['title', 'x']])],
    ['class instance', new Dto()], ['inherited', Object.create({ title: 'x' })], ['getter', getter], ['non-enumerable', hidden],
    ['symbol key', { title: 'x', [Symbol('s')]: 1 }], ['revoked proxy', proxy], ['more keys than the type has fields', tooMany],
  ];
  for (const [name, input] of inputs) refused(validateWrite(compiled, agentUpdate, target(), input), 'INVALID_INPUT', name);
  assert.equal(called, false);
});

test('the target is the resource version the decision was made for; a malformed target is the host\'s error', () => {
  for (const [key, value] of [['id', 't-2'], ['version', '8'], ['tenantId', 'org-b'], ['type', 'Project']]) {
    refused(validateWrite(compiled, agentUpdate, target('update', { [key]: value }), { status: 'closed' }), 'BINDING_MISMATCH', key);
  }
  const { action: _a, ...noAction } = target();
  for (const [name, t] of [
    ['missing action', noAction], ['extra key', { ...target(), extra: 'x' }], ['number version', target('update', { version: 7 })], ['null', null],
    ['getter', Object.defineProperty({ ...noAction }, 'action', { enumerable: true, get: () => 'update' })],
  ]) {
    refused(validateWrite(compiled, agentUpdate, t, { status: 'closed' }), 'INVALID_TARGET', name);
  }
});

test('the decision: only an allow of this compiled policy, with the fields it was given', () => {
  const restricted = decideOn(compiled, 'u-agent', ['agent'], 'update', { ...RESOURCE, attributes: { ...RESOURCE.attributes, restricted: true } });
  assert.equal(restricted.outcome, 'deny');
  refused(validateWrite(compiled, restricted, target(), { status: 'closed' }), 'NOT_ALLOWED');
  const notOwner = decideOn(compiled, 'u-other', ['employee'], 'update');
  refused(validateWrite(compiled, notOwner, target(), { title: 'x' }), 'NOT_ALLOWED');
  refused(validateWrite(compiled, null, target(), { title: 'x' }), 'NOT_ALLOWED');
  // Fields widened by hand, repeated, or a decision of another compiled policy.
  refused(validateWrite(compiled, { ...agentUpdate, fields: [...agentUpdate.fields, 'secretKey'] }, target(), { secretKey: 'k' }), 'BINDING_MISMATCH');
  refused(validateWrite(compiled, { ...employeeUpdate, fields: ['title', 'title'] }, target(), { title: 'x' }), 'BINDING_MISMATCH');
  const other = compileWith({ ...writePolicyRef, digest: 'sha256:other' });
  refused(validateWrite(other, agentUpdate, target(), { status: 'closed' }), 'BINDING_MISMATCH');
});

test('writeSchemaOf: a closed, non-empty object of the write action\'s fields without hard-prohibited ones; Ajv agrees on these cases', () => {
  const schema = writeSchemaOf(compiled, 'Ticket', 'update');
  assert.deepEqual(schema, {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    properties: {
      title: { type: 'string' }, status: { type: 'string' }, priority: { type: 'integer', minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }, escalated: { type: 'boolean' },
    },
    required: [],
    minProperties: 1,
  });
  assert.ok(Object.isFrozen(schema) && Object.isFrozen(schema.properties) && Object.isFrozen(schema.properties.priority));
  assert.deepEqual(Object.keys(writeSchemaOf(compiled, 'Ticket', 'escalate').properties), ['escalated', 'priority']);
  for (const [type, action] of [['Ticket', 'read'], ['Ticket', 'delete'], ['Project', 'update']]) assert.equal(writeSchemaOf(compiled, type, action), undefined, action);
  const validate = new Ajv2020({ strict: true }).compile(schema);
  for (const input of [{}, { secretKey: 'k' }, { bogus: 1 }, { priority: 1.5 }, { title: null }]) assert.equal(validate(input), false, JSON.stringify(input));
  assert.equal(validate({ title: 'x', priority: 2 }), true);
});
