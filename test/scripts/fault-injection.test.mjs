// I3-03b: scripts/fault-injection.mjs. Every committed fault list loads and applies to the code as it is
// now (a list out of step with the code fails here, before anyone runs it), and the runner itself, on a
// throwaway directory: verdicts by stage, equivalent faults, the baseline, and the files restored.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT, applyFault, filesOf, listIds, loadList, runList, summary, validateList } from '../../scripts/fault-injection.mjs';

test('every committed fault list applies to the code as it is', async () => {
  const ids = listIds();
  assert.deepEqual(ids, ['I3-02a', 'I3-02b', 'I3-02c', 'I3-02d', 'I3-03a']);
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
  ];
  for (const b of bad) assert.throws(() => validateList(b, 'X-01'), TypeError, JSON.stringify(b).slice(0, 80));
});

test('runList: verdicts by stage, an equivalent fault, the baseline, and the files restored', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ak-faults-'));
  try {
    const code = 'export const add = (a, b) => a + b;\nexport const sign = (n) => (n < 0 ? -1 : 1);\n';
    writeFileSync(join(dir, 'code.mjs'), code);
    // Stage one checks add; stage two checks sign; neither looks at what sign(0) is.
    writeFileSync(join(dir, 'one.mjs'), "import { add } from './code.mjs';\nprocess.exit(add(2, 3) === 5 ? 0 : 1);\n");
    writeFileSync(join(dir, 'two.mjs'), "import { sign } from './code.mjs';\nprocess.exit(sign(-4) === -1 && sign(4) === 1 ? 0 : 1);\n");
    const list = validateList({
      id: 'T-01',
      record: 'docs/measurements/t.md',
      stages: [{ name: 'one', argv: ['node', 'one.mjs'] }, { name: 'two', argv: ['node', 'two.mjs'] }],
      faults: [
        { name: 'add subtracts', edits: [{ file: 'code.mjs', find: 'a + b', replace: 'a - b' }] },
        { name: 'sign of a negative', edits: [{ file: 'code.mjs', find: 'n < 0 ? -1 : 1', replace: 'n < 0 ? 1 : 1' }] },
        { name: 'sign of zero', equivalent: 'no stage asks for sign(0)', edits: [{ file: 'code.mjs', find: 'n < 0', replace: 'n <= 0' }] },
        { name: 'sign never checked', edits: [{ file: 'code.mjs', find: 'export const sign', replace: 'export const sign2 = 1;\nexport const sign' }] },
      ],
    }, 'T-01');
    const r = await runList(list, { root: dir, allowDirty: true });
    assert.deepEqual(r.results.map((x) => [x.name, x.verdict, x.stage]), [
      ['add subtracts', 'detected', 'one'],
      ['sign of a negative', 'detected', 'two'],
      ['sign of zero', 'equivalent', undefined],
      ['sign never checked', 'missed', undefined],
    ]);
    assert.deepEqual(summary(r), { total: 4, detected: 2, missed: 1, equivalent: 1, equivalentDetected: 0 });
    assert.equal(readFileSync(join(dir, 'code.mjs'), 'utf8'), code, 'restored');
    assert.deepEqual((await runList(list, { root: dir, allowDirty: true, only: 'zero' })).results.map((x) => x.name), ['sign of zero']);
    // A baseline that fails is refused before any fault runs; a list out of step with the code too.
    writeFileSync(join(dir, 'two.mjs'), 'process.exit(1);\n');
    await assert.rejects(runList(list, { root: dir, allowDirty: true }), /baseline fails at two/);
    writeFileSync(join(dir, 'code.mjs'), 'export const add = (a, b) => b + a;\n');
    await assert.rejects(runList(list, { root: dir, allowDirty: true }), /occurs 0 times/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
