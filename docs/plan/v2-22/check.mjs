// Migration-only inventory check. Keep it out of both standalone product test suites.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';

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

const source = '../../../v2/';
const tasks = table(read(source + 'docs/plan/option-d.md'), /^\| \d+ · D\d/);
const threats = table(read(source + 'docs/security/THREAT_MODEL.md'), /^\| \*\*T-/);
const deferred = table(read('../v2-13/deferred-mcp.md'), /^\| M\d/);
assert.ok(tasks.length && threats.length && deferred.length);
same('Option D, threats and deferred work', Array.from(new Set(inherited.flatMap(row => row[1].split(' ')))),
  [...tasks.map(([id]) => id.split(' · ')[1]), ...threats.map(([id]) => id.replaceAll('*', '')),
    ...deferred.map(([id]) => id)]);
same('v2 rows', inherited.map(row => row[0]), Array.from({ length: 17 }, (_, i) => 'V' + String(i + 1).padStart(2, '0')));
const dirs = ['test/gate', 'test/scripts', ...readdirSync(url(source + 'packages'), { withFileTypes: true })
  .filter(entry => entry.isDirectory()).map(entry => 'packages/' + entry.name + '/test')];
const files = dirs.flatMap(dir => readdirSync(url(source + dir), { recursive: true }))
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
for (const [, path] of doc.matchAll(/\]\(([^)]+)\)/g)) assert.ok(statSync(url(path)).isFile(), path);
console.log('V2-22 inventory OK', { acceptance: ids.length, invariants: inv.length, tasks: tasks.length,
  threats: threats.length, deferred: deferred.length, tests: files.length });
