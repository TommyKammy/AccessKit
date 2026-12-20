import { Type } from '@sinclair/typebox';
import { akField, defineResourceContract, type ContractReadType } from '@accesskit/contract';
import type { PolicyRulesRegistrar } from '@accesskit/authz-casl';

export const ProjectContract = defineResourceContract({
  name: 'Project',
  version: '2026-12.1',
  tenantColumn: 'tenant_id',
  versionColumn: 'version',
  readSchema: Type.Object({
    id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
    tenant_id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
    owner_id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
    name: akField(Type.String({ minLength: 1, maxLength: 80 }), { sensitivity: 'INTERNAL', writable: true }),
    contact_email: akField(Type.String(), { sensitivity: 'PII', mask: 'mask_email' }),
    billing_code: akField(Type.String({ pattern: '^[A-Z]{2}-[0-9]{4}$' }), { sensitivity: 'RESTRICTED', writable: true }),
    version: akField(Type.Integer({ minimum: 1 }), { sensitivity: 'INTERNAL' }),
  }, { additionalProperties: false }),
  patchRequiredFields: { version: Type.Integer({ minimum: 1 }) },
  channelDefaults: {
    http: { maxItemsPerCall: 20, forceStripRestricted: false, forceDlpOnFreeText: false },
    mcp: { maxItemsPerCall: 10, forceStripRestricted: true, forceDlpOnFreeText: true },
    batch: { maxItemsPerCall: 20, forceStripRestricted: true, forceDlpOnFreeText: true },
    export: { maxItemsPerCall: 20, forceStripRestricted: true, forceDlpOnFreeText: true },
  },
});

export type Project = ContractReadType<typeof ProjectContract>;

export const projectPolicy: PolicyRulesRegistrar = (auth, { can }) => {
  const manager = auth.roles.includes('manager');
  if (!manager && !auth.roles.includes('agent')) return;
  const where: Record<string, string> = { tenant_id: auth.tenantId };
  if (!manager) where.owner_id = auth.principalId;
  const { index } = ProjectContract;
  const visible = (key: string) => (manager && !auth.delegated) || !index.restrictedPaths.includes(key);
  if (auth.scopes.includes('projects:read')) {
    can('read', 'Project', Object.keys(ProjectContract.readSchema.properties).filter(visible), where);
    if (manager && !auth.delegated && auth.channel === 'http' && auth.scopes.includes('pii:read_raw')) {
      can('read_raw_pii', 'Project', where);
    }
  }
  if (auth.scopes.includes('projects:write')) {
    can('update', 'Project', [...index.writableFields].filter(visible), where);
  }
};
