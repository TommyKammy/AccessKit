import assert from 'node:assert/strict';

export interface StartupRow {
  id: string;
  description: string;
  comment_id: string;
  body: string;
}

export type Replacement = { input: string; output: string };

// The seed has one public comment per ticket on this page. Compare each occurrence
// once, independent of provider completion order. Never print actual field values.
export function checkStartupProjection(
  expected: StartupRow[],
  items: { id: string; description: string; comments: { id: string; body: string }[] }[],
  replacements: Replacement[],
) {
  assert.equal(expected.length, 10);
  assert.equal(new Set(expected.map(row => row.id)).size, 10);
  assert.equal(items.length, expected.length);
  const remaining = [...replacements];
  const check = (input: string, output: string) => {
    assert.ok(typeof output === 'string' && output.length > 0 && output !== input, 'Missing replacement');
    const index = remaining.findIndex(entry => entry.input === input && entry.output === output);
    assert.ok(index >= 0, 'Replacement does not match the provider result');
    remaining.splice(index, 1);
  };
  for (const [i, row] of expected.entries()) {
    const item = items[i]!;
    assert.ok(item.id === row.id, 'Unexpected ticket or order');
    assert.ok(Array.isArray(item.comments) && item.comments.length === 1 &&
      item.comments[0]?.id === row.comment_id, 'Unexpected public comment');
    check(row.description, item.description);
    check(row.body, item.comments[0].body);
  }
  assert.equal(remaining.length, 0);
  return replacements.length;
}
