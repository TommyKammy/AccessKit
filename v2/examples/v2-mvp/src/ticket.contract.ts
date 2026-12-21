import { Type } from '@sinclair/typebox';
import { akField, defineResourceContract, type ContractReadType } from '@accesskit/contract';

const TicketStatus = Type.Union([
  Type.Literal('open'),
  Type.Literal('in_progress'),
  Type.Literal('resolved'),
  Type.Literal('closed'),
]);

const TicketPriority = Type.Union([
  Type.Literal('low'),
  Type.Literal('medium'),
  Type.Literal('high'),
  Type.Literal('urgent'),
]);

const TicketCommentSchema = Type.Object(
  {
    id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
    author_id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
    is_internal: akField(Type.Boolean(), { sensitivity: 'INTERNAL' }),
    body: akField(Type.String(), { sensitivity: 'INTERNAL', freeText: true }),
    created_at: akField(Type.String(), { sensitivity: 'INTERNAL' }),
  },
  { additionalProperties: false },
);

const TicketReadSchema = Type.Object(
  {
    id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
    tenant_id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
    assignee_id: akField(Type.Union([Type.String(), Type.Null()]), {
      sensitivity: 'INTERNAL',
      writable: true,
    }),
    status: akField(TicketStatus, { sensitivity: 'INTERNAL', writable: true }),
    priority: akField(TicketPriority, { sensitivity: 'INTERNAL', writable: true }),
    title: akField(Type.String({ minLength: 1, maxLength: 200 }), {
      sensitivity: 'INTERNAL',
      writable: true,
    }),
    description: akField(Type.String({ maxLength: 10_000 }), {
      sensitivity: 'INTERNAL',
      freeText: true,
      writable: true,
    }),
    customer_email: akField(Type.String({ format: 'email' }), {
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
    comments: akField(Type.Array(TicketCommentSchema), { sensitivity: 'INTERNAL' }),
  },
  { additionalProperties: false },
);

export const TicketContract = defineResourceContract({
  name: 'Ticket',
  version: '2026-12.1',
  tenantColumn: 'tenant_id',
  versionColumn: 'version',
  readSchema: TicketReadSchema,
  patchRequiredFields: {
    version: Type.Integer({ minimum: 1 }),
  },
  channelDefaults: {
    http: { maxItemsPerCall: 50, forceStripRestricted: false, forceDlpOnFreeText: false },
    mcp: { maxItemsPerCall: 10, forceStripRestricted: true, forceDlpOnFreeText: true },
    batch: { maxItemsPerCall: 200, forceStripRestricted: true, forceDlpOnFreeText: false },
    export: { maxItemsPerCall: 1000, forceStripRestricted: true, forceDlpOnFreeText: true },
  },
});

export type TicketDto = ContractReadType<typeof TicketContract>;
