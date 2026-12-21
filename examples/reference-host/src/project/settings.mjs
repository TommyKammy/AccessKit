import { isDeepStrictEqual } from 'node:util';
import { compilePolicy } from '@accesskit/core';
import { createCaslProvider } from '@accesskit/provider-casl';
import { compileProtectionProfile } from '@accesskit/protector-json';
import { readDocument, sha256 } from '../policy.mjs';

const reference = doc => ({ id: doc.id, revision: doc.revision, digest: sha256(JSON.stringify(doc)) });
const columns = ['id', 'name', 'contact_email', 'billing_code'];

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
      !isDeepStrictEqual(publicSchemas.list.properties.items.items, publicSchemas.read) ||
      !isDeepStrictEqual(Object.keys(publicSchemas.patch.properties.patch.properties), write) ||
      !isDeepStrictEqual(write, revision === 1 ? ['name', 'billing_code'] : ['name']) ||
      readProtection.index.billing_code.meta.sensitivity !== (revision === 1 ? 'INTERNAL' : 'RESTRICTED') ||
      readProtection.index.billing_code.meta.auditAccess !== (revision === 2) ||
      readProtection.index.contact_email.meta.mask !== 'mask_email' || !readProtection.index.contact_email.meta.auditAccess ||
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
