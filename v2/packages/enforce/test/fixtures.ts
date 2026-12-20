import { Type } from '@sinclair/typebox';
import {
  akField,
  defineResourceContract,
  err,
  freezeSecurityContext,
  ok,
  type AccessChannel,
  type Actor,
  type Result,
  type SecurityContext,
} from '@accesskit/contract';
import { CaslAuthzProvider, type PolicyRulesRegistrar } from '@accesskit/authz-casl';
import type { ArrayItemFilter, DlpProvider } from '@accesskit/protect';
import type {
  AuditEvent,
  AuditSink,
  SqlQueryable,
  TransactionRunner,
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

export const TestTicketReadSchema = Type.Object(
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
    title: akField(Type.String({ minLength: 1, maxLength: 200 }), {
      sensitivity: 'INTERNAL',
      writable: true,
    }),
    description: akField(Type.String(), {
      sensitivity: 'INTERNAL',
      freeText: true,
      writable: true,
    }),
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
  patchRequiredFields: { version: Type.Integer({ minimum: 1 }) },
  channelDefaults: {
    http: { maxItemsPerCall: 50, forceStripRestricted: false, forceDlpOnFreeText: false },
    mcp: { maxItemsPerCall: 10, forceStripRestricted: true, forceDlpOnFreeText: true },
    batch: { maxItemsPerCall: 200, forceStripRestricted: true, forceDlpOnFreeText: false },
    export: { maxItemsPerCall: 1000, forceStripRestricted: true, forceDlpOnFreeText: true },
  },
});

export const ticketArrayFilters: Readonly<Record<string, ArrayItemFilter>> = {
  comments: (cm, directive) => directive.allowInternalComments || cm.is_internal !== true,
};

const ALL_TOP = [...TestTicketContract.index.fields.keys()].filter(
  (p) => !p.includes('.') && !p.includes('['),
);
const NON_RESTRICTED = ALL_TOP.filter((p) => !TestTicketContract.index.restrictedPaths.includes(p));

export const testPolicyRegistrar: PolicyRulesRegistrar = (auth, { can, cannot }) => {
  const roles = new Set(auth.roles);
  const scopes = new Set(auth.scopes);

  if (roles.has('manager')) {
    if (scopes.has('tickets:read')) {
      can('read', 'Ticket', ALL_TOP, { tenant_id: auth.tenantId });
      if (scopes.has('pii:read_raw') && !auth.delegated && auth.channel === 'http') {
        can('read_raw_pii', 'Ticket', { tenant_id: auth.tenantId });
        can('read_internal_comments', 'Ticket', { tenant_id: auth.tenantId });
      }
    }
    if (scopes.has('tickets:write')) {
      can('update', 'Ticket', [...TestTicketContract.index.writableFields], {
        tenant_id: auth.tenantId,
      });
    }
    if (auth.delegated) {
      cannot('read', 'Ticket', [...TestTicketContract.index.restrictedPaths], {
        tenant_id: auth.tenantId,
      });
    }
    return;
  }

  if (roles.has('agent')) {
    if (scopes.has('tickets:read')) {
      can('read', 'Ticket', NON_RESTRICTED, {
        tenant_id: auth.tenantId,
        assignee_id: auth.principalId,
      });
    }
    if (scopes.has('tickets:write')) {
      can('update', 'Ticket', ['status', 'title'], {
        tenant_id: auth.tenantId,
        assignee_id: auth.principalId,
      });
    }
  }
};

export function createTestAuthz(): CaslAuthzProvider {
  return new CaslAuthzProvider(testPolicyRegistrar);
}

export function makeCtx(overrides: {
  tenantId?: string;
  principalId?: string;
  roles?: string[];
  scopes?: string[];
  channel?: AccessChannel;
  actor?: Actor;
  correlationId?: string;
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
    correlationId: overrides.correlationId ?? 'corr-enforce-test',
    issuedAt: 1_760_000_000,
    expiresAt: 1_760_003_600,
    policyVersion: '2026-12.1',
  });
}

// Keep named columns visible to Omit<TestTicketRecord, 'comments'> in the PG tests.
export type TestTicketRecord = {
  id: string;
  tenant_id: string;
  assignee_id: string | null;
  status: 'open' | 'in_progress' | 'resolved' | 'closed';
  priority: 'low' | 'medium' | 'high' | 'urgent';
  title: string;
  description: string;
  customer_email: string;
  internal_note: string | null;
  version: number;
  comments: Array<{
    id: string;
    author_id: string;
    is_internal: boolean;
    body: string;
    created_at: string;
  }>;
};

export function makeSampleTicket(overrides: Partial<TestTicketRecord> = {}): TestTicketRecord {
  return {
    id: '11111111-1111-4111-8111-000000000002',
    tenant_id: 'tenant-alpha',
    assignee_id: 'user-agt-a1',
    status: 'open',
    priority: 'medium',
    title: 'Initial title',
    description: 'Call John Miller at +1-415-555-0192.',
    customer_email: 'john.miller@acme-corp.example',
    internal_note: 'RESTRICTED: VIP note',
    version: 1,
    comments: [
      {
        id: 'cm-1',
        author_id: 'user-agt-a1',
        is_internal: false,
        body: 'Public reply for John Miller.',
        created_at: '2026-12-20T01:00:00.000Z',
      },
      {
        id: 'cm-2',
        author_id: 'user-mgr-a',
        is_internal: true,
        body: 'INTERNAL: Margin 18.5%',
        created_at: '2026-12-20T02:00:00.000Z',
      },
    ],
    ...overrides,
  };
}

export interface InMemoryTxHandle extends SqlQueryable {
  readonly tickets: Map<string, TestTicketRecord>;
  readonly audits: AuditEvent[];
}

export class InMemoryTxStore implements TransactionRunner<InMemoryTxHandle>, AuditSink<InMemoryTxHandle> {
  public committedTickets = new Map<string, TestTicketRecord>();
  public committedAudits: AuditEvent[] = [];
  public txBeginCount = 0;
  public txCommitCount = 0;
  public txRollbackCount = 0;
  public failNextAuditWrite = false;

  constructor(initialTickets: readonly TestTicketRecord[] = []) {
    for (const t of initialTickets) {
      this.committedTickets.set(t.id, structuredClone(t));
    }
  }

  async withTransaction<T>(fn: (tx: InMemoryTxHandle) => Promise<T>): Promise<T> {
    this.txBeginCount += 1;
    const stagedTickets = structuredClone(this.committedTickets);
    const stagedAudits = [...this.committedAudits];

    const tx: InMemoryTxHandle = {
      tickets: stagedTickets,
      audits: stagedAudits,
      async query() {
        return { rows: [] };
      },
    };

    try {
      const result = await fn(tx);
      this.committedTickets = stagedTickets;
      this.committedAudits = stagedAudits;
      this.txCommitCount += 1;
      return result;
    } catch (e) {
      this.txRollbackCount += 1;
      throw e;
    }
  }

  async record(event: AuditEvent, tx?: InMemoryTxHandle): Promise<Result<void>> {
    if (this.failNextAuditWrite) {
      this.failNextAuditWrite = false;
      return err({
        code: 'AUDIT_UNAVAILABLE',
        publicMessage: 'Security audit service is unavailable.',
        httpStatus: 503,
        reasonTag: 'audit.pg_outbox_write_failed',
      });
    }

    if (tx) tx.audits.push(event);
    else this.committedAudits.push(event);
    return ok(undefined);
  }
}

export const maskJohnDlp: DlpProvider = {
  async anonymizeText(text) {
    const replaced = text.replace(/John Miller/g, '<PERSON>').replace(/\+1-415-555-0192/g, '<PHONE>');
    return ok({ anonymizedText: replaced, entitiesDetected: replaced === text ? 0 : 1 });
  },
};

export const failing503Dlp: DlpProvider = {
  async anonymizeText() {
    return err({
      code: 'DLP_UNAVAILABLE',
      publicMessage: 'Data protection service is temporarily unavailable.',
      httpStatus: 503,
      reasonTag: 'dlp.presidio.analyze_http_503',
    });
  },
};
