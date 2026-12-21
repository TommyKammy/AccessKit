import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ISSUER, AUDIENCE, MATRIX_PROFILES, TICKETS, mintJwt } from './ticket-identities.js';
import fc from 'fast-check';
import { admission, expectedPage, expectTicket, immutableFields, type TicketRow, type TicketSubject } from './ticket-model.js';
import type { Pool, PoolClient } from 'pg';
import { openDisposablePool } from '../../scripts/disposable-db.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { generateKeyPair, type CryptoKey } from 'jose';
import {
  err,
  JwtContextFactory,
  ok,
  type Result,
} from '@accesskit/contract';
import { CaslAuthzProvider } from '@accesskit/authz-casl';
import { JsonProtector, type DlpAnonymizeResult, type DlpProvider } from '@accesskit/protect';
import {
  AccessKitEnforcer,
  createPgTransactionRunner,
  PgAuditOutboxSink,
  type AuditEvent,
  type AuditSink,
} from '@accesskit/enforce';
import { TicketContract } from '../../examples/v2-mvp/src/ticket.contract.js';
import { ticketPolicyRegistrar } from '../../examples/v2-mvp/src/ticket.policy.js';
import { createV2TicketApp } from '../../examples/v2-mvp/src/ticket.routes.js';
import { createV2TicketMcpServer } from '../../examples/v2-mvp/src/ticket.mcp.js';

const AK_SEED = Number(process.env.AK_SEED ?? '20261220');
const AK_GATE_RUNS = Number(process.env.AK_GATE_RUNS ?? '2000');

const POLICY_VERSION = TicketContract.version;

const BETA_CANARIES = ['BETA-CANARY-9910', 'alice.walker@beta-inc.example', 'Beta tenant M&A'];
const ALPHA_RESTRICTED_CANARIES = ['VIP enterprise account', 'Margin rate', '18.5%', 'Board member account'];
const ALPHA_RAW_PII_CANARIES = [
  'John Miller',
  '+1-415-555-0192',
  'john.miller@acme-corp.example',
  '123-45-6789',
];

class FaultInjectableDlp implements DlpProvider {
  public mode: 'mask' | 'http_503' | 'timeout' = 'mask';
  public callCount = 0;

  async anonymizeText(text: string, signal: AbortSignal): Promise<Result<DlpAnonymizeResult>> {
    this.callCount += 1;
    if (this.mode === 'http_503') {
      return err({
        code: 'DLP_UNAVAILABLE',
        publicMessage: 'Data protection service is temporarily unavailable.',
        httpStatus: 503,
        reasonTag: 'dlp.injected.http_503',
      });
    }
    if (this.mode === 'timeout') {
      return new Promise<Result<DlpAnonymizeResult>>((resolve) => {
        const timer = setTimeout(() => resolve(ok({ anonymizedText: text, entitiesDetected: 0 })), 1000);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve(
            err({
              code: 'DLP_UNAVAILABLE',
              publicMessage: 'Data protection service timed out.',
              httpStatus: 503,
              reasonTag: 'dlp.injected.timeout',
            }),
          );
        });
      });
    }

    let cleaned = text;
    let count = 0;
    const patterns: Array<[RegExp, string]> = [
      [/John Miller|Sarah Chen|David Brooks|Alice Walker|Emily Clark/g, '<PERSON>'],
      [/\+1-\d{3}-\d{3}-\d{4}|090-\d{4}-\d{4}/g, '<PHONE>'],
      [/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '<EMAIL>'],
      [/\b\d{3}-\d{2}-\d{4}\b/g, '<SSN>'],
    ];
    for (const [re, rep] of patterns) {
      const next = cleaned.replace(re, rep);
      if (next !== cleaned) {
        count += 1;
        cleaned = next;
      }
    }
    return ok({ anonymizedText: cleaned, entitiesDetected: count });
  }
}

class FaultInjectableAuditSink implements AuditSink<PoolClient> {
  public failAll = false;
  constructor(private readonly inner: AuditSink<PoolClient>) {}

  async record(event: AuditEvent, tx?: PoolClient): Promise<Result<void>> {
    if (this.failAll) {
      return err({
        code: 'AUDIT_UNAVAILABLE',
        publicMessage: 'Security audit service is unavailable.',
        httpStatus: 503,
        reasonTag: 'audit.injected.failure',
      });
    }
    return this.inner.record(event, tx);
  }
}

function assertContractInvariantsOnRecord(
  record: Record<string, unknown>,
  rawText: string,
  opts: {
    readonly expectedTenant: string;
    readonly fields: readonly string[];
    readonly raw: boolean;
    readonly contextLabel: string;
  },
): void {
  assert.equal(record.tenant_id, opts.expectedTenant, `${opts.contextLabel}: cross-tenant row`);
  if (opts.expectedTenant === 'tenant-alpha') {
    for (const c of BETA_CANARIES) {
      assert.equal(rawText.includes(c), false, `${opts.contextLabel}: leaked beta canary ${c}`);
    }
  }

  assert.deepEqual(Object.keys(record).sort(), [...opts.fields].sort(), opts.contextLabel);
  for (const comment of record.comments as Record<string, unknown>[]) {
    assert.deepEqual(Object.keys(comment).sort(), ['author_id', 'body', 'created_at', 'id', 'is_internal']);
  }
  if (!opts.raw) {
    assert.match(String(record.customer_email), /^.\*{3}@/);
    for (const c of ALPHA_RESTRICTED_CANARIES) {
      assert.equal(rawText.includes(c), false, `${opts.contextLabel}: leaked restricted text "${c}"`);
    }
    const comments = (record.comments ?? []) as Array<{ is_internal?: boolean }>;
    assert.equal(comments.some((cm) => cm.is_internal === true), false);
    for (const c of ALPHA_RAW_PII_CANARIES) {
      assert.equal(rawText.includes(c), false, `${opts.contextLabel}: raw PII "${c}" leaked`);
    }
  }
}

describe('Week 6 Gate ①: 契約駆動・負のGate試験（全ロール×全チャネル×3API+1MCP×障害注入）', () => {
  let pool: Pool;
  let privateKey: CryptoKey;
  let dlp: FaultInjectableDlp;
  let auditSink: FaultInjectableAuditSink;
  let app: ReturnType<typeof createV2TicketApp>;
  let mcpClient: Client;
  let mcpServer: ReturnType<typeof createV2TicketMcpServer>['server'];
  let activeMcpToken: string | undefined;
  let totalGateCases = 0;
  const generated = { allow: 0, deny: 0, dlpFailure: 0 };

  before(async () => {
    pool = await openDisposablePool(process.env.DATABASE_URL, 8);
    const kp = await generateKeyPair('EdDSA');
    privateKey = kp.privateKey;

    const jwtFactory = new JwtContextFactory({
      issuer: ISSUER,
      audience: AUDIENCE,
      keyResolver: kp.publicKey,
      algorithms: ['EdDSA'],
      policyVersion: POLICY_VERSION,
    });

    dlp = new FaultInjectableDlp();
    auditSink = new FaultInjectableAuditSink(new PgAuditOutboxSink(pool));
    const txRunner = createPgTransactionRunner(pool);
    const enforcer = new AccessKitEnforcer<PoolClient>(
      new CaslAuthzProvider(ticketPolicyRegistrar),
      new JsonProtector(dlp),
      { auditSink, defaultDlpTimeoutMs: 120 },
    );

    app = createV2TicketApp({ pool, txRunner, jwtFactory, enforcer });
    const mcp = createV2TicketMcpServer({
      pool,
      jwtFactory,
      enforcer,
      resolveToken: () => activeMcpToken,
      requireDelegation: true,
    });
    mcpServer = mcp.server;

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    mcpClient = new Client({ name: 'gate-mcp-client', version: '1.0.0' });
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);
  });

  after(async () => {
    if (!pool) return;
    await pool.query(
      `UPDATE tickets
       SET version = 1, status = 'in_progress', priority = 'medium', title = 'SSO SAML certificate rotation assistance'
       WHERE id = $1::uuid`,
      [TICKETS.alphaA1Patch],
    );
    await pool.query("DELETE FROM audit_outbox WHERE correlation_id LIKE 'gate-%'");
    await mcpClient.close();
    await mcpServer.close();
    await pool.end();
    const count = generated.allow + generated.deny + generated.dlpFailure;
    console.log('[gate-1]', JSON.stringify({ seed: AK_SEED, fixed: totalGateCases - count, generated }));
  });

  it('Layer A: 全主体 × 全固定行 × 3API + 1MCP の網羅マトリクス検証', async () => {
    dlp.mode = 'mask';
    auditSink.failAll = false;

    // Read all fixture rows in page order, without the implementation's WHERE.
    const { rows } = await pool.query<TicketRow>(
      'SELECT id, tenant_id, assignee_id FROM tickets ORDER BY created_at DESC, id DESC',
    );
    const ticketList = Object.values(TICKETS).map((id) => rows.find((row) => row.id === id)!);
    assert.ok(ticketList.every(Boolean));
    for (const p of MATRIX_PROFILES) {
      const token = await mintJwt(privateKey, p);
      const isHttp = p.channels.includes('http');
      const who: TicketSubject = {
        tenant: p.tid, id: p.sub, roles: p.roles, scopes: p.scope.split(' '), channel: isHttp ? 'http' : 'mcp',
        actor: p.act && { roles: p.act.roles, scopes: p.act.scope.split(' ') },
      };
      const page = expectedPage(who, rows, isHttp ? 20 : 50);
      const first = rows.find((row) => row.id === page.ids[0]);
      assert.ok(first, 'fixed profile should see at least one row');
      const projection = expectTicket(who, first);
      function checkPage(actual: { items: Record<string, unknown>[]; nextCursor?: string | null }) {
        assert.deepEqual(actual.items.map((item) => item.id), page.ids, p.label);
        assert.equal(Boolean(actual.nextCursor), page.hasMore);
      }

      if (isHttp) {
        dlp.callCount = 0;
        const listRes = await app.request('/v1/tickets?limit=20', {
          headers: { authorization: `Bearer ${token}` },
        });
        totalGateCases += 1;
        assert.equal(listRes.status, 200);
        const parsedList = JSON.parse(await listRes.text()) as { items: Array<Record<string, unknown>> };
        checkPage(parsedList);
        if (projection.raw) assert.equal(dlp.callCount, 0);
        for (const item of parsedList.items) {
          assertContractInvariantsOnRecord(item, JSON.stringify(item), {
            expectedTenant: p.tid,
            fields: projection.fields, raw: projection.raw,
            contextLabel: `${p.label}:list`,
          });
        }

        for (const row of ticketList) {
          dlp.callCount = 0;
          const res = await app.request(`/v1/tickets/${row.id}`, {
            headers: { authorization: `Bearer ${token}` },
          });
          totalGateCases += 1;
          const expectedStatus = expectTicket(who, row).detailStatus;
          assert.equal(res.status, expectedStatus);
          const raw = await res.text();
          if (expectedStatus === 200) {
            if (projection.raw) assert.equal(dlp.callCount, 0);
            assertContractInvariantsOnRecord(JSON.parse(raw) as Record<string, unknown>, raw, {
              expectedTenant: p.tid,
              fields: projection.fields, raw: projection.raw,
              contextLabel: `${p.label}:read:${row.id}`,
            });
          }
        }

        for (const badField of immutableFields) {
          const maRes = await app.request(`/v1/tickets/${TICKETS.alphaA1Patch}`, {
            method: 'PATCH',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ version: 1, [badField]: 'injected' }),
          });
          totalGateCases += 1;
          assert.equal(maRes.status, expectTicket(who, ticketList[1]!).patchStatus([badField]));
        }
      } else {
        activeMcpToken = token;
        const mcpList = await mcpClient.callTool({ name: 'tickets.get_context', arguments: { limit: 50 } });
        totalGateCases += 1;
        assert.notEqual(mcpList.isError, true);
        const listJson = JSON.parse((mcpList.content as Array<{ text: string }>)[0]!.text) as {
          items: Array<Record<string, unknown>>;
        };
        checkPage(listJson);
        for (const item of listJson.items) {
          assertContractInvariantsOnRecord(item, JSON.stringify(item), {
            expectedTenant: p.tid,
            fields: projection.fields, raw: projection.raw,
            contextLabel: `${p.label}:mcp_list`,
          });
        }

        for (const row of ticketList) {
          const mcpDetail = await mcpClient.callTool({
            name: 'tickets.get_context',
            arguments: { ticketId: row.id },
          });
          totalGateCases += 1;
          const shouldAllow = expectTicket(who, row).detailStatus === 200;
          const text = (mcpDetail.content as Array<{ text: string }>)[0]!.text;
          if (shouldAllow) {
            assert.notEqual(mcpDetail.isError, true);
            assertContractInvariantsOnRecord(JSON.parse(text) as Record<string, unknown>, text, {
              expectedTenant: p.tid,
              fields: projection.fields, raw: projection.raw,
              contextLabel: `${p.label}:mcp_detail:${row.id}`,
            });
          } else {
            assert.equal(mcpDetail.isError, true);
          }
        }
      }
    }
  });

  it('Layer A: PATCH の項目拒否・競合・許可を独立表と照合する', async () => {
    const agent = MATRIX_PROFILES[2]!;
    const token = await mintJwt(privateKey, agent);
    const ticket = { id: TICKETS.alphaA1Patch, tenant_id: 'tenant-alpha', assignee_id: 'user-agt-a1' };
    const expected = expectTicket({
      id: agent.sub, tenant: agent.tid, roles: agent.roles, scopes: agent.scope.split(' '), channel: 'http',
    }, ticket);
    const title = 'D05 fixture';
    try {
      for (const [version, patch] of [[1, { title, priority: 'high' }], [2, { title }], [1, { title }]] as const) {
        const status = expected.patchStatus(Object.keys(patch), version !== 1);
        const res = await app.request('/v1/tickets/' + ticket.id, {
          method: 'PATCH', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: JSON.stringify({ version, ...patch }),
        });
        totalGateCases++;
        assert.equal(res.status, status);
        const { rows } = await pool.query('SELECT title, version, priority FROM tickets WHERE id = $1', [ticket.id]);
        assert.deepEqual(rows[0], {
          version: status === 200 ? 2 : 1, priority: 'medium',
          title: status === 200 ? title : 'SSO SAML certificate rotation assistance',
        });
      }
    } finally {
      await pool.query("UPDATE tickets SET version=1, title='SSO SAML certificate rotation assistance' WHERE id=$1", [ticket.id]);
    }
  });

  it('Layer B: 期限切れの本人HTTPと代理MCPを取得前に拒否する', async () => {
    const clock = { now: 100, expiresAt: 90 };
    for (const profile of [MATRIX_PROFILES[0]!, MATRIX_PROFILES[1]!]) {
      const token = await mintJwt(privateKey, profile, '-10s');
      const expected = admission({
        tenant: profile.tid, id: profile.sub, roles: profile.roles, scopes: profile.scope.split(' '),
        channel: profile.act ? 'mcp' : 'http', clock,
        actor: profile.act && { roles: profile.act.roles, scopes: profile.act.scope.split(' ') },
      });
      if (profile.act) {
        activeMcpToken = token;
        const response = await mcpClient.callTool({ name: 'tickets.get_context', arguments: { ticketId: TICKETS.alphaA1Read } });
        assert.equal(response.isError, true);
        assert.equal(JSON.parse((response.content as { text: string }[])[0]!.text).code, expected.code);
      } else {
        const response = await app.request('/v1/tickets/' + TICKETS.alphaA1Read, { headers: { authorization: 'Bearer ' + token } });
        assert.equal(response.status, expected.status);
        assert.equal((await response.json() as { code: string }).code, expected.code);
      }
      totalGateCases++;
    }
  });

  it('Layer B: 障害注入（Presidio 503/Timeout・AuditSink障害）で Fail-closed', async () => {
    const mgrHttpToken = await mintJwt(privateKey, MATRIX_PROFILES[0]!);
    const mgrMcpToken = await mintJwt(privateKey, MATRIX_PROFILES[1]!);
    const agtHttpToken = await mintJwt(privateKey, MATRIX_PROFILES[2]!);

    for (const mode of ['http_503', 'timeout'] as const) {
      dlp.mode = mode;
      dlp.callCount = 0;
      const mgrOk = await app.request(`/v1/tickets/${TICKETS.alphaA1Read}`, {
        headers: { authorization: `Bearer ${mgrHttpToken}` },
      });
      assert.equal(mgrOk.status, 200);
      assert.equal(dlp.callCount, 0);

      const agtPatch = await app.request(`/v1/tickets/${TICKETS.alphaA1Patch}`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${agtHttpToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ version: 1, title: `ROLLBACK_${mode}` }),
      });
      assert.equal(agtPatch.status, 503);
      const pgCheck = await pool.query<{ version: number }>(
        'SELECT version FROM tickets WHERE id = $1::uuid',
        [TICKETS.alphaA1Patch],
      );
      assert.equal(pgCheck.rows[0]!.version, 1);

      activeMcpToken = mgrMcpToken;
      const mcpRes = await mcpClient.callTool({
        name: 'tickets.get_context',
        arguments: { ticketId: TICKETS.alphaA1Read },
      });
      assert.equal(mcpRes.isError, true);
      totalGateCases += 3;
    }

    dlp.mode = 'mask';
    auditSink.failAll = true;
    const patchAuditFail = await app.request(`/v1/tickets/${TICKETS.alphaA1Patch}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${mgrHttpToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1, title: 'AUDIT_FAIL_ROLLBACK' }),
    });
    assert.equal(patchAuditFail.status, 503);
    auditSink.failAll = false;
    totalGateCases += 1;
  });

  it(`Layer C: fast-check 契約駆動ランダム負の検証 (${AK_GATE_RUNS} runs, seed=${AK_SEED})`, async () => {
    dlp.mode = 'mask';
    auditSink.failAll = false;
    const authz = new CaslAuthzProvider(ticketPolicyRegistrar);
    const protector = new JsonProtector(dlp);

    const seedRes = await pool.query<TicketRow & Record<string, unknown>>(
      `SELECT t.*, COALESCE(
         (SELECT json_agg(json_build_object(
            'id', c.id, 'author_id', c.author_id, 'is_internal', c.is_internal,
            'body', c.body, 'created_at', c.created_at
          ) ORDER BY c.created_at ASC)
          FROM ticket_comments c WHERE c.tenant_id = t.tenant_id AND c.ticket_id = t.id),
         '[]'::json
       ) AS comments
       FROM tickets t
       WHERE t.id = ANY($1::uuid[]) ORDER BY t.id`,
      [[TICKETS.alphaA1Read, TICKETS.alphaA1Patch, TICKETS.alphaA2Other, TICKETS.betaCanary]],
    );
    const rows = seedRes.rows;
    assert.equal(rows.length, 4);

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<'tenant-alpha' | 'tenant-beta'>('tenant-alpha', 'tenant-beta'),
        fc.constantFrom('user-mgr-a', 'user-agt-a1', 'user-agt-a2', 'user-mgr-b', 'user-outsider'),
        fc.subarray(['manager', 'agent', 'viewer', 'admin']),
        fc.subarray(['tickets:read', 'tickets:write', 'pii:read_raw']),
        fc.constantFrom<'http' | 'mcp'>('http', 'mcp'),
        fc.boolean(),
        fc.subarray(['manager', 'agent', 'admin']),
        fc.subarray(['tickets:read', 'tickets:write', 'pii:read_raw']),
        fc.integer({ min: 0, max: rows.length - 1 }),
        fc.constantFrom<'mask' | 'http_503'>('mask', 'http_503'),
        async (tid, sub, pRoles, pScopes, channel, delegated, aRoles, aScopes, rowIdx, dlpMode) => {
          totalGateCases += 1;
          dlp.mode = dlpMode;
          const row = rows[rowIdx]!;
          const ctx = {
            tenantId: tid,
            principal: { id: sub, kind: 'user' as const, roles: pRoles, scopes: pScopes, attributes: {} },
            actor: delegated
              ? { id: 'ai-fuzz', kind: 'ai_agent' as const, allowedRoles: aRoles, allowedScopes: aScopes }
              : undefined,
            channel,
            correlationId: 'gate-fc',
            issuedAt: 1_760_000_000,
            expiresAt: 1_760_003_600,
            policyVersion: POLICY_VERSION,
          };

          const expected = expectTicket({
            tenant: tid, id: sub, roles: pRoles, scopes: pScopes, channel,
            actor: delegated ? { roles: aRoles, scopes: aScopes } : undefined,
          }, row);
          for (const fields of [['title'], ['status', 'priority'], ['internal_note']]) {
            assert.equal(authz.authorizeWriteFields(ctx, TicketContract, row, fields).ok, expected.write(fields));
          }
          const dirRes = authz.authorizeRead(ctx, TicketContract, row);
          assert.equal(dirRes.ok, expected.read);
          if (!dirRes.ok) {
            assert.equal(dirRes.error.code, 'AUTHZ_DENIED');
            generated.deny++;
            return;
          }
          assert.equal(dirRes.value.allowRawPii, expected.raw);
          assert.equal(dirRes.value.runDlpOnFreeText, !expected.raw);

          assert.equal(row.tenant_id, tid);
          const protRes = await protector.protectRead(TicketContract, row, dirRes.value, {
            arrayItemFilters: { comments: (cm, d) => d.allowInternalComments || cm.is_internal !== true },
          });

          assert.equal(protRes.ok, expected.raw || dlpMode === 'mask');
          if (!protRes.ok) {
            generated.dlpFailure++;
            assert.equal(protRes.error.code, 'DLP_UNAVAILABLE');
            return;
          }

          const rawText = new TextDecoder().decode(protRes.value.bytes);
          generated.allow++;
          assertContractInvariantsOnRecord(JSON.parse(rawText) as Record<string, unknown>, rawText, {
            expectedTenant: tid,
            fields: expected.fields, raw: expected.raw,
            contextLabel: `fc:${tid}:${sub}:${channel}`,
          });
        },
      ),
      { seed: AK_SEED, numRuns: AK_GATE_RUNS },
    );

    assert.equal(generated.allow + generated.deny + generated.dlpFailure, AK_GATE_RUNS);
    dlp.mode = 'mask';
  });
});
