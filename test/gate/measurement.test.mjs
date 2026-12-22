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

const harness = 'c'.repeat(40);
function workflowFixture() {
  const report = { ...fixture(), harness, run: '123', platform: 'linux', arch: 'x64',
    calls: { analyzed: 60198, anonymized: 0 } };
  for (const row of report.series) {
    const size = row.analyzer / row.audits;
    row.issued = row.route === 'list' ? row.audits : 0;
    row.retained = Math.min(100, row.issued);
    row.dlpMs = Array(row.attempts).fill(1);
    row.inspections = Array.from({ length: row.audits }, () => Array(size).fill(1 / size));
  }
  return report;
}

test('REL-13 R-16: workflow evidence and individual inspections are mandatory even after primary failure', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ak-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function run(change, expected, code, complete = false) {
    const report = workflowFixture();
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

const preview = 'ADR-072-HTTP-1';
const runPreview = report => checkMeasurements(report, candidate, preview);
function common(report, pair, route, a, d) {
  for (const row of report.series) {
    if (row.pair === pair && row.route === route && row.arm !== 'live')
      row.ms.fill(row.arm === 'A' ? a : d);
  }
}

test('ADR-072: only Ticket list (20) has a separate target and ceiling, including DA', () => {
  const report = { ...fixture(), protocol: preview };
  common(report, 1, 'list', 1, 6.0001);
  common(report, 2, 'list', 290, 300);
  common(report, 3, 'list', 2, 1);
  const result = runPreview(report);
  assert.equal(result.decision, 'GO');
  assert.equal(result.protocol, preview);
  assert.equal(result.deltas.length, 12);
  assert.deepEqual(result.listOverTarget, [
    { pair: 1, order: 'AD', aP95: 1, dP95: 6.0001, ms: 5.0001 },
    { pair: 2, order: 'DA', aP95: 290, dP95: 300, ms: 10 },
  ]);
  for (const row of report.series.filter(row => row.arm === 'live')) {
    row.ms[0] = row.ms[1] = 300.0001;
    assert.deepEqual(runPreview(report).failed, [[row.pair, row.arm, row.resource, row.route].join('/')]);
    row.ms[0] = row.ms[1] = 300;
  }
  for (let pair = 0; pair < 4; pair++) common(report, pair, 'list', 1, 11);
  assert.equal(runPreview(report).decision, 'GO');
  assert.deepEqual(runPreview(report).listOverTarget.map(item => item.order), ['AD', 'AD', 'DA', 'AD']);
  common(report, 0, 'list', 295, 301);
  assert.deepEqual(runPreview(report).failed, ['0/D/Ticket/list']);
});

test('ADR-072: the 285th unrounded observation decides every pair and route independently', () => {
  for (let pair = 0; pair < 4; pair++) for (const route of ['list', 'detail', 'patch']) {
    const report = { ...fixture(), protocol: preview };
    const limit = route === 'list' ? 10 : 5;
    const d = report.series.find(row => row.pair === pair && row.arm === 'D' && row.route === route);
    d.ms.fill(1 + limit).fill(1 + limit + 0.0001, 0, 15);
    assert.equal(runPreview(report).decision, 'GO');
    d.ms[15] = 1 + limit + 0.0001;
    assert.deepEqual(runPreview(report).failed, [pair + '/' + route]);
    assert.equal(runPreview(report).listOverTarget.length, route === 'list' ? 1 : 0);
    report.series.push({ ...d, ms: Array(300).fill(1) });
    report.series.at(-2).ms.pop();
    const result = runPreview(report);
    assert.equal(result.decision, 'NO-GO');
    assert.ok(result.missing.length);
  }
});

test('ADR-072: no implicit upgrades, downgrades or mixed candidates', () => {
  const legacy = fixture();
  common(legacy, 0, 'list', 1, 6.0001);
  assert.equal(checkMeasurements(legacy, candidate).decision, 'NO-GO');
  assert.equal(runPreview(legacy).decision, 'INCOMPLETE');
  const report = { ...legacy, protocol: preview };
  assert.equal(checkMeasurements(report, candidate).decision, 'INCOMPLETE');
  assert.equal(runPreview(report).decision, 'GO');
  for (const protocol of [null, '', 'ADR-072-HTTP-2']) {
    assert.equal(checkMeasurements({ ...report, protocol }, candidate, protocol).decision, 'INCOMPLETE');
  }
  assert.equal(runPreview({ ...report, candidate: { ...candidate, lock: 'e'.repeat(64) } }).decision, 'INCOMPLETE');
  report.series[0].ms.pop();
  assert.equal(runPreview(report).decision, 'INCOMPLETE');
});

test('ADR-072: workflow recomputes disclosures, verifies identity and keeps inspection failures', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ak-072-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function run(change, expected, edit = () => {}, flag = '--workflow-072') {
    const report = { ...workflowFixture(), protocol: preview };
    common(report, 2, 'list', 290, 300);
    change(report);
    const decision = { candidate, ...runPreview(report) };
    edit(decision, report);
    writeFileSync(join(dir, 'report.json'), JSON.stringify(report));
    writeFileSync(join(dir, 'decision.json'), JSON.stringify(decision));
    const result = spawnSync('python3', ['-B', 'docs/plan/rel-11/check_samples.py', dir, flag,
      candidate.commit, harness, '123', String(['GO','NO-GO','INCOMPLETE'].indexOf(decision.decision))],
      { encoding: 'utf8' });
    assert.equal(result.status, ['GO','NO-GO','INCOMPLETE'].indexOf(expected), result.stderr || result.stdout);
    const gate = JSON.parse(readFileSync(join(dir, 'gate.json')));
    assert.equal(gate.decision, expected);
    if (flag === '--workflow-072') {
      assert.equal(gate.protocol, preview);
      assert.deepEqual(gate.listOverTarget, gate.samplesVerified ? decision.listOverTarget : null);
      if (gate.samplesVerified) assert.match(result.stdout, /pair 2 DA A=290 ms D=300 ms delta=\+10 ms/);
    }
    return gate;
  }
  const unchanged = () => {};
  const atDeadline = r => {
    const row = r.series.at(-1);
    row.dlpMs[0] = row.inspections[3][0] = 300;
  };
  assert.equal(run(atDeadline, 'GO').samplesVerified, true);
  const slow = r => common(r, 0, 'list', 1, 11.0001);
  assert.equal(run(slow, 'NO-GO').samplesVerified, true);
  const contradicted = run(slow, 'NO-GO', d => { d.decision = 'GO'; d.failed = []; });
  assert.equal(contradicted.samplesVerified, false);
  run(r => common(r, 0, 'list', 295, 301), 'NO-GO');
  run(r => common(r, 3, 'patch', 1, 6.0001), 'NO-GO');
  run(r => { r.series.pop(); }, 'INCOMPLETE');
  run(r => { slow(r); r.series.pop(); }, 'NO-GO');
  run(r => { r.harness = 'd'.repeat(40); }, 'INCOMPLETE');
  run(unchanged, 'INCOMPLETE', unchanged, '--workflow');
  for (const edit of [
    d => { d.protocol = 'ADR-064-HTTP-1'; }, (d, r) => { r.protocol = 'ADR-064-HTTP-1'; },
    d => { delete d.listOverTarget; }, d => { d.listOverTarget = []; },
    d => { d.listOverTarget[0].order = 'AD'; }, d => { d.listOverTarget[0].aP95++; },
    (d, r) => { r.series.reverse(); },
  ]) run(unchanged, 'INCOMPLETE', edit);
  for (const resource of ['Ticket', 'Project']) {
    const gate = run(r => {
      const row = r.series.find(s => s.arm === 'live' && s.resource === resource && s.route === 'list');
      row.ms[0] = 310;
      row.dlpMs[0] = row.inspections[3][0] = 300.0001;
      r.series[0].ms.pop();
    }, 'NO-GO');
    assert.equal(gate.primary, 'INCOMPLETE');
    assert.equal(gate.inspectionOverDeadline, true);
  }
});

test('ADR-072: only the dedicated workflow selects the new protocol and external pin', async () => {
  const { revision } = await import('../../docs/plan/rel-11/revision.mjs');
  const current = revision(['--adr-072']);
  assert.equal(current.protocol, preview);
  assert.equal(current.mode, '--workflow');
  assert.ok(current.verifier.endsWith('/rel-14-adr-072/verify.sh'));
  for (const args of [[], ['--rel-13'], ['--rel-14'], ['--rel-14-f315bf9']]) {
    assert.equal(revision(args).protocol, 'ADR-064-HTTP-1');
    assert.notEqual(revision(args).verifier, current.verifier);
  }
  assert.throws(() => revision(['--other']));
  assert.throws(() => revision(['--adr-072', '--rel-14']));
  const workflow = readFileSync('.github/workflows/rel-14-adr-072.yml', 'utf8');
  for (const part of [
    'branches: [release/rel-14-adr-072]', 'docs/measurements/REL-14-adr-072/candidate.txt',
    'test "$GITHUB_RUN_ATTEMPT" = 1', 'git checkout --detach "$GITHUB_SHA^"',
    'rel-14-adr-072/verify.sh" --workflow', 'max-parallel: 1', 'stage: [measure, faults, consumer]',
    'measure.mjs" "$RUNNER_TEMP/results" --adr-072', 'scripts/check-measurements.mjs --adr-072',
    'check_samples.py "$results" --workflow-072', 'consume.mjs" "$out" --adr-072',
    'cat "$results/samples.log"', 'GITHUB_STEP_SUMMARY', 'exit "$status"', '/results/gate.json',
  ]) assert.ok(workflow.includes(part), part);
});
