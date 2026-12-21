import { Type } from '@sinclair/typebox';
import {
  akField,
  defineResourceContract,
  freezeSecurityContext,
  type AccessChannel,
  type Actor,
  type SecurityContext,
} from '@accesskit/contract';

export const AK_SEED = Number(process.env.AK_SEED ?? '20261220');
export const AK_RUNS = Number(process.env.AK_RUNS ?? '300');

const TestTicketSchema = Type.Object(
  {
    id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
    tenant_id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
    assignee_id: akField(Type.Union([Type.String(), Type.Null()]), {
      sensitivity: 'INTERNAL',
      writable: true,
    }),
    status: akField(
      Type.Union([
        Type.Literal('open'),
        Type.Literal('in_progress'),
        Type.Literal('resolved'),
        Type.Literal('closed'),
      ]),
      { sensitivity: 'INTERNAL', writable: true },
    ),
    priority: akField(
      Type.Union([
        Type.Literal('low'),
        Type.Literal('medium'),
        Type.Literal('high'),
        Type.Literal('urgent'),
      ]),
      { sensitivity: 'INTERNAL', writable: true },
    ),
    title: akField(Type.String(), { sensitivity: 'INTERNAL', writable: true }),
    customer_email: akField(Type.String(), {
      sensitivity: 'PII',
      mask: 'mask_email',
      auditAccess: true,
    }),
    internal_note: akField(Type.Union([Type.String(), Type.Null()]), {
      sensitivity: 'RESTRICTED',
      mask: 'remove',
      auditAccess: true,
      writable: true,
    }),
    version: akField(Type.Integer({ minimum: 1 }), { sensitivity: 'INTERNAL' }),
  },
  { additionalProperties: false },
);

export const TestTicketContract = defineResourceContract({
  name: 'Ticket',
  version: '2026-12.1',
  tenantColumn: 'tenant_id',
  versionColumn: 'version',
  readSchema: TestTicketSchema,
  patchRequiredFields: { version: Type.Integer({ minimum: 1 }) },
  channelDefaults: {
    http: { maxItemsPerCall: 50, forceStripRestricted: false, forceDlpOnFreeText: false },
    mcp: { maxItemsPerCall: 10, forceStripRestricted: true, forceDlpOnFreeText: true },
    batch: { maxItemsPerCall: 200, forceStripRestricted: true, forceDlpOnFreeText: false },
    export: { maxItemsPerCall: 1000, forceStripRestricted: true, forceDlpOnFreeText: true },
  },
});

export function makeCtx(overrides: {
  tenantId?: string;
  principalId?: string;
  roles?: string[];
  scopes?: string[];
  channel?: AccessChannel;
  actor?: Actor;
} = {}): SecurityContext {
  return freezeSecurityContext({
    tenantId: overrides.tenantId ?? 'tenant-alpha',
    principal: {
      id: overrides.principalId ?? 'user-agt-a1',
      kind: 'user',
      roles: overrides.roles ?? ['agent'],
      scopes: overrides.scopes ?? ['tickets:read', 'tickets:write'],
      attributes: {},
    },
    actor: overrides.actor,
    channel: overrides.channel ?? 'http',
    correlationId: 'corr-test-001',
    issuedAt: 1_760_000_000,
    expiresAt: 1_760_003_600,
    policyVersion: '2026-12.1',
  });
}

export interface SampleTicketRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  assignee_id: string | null;
  status: 'open' | 'in_progress' | 'resolved' | 'closed';
  priority: 'low' | 'medium' | 'high' | 'urgent';
  title: string;
  customer_email: string;
  internal_note: string | null;
  version: number;
}

export const SAMPLE_ROWS: readonly SampleTicketRow[] = [
  {
    id: 't-1',
    tenant_id: 'tenant-alpha',
    assignee_id: 'user-agt-a1',
    status: 'open',
    priority: 'high',
    title: 'Assigned to a1',
    customer_email: 'a@example.com',
    internal_note: 'secret-1',
    version: 1,
  },
  {
    id: 't-2',
    tenant_id: 'tenant-alpha',
    assignee_id: null,
    status: 'open',
    priority: 'low',
    title: 'Unassigned null assignee',
    customer_email: 'b@example.com',
    internal_note: null,
    version: 2,
  },
  {
    id: 't-3',
    tenant_id: 'tenant-alpha',
    assignee_id: 'user-agt-a2',
    status: 'closed',
    priority: 'urgent',
    title: 'Assigned to a2 closed',
    customer_email: 'c@example.com',
    internal_note: 'secret-3',
    version: 5,
  },
  {
    id: 't-4',
    tenant_id: 'tenant-beta',
    assignee_id: 'user-agt-a1',
    status: 'open',
    priority: 'medium',
    title: 'Cross-tenant canary',
    customer_email: 'd@beta.example',
    internal_note: 'beta-secret',
    version: 1,
  },
];

export const ReservedColumnContract = defineResourceContract({
  ...TestTicketContract,
  readSchema: Type.Object({
    tenant_id: akField(Type.String(), { sensitivity: 'INTERNAL', dbColumn: 'group' }),
    status: akField(Type.String(), { sensitivity: 'INTERNAL', dbColumn: 'order' }),
  }),
});
