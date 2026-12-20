import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  freezeSecurityContext,
  ok,
} from '@accesskit/contract';
import { CaslAuthzProvider } from '@accesskit/authz-casl';
import { decodeSealedJsonUtf8, JsonProtector, type DlpProvider } from '@accesskit/protect';
import { AccessKitEnforcer, type AuditEvent, type AuditSink } from '@accesskit/enforce';
import { ExtendedTicketContract, loadExtendedTicketApp } from './ticket-variant.js';

describe('Week 6 Gate ②: 単一ソース自動伝播（新規 RESTRICTED 項目追加）', () => {
  it('部品試験で一覧・詳細・代理への非開示と更新拒否を確認する', async () => {
    const { ticketPolicyRegistrar } = await loadExtendedTicketApp();
    const audits: AuditEvent[] = [];
    const auditSink: AuditSink = { async record(ev) { audits.push(ev); return ok(undefined); } };
    const passthroughDlp: DlpProvider = {
      async anonymizeText(text) { return ok({ anonymizedText: text, entitiesDetected: 0 }); },
    };
    const enforcer = new AccessKitEnforcer(
      new CaslAuthzProvider(ticketPolicyRegistrar),
      new JsonProtector(passthroughDlp),
      { auditSink },
    );

    const sampleRow = {
      id: '11111111-1111-4111-8111-000000000001',
      tenant_id: 'tenant-alpha',
      assignee_id: 'user-agt-a1',
      status: 'open',
      priority: 'high',
      title: 'Propagation check',
      description: 'Plain text',
      customer_email: 'alice@example.com',
      internal_note: 'SECRET-NOTE',
      compliance_hold_code: 'HOLD-LAWSUIT-9999',
      version: 1,
      comments: [],
    };

    const agentHttp = freezeSecurityContext({
      tenantId: 'tenant-alpha',
      principal: { id: 'user-agt-a1', kind: 'user', roles: ['agent'], scopes: ['tickets:read', 'tickets:write'], attributes: {} },
      channel: 'http',
      correlationId: 'prop-agent-http',
      issuedAt: 1_760_000_000,
      expiresAt: 1_760_003_600,
      policyVersion: ExtendedTicketContract.version,
    });

    const mgrMcp = freezeSecurityContext({
      tenantId: 'tenant-alpha',
      principal: { id: 'user-mgr-a', kind: 'user', roles: ['manager'], scopes: ['tickets:read', 'pii:read_raw'], attributes: {} },
      actor: { id: 'ai-agent', kind: 'ai_agent', allowedRoles: ['manager'], allowedScopes: ['tickets:read', 'pii:read_raw'] },
      channel: 'mcp',
      correlationId: 'prop-mgr-mcp',
      issuedAt: 1_760_000_000,
      expiresAt: 1_760_003_600,
      policyVersion: ExtendedTicketContract.version,
    });

    const listRes = await enforcer.enforceList({
      ctx: agentHttp,
      contract: ExtendedTicketContract,
      action: 'ticket:list',
      loadPage: async () => ({ rows: [sampleRow], nextCursor: null }),
    });
    assert.equal(listRes.ok, true);
    if (listRes.ok) assert.equal(decodeSealedJsonUtf8(listRes.value.bytes).includes('HOLD-LAWSUIT-9999'), false);

    const readRes = await enforcer.enforceRead({
      ctx: agentHttp,
      contract: ExtendedTicketContract,
      action: 'ticket:read',
      resourceId: sampleRow.id,
      loadRecord: async () => sampleRow,
    });
    assert.equal(readRes.ok, true);
    if (readRes.ok) assert.equal(decodeSealedJsonUtf8(readRes.value.bytes).includes('HOLD-LAWSUIT-9999'), false);

    const writeDeny = await enforcer.enforceWrite({
      ctx: agentHttp,
      contract: ExtendedTicketContract,
      action: 'ticket:update',
      resourceId: sampleRow.id,
      rawInput: { version: 1, compliance_hold_code: 'TAMPERED' },
      txRunner: { async withTransaction<T>(fn: (tx: any) => Promise<T>) { return fn({ query: async () => ({ rows: [] }) }); } },
      loadForUpdate: async () => sampleRow,
      applyPatch: async () => sampleRow,
    });
    assert.equal(writeDeny.ok, false);
    if (!writeDeny.ok) assert.equal(writeDeny.error.reasonTag, 'authz.write.field_denied.compliance_hold_code');

    const mcpRes = await enforcer.enforceRead({
      ctx: mgrMcp,
      contract: ExtendedTicketContract,
      action: 'ticket:mcp_get_context',
      resourceId: sampleRow.id,
      loadRecord: async () => sampleRow,
    });
    assert.equal(mcpRes.ok, true);
    if (mcpRes.ok) {
      assert.equal(decodeSealedJsonUtf8(mcpRes.value.bytes).includes('HOLD-LAWSUIT-9999'), false);
      assert.ok(mcpRes.value.evidence.redactedFields.includes('compliance_hold_code'));
    }
    assert.equal(audits.length, 4);
  });
});
