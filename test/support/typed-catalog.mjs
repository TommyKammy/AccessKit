// A catalog and policy with every field type, a hard-prohibited field and a write action, for the
// projection tests (D1-01). Derived from the frozen example; synthetic names and values only.
import { catalog, policy } from './fixtures.mjs';

const ticket = catalog.resourceTypes[0];

export const typedCatalog = Object.freeze({
  ...structuredClone(catalog),
  id: 'typed-test-catalog',
  resourceTypes: [
    {
      ...structuredClone(ticket),
      fields: [
        { name: 'id', type: 'string' },
        { name: 'title', type: 'string' },
        { name: 'status', type: 'string' },
        { name: 'internalNote', type: 'string' },
        { name: 'priority', type: 'integer' },
        { name: 'escalated', type: 'boolean' },
        { name: 'secretKey', type: 'string' },
      ],
      hardProhibitedFields: ['secretKey'],
      actions: [
        { id: 'read', direction: 'read', fields: ['id', 'title', 'status', 'internalNote', 'priority', 'escalated', 'secretKey'] },
        { id: 'update', direction: 'write', fields: ['title', 'status'] },
      ],
    },
  ],
});

const human = ['human'];
export const typedPolicy = Object.freeze({
  ...structuredClone(policy),
  id: 'typed-test-policy',
  mandatoryDenies: [
    { id: 'deny-restricted', principalKinds: ['human', 'service'], roles: [], action: 'read', subjectType: 'Ticket', conditions: [{ field: 'restricted', op: 'eq', value: true }] },
  ],
  grants: [
    { id: 'g-emp', principalKinds: human, roles: ['employee'], action: 'read', subjectType: 'Ticket', conditions: [{ field: 'ownerId', op: 'eqPrincipalId' }], fields: ['id', 'title', 'status'] },
    { id: 'g-agent', principalKinds: human, roles: ['agent'], action: 'read', subjectType: 'Ticket', conditions: [], fields: ['escalated', 'priority', 'internalNote', 'status', 'title', 'id'] },
    { id: 'g-agent-update', principalKinds: human, roles: ['agent'], action: 'update', subjectType: 'Ticket', conditions: [], fields: ['title', 'status'] },
  ],
});

export const typedPolicyRef = Object.freeze({ id: typedPolicy.id, revision: typedPolicy.revision, digest: 'sha256:typed-policy', semanticsVersion: 'strict/1' });
export const typedCatalogRef = Object.freeze({ id: typedCatalog.id, revision: typedCatalog.revision, digest: 'sha256:typed-catalog' });
