// Synthetic, in-memory example. The host supplies the trusted policy, identity and row.
import { Type } from '@sinclair/typebox';
import { akField, defineResourceContract } from '@accesskit-js/contract';
import { authorize, compilePolicy, type CatalogDefinition, type PolicyDefinition } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { compileProtectionProfile, protectRead } from '@accesskit-js/protector-json';

const contact = defineResourceContract({
  name: 'Contact', version: '1', tenantColumn: 'tenant_id', versionColumn: 'revision',
  readSchema: Type.Object({
    email: akField(Type.String(), { sensitivity: 'PII', mask: 'mask_email' }),
    note: akField(Type.String(), { sensitivity: 'RESTRICTED' }),
  }),
  fieldMappings: [
    { id: 'email', path: 'email', column: 'email' },
    { id: 'note', path: 'note', column: 'note' },
  ],
});

// The catalog comes from the contract. Only the email field is granted.
const catalog: CatalogDefinition = {
  id: 'contacts', catalogVersion: 1, revision: 1, roles: [{ id: 'agent' }],
  resourceTypes: [{
    type: contact.name, fields: contact.catalogFields, attributes: [], hardProhibitedFields: [],
    actions: [{ id: 'read', direction: 'read', fields: contact.readFields }],
  }],
};

export function createReader(grantedFields: readonly string[]) {
  const policy: PolicyDefinition = {
    id: 'read-contacts', tenantId: 'org-a', revision: 1, schemaVersion: 1, semanticsVersion: 'strict/1',
    mandatoryDenies: [],
    grants: [{
      id: 'contact-reader', principalKinds: ['human'], roles: ['agent'], action: 'read',
      subjectType: contact.name, conditions: [], fields: grantedFields,
    }],
  };
  // Local example references only. A real host supplies verified policy and catalog revisions.
  const result = compilePolicy(policy,
    { id: policy.id, revision: 1, digest: 'sha256:demo-policy', semanticsVersion: 'strict/1' },
    catalog, { id: catalog.id, revision: 1, digest: 'sha256:demo-catalog' }, createCaslProvider());
  if (result.status !== 'ok') throw new Error('POLICY_SETUP_FAILED');
  const { compiled } = result;
  const profile = compileProtectionProfile(compiled, {
    profileId: 'contacts', revision: 1, resourceType: contact.name, action: 'read', rules: [],
  }, { structured: { version: contact.version, contract: contact.readProtection } });
  if (profile.status !== 'ok') throw new Error('PROTECTION_SETUP_FAILED');
  const { protection } = profile;

  const principal = {
    id: 'reader', tenantId: 'org-a', kind: 'human' as const, roles: ['agent'],
    active: true, membershipActive: true, accessEpoch: '1',
  };
  return function readContact(tenantId: string) {
    const resource = { type: contact.name, id: 'contact', version: '1', tenantId, attributes: {} };
    const decision = authorize(compiled, { principal, resource, action: 'read', expectedAccessEpoch: '1' });
    if (decision.outcome === 'deny') return undefined;
    if (decision.outcome !== 'allow') throw new Error('AUTHORIZATION_FAILED');

    const values = { email: 'alex@example.test', note: 'internal note' };
    const output = protectRead(protection, decision, {
      type: resource.type, id: resource.id, version: resource.version, tenantId, values,
    });
    if (output.status !== 'protected') throw new Error('PROTECTION_FAILED');
    return output.response.copyBytes();
  };
}
