// DEL-06, private DW profile. Read, draft and receipt permissions are separate.
// The application never infers a write grant from a completed read.
import { createHash } from 'node:crypto';
import { authorize, compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { validateWrite } from '@accesskit-js/protector-json';
import { canonical } from '../../src/operation.mjs';

const actions = ['draft', 'receipt'];
const kinds = ['human', 'service'];
const catalog = {
  catalogVersion: 1, id: 'draftCase', revision: 1, roles: actions.map(id => ({ id })),
  resourceTypes: [{
    type: 'Case',
    attributes: [{ name: 'owner', type: 'string' }, { name: 'worker', type: 'string' },
      { name: 'humanBlocked', type: 'boolean' }, { name: 'serviceBlocked', type: 'boolean' }],
    fields: ['draftText', 'committedVersion'].map(name => ({ name, type: 'string' })),
    hardProhibitedFields: [],
    actions: [{ id: 'draft', direction: 'write', fields: ['draftText'] },
      { id: 'receipt', direction: 'read', fields: ['committedVersion'] }],
  }],
};
const rules = actions.flatMap(action => kinds.map(kind => ({
  id: kind + action, action, subjectType: 'Case', principalKinds: [kind], roles: [action],
  conditions: [{ field: kind === 'human' ? 'owner' : 'worker', op: 'eqPrincipalId' }],
  fields: [action === 'draft' ? 'draftText' : 'committedVersion'],
})));
const policy = {
  schemaVersion: 1, semanticsVersion: 'strict/1', id: 'caseDraft', revision: 1, tenantId: 'T',
  mandatoryDenies: rules.map(({ id, action, subjectType, principalKinds }) => ({
    id: id + 'Blocked', action, subjectType, principalKinds, roles: [],
    conditions: [{ field: principalKinds[0] + 'Blocked', op: 'eq', value: true }],
  })),
  grants: rules,
};
const ref = doc => ({ id: doc.id, revision: doc.revision,
  digest: 'sha256:' + createHash('sha256').update(canonical(doc)).digest('hex') });
export const draftRef = Object.freeze(ref(policy));
export const catalogRef = Object.freeze(ref(catalog));
const result = compilePolicy(policy, { ...draftRef, semanticsVersion: 'strict/1' }, catalog, catalogRef, createCaslProvider());
if (result.status !== 'ok') throw new TypeError('Invalid draft policy');

export function permits(context, action, patch) {
  const { binding, current, grant } = context;
  const { resource, requester, delegate } = current;
  const check = (principal, expectedAccessEpoch) =>
    authorize(result.compiled, { principal, expectedAccessEpoch, resource, action });
  const h = check(requester, binding.requesterEpoch);
  const s = check(delegate, binding.delegateEpoch);
  if (h.outcome !== 'allow' || s.outcome !== 'allow') return false;
  if (action === 'receipt') return grant.receipt_allowed === true &&
    h.fields.includes('committedVersion') && s.fields.includes('committedVersion');
  if (action !== 'draft' || !grant.delegable.includes('draftText') ||
      !grant.service_fields.includes('draftText') || !grant.host_fields.includes('draftText')) return false;
  const { type, id, tenantId, version } = resource;
  const target = { type, id, tenantId, version, action };
  return [h, s].every(allow => validateWrite(result.compiled, allow, target, patch).status === 'ok');
}
