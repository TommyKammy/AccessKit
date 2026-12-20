import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Type } from '@sinclair/typebox';
import { akField, defineResourceContract } from '@accesskit/contract';
import { CaslAuthzProvider } from '@accesskit/authz-casl';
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

for (const scenario of ['principal', 'principal-delegated', 'actor-array', 'allowed'] as const) {
  it('checks replacement of the complete writable subtree: ' + scenario, async () => {
    const leaf = akField(Type.String(), { sensitivity: 'INTERNAL' });
    const item = Type.Object({ label: leaf, hidden: Type.Optional(leaf) }, { additionalProperties: false });
    const writable = { sensitivity: 'INTERNAL', writable: true } as const;
    const contract = defineResourceContract({
      ...TestTicketContract,
      readSchema: Type.Object({ details: akField(item, writable), rows: akField(Type.Array(item), writable) }),
    });
    const actor = { id: 'a', kind: 'ai_agent', allowedRoles: ['agent'], allowedScopes: ['tickets:write'] } as const;
    const ctx = makeCtx({ actor: scenario === 'principal' ? undefined : actor });
    const authz = new CaslAuthzProvider((auth, { can, cannot }) => {
      const tenant = { tenant_id: auth.tenantId };
      can('read', 'Ticket', tenant);
      can('update', 'Ticket', ['details', 'rows'], tenant);
      cannot('update', 'Ticket', ['details.label'], { tenant_id: 'other' });
      if (scenario.startsWith('principal') && !auth.delegated) cannot('update', 'Ticket', ['details.hidden'], tenant);
      if (scenario === 'actor-array' && auth.delegated) cannot('update', 'Ticket', ['rows[].hidden'], tenant);
    });
    const initial = { ...makeSampleTicket({ version: 1 }), details: { label: 'old', hidden: 'old' }, rows: [] };
    const store = new InMemoryTxStore([initial]);
    const enforcer = new AccessKitEnforcer<InMemoryTxHandle>(authz, new JsonProtector(), { auditSink: store });
    let applied = 0;
    const result = await enforcer.enforceWrite({
      ctx, contract, action: 'ticket:update', resourceId: initial.id, txRunner: store,
      rawInput: { version: 1, details: { label: 'new' }, rows: [{ label: 'new', hidden: 'new' }] },
      loadForUpdate: async (tx) => tx.tickets.get(initial.id) ?? null,
      applyPatch: async (args) => { applied++; return applyInMemoryPatch(args); },
    });
    const allowed = scenario === 'allowed';
    assert.equal(result.ok, allowed);
    if (!result.ok) assert.equal(result.error.code, 'AUTHZ_DENIED');
    assert.equal(applied, Number(allowed));
    assert.equal(store.txCommitCount, 1);
    assert.equal(store.committedTickets.get(initial.id)!.version, allowed ? 2 : 1);
    assert.deepEqual(store.committedAudits.map(a => a.decision), [allowed ? 'allow' : 'deny']);
  });
}
