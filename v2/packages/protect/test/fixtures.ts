import { Type } from '@sinclair/typebox';
import { akField, defineResourceContract } from '@accesskit/contract';
import type { ProtectionDirective } from '@accesskit/authz-casl';
import {
  decodeSealedJsonUtf8,
  type ArrayItemFilter,
  type ProtectedOutput,
} from '../src/index.js';

const CommentSchema = Type.Object(
  {
    id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
    author_id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
    is_internal: akField(Type.Boolean(), { sensitivity: 'INTERNAL' }),
    body: akField(Type.String(), { sensitivity: 'INTERNAL', freeText: true }),
    created_at: akField(Type.String(), { sensitivity: 'INTERNAL' }),
  },
  { additionalProperties: false },
);

const ContactMetaSchema = Type.Object(
  {
    phone: akField(Type.String(), {
      sensitivity: 'PII',
      mask: 'mask_phone_last4',
      auditAccess: true,
    }),
    memo: akField(Type.String(), {
      sensitivity: 'INTERNAL',
      freeText: true,
    }),
  },
  { additionalProperties: false },
);

export const TestTicketReadSchema = Type.Object(
  {
    id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
    tenant_id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
    title: akField(Type.String(), { sensitivity: 'INTERNAL' }),
    description: akField(Type.String(), { sensitivity: 'INTERNAL', freeText: true }),
    customer_email: akField(Type.String(), {
      sensitivity: 'PII',
      mask: 'mask_email',
      auditAccess: true,
    }),
    internal_note: akField(Type.Union([Type.String(), Type.Null()]), {
      sensitivity: 'RESTRICTED',
      mask: 'remove',
      auditAccess: true,
    }),
    contact_meta: akField(ContactMetaSchema, { sensitivity: 'INTERNAL' }),
    comments: akField(Type.Array(CommentSchema), { sensitivity: 'INTERNAL' }),
  },
  { additionalProperties: false },
);

export const TestTicketContract = defineResourceContract({
  name: 'Ticket',
  version: '2026-12.1',
  tenantColumn: 'tenant_id',
  versionColumn: 'version',
  readSchema: TestTicketReadSchema,
  channelDefaults: {
    http: { maxItemsPerCall: 50, forceStripRestricted: false, forceDlpOnFreeText: false },
    mcp: { maxItemsPerCall: 10, forceStripRestricted: true, forceDlpOnFreeText: true },
    batch: { maxItemsPerCall: 200, forceStripRestricted: true, forceDlpOnFreeText: false },
    export: { maxItemsPerCall: 1000, forceStripRestricted: true, forceDlpOnFreeText: true },
  },
});

export const ALL_TOP_FIELDS = [
  'id',
  'tenant_id',
  'title',
  'description',
  'customer_email',
  'internal_note',
  'contact_meta',
  'comments',
] as const;

export const ticketArrayFilters: Readonly<Record<string, ArrayItemFilter>> = {
  comments: (comment, directive) =>
    directive.allowInternalComments || comment.is_internal !== true,
};

export function makeDirective(
  overrides: Partial<ProtectionDirective> = {},
): ProtectionDirective {
  return {
    allowedFields: new Set(ALL_TOP_FIELDS),
    stripRestricted: false,
    allowRawPii: false,
    runDlpOnFreeText: true,
    allowInternalComments: false,
    maxItemsPerCall: 50,
    ...overrides,
  };
}

export function makeSampleRecord(id = 'ticket-1'): Record<string, unknown> {
  return {
    id,
    tenant_id: 'tenant-alpha',
    title: 'Billing issue',
    description: 'Call John Miller at +1-415-555-0192 or john.miller@acme-corp.example.',
    customer_email: 'john.miller@acme-corp.example',
    internal_note: 'RESTRICTED: VIP refund approval needed.',
    contact_meta: {
      phone: '090-1234-5678',
      memo: 'Direct line for John Miller.',
    },
    comments: [
      {
        id: 'cm-1',
        author_id: 'user-agt-a1',
        is_internal: false,
        body: 'Emailed john.miller@acme-corp.example for confirmation.',
        created_at: new Date('2026-12-20T01:00:00.000Z'),
      },
      {
        id: 'cm-2',
        author_id: 'user-mgr-a',
        is_internal: true,
        body: 'INTERNAL: Margin rate is 18.5%.',
        created_at: new Date('2026-12-20T02:00:00.000Z'),
      },
    ],
  };
}

export function parseProtectedJson<T = Record<string, unknown>>(out: ProtectedOutput): T {
  return JSON.parse(decodeSealedJsonUtf8(out.bytes)) as T;
}
