import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { identifyCandidate } from '../../scripts/candidate.js';

test('Week 6 stages the v2 workspace and only its effective root workflow', () => {
  const root = mkdtempSync(join(tmpdir(), 'accesskit-stage-'));
  const workspace = join(root, 'v2');
  const workflow = join(root, '.github/workflows/accesskit-v2.yml');
  try {
    const candidate = identifyCandidate(root);
    assert.deepEqual(identifyCandidate(undefined, workspace), candidate);
    for (const path of ['pnpm-lock.yaml', 'packages', '.github/workflows/ci.yml', 'v2/node_modules', 'v2/.github']) {
      assert.equal(existsSync(join(root, path)), false);
    }
    writeFileSync(join(root, '.github/workflows/ci.yml'), '# independent');
    assert.deepEqual(identifyCandidate(undefined, workspace), candidate);
    appendFileSync(workflow, '# change');
    const changed = identifyCandidate(undefined, workspace);
    assert.notEqual(changed.source, candidate.source);
    assert.equal(changed.lock, candidate.lock);
    rmSync(workflow);
    assert.throws(() => identifyCandidate(undefined, workspace), { code: 'ENOENT' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
