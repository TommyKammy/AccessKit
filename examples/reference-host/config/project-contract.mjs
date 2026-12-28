// Build input only. The host owns the roles, conditions and maximum grants.
// The historical classification is exercised only in isolated tests.
import { Type } from '@sinclair/typebox';
import { akField, defineResourceContract } from '@accesskit-js/contract';

export function projectDefinition(billing = 'RESTRICTED') {
  if (!['INTERNAL', 'RESTRICTED'].includes(billing)) throw new TypeError('Unknown Project classification');
  const revision = billing === 'INTERNAL' ? 1 : 2;
  const definition = defineResourceContract({
    name: 'Project', version: 'project/' + revision, tenantColumn: 'tenant_id', versionColumn: 'version',
    fieldMappings: ['id', 'name', 'contact_email', 'billing_code'].map(id => ({ path: id, id, column: id })),
    readSchema: Type.Object({
      id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
      name: akField(Type.String({ minLength: 1, maxLength: 80 }),
        { sensitivity: 'INTERNAL', writable: true, freeText: true }),
      contact_email: akField(Type.String(), { sensitivity: 'PII', mask: 'mask_email' }),
      billing_code: akField(Type.String(), { sensitivity: billing, writable: billing === 'INTERNAL' }),
    }, { additionalProperties: false }),
  });
  const { name, readFields, writeFields, catalogFields, readProtection, publicSchemas } = definition;
  const actions = [
    { id: 'read', direction: 'read', fields: readFields },
    { id: 'update', direction: 'write', fields: writeFields },
  ];
  const catalog = {
    catalogVersion: 1, id: 'projects', revision, roles: [{ id: 'agent' }, { id: 'manager' }],
    resourceTypes: [{ type: name, attributes: [{ name: 'ownerId', type: 'string' },
      { name: 'archived', type: 'boolean' }], fields: catalogFields, hardProhibitedFields: [], actions }],
  };
  const ceiling = { read: ['id', 'name', 'contact_email', 'billing_code'], update: ['name', 'billing_code'] };
  const policy = {
    schemaVersion: 1, semanticsVersion: 'strict/1', id: 'project-access', tenantId: 'org-a', revision,
    mandatoryDenies: actions.map(({ id }) => ({
      id: 'archived-' + id, action: id, subjectType: name, principalKinds: ['human', 'service'], roles: [],
      conditions: [{ field: 'archived', op: 'eq', value: true }],
    })),
    grants: actions.flatMap(({ id, fields }) => ['agent', 'manager'].map(role => ({
      id: role + '-' + id, action: id, subjectType: name, principalKinds: ['human'], roles: [role],
      conditions: role === 'agent' ? [{ field: 'ownerId', op: 'eqPrincipalId' }] : [],
      fields: ceiling[id].filter(field => fields.includes(field)),
    }))),
  };
  return { readProtection, catalog, policy, publicSchemas };
}
