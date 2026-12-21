// Optional provenance check. Run from a full clone, never as a product build step.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';

const root = new URL('../../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const git = (...args) => execFileSync('git', args, { cwd: root, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const base = 'e35bfe8eca8f51d578731d7ff16960611267d0d8';
const last = 'e997cd51ee06c00a06bf88283c9eb51cd5f42267';
const prefix = 'https://github.com/TommyKammy/AccessKit/blob/' + last + '/';
const workflow = '.github/workflows/accesskit-v2.yml';
const original = path => git('show', last + ':' + path);
const paths = git('ls-tree', '-r', '--name-only', last, '--', 'v2', workflow).toString().trimEnd().split('\n');
assert.equal(git('diff', '--name-only', base, last, '--', 'v2', workflow).toString().trim(),
  'v2/docs/plan/upstream-integration.md');

// The V2-03 input digest deliberately excludes the twelve public documents.
const manifest = read('docs/measurements/V2-03-inputs.sha256');
assert.equal(sha(manifest), '16eb5bf6429bba45c7cdd56e71fc093f181a7f210f2c08a63d4bd3ec6e896662');
const inputs = paths.filter(path => !path.endsWith('.md'));
assert.deepEqual(inputs.map(path => sha(original(path)) + '  ' + path).sort(), manifest.trimEnd().split('\n').sort());
const documents = paths.filter(path => path.endsWith('.md'));
assert.equal(documents.length, 12);
const decisions = new Map([
  ['v2/docs/adr/ADR-001-why-accesskit-v2-over-raw-casl.md', 'option-d-001.md'],
  ['v2/docs/adr/ADR-002-pause-performance-tuning.md', 'option-d-002.md'],
]);
const index = read('docs/history/README.md');
for (const path of documents) {
  const file = decisions.get(path);
  if (!file) {
    assert.ok(index.includes('](' + prefix + path + ')'), path);
    continue;
  }
  assert.ok(index.includes('](option-d/' + file + ')'), path);
  const copy = read('docs/history/option-d/' + file);
  const firstBreak = copy.indexOf('\n\n');
  assert.ok(copy.slice(0, firstBreak).includes('](' + prefix + path + ')'), path);
  // Preserve the decision byte for byte after the provenance note and link relocation.
  const expected = original(path).toString().replace(/\]\(([^)\s]+)\)/g, (_, href) => {
    const [relative, fragment] = href.split('#');
    const target = posix.join(posix.dirname(path), relative);
    assert.ok(documents.includes(target), target);
    return '](' + (decisions.get(target) ?? prefix + target) + (fragment ? '#' + fragment : '') + ')';
  });
  assert.equal(copy.slice(firstBreak + 2), expected, path);
}
console.log('Option D history OK', { inputs: inputs.length, documents: documents.length, decisions: decisions.size });

// A resolvable URL can still point to a later fix or a compatibility wrapper.
function evidence(document, revision, path) {
  const url = 'https://github.com/TommyKammy/AccessKit/blob/' + revision + '/' + path;
  const links = [...read('docs/' + document).matchAll(/\]\(([^)#]+)#L(\d+)-L(\d+)\)/g)]
    .filter(([, href]) => href === url);
  assert.equal(links.length, 1, document + ' / ' + path);
  const [, , first, end] = links[0];
  const lines = git('show', revision + ':' + path).toString().trimEnd().split('\n');
  assert.ok(+first >= 1 && +end >= +first && +end <= lines.length, url);
  return lines.slice(+first - 1, +end).join('\n');
}
const before = '1363edda36c66e79cf813571f35aafd2dc4897ef';
const review = 'review/V2-04-08-1363edd.md';
const comparison = '.github/workflows/reference-comparison.yml';
const scripts = ['live.sh', 'live-list.sh', 'live-write.sh'];
for (const [document, revision, expected] of [
  [review, before, ['live.sh']],
  ['measurements/V2-04-08-review-fixes.md', '150f7e788a421eeb11098a430cc6479e4a45b7e1', scripts],
  ['review/V2-04-08-3d54c9e.md', '3d54c9e13b94ff087089186ff559ef4c26c440eb', scripts],
]) {
  const excerpt = evidence(document, revision, comparison);
  const calls = text => [...text.matchAll(/bash integration\/ticket\/(live[\w-]*\.sh)/g)].map(m => m[1]);
  assert.deepEqual(calls(excerpt), expected, document);
  assert.deepEqual(calls(git('show', revision + ':' + comparison).toString()), expected, document);
}
for (const [document, revision, names] of [
  [review, before, scripts.slice(1)],
  ['measurements/V2-06-ticket-detail.md', 'd3876860e4232bb13178e996993fbfa546dd4337', ['live.sh']],
  ['measurements/V2-07-ticket-list.md', '33ba7693b65c1e98aac81b4586252bed8d87fc38', ['live-list.sh']],
  ['measurements/V2-08-ticket-write.md', before, ['live-write.sh']],
  ['measurements/V2-17-dlp.md', 'c47749a8d158b6e3beb0260a59066dbe35c6ff5a', scripts],
  ['measurements/V2-19-db-and-audit.md', '5fc10a641883fd63e54f117d3f2c2b2049d69591', ['live-write.sh']],
]) {
  for (const name of names) {
    assert.match(evidence(document, revision, 'integration/ticket/' + name), /assert\.equal\(/, document);
  }
}
console.log('Ticket comparison workflow and live test sources OK');
