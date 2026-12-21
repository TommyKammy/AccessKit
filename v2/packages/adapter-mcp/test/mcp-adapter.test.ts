import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Type } from '@sinclair/typebox';
import { generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import {
  akField,
  defineResourceContract,
  err,
  JwtContextFactory,
  ok,
} from '@accesskit/contract';
import { CaslAuthzProvider, type PolicyRulesRegistrar } from '@accesskit/authz-casl';
import { JsonProtector, type ArrayItemFilter, type DlpProvider } from '@accesskit/protect';
import { AccessKitEnforcer, type AuditEvent, type AuditSink } from '@accesskit/enforce';
import { AccessKitMcpAdapter } from '../src/index.js';

const ISSUER = 'https://auth.accesskit.test';
const AUDIENCE = 'accesskit-mvp';
const POLICY_VERSION = '2026-12.1';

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

const TicketSchema = Type.Object(
  {
    id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
    tenant_id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
    assignee_id: akField(Type.Union([Type.String(), Type.Null()]), { sensitivity: 'INTERNAL' }),
    status: akField(Type.String(), { sensitivity: 'INTERNAL' }),
    title: akField(Type.String(), { sensitivity: 'INTERNAL' }),
    description: akField(Type.String(), { sensitivity: 'INTERNAL', freeText: true }),
    customer_email: akField(Type.String(), { sensitivity: 'PII', mask: 'mask_email', auditAccess: true }),
    internal_note: akField(Type.Union([Type.String(), Type.Null()]), {
      sensitivity: 'RESTRICTED',
      mask: 'remove',
      auditAccess: true,
    }),
    version: akField(Type.Integer({ minimum: 1 }), { sensitivity: 'INTERNAL' }),
    comments: akField(Type.Array(CommentSchema), { sensitivity: 'INTERNAL' }),
  },
  { additionalProperties: false },
);

const TestTicketContract = defineResourceContract({
  name: 'Ticket',
  version: POLICY_VERSION,
  tenantColumn: 'tenant_id',
  versionColumn: 'version',
  readSchema: TicketSchema,
  channelDefaults: {
    http: { maxItemsPerCall: 50, forceStripRestricted: false, forceDlpOnFreeText: false },
    mcp: { maxItemsPerCall: 10, forceStripRestricted: true, forceDlpOnFreeText: true },
    batch: { maxItemsPerCall: 200, forceStripRestricted: true, forceDlpOnFreeText: false },
    export: { maxItemsPerCall: 1000, forceStripRestricted: true, forceDlpOnFreeText: true },
  },
});

const ALL_TOP = [...TestTicketContract.index.fields.keys()].filter((p) => !p.includes('.') && !p.includes('['));
const NON_RESTRICTED = ALL_TOP.filter((p) => !TestTicketContract.index.restrictedPaths.includes(p));

const ticketPolicy: PolicyRulesRegistrar = (auth, { can, cannot }) => {
  const roles = new Set(auth.roles);
  const scopes = new Set(auth.scopes);
  if (roles.has('manager') && scopes.has('tickets:read')) {
    can('read', 'Ticket', ALL_TOP, { tenant_id: auth.tenantId });
    if (auth.delegated) {
      cannot('read', 'Ticket', [...TestTicketContract.index.restrictedPaths], { tenant_id: auth.tenantId });
    }
    return;
  }
  if (roles.has('agent') && scopes.has('tickets:read')) {
    can('read', 'Ticket', NON_RESTRICTED, { tenant_id: auth.tenantId, assignee_id: auth.principalId });
  }
};

const arrayFilters: Readonly<Record<string, ArrayItemFilter>> = {
  comments: (cm, d) => d.allowInternalComments || cm.is_internal !== true,
};

const TICKET_A1 = {
  id: '11111111-1111-4111-8111-000000000001',
  tenant_id: 'tenant-alpha',
  assignee_id: 'user-agt-a1',
  status: 'open',
  title: 'Billing issue',
  description: 'Customer John Miller called from +1-415-555-0192.',
  customer_email: 'john.miller@acme-corp.example',
  internal_note: 'RESTRICTED: VIP refund limit $5000',
  version: 1,
  comments: [
    { id: 'cm-1', author_id: 'user-agt-a1', is_internal: false, body: 'Sent to John Miller.', created_at: '2026-12-20T01:00:00.000Z' },
    { id: 'cm-2', author_id: 'user-mgr-a', is_internal: true, body: 'INTERNAL ONLY: Margin 18.5%.', created_at: '2026-12-20T02:00:00.000Z' },
  ],
};

async function mintJwt(
  privateKey: CryptoKey,
  opts: {
    sub: string;
    roles: string[];
    scope?: string;
    channels?: string[];
    act?: { sub: string; ak_kind: 'ai_agent'; roles: string[]; scope: string };
  },
): Promise<string> {
  const payload: Record<string, unknown> = {
    tid: 'tenant-alpha',
    roles: opts.roles,
    scope: opts.scope ?? 'tickets:read pii:read_raw',
    ak_ch: opts.channels ?? ['mcp'],
    ak_pkind: 'user',
  };
  if (opts.act) payload.act = opts.act;
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'EdDSA' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(opts.sub)
    .setJti(crypto.randomUUID())
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(privateKey);
}

describe('AccessKitMcpAdapter: 実 MCP JSON-RPC 結合テスト', () => {
  it('tools/list メタ非漏洩・channel固定・委任必須・RESTRICTED除去・二重主体監査・DLP 503 Fail-closed', async () => {
    const { publicKey, privateKey } = await generateKeyPair('EdDSA');
    const jwtFactory = new JwtContextFactory({
      issuer: ISSUER,
      audience: AUDIENCE,
      keyResolver: publicKey,
      algorithms: ['EdDSA'],
      policyVersion: POLICY_VERSION,
    });

    const audits: AuditEvent[] = [];
    const auditSink: AuditSink = { async record(ev) { audits.push(ev); return ok(undefined); } };
    let failDlp = false;
    const dlp: DlpProvider = {
      async anonymizeText(text) {
        if (failDlp) {
          return err({ code: 'DLP_UNAVAILABLE', publicMessage: 'DLP unavailable', httpStatus: 503, reasonTag: 'dlp.down' });
        }
        return ok({
          anonymizedText: text.replace(/John Miller/g, '<PERSON>').replace(/\+1-415-555-0192/g, '<PHONE>'),
          entitiesDetected: 1,
        });
      },
    };

    const enforcer = new AccessKitEnforcer(new CaslAuthzProvider(ticketPolicy), new JsonProtector(dlp), { auditSink });
    let activeToken: string | undefined;

    const server = new Server({ name: 'test-mcp', version: '1.0.0' }, { capabilities: { tools: {} } });
    const adapter = new AccessKitMcpAdapter(jwtFactory, { resolveToken: () => activeToken });
    adapter.registerTool({
      name: 'tickets.get_context',
      description: 'Get protected ticket context',
      inputSchema: Type.Object(
        {
          ticketId: Type.Optional(akField(Type.String(), { sensitivity: 'INTERNAL' })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
        },
        { additionalProperties: false },
      ),
      handler: async ({ ctx, input, signal }) =>
        enforcer.enforceRead({
          ctx,
          contract: TestTicketContract,
          action: 'ticket:mcp_get_context',
          resourceId: input.ticketId ?? TICKET_A1.id,
          signal,
          arrayItemFilters: arrayFilters,
          loadRecord: async () => TICKET_A1,
        }),
    });
    adapter.attachToServer(server);

    const [cTx, sTx] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([server.connect(sTx), client.connect(cTx)]);

    try {
      const list = await client.listTools();
      assert.equal(JSON.stringify(list.tools[0]).includes('x-ak'), false);

      // 非委任拒否
      activeToken = await mintJwt(privateKey, { sub: 'user-mgr-a', roles: ['manager'] });
      const noAct = await client.callTool({ name: 'tickets.get_context', arguments: { ticketId: TICKET_A1.id } });
      assert.equal(noAct.isError, true);

      // 正常委任 MCP
      activeToken = await mintJwt(privateKey, {
        sub: 'user-mgr-a',
        roles: ['manager'],
        act: { sub: 'ai-1', ak_kind: 'ai_agent', roles: ['manager'], scope: 'tickets:read pii:read_raw' },
      });
      const okRes = await client.callTool({ name: 'tickets.get_context', arguments: { ticketId: TICKET_A1.id } });
      assert.notEqual(okRes.isError, true);
      const text = (okRes.content as Array<{ text: string }>)[0]!.text;
      assert.equal(text.includes('VIP refund'), false);
      assert.equal(text.includes('John Miller'), false);
      assert.equal(audits[0]?.ctx.principal.id, 'user-mgr-a');
      assert.equal(audits[0]?.ctx.actor?.id, 'ai-1');

      // DLP 503 Fail-closed
      failDlp = true;
      const errRes = await client.callTool({ name: 'tickets.get_context', arguments: { ticketId: TICKET_A1.id } });
      assert.equal(errRes.isError, true);
      assert.equal((errRes.content as Array<{ text: string }>)[0]!.text.includes('dlp.down'), false);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
