// ADR-064 §4 and ADR-072. Offline check of the HTTP timing evidence only, never a release decision.
// No network, DB, warmup or retry. The runner and evidence must belong to the same candidate.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const routes = ['list', 'detail', 'patch'];
const orders = ['AD', 'DA', 'AD'];
const p95 = values => values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
const duration = n => Number.isFinite(n) && n > 0;
const samples = (values, count) => Array.isArray(values) && values.length === count &&
  Array.from(values).every(duration);

const legacy = 'ADR-064-HTTP-1';
const preview = 'ADR-072-HTTP-1';

// The caller selects the protocol before collection. A report cannot opt into a higher limit.
export function checkMeasurements(report, candidate, protocol = legacy) {
  const listOverTarget = [];
  const missing = [], failed = [], deltas = [], live = [];
  const result = () => ({ decision: failed.length ? 'NO-GO' : missing.length ? 'INCOMPLETE' : 'GO',
    missing, failed, deltas, live,
    ...(protocol === preview ? { protocol, listOverTarget } : {}) });
  if (!/^[0-9a-f]{40}$/.test(candidate?.commit) || !/^[0-9a-f]{64}$/.test(candidate?.lock) ||
      typeof candidate.commit !== 'string' || typeof candidate.lock !== 'string' ||
      report?.candidate?.commit !== candidate.commit || report.candidate.lock !== candidate.lock ||
      ![legacy, preview].includes(protocol) || report.protocol !== protocol || !Array.isArray(report.series)) {
    missing.push('candidate or protocol');
    return result();
  }
  if (report.complete !== true || report.parity !== true || report.timeoutMs !== 300 ||
      report.node !== '26.13.0' || report.pg !== '17.12' || report.pnpm !== '12.23.0')
    missing.push('conditions');
  if (report.parity === false) failed.push('parity');
  // A series is identified by pair, arm, resource and operation. Reordering or
  // replacing a missing run with a duplicate never produces complete evidence.
  const schedule = [];
  const add = (pair, arm, resource) => {
    for (const route of routes) schedule.push([pair, arm, resource, route].join('/'));
  };
  add(0, 'A', 'Ticket');
  add(0, 'D', 'Ticket');
  orders.forEach((order, i) => { for (const arm of order) add(i + 1, arm, 'Ticket'); });
  for (let pair = 1; pair <= 3; pair++) {
    add(pair, 'live', 'Ticket');
    add(pair, 'live', 'Project');
  }
  const seen = new Map();
  if (report.series.length !== schedule.length) missing.push('series count');
  for (const [i, row] of report.series.entries()) {
    const key = [row?.pair, row?.arm, row?.resource, row?.route].join('/');
    if (Array.isArray(row?.errors) && row.errors.length) failed.push('request ' + i);
    if (!Number.isInteger(row?.pair) || ![row.arm, row.resource, row.route].every(v => typeof v === 'string') ||
        !schedule.includes(key)) { missing.push('unexpected ' + i); continue; }
    if (schedule[i] !== key || seen.has(key)) missing.push('order ' + i);
    const probe = row.arm === 'live';
    const [warmup, count] = probe ? [3, 25] : [30, 300];
    const requests = warmup + count;
    const calls = requests * (row.route === 'list' ? (probe ? 10 : 20) : 1);
    const validHttp = samples(row.ms, count);
    // Check each pair in place. Missing samples cannot erase a known deadline
    // failure elsewhere in this series, or shift which requests are compared.
    let inconsistent = false;
    let overDeadline = false;
    if (probe) {
      const http = Array.isArray(row.ms) ? row.ms : [];
      const dlp = Array.isArray(row.dlpMs) ? row.dlpMs : [];
      inconsistent = dlp.length !== count;
      for (let j = 0; j < count; j++) {
        if (!duration(http[j]) || !duration(dlp[j]) || dlp[j] > http[j]) {
          inconsistent = true;
          continue;
        }
        // A list interval spans ten calls, each with its own deadline.
        if (row.route !== 'list' && dlp[j] > 300) overDeadline = true;
      }
    }
    if (row.warmup !== warmup || row.attempts !== count || row.audits !== requests ||
        !Array.isArray(row.errors) || !validHttp ||
        row.analyzer !== calls || row.realPresidio !== true ||
        inconsistent) missing.push(key);
    const ms = validHttp ? p95(row.ms) : undefined;
    if (overDeadline || (ms !== undefined && row.arm !== 'A' && ms > 300)) failed.push(key);
    if (ms !== undefined) {
      if (probe) live.push({ key, ms });
      // A duplicate cannot erase a known budget violation.
      const prior = seen.get(key) ?? ms;
      seen.set(key, row.arm === 'A' ? Math.min(prior, ms) : Math.max(prior, ms));
    }
  }
  for (const key of schedule) if (!seen.has(key) && !missing.includes(key)) missing.push(key);
  for (let pair = 0; pair <= 3; pair++) for (const route of routes) {
    const a = seen.get(pair + '/A/Ticket/' + route);
    const d = seen.get(pair + '/D/Ticket/' + route);
    if (a === undefined || d === undefined) continue;
    const ms = d - a;
    deltas.push({ pair, route, ms });
    const previewList = protocol === preview && route === 'list';
    if (previewList && ms > 5)
      listOverTarget.push({ pair, order: pair === 0 ? 'AD' : orders[pair - 1], aP95: a, dP95: d, ms });
    if (ms > (previewList ? 10 : 5)) failed.push(pair + '/' + route);
  }
  return result();
}

if (import.meta.main) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  if (git('status', '--porcelain')) throw new Error('Check against a clean candidate with evidence outside the checkout');
  const candidate = { commit: git('rev-parse', 'HEAD'),
    lock: createHash('sha256').update(readFileSync('pnpm-lock.yaml')).digest('hex') };
  const args = process.argv.slice(2);
  const protocol = args[0] === '--adr-072' ? preview : legacy;
  if (protocol === preview) args.shift();
  let report = null;
  if (args.length === 1 && !args[0].startsWith('--')) {
    try {
      report = JSON.parse(readFileSync(args[0], 'utf8'));
    } catch (error) {
      console.error('Cannot read measurement report:', error.name);
    }
  }
  const result = checkMeasurements(report, candidate, protocol);
  console.log(JSON.stringify({ candidate, ...result }));
  process.exitCode = { GO: 0, 'NO-GO': 1, INCOMPLETE: 2 }[result.decision];
}
