import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decodeSealedJsonUtf8, JsonProtector, type DlpProvider } from '@accesskit/protect';
import { AccessKitEnforcer, PgAuditOutboxSink } from '../src/index.js';
import {
  createTestAuthz,
  failing503Dlp,
  InMemoryTxStore,
  makeCtx,
  makeSampleTicket,
  maskJohnDlp,
  TestTicketContract,
  ticketArrayFilters,
  type InMemoryTxHandle,
  type TestTicketRecord,
} from './fixtures.js';

function applyInMemoryPatch(args: {
  tx: InMemoryTxHandle;
  current: TestTicketRecord;
  patch: Readonly<Record<string, unknown>>;
  permittedFields: readonly string[];
  expectedVersion: number;
}): TestTicketRecord | null {
  const row = args.tx.tickets.get(args.current.id);
  if (!row || row.version !== args.expectedVersion) return null;
  const updated: TestTicketRecord = { ...row };
  for (const field of args.permittedFields) {
    (updated as Record<string, unknown>)[field] = args.patch[field];
  }
  updated.version = row.version + 1;
  args.tx.tickets.set(updated.id, updated);
  return updated;
}

describe('AccessKitEnforcer.enforceWrite: TXロールバックと監査原子性', () => {
  it('DLP 503 時は applyPatch 実行後であっても DB 更新を完全に ROLLBACK する', async () => {
    const initial = makeSampleTicket({ status: 'open', version: 1 });
    const store = new InMemoryTxStore([initial]);
    const enforcer = new AccessKitEnforcer<InMemoryTxHandle>(
      createTestAuthz(),
      new JsonProtector(failing503Dlp),
      { auditSink: store },
    );

    const res = await enforcer.enforceWrite({
      ctx: makeCtx({ roles: ['agent'], scopes: ['tickets:read', 'tickets:write'] }),
      contract: TestTicketContract,
      action: 'ticket:update',
      resourceId: initial.id,
      rawInput: { version: 1, status: 'in_progress' },
      txRunner: store,
      arrayItemFilters: ticketArrayFilters,
      loadForUpdate: async (tx) => tx.tickets.get(initial.id) ?? null,
      applyPatch: async (args) => applyInMemoryPatch(args),
    });

    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error.code, 'DLP_UNAVAILABLE');
    assert.equal(store.txRollbackCount, 1);
    assert.equal(store.txCommitCount, 0);
    assert.equal(store.committedTickets.get(initial.id)!.version, 1);
    assert.equal(store.committedTickets.get(initial.id)!.status, 'open');
  });

  it('AuditSink 書込失敗時も業務更新を ROLLBACK する', async () => {
    const initial = makeSampleTicket({ status: 'open', version: 1 });
    const store = new InMemoryTxStore([initial]);
    store.failNextAuditWrite = true;
    const enforcer = new AccessKitEnforcer<InMemoryTxHandle>(
      createTestAuthz(),
      new JsonProtector(maskJohnDlp),
      { auditSink: store },
    );

    const res = await enforcer.enforceWrite({
      ctx: makeCtx({ roles: ['agent'], scopes: ['tickets:read', 'tickets:write'] }),
      contract: TestTicketContract,
      action: 'ticket:update',
      resourceId: initial.id,
      rawInput: { version: 1, status: 'in_progress' },
      txRunner: store,
      arrayItemFilters: ticketArrayFilters,
      loadForUpdate: async (tx) => tx.tickets.get(initial.id) ?? null,
      applyPatch: async (args) => applyInMemoryPatch(args),
    });

    assert.equal(res.ok, false);
    assert.equal(store.txRollbackCount, 1);
    assert.equal(store.committedTickets.get(initial.id)!.version, 1);
  });

  it('権限外フィールド更新の deny は業務データを無傷のまま deny 監査を COMMIT 保持する', async () => {
    const initial = makeSampleTicket({ priority: 'medium', status: 'open', version: 1 });
    const store = new InMemoryTxStore([initial]);
    const enforcer = new AccessKitEnforcer<InMemoryTxHandle>(
      createTestAuthz(),
      new JsonProtector(maskJohnDlp),
      { auditSink: store },
    );

    const res = await enforcer.enforceWrite({
      ctx: makeCtx({ roles: ['agent'], scopes: ['tickets:read', 'tickets:write'] }),
      contract: TestTicketContract,
      action: 'ticket:update',
      resourceId: initial.id,
      rawInput: { version: 1, status: 'in_progress', priority: 'urgent' },
      txRunner: store,
      loadForUpdate: async (tx) => tx.tickets.get(initial.id) ?? null,
      applyPatch: async (args) => applyInMemoryPatch(args),
    });

    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.error.httpStatus, 403);
    assert.equal(store.txCommitCount, 1);
    assert.equal(store.committedTickets.get(initial.id)!.priority, 'medium');
    assert.equal(store.committedAudits.length, 1);
    assert.equal(store.committedAudits[0]!.decision, 'deny');
  });

  it('正常系: agent はマスク+DLP適用、manager HTTP は DLP 0ms バイパスで原子 COMMIT する', async () => {
    const initial = makeSampleTicket({ status: 'open', version: 1 });
    const store = new InMemoryTxStore([initial]);
    const bombDlp: DlpProvider = {
      async anonymizeText() {
        assert.fail('DLP must be bypassed for manager HTTP');
      },
    };
    const mgrEnforcer = new AccessKitEnforcer<InMemoryTxHandle>(
      createTestAuthz(),
      new JsonProtector(bombDlp),
      { auditSink: store },
    );

    const mgrRes = await mgrEnforcer.enforceWrite({
      ctx: makeCtx({
        principalId: 'user-mgr-a',
        roles: ['manager'],
        scopes: ['tickets:read', 'tickets:write', 'pii:read_raw'],
      }),
      contract: TestTicketContract,
      action: 'ticket:update',
      resourceId: initial.id,
      rawInput: { version: 1, priority: 'urgent' },
      txRunner: store,
      arrayItemFilters: ticketArrayFilters,
      loadForUpdate: async (tx) => tx.tickets.get(initial.id) ?? null,
      applyPatch: async (args) => applyInMemoryPatch(args),
    });

    assert.equal(mgrRes.ok, true);
    if (mgrRes.ok) {
      const body = JSON.parse(decodeSealedJsonUtf8(mgrRes.value.bytes)) as Record<string, unknown>;
      assert.equal(body.version, 2);
      assert.equal(mgrRes.value.evidence.dlpCalls, 0);
    }
  });
});

it('拒否監査が失敗した場合は403を確定せず、監査障害503でロールバックする', async () => {
  for (const mode of ['result', 'throw'] as const) {
    const initial = makeSampleTicket();
    const store = new InMemoryTxStore([initial]);
    store.failNextAuditWrite = true;
    const enforcer = new AccessKitEnforcer<InMemoryTxHandle>(
      createTestAuthz(), new JsonProtector(maskJohnDlp), {
        readAuditMode: 'best_effort',
        auditSink: mode === 'result' ? store : { async record() { throw new Error('private sink detail'); } },
      });
    const res = await enforcer.enforceWrite({
      ctx: makeCtx({ roles: ['agent'] }),
      contract: TestTicketContract,
      action: 'ticket:update',
      resourceId: initial.id,
      rawInput: { version: 1, priority: 'urgent' },
      txRunner: store,
      loadForUpdate: async (tx) => tx.tickets.get(initial.id) ?? null,
      applyPatch: async () => assert.fail('No business update on denial'),
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error.httpStatus, 503);
      assert.equal(res.error.code, 'AUDIT_UNAVAILABLE');
      assert.equal(res.error.publicMessage, 'Security audit service is unavailable.');
    }
    assert.equal(store.txCommitCount, 0);
    assert.equal(store.txRollbackCount, 1);
    assert.deepEqual(store.committedTickets.get(initial.id), initial);
    assert.deepEqual(store.committedAudits, []);
  }
});

it('an outbox INSERT without a returned row is not an audit confirmation', async () => {
  const sink = new PgAuditOutboxSink({ async query() { return { rows: [] }; } });
  const result = await sink.record({
    ctx: makeCtx(), action: 'ticket:update', resourceType: 'Ticket', resourceId: 'test',
    decision: 'deny', reasonTag: 'denied', accessedFields: [], redactedFields: [], dlpApplied: false,
  });
  assert.ok(!result.ok && result.error.code === 'AUDIT_UNAVAILABLE');
});
