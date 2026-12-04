// A catalog and policy with two write actions of every field type, for the write DTO tests (D1-03).
// `update` lists a hard-prohibited field (the catalog may; no grant can). Derived from the typed
// test catalog; synthetic names and values only.
import { typedCatalog, typedPolicy } from './typed-catalog.mjs';

const ticket = typedCatalog.resourceTypes[0];

export const writeCatalog = Object.freeze({
  ...structuredClone(typedCatalog),
  id: 'write-test-catalog',
  resourceTypes: [
    {
      ...structuredClone(ticket),
      actions: [
        { id: 'read', direction: 'read', fields: ['id', 'title', 'status', 'internalNote', 'priority', 'escalated', 'secretKey'] },
        { id: 'update', direction: 'write', fields: ['title', 'status', 'priority', 'escalated', 'secretKey'] },
        { id: 'escalate', direction: 'write', fields: ['escalated', 'priority'] },
      ],
    },
  ],
});

const human = ['human'];
export const writePolicy = Object.freeze({
  ...structuredClone(typedPolicy),
  id: 'write-test-policy',
  mandatoryDenies: [
    { id: 'deny-restricted-update', principalKinds: ['human', 'service'], roles: [], action: 'update', subjectType: 'Ticket', conditions: [{ field: 'restricted', op: 'eq', value: true }] },
  ],
  grants: [
    { id: 'g-agent', principalKinds: human, roles: ['agent'], action: 'read', subjectType: 'Ticket', conditions: [], fields: ['id', 'title', 'status', 'internalNote', 'priority', 'escalated'] },
    { id: 'g-agent-update', principalKinds: human, roles: ['agent'], action: 'update', subjectType: 'Ticket', conditions: [], fields: ['status', 'title', 'escalated', 'priority'] },
    { id: 'g-emp-update', principalKinds: human, roles: ['employee'], action: 'update', subjectType: 'Ticket', conditions: [{ field: 'ownerId', op: 'eqPrincipalId' }], fields: ['title'] },
    { id: 'g-admin-escalate', principalKinds: human, roles: ['admin'], action: 'escalate', subjectType: 'Ticket', conditions: [], fields: ['escalated', 'priority'] },
  ],
});

export const writePolicyRef = Object.freeze({ id: writePolicy.id, revision: writePolicy.revision, digest: 'sha256:write-policy', semanticsVersion: 'strict/1' });
export const writeCatalogRef = Object.freeze({ id: writeCatalog.id, revision: writeCatalog.revision, digest: 'sha256:write-catalog' });
