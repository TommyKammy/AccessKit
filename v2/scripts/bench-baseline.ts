import { identifyCandidate } from './candidate.js';
import { localPresidio } from './fixture-services.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { execSync } from 'node:child_process';
import type { Pool } from 'pg';
import { openDisposablePool } from './disposable-db.js';
import { serve } from '@hono/node-server';
import { generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import { PresidioDlpProvider } from '@accesskit/protect';
import { createBaselineApp } from '../examples/baseline-casl/src/app.js';

const WARMUP_RUNS = Number(process.env.BENCH_WARMUP ?? '30');
const MEASURE_RUNS = Number(process.env.BENCH_RUNS ?? '300');
const PRESIDIO_RUNS = Number(process.env.BENCH_PRESIDIO_RUNS ?? '20');
const OUT_FILE = resolve(process.cwd(), 'docs/measurements/v2-baseline-casl.json');

const ISSUER = 'https://auth.accesskit.local';
const AUDIENCE = 'accesskit-mvp';
const POLICY_VERSION = '2026-12.1';

const TICKET_READ_ID = '11111111-1111-4111-8111-000000000001';
const TICKET_PATCH_ID = '11111111-1111-4111-8111-000000000002';
const TICKET_OTHER_AGENT_ID = '11111111-1111-4111-8111-000000000003';
const TICKET_BETA_ID = '22222222-2222-4222-8222-000000000001';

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

async function mintToken(
  privateKey: CryptoKey,
  claims: { sub: string; tid: string; roles: string[] },
): Promise<string> {
  return new SignJWT({
    tid: claims.tid,
    roles: claims.roles,
    scope: claims.roles.includes('manager') ? 'tickets:read tickets:write pii:read_raw' : 'tickets:read tickets:write',
    ak_ch: ['http'],
    ak_pkind: 'user',
  })
    .setProtectedHeader({ alg: 'EdDSA' })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(claims.sub)
    .setJti(crypto.randomUUID())
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(privateKey);
}

async function measureScenario(
  name: string,
  warmup: number,
  runs: number,
  fn: (iter: number) => Promise<void>,
  retainSamples = false,
): Promise<LatencyStats> {
  for (let i = 0; i < warmup; i++) await fn(i);
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    await fn(warmup + i);
    samples.push(performance.now() - t0);
  }
  const stats = summarize(samples);
  console.log(`[bench] ${name.padEnd(32)} p50=${stats.p50Ms.toFixed(2)}ms  p95=${stats.p95Ms.toFixed(2)}ms`);
  return retainSamples ? { ...stats, samplesMs: samples } : stats;
}

async function resetMutableState(pool: Pool): Promise<void> {
  await pool.query(
    `UPDATE tickets
     SET version = 1, status = 'in_progress', priority = 'medium', title = 'SSO SAML certificate rotation assistance'
     WHERE id = $1::uuid`,
    [TICKET_PATCH_ID],
  );
  await pool.query('TRUNCATE TABLE audit_outbox RESTART IDENTITY');
}

async function main(): Promise<void> {
  await mkdir(dirname(OUT_FILE), { recursive: true });
  await writeFile(OUT_FILE, JSON.stringify({ collection: 'pending' }) + '\n');
  const { analyzer: PRESIDIO_ANALYZER_URL, anonymizer: PRESIDIO_ANONYMIZER_URL } = localPresidio(process.env);
  const candidate = identifyCandidate();
  const pool = await openDisposablePool(process.env.DATABASE_URL, 10);
  const pgVersion = (await pool.query<{ version: string }>('SELECT version()')).rows[0]?.version ?? 'unknown';

  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const dlp = new PresidioDlpProvider({ analyzerUrl: PRESIDIO_ANALYZER_URL, anonymizerUrl: PRESIDIO_ANONYMIZER_URL });
  const app = createBaselineApp({ pool, dlp, publicKey, issuer: ISSUER, audience: AUDIENCE, policyVersion: POLICY_VERSION });

  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => server.once('listening', r));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Failed to bind ephemeral port');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    await resetMutableState(pool);
    const tokens = {
      manager: await mintToken(privateKey, { sub: 'user-mgr-a', tid: 'tenant-alpha', roles: ['manager'] }),
      agent: await mintToken(privateKey, { sub: 'user-agt-a1', tid: 'tenant-alpha', roles: ['agent'] }),
    };

    // Sanity assertions
    const agtRes = await fetch(`${baseUrl}/v1/tickets/${TICKET_READ_ID}`, {
      headers: { authorization: `Bearer ${tokens.agent}` },
    });
    if (agtRes.status !== 200) throw new Error('Sanity agent read failed');
    const otherRes = await fetch(`${baseUrl}/v1/tickets/${TICKET_OTHER_AGENT_ID}`, {
      headers: { authorization: `Bearer ${tokens.agent}` },
    });
    if (otherRes.status !== 403) throw new Error('Sanity other agent 403 failed');
    const betaRes = await fetch(`${baseUrl}/v1/tickets/${TICKET_BETA_ID}`, {
      headers: { authorization: `Bearer ${tokens.manager}` },
    });
    if (betaRes.status !== 404) throw new Error('Sanity cross-tenant 404 failed');

    await resetMutableState(pool);
    const scenarios: Record<string, LatencyStats> = {};

    scenarios['list.manager'] = await measureScenario('GET /v1/tickets (manager)', WARMUP_RUNS, MEASURE_RUNS, async () => {
      const r = await fetch(`${baseUrl}/v1/tickets?limit=20`, { headers: { authorization: `Bearer ${tokens.manager}` } });
      if (r.status !== 200) throw new Error(`list.manager ${r.status}`);
      await r.arrayBuffer();
    });
    scenarios['read.manager'] = await measureScenario('GET /v1/tickets/:id (manager)', WARMUP_RUNS, MEASURE_RUNS, async () => {
      const r = await fetch(`${baseUrl}/v1/tickets/${TICKET_READ_ID}`, { headers: { authorization: `Bearer ${tokens.manager}` } });
      if (r.status !== 200) throw new Error(`read.manager ${r.status}`);
      await r.arrayBuffer();
    }, true); // Keep the unrounded detail timings in request order for independent review.
    let ver = 1;
    scenarios['patch.manager'] = await measureScenario('PATCH /v1/tickets/:id (manager)', WARMUP_RUNS, MEASURE_RUNS, async (i) => {
      const r = await fetch(`${baseUrl}/v1/tickets/${TICKET_PATCH_ID}`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${tokens.manager}`, 'content-type': 'application/json' },
        body: JSON.stringify({ version: ver, priority: i % 2 === 0 ? 'high' : 'medium' }),
      });
      if (r.status !== 200) throw new Error(`patch.manager ${r.status}`);
      ver = ((await r.json()) as { version: number }).version;
    }, true); // Preserve PATCH timings in request order, excluding warmup.

    // Separate the live-DLP workload from all three privileged measurements.
    await pool.query("UPDATE tickets SET version=1, priority='medium' WHERE id=$1", [TICKET_PATCH_ID]);
    ver = 1;
    scenarios['list.agent'] = await measureScenario('GET /v1/tickets (agent)', 3, 25, async () => {
      const r = await fetch(`${baseUrl}/v1/tickets?limit=10`, { headers: { authorization: `Bearer ${tokens.agent}` } });
      if (r.status !== 200) throw new Error(`list.agent ${r.status}`);
      await r.arrayBuffer();
    });
    scenarios['read.agent'] = await measureScenario('GET /v1/tickets/:id (agent)', 3, 25, async () => {
      const r = await fetch(`${baseUrl}/v1/tickets/${TICKET_READ_ID}`, { headers: { authorization: `Bearer ${tokens.agent}` } });
      if (r.status !== 200) throw new Error(`read.agent ${r.status}`);
      await r.arrayBuffer();
    });
    scenarios['patch.agent'] = await measureScenario('PATCH /v1/tickets/:id (agent)', 3, 25, async (i) => {
      const r = await fetch(`${baseUrl}/v1/tickets/${TICKET_PATCH_ID}`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${tokens.agent}`, 'content-type': 'application/json' },
        body: JSON.stringify({ version: ver, status: i % 2 === 0 ? 'in_progress' : 'open' }),
      });
      if (r.status !== 200) throw new Error(`patch.agent ${r.status}`);
      ver = ((await r.json()) as { version: number }).version;
    });

    let presidioProbe: LatencyStats | { skipped: true; reason: string };
    try {
      const h = await fetch(`${PRESIDIO_ANALYZER_URL}/health`, { signal: AbortSignal.timeout(1500) });
      if (!h.ok) throw new Error(`HTTP ${h.status}`);
      const sample = 'Customer John Miller called from +1-415-555-0192. Email john.miller@acme-corp.example.';
      presidioProbe = await measureScenario('presidio.analyze+anonymize', 3, PRESIDIO_RUNS, async () => {
        const an = await fetch(`${PRESIDIO_ANALYZER_URL}/analyze`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: sample, language: 'en' }),
        });
        if (!an.ok) throw new Error('Analyzer unavailable');
        const items = await an.json();
        if (!Array.isArray(items)) throw new Error('Invalid analyzer response');
        const anon = await fetch(`${PRESIDIO_ANONYMIZER_URL}/anonymize`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: sample, analyzer_results: items }),
        });
        if (!anon.ok || typeof (await anon.json() as { text?: unknown }).text !== 'string') throw new Error('Invalid anonymizer response');
      });
    } catch {
      presidioProbe = { skipped: true, reason: 'Presidio probe incomplete' };
    }

    const auditRowsWritten = Number((await pool.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM audit_outbox')).rows[0]?.cnt ?? '0');
    let gitRev = 'unknown';
    try { gitRev = execSync('git rev-parse --short HEAD', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch {}

    const report = {
      suite: 'accesskit-v2-mvp-baseline-casl',
      candidate,
      recordedAt: new Date().toISOString(),
      gitRev,
      runtime: { node: process.version, platform: `${process.platform}/${process.arch}`, postgres: pgVersion },
      config: { warmupRuns: WARMUP_RUNS, measureRuns: MEASURE_RUNS, agentWarmup: 3, agentRuns: 25, agentPage: 10, presidioRuns: PRESIDIO_RUNS },
      auditRowsWritten,
      scenarios,
      presidioProbe,
      week6BudgetP95Ms: Object.fromEntries(Object.entries(scenarios).map(([k, v]) => [k, v.p95Ms + 5])),
    };

    await resetMutableState(pool);
    await writeFile(OUT_FILE, JSON.stringify(report, null, 2) + '\n');
  } catch (error) {
    await resetMutableState(pool).catch(() => {});
    await writeFile(OUT_FILE, JSON.stringify({
      suite: 'accesskit-v2-mvp-baseline-casl', candidate, collection: 'failed',
    }) + '\n');
    throw error;
  } finally {
    server.close();
    await pool.end();
  }
  console.log(`[done] Saved baseline report to ${OUT_FILE}`);
}

main().catch(() => { console.error('Baseline collection failed'); process.exit(1); });
