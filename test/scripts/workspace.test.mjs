import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { checkPins, checkPolicy, cycles } from '../../scripts/check-workspace.mjs';
import { bindArchives, verifyReview } from '../../scripts/consumer-lock.mjs';

test('ADR-019 requires effective settings including the age, scripts and registry', () => {
  const config = {
    minimumReleaseAge: 20160, onlyBuiltDependencies: [], ignoreScripts: true,
    strictPeerDependencies: true, saveExact: true, registry: 'https://registry.npmjs.org/',
  };
  assert.deepEqual(checkPolicy(config), []);
  for (const key of Object.keys(config)) assert.ok(checkPolicy({ ...config, [key]: undefined }).length);
  assert.ok(checkPolicy({ ...config, minimumReleaseAgeExclude: ['example'] }).length);
});

test('workspace links point only to product packages and development tools are pinned', () => {
  const check = devDependencies => checkPins({ name: 'example', devDependencies });
  assert.deepEqual(check({ '@accesskit-js/core': 'workspace:*', typescript: '6.0.3' }), []);
  for (const dep of [{ '@accesskit-js/core': '0.0.0' }, { '@accesskit-js/protect': 'workspace:*' },
    { '@accesskit-js/reference-host': 'workspace:*' }, { tool: '^1.0.0' }, { tool: 'file:../v2' }]) {
    assert.equal(check(dep).length, 1);
  }
});

test('shared children are valid, a back edge is not', () => {
  const graph = new Map([['a', ['b', 'c']], ['b', ['c']]]);
  assert.deepEqual(cycles(graph), []);
  graph.set('c', ['a']);
  assert.match(cycles(graph)[0], /circular/);
});

test('consumer lock binds only the exact local file once and leaves external integrity intact', () => {
  const archives = new Map([['accesskit-js-demo.tgz', 'sha512-rebuilt']]);
  const template = '{integrity: sha512-fixed}\n{integrity: LOCAL_ARCHIVE, tarball: file:../tarballs/accesskit-js-demo.tgz}';
  const lock = bindArchives(template, archives);
  assert.equal(lock, template.replace('LOCAL_ARCHIVE', 'sha512-rebuilt'));
  assert.equal(bindArchives(lock, archives, true), template);
  for (const invalid of [template + template, template.replace('demo', 'other'), lock, template + 'LOCAL_ARCHIVE']) {
    assert.throws(() => bindArchives(invalid, archives));
  }
});

test('changes to reviewed inputs or external lock require a new review', () => {
  const candidate = JSON.stringify([['root', 'packed', 'policy'], 'sha512-fixed']);
  const review = createHash('sha256').update(candidate).digest('hex');
  verifyReview(candidate, review);
  for (const value of ['root', 'packed', 'policy', 'sha512-fixed']) {
    assert.throws(() => verifyReview(candidate.replace(value, 'changed'), review), /Review/);
  }
});
