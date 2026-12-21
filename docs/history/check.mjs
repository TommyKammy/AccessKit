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
