import { isDeepStrictEqual } from 'node:util';
import { compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { compileProtectionProfile } from '@accesskit-js/protector-json';
import { readDocument, sha256 } from '../policy.mjs';

const reference = doc => ({ id: doc.id, revision: doc.revision, digest: sha256(JSON.stringify(doc)) });
const columns = ['id', 'name', 'contact_email', 'billing_code'];

// Independent host acceptance criteria. Do not derive these from the artifact
// being checked or load the build-time contract generator at runtime.
function publicSchemasMatch(schemas, read, write) {
  const string = { type: 'string' };
  const token = { ...string, minLength: 1, maxLength: 256, pattern: '^[!-~]+$' };
  const name = { ...string, minLength: 1, maxLength: 80 };
  const properties = ids => Object.fromEntries(ids.map(id => [id, id === 'name' ? name : string]));
  const closed = { type: 'object', additionalProperties: false };
  const item = { ...closed, required: read, properties: properties(read) };
  return isDeepStrictEqual(schemas, {
    read: item,
    list: { ...closed, required: ['items'], properties: {
      items: { type: 'array', items: item }, nextCursor: { ...string, minLength: 1 },
    } },
    patch: { ...closed, required: ['operationId', 'expectedVersion', 'patch'], properties: {
      operationId: token, expectedVersion: token,
      patch: { ...closed, minProperties: 1, properties: properties(write) },
    } },
  });
}

function authorizationMatches(catalog, policy, read, write) {
  const actions = [{ id: 'read', direction: 'read', fields: read },
    { id: 'update', direction: 'write', fields: write }];
  const roles = ['agent', 'manager'];
  const [resource] = catalog.resourceTypes;
  if (catalog.resourceTypes.length !== 1 || resource.type !== 'Project' ||
      !isDeepStrictEqual(catalog.roles, roles.map(id => ({ id }))) ||
      !isDeepStrictEqual(resource.attributes, [{ name: 'ownerId', type: 'string' }, { name: 'archived', type: 'boolean' }]) ||
      !isDeepStrictEqual(resource.hardProhibitedFields, []) ||
      !isDeepStrictEqual(resource.fields, read.map(name => ({ name, type: 'string' }))) ||
      !isDeepStrictEqual(resource.actions, actions)) return false;
  if (!isDeepStrictEqual(policy.mandatoryDenies, actions.map(({ id }) => ({
    id: 'archived-' + id, action: id, subjectType: 'Project', principalKinds: ['human', 'service'], roles: [],
    conditions: [{ field: 'archived', op: 'eq', value: true }],
  })))) return false;
  return policy.grants.length === roles.length * actions.length && actions.every(({ id, fields }) =>
    roles.every(role => policy.grants.some(grant => isDeepStrictEqual(grant, {
      id: role + '-' + id, action: id, subjectType: 'Project', principalKinds: ['human'], roles: [role], fields,
      conditions: role === 'agent' ? [{ field: 'ownerId', op: 'eqPrincipalId' }] : [],
    }))));
}

export function projectSettings(data = readDocument(new URL('../../config/project.generated.json', import.meta.url)).value,
  version = 'project/2') {
  const { readProtection, catalog, policy, publicSchemas } = data;
  const fields = Object.values(readProtection.index);
  const read = fields.filter(f => f.meta.mask !== 'remove').map(f => f.id);
  const write = fields.filter(f => f.meta.writable).map(f => f.id);
  const revision = policy.revision;
  if (![1, 2].includes(revision) || version !== 'project/' + revision || catalog.revision !== revision || readProtection.version !== version ||
      !isDeepStrictEqual(fields.map(f => f.id), columns) || fields.some(f => f.id !== f.column || f.id !== f.path) ||
      !isDeepStrictEqual(Object.keys(publicSchemas.read.properties), read) ||
      !isDeepStrictEqual(Object.keys(publicSchemas.patch.properties.patch.properties), write) ||
      !isDeepStrictEqual(read, revision === 1 ? columns : ['id', 'name', 'contact_email']) ||
      !isDeepStrictEqual(write, revision === 1 ? ['name', 'billing_code'] : ['name']) ||
      !publicSchemasMatch(publicSchemas, read, write) ||
      !authorizationMatches(catalog, policy, read, write) ||
      !isDeepStrictEqual(fields.map(f => f.meta.mask), ['none', 'none', 'mask_email', revision === 1 ? 'none' : 'remove']) ||
      !isDeepStrictEqual(fields.filter(f => f.meta.auditAccess).map(f => f.id),
        revision === 1 ? ['contact_email'] : ['contact_email', 'billing_code']) ||
      readProtection.index.billing_code.meta.sensitivity !== (revision === 1 ? 'INTERNAL' : 'RESTRICTED') ||
      !readProtection.index.name.meta.freeText) {
    throw new Error('Project contract mismatch');
  }
  const result = compilePolicy(policy, { ...reference(policy), semanticsVersion: 'strict/1' },
    catalog, reference(catalog), createCaslProvider());
  if (result.status !== 'ok') throw new Error('Project policy mismatch: ' + result.reasonCode);
  const { compiled } = result;
  const profile = compileProtectionProfile(compiled,
    { profileId: 'project-contacts', revision, resourceType: 'Project', action: 'read', rules: [] },
    { structured: { version, contract: readProtection } });
  if (profile.status !== 'ok') throw new Error('Project protection mismatch');
  const audited = fields.filter(f => f.meta.auditAccess);
  return { compiled, protection: profile.protection,
    def: { version, columns: fields.map(({ id, column }) => ({ name: id, column })) },
    writable: write,
    masked: audited.filter(f => f.meta.mask !== 'none' && f.meta.mask !== 'remove').map(f => f.id),
    removed: audited.filter(f => f.meta.mask === 'remove').map(f => f.id),
  };
}
