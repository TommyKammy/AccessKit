import { managerBudgetMs, readP95, missing, result, sameCandidate, type Candidate, type Evidence } from './week6-decision.js';

export const orders = ['AD', 'DA', 'AD'] as const;
export const httpRoutes = ['httpList', 'httpRead', 'httpPatch'] as const;
const routes = [...httpRoutes, 'mcpList', 'mcpRead'];
export type Series = {
  pair: number; arm: 'A' | 'D' | 'dlp'; route: string;
  warmup: number; attempts: number; errors: string[]; audits: number;
  calls: number; analyzer: number; anonymizer: number; ms: number[]; dlpMs: number[];
};

export function p95(values: number[]) {
  return values.toSorted((a, b) => a - b)[Math.ceil(0.95 * values.length) - 1]!;
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function times(v: unknown, n: number): v is number[] {
  return Array.isArray(v) && v.length === n && v.every((t) => Number.isFinite(t) && t > 0);
}

export function comparisonEvidence(input: unknown, candidate: Candidate): Evidence {
  return analyzeComparison(input, candidate).evidence;
}

type ReadPair = ReturnType<typeof readP95> & { pair: number; order: string };

// Recompute from per-request timings. A rounded summary or a manual PASS cannot fill G3.
export function analyzeComparison(input: unknown, candidate: Candidate): {
  evidence: Evidence; readPairs: ReadPair[] | null;
} {
  if (!record(input) || !sameCandidate(input.candidate, candidate) || input.protocol !== 'D03-v1' ||
      !Array.isArray(input.series)) return { evidence: {}, readPairs: null };
  const rows = input.series.filter(record);
  const pairs = rows.filter((r) => r.arm !== 'dlp');
  const dlp = rows.filter((r) => r.arm === 'dlp');
  const valid = input.parity === true && input.complete === true && input.timeoutMs === 300 &&
    input.node === 'v22.12.0' && input.pg === '16.16' && input.pnpm === 'pnpm/12.23.0' &&
    input.series.length === rows.length && rows.every((r, i) => i < 18 ? r.arm !== 'dlp' : r.arm === 'dlp');
  const failed = (r: Record<string, unknown>) => Array.isArray(r.errors) && r.errors.length > 0;
  const complete = (r: Record<string, unknown>, warm: number, n: number) =>
    r.attempts === n && r.warmup === warm && r.audits === n + warm &&
    Array.isArray(r.errors) && !r.errors.length && times(r.ms, n);
  let managerFailed = input.parity === false || pairs.some((r) => failed(r) ||
    [r.calls, r.analyzer, r.anonymizer].some((n) => typeof n === 'number' && n > 0));
  let matched = 0;
  const deltas: number[] = [];
  const reads: ReadPair[] = [];
  for (const [i, order] of orders.entries()) {
    for (const [j, route] of httpRoutes.entries()) {
      const a = pairs[i * 6 + order.indexOf('A') * 3 + j];
      const d = pairs[i * 6 + order.indexOf('D') * 3 + j];
      if (!a || !d || a.arm !== 'A' || d.arm !== 'D' || a.pair !== i + 1 || d.pair !== i + 1 ||
          a.route !== route || d.route !== route || !times(a.ms, 300) || !times(d.ms, 300)) continue;
      const aMs = p95(a.ms), dMs = p95(d.ms);
      const delta = dMs - aMs;
      if (route === 'httpRead') reads.push({ pair: i + 1, order, ...readP95(aMs, dMs) });
      deltas.push(delta);
      if (delta > managerBudgetMs) managerFailed = true;
      if ([a, d].every((r) => complete(r, 30, 300) && r.calls === 0 && r.analyzer === 0 && r.anonymizer === 0)) matched++;
    }
  }
  const dlpFailed = dlp.some((r) => failed(r) || (times(r.ms, 25) && p95(r.ms) > 300));
  const measured = dlp.length === 15 && dlp.every((r, i) => r.route === routes[i % 5] &&
    r.pair === Math.floor(i / 5) + 1 && complete(r, 3, 25) && times(r.dlpMs, 25) &&
    typeof r.calls === 'number' && Number.isSafeInteger(r.calls) && r.calls >= 28 && r.analyzer === r.calls &&
    typeof r.anonymizer === 'number' && Number.isSafeInteger(r.anonymizer) && r.anonymizer >= 28);
  const completePairs = valid && matched === 9 && pairs.length === 18;
  const evidence = {
    threeAlternatingPairs: managerFailed ? result(false, 'Parity, manager request, bypass or +5 ms budget failed')
      : completePairs ? result(true, '9 deltas (ms) ' + JSON.stringify(deltas))
      : missing('Incomplete D03 manager measurements'),
    allDlpRoutes: dlpFailed ? result(false, 'DLP route failure or p95 over 300 ms')
      : valid && measured ? result(true, '3 x 5 routes, 375 measurements with Presidio')
      : missing('Incomplete D03 live DLP measurements'),
  };
  return { evidence, readPairs: completePairs ? reads : null };
}

export function routeFaultEvidence(rows: unknown[], outage: Evidence['outageZeroBytes']) {
  if (outage?.status === 'FAIL' || rows.some((r) => record(r) &&
      [r.protectedBytes, r.failedWrites, r.failedAuditRows].some((n) => typeof n === 'number' && n > 0))) {
    return result(false, 'Fault response or side effect mismatch');
  }
  return outage?.status === 'PASS' && rows.length === 5 && routes.every((route) => rows.some((r) =>
    record(r) && r.route === route && r.allow === 1 && r.expired === 1 && r.protectedBytes === 0 &&
    r.failedWrites === 0 && r.failedAuditRows === 0 && r.auditError === (route.startsWith('mcp') ? 'mcpError' : 503)))
    ? result(true, 'Five routes: allow, expiry, audit failure and six DLP faults each')
    : missing('Incomplete route fault matrix');
}
