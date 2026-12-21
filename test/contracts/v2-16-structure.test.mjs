// ADR-069 proposal. This independent, fixture-specific model consumes synthetic JSON only.
// It uses real field decisions but never mints a ProtectedResponse or imports a production projector.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Ajv from 'ajv';
import masks from './v2-16-masks.json' with { type: 'json' };
import { Type } from '@sinclair/typebox';
import { compilePolicy, authorize } from '@accesskit/core';
import { createCaslProvider } from '@accesskit/provider-casl';
import { Value } from '@sinclair/typebox/value';
import { akField, defineResourceContract } from '@accesskit/contract';

const contact = defineResourceContract({
  name: 'Contact', version: '1', tenantColumn: 'tenant_id', versionColumn: 'revision',
  readSchema: Type.Object({
    entries: Type.Array(Type.Object({
      body: akField(Type.String(), { sensitivity: 'INTERNAL', freeText: true }),
      email: Type.Optional(akField(Type.String(), { sensitivity: 'PII', mask: 'mask_email' })),
      phone: Type.Optional(akField(Type.String(), { sensitivity: 'PII', mask: 'mask_phone_last4' })),
      name: akField(Type.String(), { sensitivity: 'PII' }),
      note: akField(Type.String(), { sensitivity: 'RESTRICTED' }),
    })),
    tags: Type.Array(akField(Type.String(), { sensitivity: 'INTERNAL', freeText: true })),
    flags: Type.Object({ ready: akField(Type.Boolean(), { sensitivity: 'PUBLIC' }) }),
  }),
  fieldMappings: [
    ...['body', 'email', 'phone', 'name', 'note'].map(id => ({ id, path: 'entries[].' + id, column: 'contacts' })),
    { id: 'tag', path: 'tags[]', column: 'labels' },
    { id: 'ready', path: 'flags.ready', column: 'flags' },
  ],
});

const row = () => ({
  entries: [
    { body: 'first', email: 'alex@example.test', phone: '555-123-4567', name: 'One', note: 'hidden' },
    { body: 'second', name: 'Two', note: 'hidden' },
  ],
  tags: ['third', 'last'], flags: { ready: false },
});
const all = ['body', 'email', 'phone', 'name', 'tag', 'ready'];

// Exercise actual catalog and policy compilation independently of the proposed projector.
function compile(fields) {
  const catalog = {
    id: 'contacts', catalogVersion: 1, revision: 1, roles: [{ id: 'agent' }],
    resourceTypes: [{
      type: contact.name, fields: contact.catalogFields, attributes: [], hardProhibitedFields: [],
      actions: [{ id: 'read', direction: 'read', fields: contact.readFields }],
    }],
  };
  const policy = {
    id: 'read-contacts', revision: 1, tenantId: 'org-a', schemaVersion: 1, semanticsVersion: 'strict/1',
    mandatoryDenies: [],
    grants: [{ id: 'read-fields', principalKinds: ['human'], roles: ['agent'], action: 'read',
      subjectType: contact.name, conditions: [], fields }],
  };
  return compilePolicy(policy, { id: policy.id, revision: 1, digest: 'sha256:contacts-read', semanticsVersion: 'strict/1' },
    catalog, { id: catalog.id, revision: 1, digest: 'sha256:contacts' }, createCaslProvider());
}

// Expected strings are test vectors shared with the isolated comparison, not a mask implementation.
function expectedMask(key, input) {
  const strategy = contact.index['entries[].' + key].meta.mask;
  const match = masks.find(([name, value]) => name === strategy && input === value);
  assert.ok(match, 'Missing fixture for ' + key);
  return match[2];
}

// Hand-written projection for the synthetic Contact fixture only.
async function example(input, grants, inspect) {
  const compiled = compile(grants);
  if (compiled.status !== 'ok') return undefined;
  const decision = authorize(compiled.compiled, {
    principal: { id: 'user', tenantId: 'org-a', kind: 'human', roles: ['agent'],
      active: true, membershipActive: true, accessEpoch: '1' },
    resource: { type: 'Contact', id: 'one', version: '1', tenantId: 'org-a', attributes: {} },
    action: 'read', expectedAccessEpoch: '1',
  });
  if (decision.outcome !== 'allow') return undefined;
  const data = structuredClone(input);
  if (!Value.Check(contact.readSchema, data)) return undefined;
  const allowed = id => decision.fields.includes(id);
  const fields = [];
  const output = {};
  if (['body', 'name', 'phone', 'email'].some(allowed)) {
    output.entries = data.entries.map(item => {
      const entry = {};
      if (allowed('body')) {
        fields.push(item.body);
        entry.body = item.body;
      }
      if (allowed('email') && item.email !== undefined) {
        entry.email = expectedMask('email', item.email);
      }
      if (allowed('phone') && item.phone !== undefined) {
        entry.phone = expectedMask('phone', item.phone);
      }
      if (allowed('name')) entry.name = expectedMask('name', item.name);
      return entry;
    });
  }
  if (allowed('tag')) {
    fields.push(...data.tags);
    output.tags = data.tags;
  }
  if (allowed('ready')) output.flags = { ready: data.flags.ready };
  try {
    for (const text of fields) if (await inspect?.(text) !== true) return undefined;
  } catch {
    return undefined;
  }
  return output;
}

test('V2-16 proposal: the generated leaf IDs, masks and mandatory inspections match the independent table', async () => {
  assert.deepEqual(contact.readFields, all);
  assert.equal(compile(all).status, 'ok');
  for (const id of ['entries', 'note', 'unknown']) assert.notEqual(compile([id]).status, 'ok');
  assert.deepEqual(Object.values(contact.index).map(f => [f.path, f.meta.mask, f.meta.freeText]), [
    ['entries[].body', 'none', true], ['entries[].email', 'mask_email', false],
    ['entries[].phone', 'mask_phone_last4', false], ['entries[].name', 'redact_fixed', false],
    ['entries[].note', 'remove', false], ['tags[]', 'none', true], ['flags.ready', 'none', false],
  ]);
  const calls = [];
  const source = row();
  const pending = example(source, all, text => { calls.push(text); return true; });
  source.entries[1].body = 'changed';
  source.tags[1] = 'changed';
  const output = await pending;
  const validate = new Ajv().compile(contact.publicSchemas.read);
  assert.ok(validate(output));
  assert.equal(validate(row()), false);
  assert.deepEqual(calls, ['first', 'second', 'third', 'last']);
  assert.deepEqual(output, {
    entries: [
      { body: 'first', email: 'a***@example.test', phone: '***-****-4567', name: '***' },
      { body: 'second', name: '***' },
    ],
    tags: ['third', 'last'], flags: { ready: false },
  });
});

test('V2-16 proposal: each element excludes denied leaves, no parent or hidden grant, empty arrays survive', async () => {
  const calls = [];
  const inspect = text => { calls.push(text); return true; };
  assert.deepEqual(await example(row(), ['name', 'ready'], inspect),
    { entries: [{ name: '***' }, { name: '***' }], flags: { ready: false } });
  for (const id of ['entries', 'note', 'unknown']) assert.equal(await example(row(), [id], inspect), undefined);
  const short = row();
  short.entries[0].email = 'a@example.test';
  short.entries[0].phone = '123';
  assert.deepEqual(await example(short, ['email', 'phone'], inspect), { entries: [{ email: '***', phone: '***' }, {}] });
  const empty = { entries: [], tags: [], flags: { ready: true } };
  assert.deepEqual(await example(empty, all, inspect), empty);
  assert.deepEqual(calls, []);
});

test('V2-16 proposal: invalid last element refuses the entire input before inspection', async () => {
  for (const change of [
    r => { delete r.entries[1].body; }, r => { delete r.entries[1].note; },
    r => { r.entries[1].extra = 0; }, r => { r.entries[1].phone = null; },
    r => { r.tags[1] = 1; }, r => { delete r.tags[1]; }, r => { r.flags.extra = false; },
  ]) {
    const source = row();
    change(source);
    let calls = 0;
    assert.equal(await example(source, all, () => { calls++; return true; }), undefined);
    assert.equal(calls, 0);
  }
});

test('V2-16 proposal: missing inspection, refusal or failure on the final element yields no candidate', async () => {
  for (const inspect of [undefined, text => text !== 'last', text => {
    if (text === 'last') throw new Error('unavailable');
    return true;
  }]) assert.equal(await example(row(), all, inspect), undefined);
});
