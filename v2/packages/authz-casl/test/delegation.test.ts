import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CaslAuthzProvider,
  intersectStrings,
  resolveEffectiveAuthorities,
  type PolicyRulesRegistrar,
} from '../src/index.js';
import { makeCtx, SAMPLE_ROWS, TestTicketContract } from './fixtures.js';

describe('delegation: principal ∩ actor 単調縮小', () => {
  it('intersectStrings は片方が空配列なら必ず空配列を返す', () => {
    assert.deepEqual(intersectStrings(['manager', 'agent'], []), []);
    assert.deepEqual(intersectStrings([], ['manager']), []);
    assert.deepEqual(intersectStrings(['agent', 'agent', 'manager'], ['manager', 'agent']), [
      'agent',
      'manager',
    ]);
  });

  it('actor の allowedRoles / allowedScopes が空なら SQL・Read・Write すべて拒否される', () => {
    const registrar: PolicyRulesRegistrar = (auth, { can }) => {
      // Even a registrar that ignores the delegation limits must not grant access.
      if (auth.delegated || (auth.roles.includes('manager') && auth.scopes.includes('tickets:read'))) {
        can('read', 'Ticket', ['id', 'title'], { tenant_id: auth.tenantId });
      }
      if (auth.delegated || (auth.roles.includes('manager') && auth.scopes.includes('tickets:write'))) {
        can('update', 'Ticket', ['status'], { tenant_id: auth.tenantId });
      }
    };
    const provider = new CaslAuthzProvider(registrar);

    const ctxNoRoles = makeCtx({
      roles: ['manager'],
      scopes: ['tickets:read', 'tickets:write'],
      actor: { id: 'bot-1', kind: 'ai_agent', allowedRoles: [], allowedScopes: ['tickets:read'] },
    });
    const ctxNoScopes = makeCtx({
      roles: ['manager'],
      scopes: ['tickets:read', 'tickets:write'],
      actor: { id: 'bot-1', kind: 'ai_agent', allowedRoles: ['manager'], allowedScopes: [] },
    });

    for (const ctx of [ctxNoRoles, ctxNoScopes]) {
      const sqlRes = provider.compileListWhere(ctx, TestTicketContract);
      assert.equal(sqlRes.ok, true);
      if (sqlRes.ok) {
        assert.equal(sqlRes.value.sql, '("tenant_id" = $1) AND (FALSE)');
        assert.deepEqual(sqlRes.value.params, ['tenant-alpha']);
        assert.equal(sqlRes.value.nextParamIndex, 2);
      }

      const readRes = provider.authorizeRead(ctx, TestTicketContract, SAMPLE_ROWS[0]!);
      assert.equal(readRes.ok, false);
      if (!readRes.ok) assert.equal(readRes.error.code, 'AUTHZ_DENIED');

      const writeRes = provider.authorizeWriteFields(ctx, TestTicketContract, SAMPLE_ROWS[0]!, [
        'status',
      ]);
      assert.equal(writeRes.ok, false);
    }
  });

  it('壊れたポリシーが delegated=true で権限を過剰付与しても二重評価で昇格を阻止する', () => {
    const buggyRegistrar: PolicyRulesRegistrar = (auth, { can }) => {
      if (auth.delegated) {
        can('read', 'Ticket', ['id', 'title', 'internal_note'], { tenant_id: auth.tenantId });
        can('update', 'Ticket', ['status', 'priority', 'internal_note'], {
          tenant_id: auth.tenantId,
        });
        return;
      }
      if (auth.roles.includes('agent')) {
        can('read', 'Ticket', ['id', 'title'], {
          tenant_id: auth.tenantId,
          assignee_id: auth.principalId,
        });
        can('update', 'Ticket', ['status'], {
          tenant_id: auth.tenantId,
          assignee_id: auth.principalId,
        });
      }
    };

    const provider = new CaslAuthzProvider(buggyRegistrar);
    const delegatedAgent = makeCtx({
      principalId: 'user-agt-a1',
      roles: ['agent'],
      scopes: ['tickets:read', 'tickets:write'],
      actor: {
        id: 'ai-agent-1',
        kind: 'ai_agent',
        allowedRoles: ['agent'],
        allowedScopes: ['tickets:read', 'tickets:write'],
      },
    });

    const otherRowRead = provider.authorizeRead(delegatedAgent, TestTicketContract, SAMPLE_ROWS[2]!);
    assert.equal(otherRowRead.ok, false);

    const ownRowRead = provider.authorizeRead(delegatedAgent, TestTicketContract, SAMPLE_ROWS[0]!);
    assert.equal(ownRowRead.ok, true);
    if (ownRowRead.ok) {
      assert.equal(ownRowRead.value.allowedFields.has('internal_note'), false);
      assert.deepEqual([...ownRowRead.value.allowedFields].sort(), ['id', 'title']);
    }

    const escalatedWrite = provider.authorizeWriteFields(
      delegatedAgent,
      TestTicketContract,
      SAMPLE_ROWS[0]!,
      ['priority'],
    );
    assert.equal(escalatedWrite.ok, false);

    const sqlRes = provider.compileListWhere(delegatedAgent, TestTicketContract, { tableAlias: 't' });
    assert.equal(sqlRes.ok, true);
    if (sqlRes.ok) {
      assert.match(sqlRes.value.sql, /"t"\."assignee_id" = \$\d+/);
      assert.ok(sqlRes.value.params.includes('user-agt-a1'));
    }
  });

  it('resolveEffectiveAuthorities は principal と actor の積集合を返す', () => {
    const ctx = makeCtx({
      roles: ['manager', 'auditor'],
      scopes: ['tickets:read', 'tickets:write', 'pii:read_raw'],
      actor: {
        id: 'mcp-bot',
        kind: 'ai_agent',
        allowedRoles: ['manager', 'admin'],
        allowedScopes: ['tickets:read'],
      },
    });
    const { principalAuthority, effectiveAuthority, delegated } = resolveEffectiveAuthorities(ctx);
    assert.equal(delegated, true);
    assert.deepEqual(principalAuthority.roles, ['manager', 'auditor']);
    assert.deepEqual(effectiveAuthority.roles, ['manager']);
    assert.deepEqual(effectiveAuthority.scopes, ['tickets:read']);
  });
});
