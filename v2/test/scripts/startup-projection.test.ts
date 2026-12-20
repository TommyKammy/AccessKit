import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkStartupProjection } from '../gate/startup-projection.js';

function fixture() {
  const expected = Array.from({ length: 10 }, (_, i) => ({
    id: String(i), description: 'text-' + i, comment_id: 'c' + i, body: 'repeated comment',
  }));
  const items = expected.map(r => ({ id: r.id, description: 'masked-' + r.id,
    comments: [{ id: r.comment_id, body: 'redacted' }] }));
  const results = expected.flatMap(r => [
    { input: r.description, output: 'masked-' + r.id }, { input: r.body, output: 'redacted' },
  ]).reverse();
  return { items, results, check: () => checkStartupProjection(expected, items, results) };
}

test('startup matches every replacement once, including duplicate input and concurrent completion', () => {
  const f = fixture();
  assert.equal(f.check(), 20);
  f.results.shift();
  assert.throws(f.check, /provider result/);
});

test('startup rejects unchanged, misassigned, missing and reordered content', () => {
  const changes: Array<(f: ReturnType<typeof fixture>) => void> = [
    f => { f.items[0]!.description = 'text-0'; },
    f => { f.items[0]!.description = 'masked-1'; },
    f => { f.items[0]!.comments[0]!.body = 'wrong'; },
    f => { f.items[0]!.comments[0]!.id = 'c1'; },
    f => { f.items[0]!.comments = []; },
    f => { f.items.reverse(); },
  ];
  for (const change of changes) {
    const f = fixture();
    change(f);
    assert.throws(f.check, assert.AssertionError);
  }
});
