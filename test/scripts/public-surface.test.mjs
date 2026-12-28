import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkArchive, checkDeclarations } from '../../scripts/public-surface.mjs';
import { PACKAGES } from '../../scripts/product-packages.mjs';
import { productExports } from '../../scripts/product-manifest.mjs';
import surface from '../consumer/public-surface.json' with { type: 'json' };

test('REL-02: the inventory covers every entry, documented value and primary type', () => {
  const names = Object.values(PACKAGES).map(p => p.name);
  assert.deepEqual(Object.keys(surface).sort(), names.sort());
  for (const spec of Object.values(PACKAGES)) {
    assert.deepEqual(Object.keys(surface[spec.name].entries).sort(),
      Object.keys(productExports(spec)).filter(k => k !== './package.json').sort());
  }
  const doc = readFileSync(new URL('../../docs/plan/v2-11/public-api.md', import.meta.url), 'utf8');
  const table = doc.split('## 2.')[1].split('### ')[0];
  const code = cell => [...cell.matchAll(/`([^`]+)`/g)].map(match => match[1]);
  const listed = new Set();
  for (const line of table.split('\n').filter(l => l.startsWith('| `'))) {
    const [, path, values, types] = line.split('|');
    const [pkg, sub] = code(path)[0].split('/');
    const entry = surface['@accesskit-js/' + pkg].entries[sub ? './' + sub : '.'];
    for (const name of code(values)) assert.ok(entry.values.includes(name), path + name);
    for (const name of code(types)) assert.ok(entry.types.includes(name), path + name);
    if (values.trim() !== '—') listed.add(code(path)[0]);
  }
  assert.equal(listed.size, 19);
  const contract = doc.split('### ')[1].split('## 3.')[0];
  assert.deepEqual([...contract.matchAll(/^\| `(\w+)</gm)].map(m => m[1]).sort(), surface['@accesskit-js/contract'].entries['.'].values);
});

test('REL-02: reject extra test files, synthetic fixtures, duplicates and missing declarations', () => {
  const pkg = '@accesskit-js/audit-kysely';
  const files = ['package/package.json', 'package/LICENSE', 'package/dist/index.js', 'package/dist/index.d.ts'];
  checkArchive(pkg, files);
  for (const extra of ['testing.js', 'fixtures/ticket.js', 'internal.d.ts', 'index.js']) {
    assert.throws(() => checkArchive(pkg, [...files, 'package/dist/' + extra]), /packed files/);
  }
  assert.throws(() => checkArchive(pkg, files.slice(0, -1)), /packed files/);
});

test('REL-02: type-only additions and undeclared runtime names fail even if entry paths match', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ak-surface-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'index.d.ts');
  const { values, types } = surface['@accesskit-js/contract'].entries['.'];
  const original = [
    ...values.map(name => 'export declare const ' + name + ': number;'),
    ...types.map(name => 'export type ' + name + ' = string;'),
  ].join('\n');
  const files = new Map([['@accesskit-js/contract', file]]);
  for (const addition of ['export type ReadDraft = string;', 'export declare function sealDraft(): void;']) {
    writeFileSync(file, original + '\n' + addition);
    assert.throws(() => checkDeclarations(files), /@accesskit-js\/contract: declaration exports/);
  }
});
