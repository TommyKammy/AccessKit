import { evaluateTicketShadow } from './shadow-ticket.js';
import { localPresidio } from './fixture-services.js';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Pool, PoolClient } from 'pg';
import { openDisposablePool } from './disposable-db.js';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import { JwtContextFactory } from '@accesskit/contract';
import { CaslAuthzProvider } from '@accesskit/authz-casl';
import { JsonProtector, PresidioDlpProvider, type DlpProvider } from '@accesskit/protect';
import {
  AccessKitEnforcer,
  createPgTransactionRunner,
  PgAuditOutboxSink,
  ShadowModeWrapper,
  type ShadowDiffSummary,
} from '@accesskit/enforce';
import { TicketContract } from '../examples/v2-mvp/src/ticket.contract.js';
import { ticketPolicyRegistrar } from '../examples/v2-mvp/src/ticket.policy.js';
import { createV2TicketApp } from '../examples/v2-mvp/src/ticket.routes.js';
import { createV2TicketMcpServer } from '../examples/v2-mvp/src/ticket.mcp.js';

const { analyzer: PRESIDIO_ANALYZER_URL, anonymizer: PRESIDIO_ANONYMIZER_URL } = localPresidio(process.env);
const OUT_FILE = resolve(process.cwd(), 'probes.json');

const WARMUP_RUNS = Number(process.env.BENCH_WARMUP ?? '30');
const MEASURE_RUNS = Number(process.env.BENCH_RUNS ?? '300');
const DLP_MEASURE_RUNS = Number(process.env.BENCH_DLP_RUNS ?? '25');
const DLP_TIMEOUT_BUDGET_MS = Number(process.env.AK_DLP_TIMEOUT_MS ?? '300');

const ISSUER = 'https://auth.accesskit.local';
const AUDIENCE = 'accesskit-mvp';
const TICKET_READ_ID = '11111111-1111-4111-8111-000000000001';
const TICKET_PATCH_ID = '11111111-1111-4111-8111-000000000002';

interface LatencyStats {
  readonly runs: number;
  readonly minMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
  readonly meanMs: number;
  readonly samplesMs?: readonly number[];
}

const round = (n: number): number => Math.round(n * 1000) / 1000;

function summarize(samples: number[]): LatencyStats {
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (p: number): number => {
    const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
    return sorted[Math.max(0, idx)]!;
  };
  return {
    runs: sorted.length,
    minMs: round(sorted[0]!),
    p50Ms: pick(50),
    p95Ms: pick(95),
    p99Ms: pick(99),
    maxMs: round(sorted[sorted.length - 1]!),
    meanMs: round(sorted.reduce((a, b) => a + b, 0) / sorted.length),
  };
}

async function measure(
  label: string, warmup: number, runs: number, fn: (iter: number) => Promise<void>, retainSamples = false,
): Promise<LatencyStats> {
  for (let i = 0; i < warmup; i++) await fn(i);
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    await fn(warmup + i);
    samples.push(performance.now() - t0);
  }
  const stats = summarize(samples);
  console.log(`[v2-bench] ${label.padEnd(32)} p50=${stats.p50Ms.toFixed(2)}ms  p95=${stats.p95Ms.toFixed(2)}ms`);
  return retainSamples ? { ...stats, samplesMs: samples } : stats;
}

async function mintToken(
  privateKey: CryptoKey,
  opts: {
    sub: string;
    tid: string;
    roles: string[];
    scope: string;
    channels: string[];
    act?: { sub: string; ak_kind: 'ai_agent'; roles: string[]; scope: string };
  },
): Promise<string> {
  const payload: Record<string, unknown> = {
    tid: opts.tid,
    roles: opts.roles,
    scope: opts.scope,
    ak_ch: opts.channels,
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
    .setExpirationTime('1h')
    .sign(privateKey);
}

class CountingDlpProvider implements DlpProvider {
  public calls = 0;
  constructor(private readonly inner: DlpProvider) {}
  async anonymizeText(text: string, signal: AbortSignal) {
    this.calls += 1;
    return this.inner.anonymizeText(text, signal);
  }
}

async function measureDx() {
  const baselineRoutes = await readFile(resolve(process.cwd(), 'examples/baseline-casl/src/routes.ts'), 'utf8');
  const baselineHelpers = await readFile(resolve(process.cwd(), 'examples/baseline-casl/src/helpers.ts'), 'utf8');
  const v2Routes = await readFile(resolve(process.cwd(), 'examples/v2-mvp/src/ticket.routes.ts'), 'utf8');
  const v2Mcp = await readFile(resolve(process.cwd(), 'examples/v2-mvp/src/ticket.mcp.ts'), 'utf8');

  const countLoc = (src: string): number =>
    src.split('\n').map((l) => l.trim()).filter((l) => l.length > 0 && !l.startsWith('//') && !l.startsWith('*')).length;

  const forbiddenManual = [
    /\bability\.can\s*\(/g,
    /\bpermittedFieldsOf\s*\(/g,
    /\bprojectAndMaskTicket\s*\(/g,
    /\binsertAuditOutbox\s*\(/g,
    /\bINSERT\s+INTO\s+audit_outbox/gi,
  ];
  const combined = `${v2Routes}\n${v2Mcp}`;
  const manualSecurityCallsInV2 = forbiddenManual.reduce((s, re) => s + (combined.match(re)?.length ?? 0), 0);

  const baselineLoc = countLoc(baselineRoutes) + countLoc(baselineHelpers);
  const v2Loc = countLoc(v2Routes) + countLoc(v2Mcp);
  const ratio = round(v2Loc / Math.max(1, baselineLoc));
  return { baselineLoc, v2Loc, ratio, manualSecurityCallsInV2 };
}

async function resetDb(pool: Pool): Promise<void> {
  await pool.query(
    `UPDATE tickets SET version = 1, status = 'in_progress', priority = 'medium', title = 'SSO SAML certificate rotation assistance' WHERE id = $1::uuid`,
    [TICKET_PATCH_ID],
  );
  await pool.query('TRUNCATE TABLE audit_outbox RESTART IDENTITY');
}

async function main(): Promise<void> {
  const pool = await openDisposablePool(process.env.DATABASE_URL, 10);
  const livePresidio = process.env.RUN_LIVE_PRESIDIO === '1';
  const baseDlp = new PresidioDlpProvider({
    analyzerUrl: PRESIDIO_ANALYZER_URL, anonymizerUrl: PRESIDIO_ANONYMIZER_URL, language: 'en',
  });
  const countingDlp = new CountingDlpProvider(baseDlp);

  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const jwtFactory = new JwtContextFactory({
    issuer: ISSUER,
    audience: AUDIENCE,
    keyResolver: publicKey,
    algorithms: ['EdDSA'],
    policyVersion: TicketContract.version,
  });

  const txRunner = createPgTransactionRunner(pool);
  const enforcer = new AccessKitEnforcer<PoolClient>(
    new CaslAuthzProvider(ticketPolicyRegistrar),
    new JsonProtector(countingDlp),
    { auditSink: new PgAuditOutboxSink(pool), defaultDlpTimeoutMs: DLP_TIMEOUT_BUDGET_MS },
  );

  const app = createV2TicketApp({ pool, txRunner, jwtFactory, enforcer });
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => server.once('listening', r));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind ephemeral port');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  let activeMcpToken: string | undefined;
  const { server: mcpServer } = createV2TicketMcpServer({
    pool,
    jwtFactory,
    enforcer,
    resolveToken: () => activeMcpToken,
    requireDelegation: true,
  });
  const [cTx, sTx] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: 'week6-bench-mcp', version: '1.0.0' });
  await Promise.all([mcpServer.connect(sTx), mcpClient.connect(cTx)]);

  const v2Scenarios: Record<string, LatencyStats> = {};

  try {
    await resetDb(pool);
    const mgrToken = await mintToken(privateKey, {
      sub: 'user-mgr-a', tid: 'tenant-alpha', roles: ['manager'], scope: 'tickets:read tickets:write pii:read_raw', channels: ['http'],
    });
    const agtToken = await mintToken(privateKey, {
      sub: 'user-agt-a1', tid: 'tenant-alpha', roles: ['agent'], scope: 'tickets:read tickets:write', channels: ['http'],
    });
    const mcpMgrToken = await mintToken(privateKey, {
      sub: 'user-mgr-a', tid: 'tenant-alpha', roles: ['manager'], scope: 'tickets:read pii:read_raw', channels: ['mcp'],
      act: { sub: 'ai-bench-agent', ak_kind: 'ai_agent', roles: ['manager'], scope: 'tickets:read' },
    });

    countingDlp.calls = 0;
    v2Scenarios['list.manager'] = await measure('GET /v1/tickets (manager)', WARMUP_RUNS, MEASURE_RUNS, async () => {
      const r = await fetch(`${baseUrl}/v1/tickets?limit=20`, { headers: { authorization: `Bearer ${mgrToken}` } });
      if (r.status !== 200) throw new Error(`list.manager ${r.status}`);
      await r.arrayBuffer();
    });
    v2Scenarios['read.manager'] = await measure('GET /v1/tickets/:id (manager)', WARMUP_RUNS, MEASURE_RUNS, async () => {
      const r = await fetch(`${baseUrl}/v1/tickets/${TICKET_READ_ID}`, { headers: { authorization: `Bearer ${mgrToken}` } });
      if (r.status !== 200) throw new Error(`read.manager ${r.status}`);
      await r.arrayBuffer();
    }, true); // Keep the unrounded detail timings in request order for independent review.
    let currentVer = 1;
    v2Scenarios['patch.manager'] = await measure('PATCH /v1/tickets/:id (manager)', WARMUP_RUNS, MEASURE_RUNS, async (i) => {
      const r = await fetch(`${baseUrl}/v1/tickets/${TICKET_PATCH_ID}`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${mgrToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ version: currentVer, priority: i % 2 === 0 ? 'high' : 'medium' }),
      });
      if (r.status !== 200) throw new Error(`patch.manager ${r.status}`);
      currentVer = ((await r.json()) as { version: number }).version;
    }, true); // Preserve PATCH timings in request order, excluding warmup.
    const managerDlpCalls = countingDlp.calls;
    const dx = await measureDx();
    if (!livePresidio) {
      await writeFile(OUT_FILE, JSON.stringify({ dx, managerDlpCalls, v2Scenarios, livePresidio }));
      return;
    }
    countingDlp.calls = 0;

    v2Scenarios['read.agent.dlp'] = await measure('GET /v1/tickets/:id (agent+DLP)', 3, DLP_MEASURE_RUNS, async () => {
      const r = await fetch(`${baseUrl}/v1/tickets/${TICKET_READ_ID}`, { headers: { authorization: `Bearer ${agtToken}` } });
      if (r.status !== 200) throw new Error(`read.agent.dlp ${r.status}`);
      await r.arrayBuffer();
    });
    const httpDlpCalls = countingDlp.calls;
    countingDlp.calls = 0;
    activeMcpToken = mcpMgrToken;
    v2Scenarios['mcp.get_context.detail'] = await measure('MCP tickets.get_context', 3, DLP_MEASURE_RUNS, async () => {
      const r = await mcpClient.callTool({ name: 'tickets.get_context', arguments: { ticketId: TICKET_READ_ID } });
      if (r.isError) throw new Error('mcp detail failed');
    });

    const mcpDlpCalls = countingDlp.calls;
    const shadow = new ShadowModeWrapper();
    const diffs: ShadowDiffSummary[] = [];
    const legacy = { status: 200, body: { id: TICKET_READ_ID, title: 'Legacy', extra: true } };
    const manager = await jwtFactory.fromBearerToken(mgrToken, 'http');
    if (!manager.ok) throw new Error('shadow ctx failed');
    const auditCount = async () => (await pool.query('SELECT count(*) FROM audit_outbox')).rows[0].count;
    const before = await auditCount();
    const ret = await shadow.execute({
      action: 'ticket:read', channel: 'http', awaitShadow: true,
      runLegacy: async () => legacy,
      inspectLegacy: (r) => ({ allowed: r.status === 200, topLevelKeys: Object.keys(r.body) }),
      runShadowAccessKit: (signal) => evaluateTicketShadow(pool, manager.value,
        { kind: 'read', id: TICKET_READ_ID }, { async anonymizeText() { throw new Error('Unexpected DLP'); } }, signal),
      onDiff: (d) => diffs.push(d),
    });
    const shadowExample = ret === legacy && diffs.length === 1 &&
      diffs[0]!.legacyOnlyFields.includes('extra') && before === await auditCount();
    await writeFile(OUT_FILE, JSON.stringify({
      dx, managerDlpCalls, v2Scenarios, livePresidio, httpDlpCalls, mcpDlpCalls, shadowExample,
    }));
  } finally {
    await resetDb(pool).catch(() => { process.exitCode = 1; });
    await mcpClient.close();
    await mcpServer.close();
    server.close();
    await pool.end();
  }
}

main().catch(() => {
  console.error('Week 6 probe failed');
  process.exitCode = 1;
});
