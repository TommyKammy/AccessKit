import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decodeSealedJsonUtf8, JsonProtector } from '@accesskit/protect';
import { AccessKitEnforcer } from '../src/index.js';
import {
  createTestAuthz,
  InMemoryTxStore,
  makeCtx,
  makeSampleTicket,
  maskJohnDlp,
  TestTicketContract,
  ticketArrayFilters,
  type InMemoryTxHandle,
} from './fixtures.js';

describe('AccessKitEnforcer.enforceRead & enforceList', () => {
  it('enforceRead: readAuditMode=fail_closed は監査失敗時に 503、best_effort は 200', async () => {
    const ticket = makeSampleTicket();
    const mgrCtx = makeCtx({
      principalId: 'user-mgr-a',
      roles: ['manager'],
      scopes: ['tickets:read', 'pii:read_raw'],
    });

    const storeClosed = new InMemoryTxStore([ticket]);
    storeClosed.failNextAuditWrite = true;
    const resClosed = await new AccessKitEnforcer<InMemoryTxHandle>(
      createTestAuthz(),
      new JsonProtector(maskJohnDlp),
      { auditSink: storeClosed, readAuditMode: 'fail_closed' },
    ).enforceRead({
      ctx: mgrCtx,
      contract: TestTicketContract,
      action: 'ticket:read',
      resourceId: ticket.id,
      loadRecord: async () => ticket,
    });
    assert.equal(resClosed.ok, false);

    const storeBest = new InMemoryTxStore([ticket]);
    storeBest.failNextAuditWrite = true;
    const resBest = await new AccessKitEnforcer<InMemoryTxHandle>(
      createTestAuthz(),
      new JsonProtector(maskJohnDlp),
      { auditSink: storeBest, readAuditMode: 'best_effort' },
    ).enforceRead({
      ctx: mgrCtx,
      contract: TestTicketContract,
      action: 'ticket:read',
      resourceId: ticket.id,
      loadRecord: async () => ticket,
    });
    assert.equal(resBest.ok, true);
  });

  it('enforceList: MCP クランプと他テナント行混入の最終防衛が機能する', async () => {
    const store = new InMemoryTxStore();
    const enforcer = new AccessKitEnforcer<InMemoryTxHandle>(
      createTestAuthz(),
      new JsonProtector(maskJohnDlp),
      { auditSink: store },
    );
    const mcpCtx = makeCtx({
      principalId: 'user-mgr-a',
      roles: ['manager'],
      scopes: ['tickets:read', 'pii:read_raw'],
      channel: 'mcp',
      actor: { id: 'ai-1', kind: 'ai_agent', allowedRoles: ['manager'], allowedScopes: ['tickets:read'] },
    });

    let observedLimit = -1;
    const okRes = await enforcer.enforceList({
      ctx: mcpCtx,
      contract: TestTicketContract,
      action: 'ticket:list',
      tableAlias: 't',
      requestedLimit: 50,
      arrayItemFilters: ticketArrayFilters,
      loadPage: async ({ limit }) => {
        observedLimit = limit;
        return { rows: [makeSampleTicket()], nextCursor: null };
      },
    });
    assert.equal(observedLimit, 10);
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      const parsed = JSON.parse(decodeSealedJsonUtf8(okRes.value.bytes)) as { items: Array<Record<string, unknown>> };
      assert.equal('internal_note' in parsed.items[0]!, false);
    }

    const leakRes = await enforcer.enforceList({
      ctx: mcpCtx,
      contract: TestTicketContract,
      action: 'ticket:list',
      loadPage: async () => ({
        rows: [makeSampleTicket({ id: 'leak-beta', tenant_id: 'tenant-beta' })],
        nextCursor: null,
      }),
    });
    assert.equal(leakRes.ok, false);
    if (!leakRes.ok) assert.equal(leakRes.error.reasonTag, 'authz.read.tenant_mismatch');
  });
});
