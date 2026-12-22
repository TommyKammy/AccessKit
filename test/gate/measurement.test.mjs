import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkMeasurements } from '../../scripts/check-measurements.mjs';

const candidate = { commit: 'a'.repeat(40), lock: 'b'.repeat(64) };
function fixture() {
  const series = [];
  for (const [pair, arm] of [[0,'A'], [0,'D'], [1,'A'], [1,'D'], [2,'D'], [2,'A'], [3,'A'], [3,'D'],
    [1,'live'], [2,'live'], [3,'live']]) {
    const live = arm === 'live';
    for (const resource of live ? ['Ticket', 'Project'] : ['Ticket']) {
      for (const route of ['list', 'detail', 'patch']) {
        series.push({ pair, arm, resource, route, warmup: live ? 3 : 30, attempts: live ? 25 : 300,
          errors: [], realPresidio: true, audits: live ? 28 : 330,
          analyzer: (live ? 28 : 330) * (route !== 'list' ? 1 : live ? 10 : 20),
          ms: live ? Array(25).fill(300) : Array(300).fill(arm === 'A' ? 1 : 6),
          dlpMs: live ? Array(25).fill(20) : [] });
      }
    }
  }
  return { candidate, series, protocol: 'ADR-064-HTTP-1', complete: true, parity: true,
    node: '26.13.0', pg: '17.12', pnpm: '12.23.0', timeoutMs: 300 };
}

test('timing evidence: single and alternating deltas use unrounded nearest rank, with two live resources', () => {
  const report = fixture();
  const run = () => checkMeasurements(report, candidate);
  // 15 higher samples do not change the 285th of 300. A 16th does.
  report.series[3].ms.fill(6.000001, 0, 15);
  const pass = run();
  assert.equal(pass.decision, 'GO');
  assert.deepEqual(pass.deltas.map(r => r.ms), Array(12).fill(5));
  assert.equal(pass.live.length, 18);
  report.series[3].ms[15] = 6.000001;
  assert.deepEqual(run().failed, ['0/list']);
  report.series[12].ms.fill(6.01);
  report.series.at(-1).ms[0] = 301;
  report.series.at(-1).ms[1] = 301;
  report.series[6].ms.pop();
  assert.equal(run().decision, 'NO-GO');
  assert.deepEqual(run().failed.sort(), ['0/list', '2/list', '3/live/Project/patch']);
  assert.ok(run().missing.length);
});

test('timing evidence: wrong candidate, incomplete samples or unverifiable conditions cannot pass', () => {
  for (const mutate of [
    r => { r.candidate = { ...candidate, lock: 'c'.repeat(64) }; },
    r => { r.candidate = { ...candidate, commit: 'd'.repeat(40) }; },
    r => { r.timeoutMs = 301; }, r => { r.series.reverse(); },
    r => { r.series[3] = r.series[0]; }, r => { r.series.pop(); },
    r => { r.series[0].ms.length--; }, r => { r.series[10].ms[0] = NaN; },
    r => { r.series[2].attempts++; }, r => { r.series[4].warmup--; },
    r => { r.series.at(-1).dlpMs = []; }, r => { r.series.at(-2).realPresidio = false; },
    r => { r.series.at(-3).analyzer--; }, r => { r.series[1].audits--; },
  ]) {
    const report = fixture();
    mutate(report);
    assert.equal(checkMeasurements(report, candidate).decision, 'INCOMPLETE');
  }
  const partial = fixture();
  partial.series[0].errors.push('timeout');
  partial.series.pop();
  assert.equal(checkMeasurements(partial, candidate).decision, 'NO-GO');
  assert.equal(checkMeasurements(null, candidate).decision, 'INCOMPLETE');
});

test('R-03: match each inspection to its HTTP request, preserving known failures', () => {
  for (const route of ['list', 'detail', 'patch']) {
    const report = fixture();
    const live = report.series.findLast(s => s.route === route);
    const run = () => checkMeasurements(report, candidate);
    live.dlpMs.fill(300);
    assert.equal(run().decision, 'GO');
    live.dlpMs.fill(301);
    assert.equal(run().decision, 'INCOMPLETE');
    // A single slow request leaves p95 unchanged. Only the list combines ten calls.
    live.dlpMs.fill(20);
    live.dlpMs[0] = 301;
    live.ms[0] = 310;
    assert.equal(run().decision, route === 'list' ? 'GO' : 'NO-GO');
    live.dlpMs[0] = 20;
    live.ms[0] = 19;
    assert.equal(run().decision, 'INCOMPLETE');
    live.ms[1] = live.ms[2] = 301;
    assert.equal(run().decision, 'NO-GO');
    assert.ok(run().missing.length);
  }
});

test('R-06: incomplete samples retain a known single-call deadline failure at another index', () => {
  for (const resource of ['Project', 'Ticket']) for (const route of ['detail', 'patch', 'list']) {
    for (const missing of ['ms', 'dlpMs']) for (const gap of ['null', 'truncated', 'hole']) {
      const report = fixture();
      const live = report.series.findLast(s => s.resource === resource && s.route === route);
      const key = [live.pair, live.arm, resource, route].join('/');
      const index = gap === 'truncated' ? 0 : 24;
      live.ms[index] = 310;
      live.dlpMs[index] = 301;
      if (gap === 'truncated') live[missing].pop();
      if (gap === 'null') live[missing][0] = null;
      if (gap === 'hole') delete live[missing][0];
      const result = checkMeasurements(report, candidate);
      assert.deepEqual(result.missing, [key]);
      assert.deepEqual(result.failed, route === 'list' ? [] : [key]);
      assert.equal(result.decision, route === 'list' ? 'INCOMPLETE' : 'NO-GO');
    }
  }
});

test('R-06: a deadline failure requires finite, consistent timings from the same request', () => {
  for (const [ms, dlp] of [[null, 301], ['310', 301], [Infinity, 301], [300, 301],
    [310, '301'], [310, null], [310, NaN], [310, 300]]) {
    const report = fixture();
    const live = report.series.at(-1);
    live.ms[0] = ms;
    live.dlpMs[0] = dlp;
    live.dlpMs[24] = null;
    const result = checkMeasurements(report, candidate);
    assert.equal(result.decision, 'INCOMPLETE');
    assert.deepEqual(result.failed, []);
  }
});

test('REL-13 R-16: workflow evidence and individual inspections are mandatory even after primary failure', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ak-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const harness = 'c'.repeat(40);
  function run(change, expected, code, complete = false) {
    const report = { ...fixture(), harness, run: '123', platform: 'linux', arch: 'x64',
      calls: { analyzed: 60198, anonymized: 0 } };
    for (const row of report.series) {
      const size = row.analyzer / row.audits;
      row.issued = row.route === 'list' ? row.audits : 0;
      row.retained = Math.min(100, row.issued);
      row.dlpMs = Array(row.attempts).fill(1);
      row.inspections = Array.from({ length: row.audits }, () => Array(size).fill(1 / size));
    }
    change(report);
    const primary = checkMeasurements(report, candidate);
    writeFileSync(join(dir, 'report.json'), JSON.stringify(report));
    writeFileSync(join(dir, 'decision.json'), JSON.stringify({ candidate, ...primary }));
    const result = spawnSync('python3', ['-B', 'docs/plan/rel-11/check_samples.py', dir, '--workflow',
      candidate.commit, harness, '123', String(['GO','NO-GO','INCOMPLETE'].indexOf(primary.decision))], { encoding: 'utf8' });
    assert.equal(result.status, code, result.stderr || result.stdout || String(result.error));
    const gate = JSON.parse(readFileSync(join(dir, 'gate.json')));
    assert.equal(gate.decision, expected);
    assert.equal(gate.samplesVerified, complete);
  }
  run(() => {}, 'GO', 0, true);
  run(r => { r.series[3].ms.fill(7); }, 'NO-GO', 1, true);
  for (const change of [
    r => { r.harness = 'e'.repeat(40); }, r => { r.run = '124'; }, r => { r.arch = 'arm64'; },
    r => { r.platform = 'darwin'; }, r => { r.series[0].inspections.pop(); },
    r => { r.series[0].dlpMs[0] = 2; }, r => { r.calls.analyzed--; }, r => { r.series.pop(); },
  ]) run(change, 'INCOMPLETE', 2);
  run(r => { r.series[3].ms.fill(7); r.series[1].inspections.pop(); }, 'NO-GO', 1);
  run(r => { r.series[0].inspections[0][0] = 300; }, 'GO', 0, true);
  run(r => { r.series[0].inspections[0][0] = 300.001; }, 'NO-GO', 1);
  // The first timed request follows three warmups. Missing samples elsewhere
  // do not erase a supported violation. An inconsistent request is not proof.
  function overrun(report, route = 'patch') {
    const row = report.series.findLast(r => r.route === route);
    row.ms[0] = 310;
    row.dlpMs[0] = 301;
    row.inspections[3][0] = 301;
    return row;
  }
  run(r => { r.series[0].inspections.pop(); overrun(r); }, 'NO-GO', 1);
  run(r => { r.series[0].inspections.pop(); overrun(r, 'list'); }, 'NO-GO', 1);
  run(r => { overrun(r, 'list').ms[1] = null; }, 'NO-GO', 1);
  run(r => { r.series[0].inspections.pop(); r.series.at(-1).inspections[3][0] = 301; }, 'INCOMPLETE', 2);
  run(r => { overrun(r).ms[0] = 300; }, 'INCOMPLETE', 2);
  for (const change of [
    (r, row) => { r.protocol = 'other'; }, (r, row) => { r.timeoutMs = 400; },
    (r, row) => { row.realPresidio = false; }, (r, row) => { row.pair = 0; },
    (r, row) => { row.warmup = 4; }, (r, row) => { row.inspections[3].pop(); },
    (r, row) => { row.inspections[3][1] = null; }, (r, row) => { row.dlpMs[0] = 300; },
    (r, row) => { row.ms[0] = null; }, (r, row) => { row.dlpMs[0] = null; },
  ]) run(r => change(r, overrun(r, 'list')), 'INCOMPLETE', 2);
  run(r => { r.series[0].inspections.push(Array(20).fill(301)); }, 'INCOMPLETE', 2);
  run(r => { r.series[0].inspections[0] = [301]; }, 'INCOMPLETE', 2);
});
