// I3-03b: scripts/fault-injection.mjs. Every committed fault list loads and applies to the code as it is
// now (a list out of step with the code fails here, before anyone runs it), and the runner itself, on a
// throwaway directory: verdicts by stage, equivalent faults, the baseline, and the files restored.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { ROOT, applyFault, filesOf, listIds, loadList, runList, summary, validateList } from '../../scripts/fault-injection.mjs';

// Whether `pid` still runs. A process that was killed but whose parent died first may stay a zombie (state
// Z) until something reaps it: in a container whose PID 1 does not reap, for ever. It runs nothing.
const running = (pid) => {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e.code === 'ESRCH') return false;
    throw e;
  }
  // The state: from /proc on Linux (the field after the command name), else from ps. Unknown is running.
  let state;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
  } catch {
    state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout?.trim() ?? '';
  }
  return !state.startsWith('Z');
};
// Waits up to 2.5 s for `pid` to stop running (a signal to a process group is delivered asynchronously).
const stopped = async (pid) => {
  for (let i = 0; i < 50 && running(pid); i++) await sleep(50);
  return !running(pid);
};

// A stage file that checks one thing with node:test (so a failure prints `ℹ fail 1`).
const check = (expr, imports) => `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ${imports} } from './code.mjs';\ntest('check', () => assert.ok(${expr}));\n`;

test('every committed fault list applies to the code as it is', async () => {
  const ids = listIds();
  assert.deepEqual(ids, ['D2-02d', 'D2-03a', 'D2-03b', 'D2-03c', 'G1-01b', 'G1-01c', 'G1-01d', 'G1-01e', 'G1-02b', 'G1-02c', 'G1-02d', 'G1-02e', 'G1-03b', 'G1-03c', 'G1-03d', 'I3-02a', 'I3-02b', 'I3-02c', 'I3-02d', 'I3-03a', 'I3-03c', 'I3-04a', 'I3-04b', 'I3-04c', 'I3-04d', 'RV-01', 'RV-02', 'RV-03', 'RV-04', 'RV-05', 'RV-06', 'RV-07', 'RV-08']);
  for (const id of ids) {
    const list = await loadList(id);
    const sources = new Map(filesOf(list).map((f) => [f, readFileSync(join(ROOT, f), 'utf8')]));
    for (const f of list.faults) {
      const out = applyFault(sources, f);
      assert.ok([...out].some(([file, text]) => text !== sources.get(file)), `${id}: ${f.name} changes something`);
    }
    assert.ok(readFileSync(join(ROOT, list.record), 'utf8').length > 0, `${id}: its record exists`);
  }
  await assert.rejects(loadList('../x'), TypeError);
  await assert.rejects(loadList('I9-99z'), /no fault list/);
});

test('applyFault: each text to replace occurs exactly once; edits apply in order', () => {
  const src = new Map([['a.mjs', 'one two two']]);
  assert.equal(applyFault(src, { name: 'f', edits: [{ file: 'a.mjs', find: 'one', replace: 'x' }] }).get('a.mjs'), 'x two two');
  assert.throws(() => applyFault(src, { name: 'f', edits: [{ file: 'a.mjs', find: 'two', replace: 'x' }] }), /occurs 2 times/);
  assert.throws(() => applyFault(src, { name: 'f', edits: [{ file: 'a.mjs', find: 'three', replace: 'x' }] }), /occurs 0 times/);
  // A later edit sees the earlier one; `$&` in a replacement is taken literally.
  assert.equal(applyFault(src, { name: 'f', edits: [{ file: 'a.mjs', find: 'one', replace: 'three $&' }, { file: 'a.mjs', find: 'three', replace: 'four' }] }).get('a.mjs'), 'four $& two two');
  assert.equal(src.get('a.mjs'), 'one two two', 'the sources are not changed');
});

test('validateList: the shape of a list', () => {
  const ok = { id: 'X-01', record: 'docs/measurements/x.md', stages: [{ name: 's', argv: ['node', 'x.mjs'] }], faults: [{ name: 'f', edits: [{ file: 'a.mjs', find: 'a', replace: 'b' }] }] };
  assert.equal(validateList(ok, 'X-01'), ok);
  const bad = [
    { ...ok, id: 'X-02' },
    { ...ok, record: 'README.md' },
    { ...ok, stages: [] },
    { ...ok, stages: [{ name: 's', argv: [] }] },
    { ...ok, faults: [] },
    { ...ok, faults: [ok.faults[0], ok.faults[0]] },
    { ...ok, faults: [{ name: 'f', edits: [{ file: 'a.mjs', find: '', replace: 'b' }] }] },
    { ...ok, faults: [{ name: 'f', edits: [{ file: 'a.mjs', find: 'a', replace: 'a' }] }] },
    { ...ok, faults: [{ name: 'f', edits: [{ file: '../a.mjs', find: 'a', replace: 'b' }] }] },
    { ...ok, faults: [{ name: 'f', edits: [{ file: 'docs/x.md', find: 'a', replace: 'b' }] }] },
    { ...ok, faults: [{ name: 'f', equivalent: true, edits: ok.faults[0].edits }] },
    { ...ok, after: [] },
    { ...ok, after: [{ name: 'a', argv: [] }] },
    { ...ok, after: { name: 'a', argv: ['x'] } },
  ];
  assert.equal(validateList({ ...ok, after: [{ name: 'a', argv: ['x'] }] }, 'X-01').after.length, 1);
  for (const b of bad) assert.throws(() => validateList(b, 'X-01'), TypeError, JSON.stringify(b).slice(0, 80));
});

test('runList: verdicts by stage, an equivalent fault, the baseline, and the files restored', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ak-faults-'));
  try {
    const code = 'export const add = (a, b) => a + b;\nexport const sign = (n) => (n < 0 ? -1 : 1);\n';
    writeFileSync(join(dir, 'code.mjs'), code);
    // Stage one checks add; stage two checks sign; neither looks at what sign(0) is.
    writeFileSync(join(dir, 'one.mjs'), check('add(2, 3) === 5', 'add'));
    writeFileSync(join(dir, 'two.mjs'), check('sign(-4) === -1 && sign(4) === 1', 'sign'));
    const list = validateList({
      id: 'T-01',
      record: 'docs/measurements/t.md',
      stages: [{ name: 'one', argv: ['node', '--test', 'one.mjs'] }, { name: 'two', argv: ['node', '--test', 'two.mjs'] }],
      faults: [
        { name: 'add subtracts', edits: [{ file: 'code.mjs', find: 'a + b', replace: 'a - b' }] },
        { name: 'sign of a negative', edits: [{ file: 'code.mjs', find: 'n < 0 ? -1 : 1', replace: 'n < 0 ? 1 : 1' }] },
        { name: 'sign of zero', equivalent: 'no stage asks for sign(0)', edits: [{ file: 'code.mjs', find: 'n < 0', replace: 'n <= 0' }] },
        { name: 'sign never checked', edits: [{ file: 'code.mjs', find: 'export const sign', replace: 'export const sign2 = 1;\nexport const sign' }] },
      ],
    }, 'T-01');
    const r = await runList(list, { root: dir, allowDirty: true });
    assert.deepEqual(r.results.map((x) => [x.name, x.verdict, x.stage, x.failed]), [
      ['add subtracts', 'detected', 'one', 1],
      ['sign of a negative', 'detected', 'two', 1],
      ['sign of zero', 'equivalent', undefined, undefined],
      ['sign never checked', 'missed', undefined, undefined],
    ]);
    assert.deepEqual(summary(r), { total: 4, detected: 2, missed: 1, equivalent: 1, equivalentDetected: 0 });
    assert.equal(readFileSync(join(dir, 'code.mjs'), 'utf8'), code, 'restored');
    assert.deepEqual((await runList(list, { root: dir, allowDirty: true, only: 'zero' })).results.map((x) => x.name), ['sign of zero']);
    // FORCE_COLOR in the environment (as in some CI) does not hide the count of failed tests.
    const color = process.env.FORCE_COLOR;
    process.env.FORCE_COLOR = '1';
    try {
      assert.deepEqual((await runList(list, { root: dir, allowDirty: true, only: 'subtracts' })).results.map((x) => [x.verdict, x.failed]), [['detected', 1]]);
    } finally {
      if (color === undefined) delete process.env.FORCE_COLOR;
      else process.env.FORCE_COLOR = color;
    }
    // REL-14 R-26: two test groups may have passed before the failing groups.
    const aggregate = { ...list, stages: [{ name: 'combined', argv: ['node', '-e',
      "console.log('ℹ fail 0'); import('./code.mjs').then(({add})=>{if(add(2,3)!==5){console.log('ℹ fail 1\\nℹ fail 2');process.exitCode=1;}})"] }] };
    const combined = await runList(aggregate, { root: dir, allowDirty: true, only: 'subtracts' });
    assert.equal(combined.results[0].failed, 3);
    // `after` runs once, on the restored files; its failure is reported.
    const copy = (to) => ['node', '-e', `require('node:fs').copyFileSync('code.mjs', ${JSON.stringify(to)})`];
    await runList({ ...list, after: [{ name: 'build', argv: copy('built.mjs') }] }, { root: dir, allowDirty: true, only: 'subtracts' });
    assert.equal(readFileSync(join(dir, 'built.mjs'), 'utf8'), code, 'after saw the restored files');
    await assert.rejects(runList({ ...list, after: [{ name: 'build', argv: ['node', '-e', 'process.exit(3)'] }] }, { root: dir, allowDirty: true, only: 'subtracts' }), /build after the run did not pass \(exit 3\)/);
    // A baseline that fails is refused before any fault runs; a list out of step with the code too.
    writeFileSync(join(dir, 'two.mjs'), check('false', 'sign'));
    await assert.rejects(runList(list, { root: dir, allowDirty: true }), /baseline fails at two/);
    writeFileSync(join(dir, 'code.mjs'), 'export const add = (a, b) => b + a;\n');
    await assert.rejects(runList(list, { root: dir, allowDirty: true }), /occurs 0 times/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runList: a stage that could not run its tests stops the run; it is not a detection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ak-faults-'));
  try {
    const code = 'export const broken = false;\nexport const slow = false;\n';
    writeFileSync(join(dir, 'code.mjs'), code);
    // Like run-postgres.mjs when Docker does not start: a non-zero exit before any test runs.
    // A hanging stage is a wrapper like run-postgres.mjs: the work runs in a process of its own
    // (spawnSync, inherited output), which records its pid.
    writeFileSync(join(dir, 'stage.mjs'), "import { spawnSync } from 'node:child_process';\nimport { broken, slow } from './code.mjs';\nif (broken) { console.error('docker run failed'); process.exit(1); }\nif (slow) spawnSync(process.execPath, ['work.mjs'], { stdio: 'inherit' });\n");
    writeFileSync(join(dir, 'work.mjs'), "import { writeFileSync } from 'node:fs';\nwriteFileSync('work.pid', String(process.pid));\nawait new Promise((r) => setTimeout(r, 60000));\n");
    const stages = [{ name: 'pg', argv: ['node', 'stage.mjs'] }];
    const one = (name, find, replace) => validateList({ id: 'T-02', record: 'docs/measurements/t.md', stages, faults: [{ name, edits: [{ file: 'code.mjs', find, replace }] }] }, 'T-02');
    await assert.rejects(runList(one('docker', 'broken = false', 'broken = true'), { root: dir, allowDirty: true }), /pg could not run its tests with docker \(exit 1\); the run stops here:\ndocker run failed/);
    assert.equal(readFileSync(join(dir, 'code.mjs'), 'utf8'), code, 'restored');
    await assert.rejects(runList(one('hangs', 'slow = false', 'slow = true'), { root: dir, allowDirty: true, timeoutMs: 1500 }), /could not run its tests with hangs \(no result in 1500 ms\)/);
    assert.equal(readFileSync(join(dir, 'code.mjs'), 'utf8'), code, 'restored');
    assert.ok(await stopped(Number(readFileSync(join(dir, 'work.pid'), 'utf8'))), 'the process the stage started was stopped too');
    const missing = validateList({ id: 'T-02', record: 'docs/measurements/t.md', stages: [{ name: 'gone', argv: ['ak-no-such-command'] }], faults: [{ name: 'f', edits: [{ file: 'code.mjs', find: 'slow', replace: 'fast' }] }] }, 'T-02');
    await assert.rejects(runList(missing, { root: dir, allowDirty: true }), /baseline could not run at gone \(spawn ak-no-such-command ENOENT\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runList: an interrupt during a stage stops it, restores the files and exits 143', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ak-faults-'));
  try {
    const code = 'export const faulty = false;\n';
    writeFileSync(join(dir, 'code.mjs'), code);
    // The stage passes at once on the unchanged code; with the fault it starts a process of its own (like
    // run-postgres.mjs), which says so with its pid and waits.
    writeFileSync(join(dir, 'stage.mjs'), "import { spawnSync } from 'node:child_process';\nimport { faulty } from './code.mjs';\nif (faulty) spawnSync(process.execPath, ['work.mjs'], { stdio: 'inherit' });\n");
    writeFileSync(join(dir, 'work.mjs'), "import { writeFileSync } from 'node:fs';\nwriteFileSync('started', String(process.pid));\nawait new Promise((r) => setTimeout(r, 60000));\n");
    const list = { id: 'T-03', record: 'docs/measurements/t.md', stages: [{ name: 's', argv: ['node', 'stage.mjs'] }], faults: [{ name: 'f', edits: [{ file: 'code.mjs', find: 'faulty = false', replace: 'faulty = true' }] }] };
    writeFileSync(join(dir, 'driver.mjs'), `import { runList, validateList } from ${JSON.stringify(pathToFileURL(join(ROOT, 'scripts/fault-injection.mjs')).href)};\nawait runList(validateList(${JSON.stringify(list)}, 'T-03'), { root: ${JSON.stringify(dir)}, allowDirty: true });\nprocess.exit(0);\n`);
    const driver = spawn(process.execPath, ['driver.mjs'], { cwd: dir, stdio: 'ignore' });
    const exited = new Promise((r) => driver.on('close', (status, signal) => r({ status, signal })));
    for (let i = 0; i < 200 && !existsSync(join(dir, 'started')); i++) await sleep(50);
    assert.ok(existsSync(join(dir, 'started')), 'the faulty stage started');
    assert.equal(readFileSync(join(dir, 'code.mjs'), 'utf8'), code.replace('false', 'true'), 'the fault is in place while the stage runs');
    const stagePid = Number(readFileSync(join(dir, 'started'), 'utf8'));
    driver.kill('SIGTERM');
    assert.deepEqual(await exited, { status: 143, signal: null });
    assert.equal(readFileSync(join(dir, 'code.mjs'), 'utf8'), code, 'restored');
    assert.ok(await stopped(stagePid), 'the process the stage started was stopped');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
