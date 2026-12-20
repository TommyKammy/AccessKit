import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Type } from '@sinclair/typebox';
import { akField, defineResourceContract } from '@accesskit/contract';
import { CaslAuthzProvider, type PolicyRulesRegistrar } from '../src/index.js';
import { makeCtx, SAMPLE_ROWS, TestTicketContract } from './fixtures.js';

const testRegistrar: PolicyRulesRegistrar = (auth, { can, cannot }) => {
  const roles = new Set(auth.roles);
  const scopes = new Set(auth.scopes);

  if (roles.has('manager')) {
    if (scopes.has('tickets:read')) {
      can('read', 'Ticket', undefined, { tenant_id: auth.tenantId });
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
      can(
        'read',
        'Ticket',
        [...TestTicketContract.index.fields.keys()].filter(
          (f) => !TestTicketContract.index.restrictedPaths.includes(f),
        ),
        { tenant_id: auth.tenantId, assignee_id: auth.principalId },
      );
    }
    if (scopes.has('tickets:write')) {
      can('update', 'Ticket', ['status', 'title'], {
        tenant_id: auth.tenantId,
        assignee_id: auth.principalId,
      });
    }
  }
};

describe('CaslAuthzProvider: 認可・ProtectionDirective・Write原子検証', () => {
  const provider = new CaslAuthzProvider(testRegistrar);

  it('テナント不一致のレコードは manager でも即座に拒否される', () => {
    const mgr = makeCtx({
      tenantId: 'tenant-alpha',
      roles: ['manager'],
      scopes: ['tickets:read', 'pii:read_raw'],
    });
    const res = provider.authorizeRead(mgr, TestTicketContract, SAMPLE_ROWS[3]!);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error.reasonTag, 'authz.read.tenant_mismatch');
  });

  it('manager HTTP は Presidio 0ms バイパス、manager 代理 MCP は RESTRICTED 除去＋DLP強制', () => {
    const mgrHttp = makeCtx({
      roles: ['manager'],
      scopes: ['tickets:read', 'pii:read_raw'],
      channel: 'http',
    });
    const httpDir = provider.authorizeRead(mgrHttp, TestTicketContract, SAMPLE_ROWS[0]!);
    assert.equal(httpDir.ok, true);
    if (httpDir.ok) {
      assert.equal(httpDir.value.allowRawPii, true);
      assert.equal(httpDir.value.runDlpOnFreeText, false);
      assert.equal(httpDir.value.allowedFields.has('internal_note'), true);
    }

    const mgrMcpDelegated = makeCtx({
      roles: ['manager'],
      scopes: ['tickets:read', 'pii:read_raw'],
      channel: 'mcp',
      actor: {
        id: 'claude-agent',
        kind: 'ai_agent',
        allowedRoles: ['manager'],
        allowedScopes: ['tickets:read', 'pii:read_raw'],
      },
    });
    const mcpDir = provider.authorizeRead(mgrMcpDelegated, TestTicketContract, SAMPLE_ROWS[0]!);
    assert.equal(mcpDir.ok, true);
    if (mcpDir.ok) {
      assert.equal(mcpDir.value.allowRawPii, false);
      assert.equal(mcpDir.value.runDlpOnFreeText, true);
      assert.equal(mcpDir.value.allowedFields.has('internal_note'), false);
      assert.equal(mcpDir.value.maxItemsPerCall, 10);
    }
  });

  it('authorizeWriteFields は許可項目と禁止項目が混在したとき原子的に全拒否する', () => {
    const agent = makeCtx({
      principalId: 'user-agt-a1',
      roles: ['agent'],
      scopes: ['tickets:write'],
    });

    assert.equal(
      provider.authorizeWriteFields(agent, TestTicketContract, SAMPLE_ROWS[0]!, ['status']).ok,
      true,
    );

    const deniedRole = provider.authorizeWriteFields(agent, TestTicketContract, SAMPLE_ROWS[0]!, [
      'status',
      'priority',
    ]);
    assert.equal(deniedRole.ok, false);
    if (!deniedRole.ok) assert.equal(deniedRole.error.reasonTag, 'authz.write.field_denied.priority');

    const mgr = makeCtx({ roles: ['manager'], scopes: ['tickets:write'] });
    const nonWritable = provider.authorizeWriteFields(mgr, TestTicketContract, SAMPLE_ROWS[0]!, [
      'status',
      'tenant_id',
    ]);
    assert.equal(nonWritable.ok, false);
    if (!nonWritable.ok) {
      assert.equal(nonWritable.error.reasonTag, 'authz.write.non_writable_field.tenant_id');
    }
  });
});

it('whole-resource grants include declared containers while field and delegation limits still apply', () => {
  const leaf = akField(Type.String(), { sensitivity: 'INTERNAL', freeText: true });
  const contract = defineResourceContract({
    ...TestTicketContract,
    readSchema: Type.Object({ details: Type.Object({ label: leaf }), notes: Type.Array(leaf) }),
  });
  const record = { tenant_id: 'tenant-alpha', details: { label: 'a' }, notes: ['b'], extra: true };
  const provider = new CaslAuthzProvider((auth, { can, cannot }) => {
    can('read', 'Ticket', undefined, { tenant_id: auth.tenantId });
    if (auth.delegated) cannot('read', 'Ticket', ['notes'], { tenant_id: auth.tenantId });
  });
  const direct = provider.authorizeRead(makeCtx(), contract, record);
  assert.ok(direct.ok);
  assert.deepEqual(direct.value.allowedFields, new Set(['details', 'notes']));

  const delegated = provider.authorizeRead(makeCtx({
    channel: 'mcp', actor: { id: 'agent', kind: 'ai_agent', allowedRoles: ['agent'], allowedScopes: ['tickets:read'] },
  }), contract, record);
  assert.ok(delegated.ok);
  assert.deepEqual(delegated.value.allowedFields, new Set(['details']));
  assert.equal(delegated.value.runDlpOnFreeText, true);

  const scoped = new CaslAuthzProvider((auth, { can }) => {
    can('read', 'Ticket', ['notes'], { tenant_id: auth.tenantId });
  }).authorizeRead(makeCtx(), contract, record);
  assert.ok(scoped.ok);
  assert.deepEqual(scoped.value.allowedFields, new Set(['notes']));
});
