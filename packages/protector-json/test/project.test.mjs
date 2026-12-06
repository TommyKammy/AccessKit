// projectRead and outputSchemaOf (D1-01; acceptance D01, D02; INV-09). Unit cases over a catalog
// with every field type, a hard-prohibited field and a write action (test/support/typed-catalog.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { authorize, compilePolicy } from '@accesskit/core';
import { createCaslProvider } from '@accesskit/provider-casl';
import * as protector from '@accesskit/protector-json';
import { outputSchemaOf, projectRead } from '@accesskit/protector-json';
import { typedCatalog, typedCatalogRef, typedPolicy, typedPolicyRef } from '../../../test/support/typed-catalog.mjs';

const compile = (policyRef = typedPolicyRef) => {
  const r = compilePolicy(typedPolicy, policyRef, typedCatalog, typedCatalogRef, createCaslProvider());
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.compiled;
};
const compiled = compile();

const principal = (id, roles) => ({ id, kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles, accessEpoch: 'e1' });
const RESOURCE = Object.freeze({ type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', attributes: { ownerId: 'u-emp', restricted: false, status: 'open', priority: 2 } });
const decide = (who, roles, action = 'read', resource = RESOURCE) =>
  authorize(compiled, { principal: principal(who, roles), resource, action, expectedAccessEpoch: 'e1' });

const VALUES = Object.freeze({
  id: 't-1', title: 'Printer on fire', status: 'open', internalNote: 'NOTE-SECRET', priority: 2, escalated: false, secretKey: 'KEY-SECRET',
});
const source = (values = VALUES, o = {}) => ({ type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', values: { ...values }, ...o });

const agent = decide('u-agent', ['agent']);
const employee = decide('u-emp', ['employee']);
assert.equal(agent.outcome, 'allow');
assert.equal(employee.outcome, 'allow');

const ok = (r) => {
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.dto;
};
const err = (r, reasonCode, msg) => assert.deepEqual({ ...r }, { status: 'error', reasonCode }, msg);

test('exports: projection (D1-01), protection (D1-02) and write validation (D1-03), with the closed lists of reason codes', () => {
  assert.deepEqual(Object.keys(protector).sort(), [
    'MAX_DETECTOR_VERSIONS', 'MAX_MASK_LENGTH', 'MAX_OUTPUT_BYTES', 'PROFILE_ERROR_DETAILS', 'PROJECTION_ERROR_CODES', 'PROTECTION_ERROR_CODES',
    'WRITE_ERROR_CODES', 'compileProtectionProfile', 'draftRead', 'outputSchemaOf', 'projectRead', 'protectRead', 'protectedSchemaOf', 'sealDraft', 'validateWrite', 'writeSchemaOf',
  ]);
  assert.deepEqual(protector.PROJECTION_ERROR_CODES, ['NOT_ALLOWED', 'BINDING_MISMATCH', 'INVALID_SOURCE']);
  assert.ok(Object.isFrozen(protector.PROJECTION_ERROR_CODES));
});

test('D01: exactly the allowed fields, in the action order, as a new frozen null-prototype object', () => {
  const dto = ok(projectRead(compiled, employee, source()));
  assert.deepEqual(Object.keys(dto), ['id', 'title', 'status']);
  assert.equal(JSON.stringify(dto), '{"id":"t-1","title":"Printer on fire","status":"open"}');
  assert.equal(Object.getPrototypeOf(dto), null);
  assert.ok(Object.isFrozen(dto));

  // The grant lists its fields in another order; the output follows the catalog action.
  const full = ok(projectRead(compiled, agent, source()));
  assert.deepEqual(Object.keys(full), ['id', 'title', 'status', 'internalNote', 'priority', 'escalated']);
  assert.equal(full.priority, 2);
  assert.equal(full.escalated, false);
  // Even a decision listing its fields in another order gives the catalog action order.
  const reversed = ok(projectRead(compiled, { ...agent, fields: [...agent.fields].reverse() }, source()));
  assert.deepEqual(Object.keys(reversed), Object.keys(full));
  // Hard-prohibited: never output, even though the catalog action lists it and the source has it.
  assert.ok(!('secretKey' in full));
  assert.doesNotMatch(JSON.stringify(full), /KEY-SECRET/);
});

test('D01: a field that is not allowed is not output, not as a key, not as a placeholder', () => {
  const text = JSON.stringify(ok(projectRead(compiled, employee, source())));
  assert.doesNotMatch(text, /internalNote|NOTE-SECRET|priority|escalated|secretKey|null/);
});

test('an allowed field the source does not have is left out (no default is inserted)', () => {
  const { title, internalNote, ...rest } = VALUES;
  void title;
  void internalNote;
  assert.deepEqual(Object.keys(ok(projectRead(compiled, agent, source(rest)))), ['id', 'status', 'priority', 'escalated']);
  assert.deepEqual(Object.keys(ok(projectRead(compiled, agent, source({})))), []);
});

test('values are copied as primitives; -0 becomes 0; the source is not changed', () => {
  const src = source({ ...VALUES, priority: -0 });
  const before = structuredClone(src);
  const dto = ok(projectRead(compiled, agent, src));
  assert.ok(Object.is(dto.priority, 0));
  assert.deepEqual(src, before);
  assert.notEqual(dto, src.values);
  assert.equal(ok(projectRead(compiled, agent, source({ ...VALUES, title: 'Smile \u{1F600} あ' }))).title, 'Smile \u{1F600} あ');
});

test('NOT_ALLOWED: deny, error, and anything that is not an allow decision', () => {
  err(projectRead(compiled, decide('u-emp', ['employee'], 'read', { ...RESOURCE, attributes: { ...RESOURCE.attributes, ownerId: 'u-other' } }), source()), 'NOT_ALLOWED');
  err(projectRead(compiled, decide('u-agent', ['agent'], 'read', { ...RESOURCE, attributes: { ...RESOURCE.attributes, restricted: true } }), source()), 'NOT_ALLOWED');
  err(projectRead(compiled, decide('u-agent', ['agent'], 'delete'), source()), 'NOT_ALLOWED'); // error / INVALID_INPUT
  for (const d of [undefined, null, 'allow', {}, { outcome: 'allow' }, { ...agent, fields: 'id' }, { ...agent, evidence: undefined }, { ...agent, evidence: { ...agent.evidence, outcome: 'deny' } }]) {
    err(projectRead(compiled, d, source()), 'NOT_ALLOWED', JSON.stringify(d));
  }
});

test('BINDING_MISMATCH: the source is another resource, version or tenant than the decision', () => {
  for (const o of [{ id: 't-2' }, { version: '8' }, { version: 7 }, { tenantId: 'org-b' }, { type: 'Project' }]) {
    err(projectRead(compiled, agent, source(VALUES, o)), 'BINDING_MISMATCH', JSON.stringify(o));
  }
});

test('BINDING_MISMATCH: the decision does not belong to this compiled policy or is not a read', () => {
  const other = compile({ ...typedPolicyRef, digest: 'sha256:another-revision' });
  err(projectRead(other, agent, source()), 'BINDING_MISMATCH');
  err(projectRead({ ...compiled }, agent, source()), 'BINDING_MISMATCH'); // not from compilePolicy
  const update = decide('u-agent', ['agent'], 'update');
  assert.equal(update.outcome, 'allow');
  err(projectRead(compiled, update, source()), 'BINDING_MISMATCH'); // write fields are not disclosure
  const tamper = (fields) => ({ ...agent, fields });
  for (const fields of [['secretKey'], ['id', 'ownerId'], ['id', 'id'], [1], ['id', 'title', 'status', 'internalNote', 'priority', 'escalated', 'x']]) {
    err(projectRead(compiled, tamper(fields), source()), 'BINDING_MISMATCH', JSON.stringify(fields));
  }
  const ev = (o) => ({ ...agent, evidence: { ...agent.evidence, ...o } });
  // Evidence and source agree with each other, but not with the compiled policy's tenant.
  err(projectRead(compiled, ev({ tenantId: 'org-b' }), source(VALUES, { tenantId: 'org-b' })), 'BINDING_MISMATCH');
  for (const o of [
    { policyRef: { ...agent.evidence.policyRef, revision: 2 } },
    { catalogRef: { ...agent.evidence.catalogRef, digest: 'sha256:x' } },
    { providerVersion: 'other' },
    { tenantId: 'org-b' },
    { action: 'update' },
    { resourceType: 'Project' },
  ]) {
    err(projectRead(compiled, ev(o), source()), 'BINDING_MISMATCH', JSON.stringify(o));
  }
});

test('D02: keys outside the catalog fields reject the whole response', () => {
  for (const extra of [{ ownerId: 'u-emp' }, { restricted: false }, { password: 'x' }, { Title: 'x' }]) {
    err(projectRead(compiled, agent, source({ ...VALUES, ...extra })), 'INVALID_SOURCE', JSON.stringify(extra));
    err(projectRead(compiled, employee, source({ ...VALUES, ...extra })), 'INVALID_SOURCE', JSON.stringify(extra));
  }
  for (const json of ['{"__proto__":{"x":1}}', '{"constructor":"x"}', '{"toString":"x"}']) {
    err(projectRead(compiled, agent, source({ ...VALUES, ...JSON.parse(json) })), 'INVALID_SOURCE', json);
    const values = JSON.parse(json);
    err(projectRead(compiled, agent, source(values, { values })), 'INVALID_SOURCE', json);
  }
});

test('D02: only plain records of own enumerable data properties; getters are never called', () => {
  let calls = 0;
  const getter = Object.defineProperty({ ...VALUES }, 'title', { get: () => { calls++; return 'x'; }, enumerable: true });
  const hidden = Object.defineProperty({ ...VALUES }, 'title', { value: 'x', enumerable: false });
  class Row { constructor() { Object.assign(this, VALUES); } }
  const cases = {
    getter, hidden, instance: new Row(), inherited: Object.create({ ...VALUES }), array: [VALUES], map: new Map(Object.entries(VALUES)),
    symbol: { ...VALUES, [Symbol('x')]: 1 }, smallSymbol: { title: 'x', [Symbol('x')]: 1 }, string: 'values', null: null,
  };
  for (const [name, values] of Object.entries(cases)) err(projectRead(compiled, agent, source(VALUES, { values })), 'INVALID_SOURCE', name);
  assert.equal(calls, 0);
  // A null-prototype record is a plain record.
  ok(projectRead(compiled, agent, source(VALUES, { values: Object.assign(Object.create(null), VALUES) })));
  // The source itself follows the same rule, with exactly its five keys.
  const { values: _v, ...head } = source();
  void _v;
  for (const s of [{ ...source(), extra: 1 }, head, Object.defineProperty(source(), 'id', { get: () => 't-1', enumerable: true }), null, 'source']) {
    err(projectRead(compiled, agent, s), 'INVALID_SOURCE');
  }
  // A revoked Proxy throws on every trap: an error result, never an exception.
  const { proxy, revoke } = Proxy.revocable({ ...VALUES }, {});
  revoke();
  err(projectRead(compiled, agent, source(VALUES, { values: proxy })), 'INVALID_SOURCE');
});

test('D02: an allowed value of the wrong type, a non-finite or unsafe number, or ill-formed Unicode rejects the whole response', () => {
  const bad = {
    title: [null, undefined, 1, true, {}, ['x'], 1n, 'x\uD800', '\uDC00x', 'a\uD83D'],
    priority: [null, '2', 1.5, Number.NaN, Infinity, -Infinity, 2 ** 53, -(2 ** 53), 1n, true, [2]],
    escalated: [null, 0, 1, 'false', {}, [false]],
  };
  for (const [field, list] of Object.entries(bad)) {
    for (const v of list) err(projectRead(compiled, agent, source({ ...VALUES, [field]: v })), 'INVALID_SOURCE', `${field}=${String(v)}`);
  }
  ok(projectRead(compiled, agent, source({ ...VALUES, priority: Number.MAX_SAFE_INTEGER })));
  ok(projectRead(compiled, agent, source({ ...VALUES, priority: Number.MIN_SAFE_INTEGER })));
});

test('a field that is not allowed is not read: its value does not matter, only its key', () => {
  const values = { ...VALUES, internalNote: 'x\uD800', priority: 1n, escalated: 'no' };
  assert.deepEqual(Object.keys(ok(projectRead(compiled, employee, source(values)))), ['id', 'title', 'status']);
  // Hard-prohibited values are never read either.
  ok(projectRead(compiled, agent, source({ ...VALUES, secretKey: {} })));
});

test('outputSchemaOf: a closed object of the disclosable fields, all optional, typed by the catalog', () => {
  const schema = outputSchemaOf(compiled, 'Ticket', 'read');
  assert.deepEqual(JSON.parse(JSON.stringify(schema)), {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { type: 'string' },
      title: { type: 'string' },
      status: { type: 'string' },
      internalNote: { type: 'string' },
      priority: { type: 'integer', minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
      escalated: { type: 'boolean' },
    },
    required: [],
  });
  for (const o of [schema, schema.properties, schema.required, ...Object.values(schema.properties)]) assert.ok(Object.isFrozen(o));
  assert.equal(outputSchemaOf(compiled, 'Ticket', 'update'), undefined); // write: D1-03
  assert.equal(outputSchemaOf(compiled, 'Ticket', 'delete'), undefined);
  assert.equal(outputSchemaOf(compiled, 'Project', 'read'), undefined);
  assert.equal(outputSchemaOf({ ...compiled }, 'Ticket', 'read'), undefined);
});

test('D02: every projection conforms to the output schema; the schema rejects what projection never emits', () => {
  const validate = new Ajv2020({ strict: true }).compile(outputSchemaOf(compiled, 'Ticket', 'read'));
  for (const d of [agent, employee]) assert.ok(validate(ok(projectRead(compiled, d, source()))), JSON.stringify(validate.errors));
  for (const bad of [{ secretKey: 'x' }, { ownerId: 'x' }, { priority: 1.5 }, { priority: 2 ** 53 }, { escalated: 'no' }, { title: null }]) {
    assert.equal(validate(bad), false, JSON.stringify(bad));
  }
});
