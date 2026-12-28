// REL-04. Compare the guide with the reviewed inventory and the actual tarball examples.
// Only checked-in source files are executed, never code extracted from Markdown.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import surface from '../consumer/public-surface.json' with { type: 'json' };

const read = file => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
const guide = read('docs/api/README.md');
const names = cell => [...cell.matchAll(/`([^`]+)`/g)].map(m => m[1]);

test('REL-04: the API guide covers each entry once with public functions and types', () => {
  const entries = new Map();
  for (const [pkg, { entries: paths }] of Object.entries(surface)) {
    for (const [key, exports] of Object.entries(paths)) entries.set(pkg + key.slice(1), exports);
  }
  for (const line of guide.split('\n').filter(l => l.startsWith('| `@accesskit-js/'))) {
    const [, path, values, types] = line.split('|');
    const [entry] = names(path);
    const expected = entries.get(entry);
    assert.ok(expected, 'Unknown or repeated entry: ' + entry);
    assert.ok(names(values).length);
    for (const value of names(values)) assert.ok(expected.values.includes(value), entry + ': ' + value);
    for (const type of names(types)) assert.ok(expected.types.includes(type), entry + ': ' + type);
    entries.delete(entry);
  }
  assert.deepEqual([...entries.keys()], []);
});

test('REL-04: the two TypeScript snippets match the sources checked in the consumer', () => {
  const snippets = [...guide.matchAll(/^```ts\n([\s\S]*?)^```$/gm)].map(m => m[1]);
  assert.deepEqual(snippets, [
    read('examples/quickstart/scan.ts'),
    read('test/consumer/ticket-http.ts').replace(/^(?:\/\/[^\n]*\n)+/, ''),
  ]);
});
