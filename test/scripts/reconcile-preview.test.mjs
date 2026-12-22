import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { archiveName, checkPreview } from '../../scripts/preview.mjs';
import { reconcile, template } from '../../scripts/reconcile-preview.mjs';

const plan = checkPreview();
const names = plan.packages;
const expected = Object.fromEntries(names.map(name => [name, {
  bytes: name.length, sha256: createHash('sha256').update(name).digest('hex'),
}]));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ak-observed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'tarballs');
  mkdirSync(dir);
  const file = i => join(dir, archiveName(names[i]));
  const lines = template('commit', 'checked').trimEnd().split('\n');
  const set = (i, state) => { lines[i + 1] = names[i] + '\t' + state; };
  function publish(i) {
    set(i, 'published\thttps://registry.npmjs.org/\t0.1.0\tpublic\t0.1.0');
    writeFileSync(file(i), names[i]);
  }
  const check = () => reconcile('commit', 'checked', expected, lines.join('\n') + '\n', dir);
  return { check, set, publish, file, lines, dir };
}

test('REL-08: unknown outcomes stay separate from a confirmed unpublished suffix', t => {
  const f = fixture(t);
  assert.deepEqual(f.check().unknown, names);
  for (let i = 2; i < names.length; i++) f.set(i, 'unattempted');
  f.publish(0);
  assert.equal(f.check().result, 'unknown');
  assert.deepEqual(f.check().matched, names.slice(0, 1));
  assert.deepEqual(f.check().unknown, names.slice(1, 2));
  f.set(1, 'confirmed-absent');
  assert.equal(f.check().result, 'incomplete');
  assert.deepEqual(f.check().pending, names.slice(1));
  f.publish(2);
  assert.equal(f.check().outOfOrder, true);
  assert.equal(f.check().result, 'incident');
});

test('REL-08: match every archive and distinguish a missing download from wrong bytes', t => {
  const f = fixture(t);
  names.forEach((_, i) => f.publish(i));
  assert.equal(f.check().result, 'matched');
  rmSync(f.file(0));
  assert.equal(f.check().result, 'unknown');
  writeFileSync(f.file(0), 'x'.repeat(names[0].length));
  assert.deepEqual(f.check().mismatch, [names[0]]);
  rmSync(f.file(0));
  symlinkSync(f.file(1), f.file(0));
  assert.throws(f.check);
});

test('REL-08: registry, version, visibility, tag target and reported discrepancies stop the release', t => {
  const f = fixture(t);
  f.set(0, 'mismatch');
  assert.equal(f.check().result, 'incident');
  for (let column = 2; column <= 5; column++) {
    f.publish(0);
    const cells = f.lines[1].split('\t');
    cells[column] = 'different';
    f.lines[1] = cells.join('\t');
    assert.deepEqual(f.check().mismatch, [names[0]]);
    assert.equal(f.check().result, 'incident');
  }
});

test('REL-08: refuse stale evidence, duplicate or missing names, anonymous 404 and extra files', t => {
  const f = fixture(t);
  for (const row of ['other\tdigest', 'commit\tother']) {
    const copy = [...f.lines];
    copy[0] = row;
    assert.throws(() => reconcile('commit', 'checked', expected, copy.join('\n'), f.dir));
  }
  writeFileSync(join(f.dir, 'unexpected.tgz'), '');
  assert.throws(f.check);
  rmSync(join(f.dir, 'unexpected.tgz'));
  f.set(0, 'no-public-record');
  assert.throws(f.check);
  f.lines[1] = f.lines[2];
  assert.throws(f.check);
  f.lines.pop();
  assert.throws(f.check);
});
