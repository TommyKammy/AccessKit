// This separate synthetic host uses the integrated HTTP and transaction path.
// No role can override the generated disclosure or write ceilings.
import { createPgResourceHost } from '../ticket-detail/pg-host.mjs';
import { projectSettings } from './settings.mjs';

const resource = {
  table: 'projects', subjectType: 'Project', versionColumn: 'version',
  mapping: { tenantColumn: 'tenant_id', idColumn: 'id', attributes: {
    ownerId: { column: 'owner_id', type: 'string', columnType: 'text' },
    archived: { column: 'archived', type: 'boolean', columnType: 'boolean' },
  } },
  fieldColumns: { id: 'id', name: 'name', contact_email: 'contact_email', billing_code: 'billing_code' },
};

function rulesHold(row) {
  return typeof row.name === 'string' && row.name.length > 0 && [...row.name].length <= 80 &&
    !/[\u0000-\u001f\u007f]/.test(row.name) &&
    typeof row.billing_code === 'string' && /^[A-Z]{2}-[0-9]{4}$/.test(row.billing_code);
}

export async function createPgProjectHost(options, settings = projectSettings()) {
  const { writable, masked, removed } = settings;
  return createPgResourceHost(options, settings, {
    type: 'Project', path: '/v1/projects', purpose: 'project.update', text: 'name', writable, rulesHold,
    resource, columns: ['tenant_id', 'version', 'owner_id', 'archived', ...Object.values(resource.fieldColumns)],
    readers: 'project_readers', policies: 'project_policy', decisions: 'project_decisions',
    roles: ['agent', 'manager'], statuses: [], allowedFields: () => writable, removed,
    auditFields(ctx, status, operation, hasItems) {
      const disclosed = status === 200 && (operation === 'read' || (operation === 'list' && hasItems));
      return { masked_fields: disclosed ? masked : [], removed_fields: disclosed ? removed : [],
        denied_fields: ctx.denied ?? [] };
    },
  });
}
