// DEL-07. Private Case policy for separately issued DL and DL2. The service's
// autonomous reporting role has no grant for any of these delegated operations.
import { createHash } from 'node:crypto';
import { compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { canonical } from '../../src/operation.mjs';

const actions = ['read', 'list', 'search', 'count', 'aggregate'];
const catalog = {
  catalogVersion: 1, id: 'caseList', revision: 1,
  roles: [...actions, 'details', 'report'].map(id => ({ id })),
  resourceTypes: [{
    type: 'Case',
    attributes: [{ name: 'owner', type: 'string' }, { name: 'worker', type: 'string' },
      { name: 'humanBlocked', type: 'boolean' }, { name: 'serviceBlocked', type: 'boolean' }],
    fields: ['title', 'contact', 'memo'].map(name => ({ name, type: 'string' })),
    hardProhibitedFields: [],
    actions: actions.map(id => ({ id, direction: 'read', fields: id === 'read' ? ['title', 'contact', 'memo'] : ['title'] })),
  }],
};
const policy = {
  schemaVersion: 1, semanticsVersion: 'strict/1', id: 'delegatedCases', revision: 1,
  tenantId: 'T', grants: [], mandatoryDenies: [],
};
for (const action of actions) {
  for (const kind of ['human', 'service']) {
    const common = { principalKinds: [kind], subjectType: 'Case', action };
    const conditions = [{ field: kind === 'human' ? 'owner' : 'worker', op: 'eqPrincipalId' }];
    policy.mandatoryDenies.push({ ...common, id: kind + action + 'Deny', roles: [],
      conditions: [{ field: kind + 'Blocked', op: 'eq', value: true }] });
    policy.grants.push({ ...common, id: kind + action, roles: [action], fields: ['title'], conditions });
    if (action === 'read') policy.grants.push({
      ...common, id: kind + 'Details', roles: ['details'], conditions,
      fields: kind === 'human' ? ['title', 'contact', 'memo'] : ['title', 'contact'],
    });
  }
}

const ref = doc => ({ id: doc.id, revision: doc.revision,
  digest: 'sha256:' + createHash('sha256').update(canonical(doc)).digest('hex') });
export function compileListPolicy(provider = createCaslProvider()) {
  const built = compilePolicy(policy, { ...ref(policy), semanticsVersion: 'strict/1' }, catalog, ref(catalog), provider);
  if (built.status !== 'ok') throw new TypeError('Invalid delegated list policy');
  return built.compiled;
}
