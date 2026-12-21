import { TicketContract } from './ticket.contract.js';
import type { PolicyRulesRegistrar } from '@accesskit/authz-casl';

const ALL_TICKET_TOP_FIELDS = [...TicketContract.index.fields.keys()].filter(
  (p) => !p.includes('.') && !p.includes('['),
);

const NON_RESTRICTED_FIELDS = ALL_TICKET_TOP_FIELDS.filter(
  (p) => !TicketContract.index.restrictedPaths.includes(p),
);

export const ticketPolicyRegistrar: PolicyRulesRegistrar = (authority, { can, cannot }) => {
  const roles = new Set(authority.roles);
  const scopes = new Set(authority.scopes);

  const canReadScope = scopes.has('tickets:read');
  const canWriteScope = scopes.has('tickets:write');
  const canRawPiiScope = scopes.has('pii:read_raw');

  if (roles.has('manager')) {
    if (canReadScope) {
      can('read', 'Ticket', ALL_TICKET_TOP_FIELDS, { tenant_id: authority.tenantId });
      if (canRawPiiScope && !authority.delegated && authority.channel === 'http') {
        can('read_raw_pii', 'Ticket', { tenant_id: authority.tenantId });
        can('read_internal_comments', 'Ticket', { tenant_id: authority.tenantId });
      }
    }

    if (canWriteScope) {
      can('update', 'Ticket', [...TicketContract.index.writableFields], {
        tenant_id: authority.tenantId,
      });
    }

    if (authority.delegated) {
      cannot('read', 'Ticket', [...TicketContract.index.restrictedPaths], {
        tenant_id: authority.tenantId,
      });
      cannot('update', 'Ticket', [...TicketContract.index.restrictedPaths], {
        tenant_id: authority.tenantId,
      });
    }
    return;
  }

  if (roles.has('agent')) {
    if (canReadScope) {
      can('read', 'Ticket', NON_RESTRICTED_FIELDS, {
        tenant_id: authority.tenantId,
        assignee_id: authority.principalId,
      });
    }

    if (canWriteScope) {
      can('update', 'Ticket', ['status', 'title'], {
        tenant_id: authority.tenantId,
        assignee_id: authority.principalId,
      });
    }
  }
};
