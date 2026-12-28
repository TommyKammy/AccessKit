// Run the same synthetic fixture against the workspace and the installed tarballs.
import assert from 'node:assert/strict';
import { Type } from '@sinclair/typebox';
import { akField, defineResourceContract } from '@accesskit-js/contract';
import { compilePolicy, authorize } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { compileProtectionProfile, protectRead } from '@accesskit-js/protector-json';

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

// Exercise actual catalog and policy compilation independently of the projector.
function compile(fields, definition = contact) {
  const catalog = {
    id: 'contacts', catalogVersion: 1, revision: 1, roles: [{ id: 'agent' }],
    resourceTypes: [{
      type: definition.name, fields: definition.catalogFields, attributes: [], hardProhibitedFields: [],
      actions: [{ id: 'read', direction: 'read', fields: definition.readFields },
        ...(definition.writeFields.length ? [{ id: 'update', direction: 'write', fields: definition.writeFields }] : [])],
    }],
  };
  const policy = {
    id: 'read-contacts', revision: 1, tenantId: 'org-a', schemaVersion: 1, semanticsVersion: 'strict/1',
    mandatoryDenies: [],
    grants: [{ id: 'read-fields', principalKinds: ['human'], roles: ['agent'], action: 'read',
      subjectType: definition.name, conditions: [], fields }],
  };
  return compilePolicy(policy, { id: policy.id, revision: 1, digest: 'sha256:contacts-read', semanticsVersion: 'strict/1' },
    catalog, { id: catalog.id, revision: 1, digest: 'sha256:contacts' }, createCaslProvider());
}

const principal = { id: 'user', tenantId: 'org-a', kind: 'human', roles: ['agent'],
  active: true, membershipActive: true, accessEpoch: '1' };
const resource = { type: 'Contact', id: 'one', version: '1', tenantId: 'org-a', attributes: {} };
const source = values => ({ type: 'Contact', id: 'one', version: '1', tenantId: 'org-a', values });
const profile = { profileId: 'contacts', revision: 1, resourceType: 'Contact', action: 'read', rules: [] };
const options = { structured: { version: '1', contract: contact.readProtection } };
const clean = (redactions = []) => ({ mask: '***', detectorVersions: ['text@1'], redactions, findingCount: redactions.length });
const decode = response => JSON.parse(new TextDecoder().decode(response.copyBytes()));
function prepare(grants = all, config = options, rules = profile) {
  const result = compile(grants);
  if (result.status !== 'ok') return;
  const { compiled } = result;
  const decision = authorize(compiled, { principal, resource, action: 'read', expectedAccessEpoch: '1' });
  const setup = compileProtectionProfile(compiled, rules, config);
  assert.equal(setup.status, 'ok', JSON.stringify(setup));
  return { compiled, decision, protection: setup.protection };
}

export { all, clean, compile, contact, decode, options, prepare, principal, profile, resource, row, source };

export async function checkStructuredConsumer() {
  const { protection, decision } = prepare();
  const input = source(row());
  const inspected = await protectRead(protection, decision, input, async fields => {
    assert.deepEqual(fields.map(f => f.field), ['entries[0].body', 'entries[1].body', 'tags[0]', 'tags[1]']);
    return clean([{ field: 'entries[1].body', ranges: [[0, 6]] }]);
  });
  assert.equal(inspected.status, 'protected');
  assert.deepEqual(decode(inspected.response), {
    entries: [
      { body: 'first', email: 'a***@example.test', phone: '***-****-4567', name: '***' },
      { body: '***', name: '***' },
    ],
    tags: ['third', 'last'], flags: { ready: false },
  });
  assert.equal(protectRead(protection, decision, input).reasonCode, 'INVALID_DETECTION');
  input.values.entries[1].unexpected = true;
  assert.equal(protectRead(protection, decision, input).reasonCode, 'INVALID_SOURCE');
}
