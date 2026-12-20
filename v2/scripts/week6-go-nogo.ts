import { analyzeComparison, routeFaultEvidence } from './d12-results.js';
import { measureScope } from './d10-scope.js';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { identifyCandidate } from './candidate.js';
import { openDisposablePool } from './disposable-db.js';
import { localPresidio } from './fixture-services.js';
import {
  decide, dlpEvidence, equalScopeEvidence, freshnessEvidence, recoveryEvidence, generatedEvidence, logReadP95, missing, patchEvidence, probeEvidence, probeReadP95, result, reviewEvidence, sameCandidate, shadowEvidence, storedColumnEvidence,
  type Check, type Evidence,
} from './week6-decision.js';

const directory = 'docs/measurements';
const output = join(directory, 'v2-week6-go-nogo.json');
const staging = mkdtempSync(join(tmpdir(), 'accesskit-week6-'));
const workspace = join(staging, 'v2');
const env = {
  ...process.env, NODE_PATH: '', RUN_LIVE_PRESIDIO: '1',
  AK_SEED: process.env.AK_SEED ?? '20261220', AK_RUNS: process.env.AK_RUNS ?? '500',
  AK_GATE_RUNS: process.env.AK_GATE_RUNS ?? '2000',
};
const config = {
  node: process.version, pnpm: process.env.npm_config_user_agent?.split(' ')[0], platform: process.platform + '/' + process.arch,
  seed: Number(env.AK_SEED), runs: Number(env.AK_RUNS), gateRuns: Number(env.AK_GATE_RUNS),
  warmup: Number(process.env.BENCH_WARMUP ?? 30), samples: Number(process.env.BENCH_RUNS ?? 300),
  dlpSamples: Number(process.env.BENCH_DLP_RUNS ?? 25), timeoutMs: Number(process.env.AK_DLP_TIMEOUT_MS ?? 300),
};
const checks: Evidence = {};
const runs: Record<string, { exit: number | null; passed?: number; skipped?: number; failed?: number }> = {};

function readJson(file: string): unknown {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; }
}

// Never include child output in the report. A failing test may print fixture values.
function run(key: Check, args: string[], test?: { min: number; skips?: number }) {
  const child = spawnSync('pnpm', args, { cwd: workspace, env, encoding: 'utf8', timeout: 300_000 });
  const text = child.stdout ?? '';
  const count = (name: string) => Number(text.match(new RegExp('^# ' + name + ' (\\d+)$', 'm'))?.[1]);
  const passed = count('pass'), skipped = count('skipped'), failed = count('fail');
  runs[key] = { exit: child.status, ...(test ? { passed, skipped, failed } : {}) };
  if (child.error || child.status === null) checks[key] = missing('Command interrupted');
  else if (child.status !== 0 || failed > 0) checks[key] = result(false, 'Command failed (exit ' + child.status + ')');
  else if (test && (!(passed >= test.min) || skipped !== (test.skips ?? 0) || failed !== 0 || count('cancelled') !== 0 || count('todo') !== 0)) {
    checks[key] = missing('Incomplete TAP results');
  } else checks[key] = result(true, test ? 'Passed: ' + passed + ', skipped: ' + skipped : 'Command passed');
  console.log(key, checks[key]?.status);
  return text;
}

function runTest(key: Check, file: string, min: number) {
  return run(key, ['exec', 'node', '--import', 'tsx', '--test', '--test-reporter=tap', file], { min });
}

function records(output: string, label: string): unknown[] {
  const prefix = '# [' + label + '] ';
  return output.split('\n').filter((line) => line.startsWith(prefix)).map((line) => {
    try { return JSON.parse(line.slice(prefix.length)); } catch { return null; }
  });
}

async function availablePresidio() {
  const { analyzer, anonymizer } = localPresidio(process.env);
  const statuses = await Promise.all([analyzer, anonymizer].map(async (url) => {
    try { return (await fetch(url + '/health', { signal: AbortSignal.timeout(1500) })).ok; }
    catch { return false; }
  }));
  return statuses.every(Boolean);
}

async function postgresVersion() {
  try {
    const pool = await openDisposablePool(process.env.DATABASE_URL, 1);
    try {
      const { rows } = await pool.query<{ server_version: string }>('SHOW server_version');
      return rows[0]?.server_version;
    } finally {
      await pool.end();
    }
  } catch {
    return undefined;
  }
}

async function main() {
  const candidate = identifyCandidate(staging);
  const baselineFile = join(directory, 'v2-baseline-casl.json');
  const baseline = readJson(baselineFile);
  const review = process.env.AK_WEEK6_EVIDENCE ? readJson(process.env.AK_WEEK6_EVIDENCE) : undefined;
  Object.assign(checks, reviewEvidence(review, candidate, (file) => {
    try {
      const path = join(directory, file);
      if (lstatSync(path).isFile()) return createHash('sha256').update(readFileSync(path)).digest('hex');
    } catch { /* Missing records cannot satisfy a prerequisite. */ }
    return undefined;
  }));
  const standard = Number.isSafeInteger(config.gateRuns) && config.seed === 20261220 && config.runs === 500 && config.gateRuns >= 2000 &&
    config.warmup === 30 && config.samples === 300 && config.dlpSamples === 25 && config.timeoutMs === 300;
  const pg = await postgresVersion();
  const live = await availablePresidio().catch(() => false);
  checks.pg16 = pg?.startsWith('16.') ? result(true, pg) : missing('Dedicated PostgreSQL 16 unavailable');
  let matrix: unknown;
  let storedColumnReads: unknown[] | undefined;
  let patchAndAudit: unknown[] | undefined;
  let d07: Record<string, unknown> | undefined;
  let d09: Record<string, unknown> | undefined;
  let d10: unknown;
  let d11: unknown;
  let faults: unknown[] | undefined;
  const benchmark = readJson(process.env.AK_D12_REPORT ?? join(directory, 'v2-d12.json'));
  const { evidence, readPairs } = analyzeComparison(benchmark, candidate);
  Object.assign(checks, evidence);
  const comparisonDigest = benchmark && createHash('sha256').update(JSON.stringify(benchmark)).digest('hex');
  let probes: unknown;
  let rowCounts: string | undefined;
  run('frozenInstall', ['install', '--frozen-lockfile', '--ignore-scripts', '--prefer-offline']);
  if (checks.frozenInstall?.status === 'PASS') {
    run('boundariesAndTypes', ['run', 'typecheck']);
    run('unitProperty', ['run', 'test:unit'], { min: 102, skips: 1 });
    // Use the same release metadata policy as the workspace install and CI.
    run('consumer', ['run', 'package:check', '--prefer-offline']);
    runTest('propagationGate', 'test/gate/single-source-propagation.gate.test.ts', 1);
    checks.propagationExample = checks.propagationGate;
    if (live) {
      const files = ['packages/protect/test/presidio.live.test.ts'];
      if (checks.pg16.status === 'PASS') files.push('test/gate/presidio-startup.live.test.ts');
      run('realPresidio', ['exec', 'node', '--import', 'tsx', '--test', '--test-reporter=tap',
        '--test-concurrency=1', ...files], { min: files.length });
    } else checks.realPresidio = missing('Presidio analyzer or anonymizer unavailable');
    if (checks.pg16.status === 'PASS') {
      const rows = runTest('pgRows', 'packages/authz-casl/test/property.test.ts', 5);
      rowCounts = rows.match(/^# \[rows\] (seed=\d+ fixed=\d+ direct=\d+ delegated=\d+ PG=\d+)$/m)?.[1];
      if (checks.pgRows?.status === 'PASS' && rowCounts !== 'seed=' + config.seed + ' fixed=17 direct=150 delegated=150 PG=317') {
        checks.pgRows = missing('Incomplete PG comparison');
      }
      runTest('pgTx', 'packages/enforce/test/pg-outbox.live.test.ts', 1);
      const gate = runTest('negativeGate', 'test/gate/contract-negative.gate.test.ts', 5);
      const line = gate.match(/^# \[gate-1\] (\{.*\})$/m)?.[1];
      if (line && checks.negativeGate?.status === 'PASS') {
        matrix = JSON.parse(line);
        Object.assign(checks, generatedEvidence(matrix, config.seed, config.gateRuns));
      }
      const readGate = runTest('storedColumnReads', 'test/gate/stored-column.gate.test.ts', 1);
      if (checks.storedColumnReads?.status === 'PASS') {
        storedColumnReads = records(readGate, 'stored-column');
        checks.storedColumnReads = storedColumnEvidence(storedColumnReads);
      }
      if (standard) {
        env.RUN_LIVE_PRESIDIO = live ? '1' : '0';
        run('probeExecution', ['exec', 'tsx', 'scripts/week6-probes.ts']);
        probes = readJson(join(workspace, 'probes.json'));
      } else checks.probeExecution = missing('Nonstandard run settings');
      if (live) {
        const output = runTest('admissionAndDlp', 'test/gate/d07.live.test.ts', 4);
        d07 = { admission: records(output, 'admission')[0], outages: records(output, 'outage'),
          routes: records(output, 'routes')[0], language: records(output, 'language')[0] };
        Object.assign(checks, dlpEvidence(d07.routes, d07.outages));
        if (checks.admissionAndDlp?.status === 'PASS' &&
            (!Array.isArray(d07.admission) || d07.admission.length !== 12 ||
             !Array.isArray(d07.language) || d07.language.length !== 24)) {
          checks.admissionAndDlp = missing('Incomplete authority or language counts');
        }

        const faultTest = runTest('allRouteFaults', 'test/gate/d12.live.test.ts', 1);
        faults = records(faultTest, 'd12-fault');
        if (checks.allRouteFaults?.status === 'PASS') {
          checks.allRouteFaults = routeFaultEvidence(faults, checks.outageZeroBytes);
        }
        const patch = runTest('patchAndAudit', 'test/gate/d08.live.test.ts', 2);
        patchAndAudit = records(patch, 'patch');
        if (checks.patchAndAudit?.status === 'PASS') checks.patchAndAudit = patchEvidence(patchAndAudit);
        const fresh = runTest('freshnessAndConcurrency', 'test/gate/d09-freshness.live.test.ts', 1);
        const recovery = runTest('auditRecovery', 'test/gate/d09-recovery.live.test.ts', 1);
        d09 = { routes: records(fresh, 'freshness'), snapshots: records(fresh, 'snapshots')[0],
          recovery: records(recovery, 'recovery')[0] };
        if (checks.freshnessAndConcurrency?.status === 'PASS') {
          checks.freshnessAndConcurrency = freshnessEvidence(d09.routes, d09.snapshots);
        }
        if (checks.auditRecovery?.status === 'PASS') checks.auditRecovery = recoveryEvidence(d09.recovery);
        const comparison = runTest('equalScopeHttp', 'test/gate/d10.live.test.ts', 1);
        const scope = measureScope(workspace);
        const http = records(comparison, 'd10-http'), mcp = records(comparison, 'd10-mcp');
        d10 = { scope, http, mcp };
        if (checks.equalScopeHttp?.status === 'PASS') checks.equalScopeHttp = equalScopeEvidence(scope, http, mcp);
        const shadow = runTest('sameStateAndSideEffects', 'test/gate/d11.live.test.ts', 2);
        const reference = records(shadow, 'd11'), injections = records(shadow, 'd11-faults');
        d11 = { reference, injections };
        if (checks.sameStateAndSideEffects?.status === 'PASS') {
          checks.sameStateAndSideEffects = shadowEvidence(reference, injections);
        }
      } else {
        checks.admissionAndDlp = missing('Real Presidio required');
        checks.patchAndAudit = missing('Real Presidio required');
        checks.freshnessAndConcurrency = checks.auditRecovery = missing('Real Presidio required');
      }
    }
  }
  Object.assign(checks, probeEvidence(probes, baseline, candidate));
  checks.protocol = standard && sameCandidate(identifyCandidate(), candidate) && process.version === 'v22.12.0' && config.pnpm === 'pnpm/12.23.0'
    ? result(true, 'Stable candidate and D03 run settings') : missing('Candidate or run settings differ from D03');
  if (checks.baseline?.status === 'PASS' && JSON.stringify(readJson(baselineFile)) !== JSON.stringify(baseline)) {
    checks.baseline = missing('Baseline changed during collection');
  }
  const readProbe = checks.baseline?.status === 'PASS' && checks.probeExecution?.status === 'PASS'
    ? probeReadP95(probes, baseline, candidate) : null;
  for (const read of readPairs ?? []) logReadP95('pair ' + read.pair, read);
  if (readProbe) logReadP95('probe', readProbe);
  const summary = decide(checks);
  const report = {
    suite: 'accesskit-v2-mvp-week6-go-nogo', recordedAt: new Date().toISOString(),
    candidate, config, pg, livePresidioAvailable: live, runs, rowCounts, matrix, storedColumnReads, patchAndAudit, d07, d09, d10, d11, d12: { faults, comparisonDigest, readPairs }, readProbe, probes, ...summary,
  };
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  for (const v of summary.verdicts) console.log(v.id, v.decision, 'failed', v.failed, 'missing', v.missing);
  console.log('FINAL VERDICT', summary.decision, output);
  process.exitCode = summary.exitCode;
}

try {
  // Invalidate a previous decision even when collection is interrupted.
  mkdirSync(directory, { recursive: true });
  writeFileSync(output, JSON.stringify({ ...decide({}), collection: 'pending' }) + '\n');
  await main();
} finally {
  rmSync(staging, { recursive: true, force: true });
}
