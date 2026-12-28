// Synthetic ADR-036 / DEL-02 Case. Roles only grant fields; the blocked flag is a
// mandatory deny independent of roles. Each subject must match its own assignment.
import assert from 'node:assert/strict';
import { compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';

const fields = ['title', 'contact', 'memo'];
const roles = [...fields, 'report'];
const catalog = {
  catalogVersion: 1, id: 'cases', revision: 1, roles: roles.map(id => ({ id })),
  resourceTypes: [{
    type: 'Case',
    attributes: [{ name: 'owner', type: 'string' }, { name: 'worker', type: 'string' },
      { name: 'humanBlocked', type: 'boolean' }, { name: 'serviceBlocked', type: 'boolean' }],
    fields: fields.map(name => ({ name, type: 'string' })), hardProhibitedFields: [],
    actions: [{ id: 'read', direction: 'read', fields }, { id: 'aggregate', direction: 'read', fields: ['title'] }],
  }],
};
const rule = (kind, id, roles, conditions) => ({
  id, principalKinds: [kind], roles, action: 'read', subjectType: 'Case', conditions,
});
const kinds = ['human', 'service'];
const policy = {
  schemaVersion: 1, semanticsVersion: 'strict/1', id: 'casePolicy', tenantId: 'T', revision: 8,
  mandatoryDenies: kinds.map(k => rule(k, k + 'Deny', [], [{ field: k + 'Blocked', op: 'eq', value: true }])),
  grants: [
    ...kinds.flatMap(k => fields.map(f => ({
      ...rule(k, k + f, [f], [{ field: k === 'human' ? 'owner' : 'worker', op: 'eqPrincipalId' }]), fields: [f],
    }))),
    { ...rule('service', 'reportGrant', ['report'], []), action: 'aggregate', fields: ['title'] },
  ],
};
const policyRef = { id: policy.id, revision: 8, digest: 'fixture-policy', semanticsVersion: 'strict/1' };
const catalogRef = { id: catalog.id, revision: 1, digest: 'fixture-catalog' };

export function compile(provider = createCaslProvider(), modifyCatalog = () => {}) {
  const definition = structuredClone(catalog);
  modifyCatalog(definition.resourceTypes[0]);
  const result = compilePolicy(policy, policyRef, definition, catalogRef, provider);
  assert.equal(result.status, 'ok', JSON.stringify(result));
  return result.compiled;
}

export const compiled = compile();

export function fixture(id = 'A') {
  const route = { mode: 'delegated', semanticsVersion: 'delegated/1', tenant: 'T',
    delegationId: 'D', revision: '1', generation: 'g4', job: 'J', purpose: 'prepareDraft' };
  const step = { step: 'readA', action: 'read', operationId: 'R', audience: 'draftWorker' };
  const resource = { type: 'Case', id, version: { A: '7', B: '2', C: '3' }[id] };
  const versions = { tenantPolicy: 't2', requester: 'h3', delegate: 's5', policy: 'p8', catalog: 'c1', protection: 'm2' };
  const requester = { kind: 'human', id: 'H' };
  const delegate = { kind: 'service', id: 'S' };
  const membership = { tenantId: 'T', active: true, membershipActive: true };
  const limits = () => ['title', 'contact'];
  return {
    issued: {
      ...route, requester, delegate, notBefore: 1000, expiresAt: 2000, resource, versions,
      steps: [{ ...step, readFields: limits(), writeFields: [], maxUses: 1 }],
    },
    binding: { policyRef: { ...policyRef }, catalogRef: { ...catalogRef }, requested: limits(),
      requesterEpoch: 't2:h3', delegateEpoch: 't2:s5' },
    execution: { ...route, ...step, attempt: 'a1' },
    current: {
      delegationId: 'D', revision: '1', operationId: 'R',
      active: true, generation: 'g4', versions: { ...versions }, now: 1500, reservation: 'reserved', owner: 'a1',
      requester: { ...requester, ...membership, roles: [...fields], accessEpoch: 't2:h3' },
      delegate: { ...delegate, ...membership, roles: limits(), accessEpoch: 't2:s5' },
      resource: { ...resource, tenantId: 'T', attributes: {
        owner: id === 'C' ? 'other' : 'H', worker: id === 'B' ? 'other' : 'S',
        humanBlocked: false, serviceBlocked: false,
      } },
      businessAllowed: true, delegable: limits(), hostFields: limits(), audienceFields: limits(),
      protection: { title: 'dlp', contact: 'mask_email' },
    },
  };
}
