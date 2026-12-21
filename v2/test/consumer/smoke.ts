// Compile and run the same public API consumer on Node and workerd.
import { Type } from '@sinclair/typebox';
import { generateKeyPair, SignJWT } from 'jose';
import { akField, defineResourceContract, JwtContextFactory, ok } from '@accesskit/contract';
import { CaslAuthzProvider } from '@accesskit/authz-casl';
import { JsonProtector } from '@accesskit/protect';
import { AccessKitEnforcer, type AuditEvent } from '@accesskit/enforce';
import { AccessKitMcpAdapter } from '@accesskit/adapter-mcp';

async function test() {
  const policy = { maxItemsPerCall: 1, forceStripRestricted: true, forceDlpOnFreeText: true };
  const contract = defineResourceContract({
    name: 'Item', version: '1', tenantColumn: 'tenant_id', versionColumn: 'version',
    readSchema: Type.Object({
      id: akField(Type.String(), { sensitivity: 'PUBLIC' }),
      tenant_id: akField(Type.String(), { sensitivity: 'INTERNAL' }),
      version: akField(Type.Integer(), { sensitivity: 'INTERNAL' }),
      note: akField(Type.String(), { sensitivity: 'RESTRICTED' }),
    }, { additionalProperties: false }),
    channelDefaults: { http: policy, batch: policy, export: policy, mcp: policy },
  });
  const events: AuditEvent[] = [];
  const enforcer = new AccessKitEnforcer(
    new CaslAuthzProvider((auth, { can }) => {
      if (auth.roles.includes('reader') && auth.scopes.includes('read')) {
        can('read', 'Item', ['id', 'note'], { tenant_id: auth.tenantId });
      }
    }),
    new JsonProtector(),
    { auditSink: { async record(event) { events.push(event); return ok(undefined); } } },
  );

  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const token = await new SignJWT({
    tid: 'test', roles: ['reader'], scope: 'read', ak_ch: ['mcp'],
    act: { sub: 'delegate', ak_kind: 'ai_agent', roles: ['reader'], scope: 'read' },
  }).setProtectedHeader({ alg: 'ES256' }).setIssuer('fixture').setAudience('consumer')
    .setSubject('reader').setIssuedAt().setExpirationTime('5m').sign(privateKey);
  const adapter = new AccessKitMcpAdapter(new JwtContextFactory({
    issuer: 'fixture', audience: 'consumer', algorithms: ['ES256'],
    keyResolver: publicKey, policyVersion: contract.version,
  }));
  adapter.registerTool({
    name: 'items.read', description: 'Read one item',
    inputSchema: Type.Object({ id: Type.String() }, { additionalProperties: false }),
    handler: ({ ctx, input }) => enforcer.enforceRead({
      ctx, contract, action: 'item:read', resourceId: input.id,
      loadRecord: async () => ({ id: input.id, tenant_id: 'test', version: 1, note: 'private' }),
    }),
  });
  const result = await adapter.handleCallTool('items.read', { id: 'sample' }, { authInfo: { token } });
  const item = result.content[0];
  if (result.isError || result.content.length !== 1 || item?.type !== 'text' || item.text !== '{"id":"sample"}') {
    throw new Error('Unexpected protected MCP output');
  }
  const event = events[0];
  if (events.length !== 1 || event?.decision !== 'allow' || event.ctx.channel !== 'mcp' ||
      event.ctx.actor?.id !== 'delegate' || !event.redactedFields.includes('note')) {
    throw new Error('Expected one delegated MCP audit event');
  }
}

export default { test };
