// Historical inventory check. Requires full local Git history, never a product dependency.
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';

const url = path => new URL(path, import.meta.url);
const read = path => readFileSync(url(path), 'utf8');
const table = (doc, pattern) => doc.split('\n').filter(line => pattern.test(line))
  .map(line => line.split('|').slice(1, -1).map(cell => cell.trim()));
function same(label, actual, expected) {
  assert.ok(expected.length, label + ': missing source');
  assert.deepEqual([...actual].sort(), [...expected].sort(), label);
}

const doc = read('guarantees.md');
const acceptance = table(doc, /^\| [AQIDEGLOX]\d/);
const inherited = table(doc, /^\| V\d/);
const ids = read('../v0.1/planning/acceptance-matrix.csv').trim().split('\n').slice(1)
  .map(line => line.split(',')[0]);
same('acceptance IDs', acceptance.map(row => row[0]), ids);
const inv = table(read('../v0.1/docs/12_Security_Invariants.md'), /^\| INV-/);
same('INV mappings', acceptance.flatMap(([id, refs]) =>
  refs === '—' ? [] : refs.split(' ').map(ref => ref + '/' + id)),
  inv.flatMap(([ref, , , , refs]) => refs.split(', ').map(id => ref + '/' + id)));

const scenarios = table(read('../v0.1/docs/06_Threat_Model.md'), /^\| S\d/);
assert.deepEqual(table(doc, /^\| S\d/), scenarios.map(([id, , , tests]) => [
  id, tests.split(',').join(' '),
  inv.filter(row => row[3].split(', ').includes(id)).map(row => row[0]).join(' ') || '—',
]));

const revision = 'e997cd51ee06c00a06bf88283c9eb51cd5f42267';
const git = (...args) => execFileSync('git', args, { cwd: url('../../../'), encoding: 'utf8' }).trimEnd();
const historical = path => git('show', revision + ':v2/' + path);
assert.equal(git('rev-parse', revision + ':v2'), '3cbbd037e611326ca410b60f8fb33b5bcb6ec01d');
const tasks = table(historical('docs/plan/option-d.md'), /^\| \d+ · D\d/);
const threats = table(historical('docs/security/THREAT_MODEL.md'), /^\| \*\*T-/);
assert.deepEqual(table(doc, /^\| T-/), threats.map(([name]) => {
  const id = name.replaceAll('*', '');
  return [id, inherited.filter(row => row[1].split(' ').includes(id)).map(row => row[0]).join(' ')];
}));
const deferred = table(read('../v2-13/deferred-mcp.md'), /^\| M\d/);
assert.ok(tasks.length && threats.length && deferred.length);
same('Option D, threats and deferred work', Array.from(new Set(inherited.flatMap(row => row[1].split(' ')))),
  [...tasks.map(([id]) => id.split(' · ')[1]), ...threats.map(([id]) => id.replaceAll('*', '')),
    ...deferred.map(([id]) => id)]);
same('v2 rows', inherited.map(row => row[0]), Array.from({ length: 17 }, (_, i) => 'V' + String(i + 1).padStart(2, '0')));
const files = git('ls-tree', '-r', '--name-only', revision, '--', 'v2/packages', 'v2/test/gate', 'v2/test/scripts')
  .split('\n').filter(path => /^v2\/(packages\/[^/]+\/test|test\/(gate|scripts))\//.test(path))
  .map(path => path.replace(/^v2\/(packages\/[^/]+\/test|test\/(gate|scripts))\//, ''))
  .filter(file => file.endsWith('.test.ts') || /^test_.*\.py$/.test(file));
same('v2 test files', inherited.flatMap(row => row[2].split('<br>').map(name => name.replaceAll('`', ''))), files);

for (const row of [...acceptance, ...inherited]) {
  const id = row[0];
  assert.equal(row.length, id.startsWith('V') ? 7 : 6, id);
  const [implementation, test, evidence, decision] = row.slice(-4);
  assert.match(evidence, /^[UPKLWCBFSHX]( [UPKLWCBFSHX])*$/, id);
  assert.ok(decision, id);
  if (/^O0[1-4]$/.test(id)) {
    assert.deepEqual([implementation, test, evidence], ['—', '—', 'X'], id);
  } else {
    assert.match(implementation, /\]\(\.\.\/\.\.\/\.\.\//, id);
    assert.match(test, /\]\(\.\.\/\.\.\/\.\.\/.*\.mjs\)/, id);
    assert.match(evidence, /[UPKLWCBFS]/, id);
  }
}
const prefix = 'https://github.com/TommyKammy/AccessKit/blob/' + revision + '/';
for (const [, path] of doc.matchAll(/\]\(([^)]+)\)/g)) {
  if (path.startsWith(prefix)) {
    assert.equal(git('cat-file', '-t', revision + ':' + path.slice(prefix.length)), 'blob', path);
  } else {
    assert.ok(statSync(url(path)).isFile(), path);
  }
}
console.log('V2-22 inventory OK', { acceptance: ids.length, invariants: inv.length, tasks: tasks.length,
  scenarios: scenarios.length, threats: threats.length, deferred: deferred.length, tests: files.length });
