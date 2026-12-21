import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normal, otherOwner, revoked, faults, stopped, expectedBytes, legacyItem, projection } from './reference.mjs';
import { comparePage, reconcile } from './observation.mjs';

test('V2-04: reproduce each comparison window and its 10 explained differences without either implementation', () => {
  const outcomes = [
    [normal, 'DDDDMM' + 'DD' + 'DMMMMDM'],
    [otherOwner, 'D'],
    [revoked, 'MDM'],
  ];
  for (const [cases, expected] of outcomes) {
    const observations = cases.map((c, i) => {
      let difference = (c.status === 200) !== c.allow;
      if (c.status === 200 && c.allow && c.kind !== 'patch') {
        const legacy = c.kind === 'read' ? legacyItem(c.n) : {
          items: c.left.map(n => legacyItem(n)), ...(c.limit === 1 ? { nextCursor: 'legacy' } : {}),
        };
        const diff = comparePage(legacy, JSON.parse(expectedBytes(c)));
        assert.deepEqual(diff, projection(c));
        difference = Object.values(diff).some(Boolean);
      }
      return { sequence: i + 1, outcome: difference ? 'diff' : 'match' };
    });
    assert.equal(observations.map(row => row.outcome === 'diff' ? 'D' : 'M').join(''), expected);
    const window = reconcile(0, expected.length, observations);
    assert.equal(window.match + window.diff, expected.length);
  }
  assert.equal(outcomes.map(([, result]) => result).join('').split('D').length - 1, 10);
  assert.equal(stopped.length, 3);
});

test('D11: compare all array elements, count mask and cursor differences, refuse duplicate keys', () => {
  const page = { items: [{ id: 'a' }, { id: 'b', contacts: [{ email: 'masked' }, { email: 'different' }] }] };
  const other = structuredClone(page);
  other.items[1].contacts[1].email = 'changed';
  other.items[1].contacts.push({});
  assert.deepEqual(comparePage(page, other, new Set(['email'])),
    { rows: 0, order: 0, elements: 1, legacyOnly: 0, akOnly: 0, values: 0, masks: 1, cursor: 0 });
  other.items[1].id = 'a';
  assert.throws(() => comparePage(page, other));
});

test('D11: failed recording, mismatched revision, incomplete observations and invalid denominators', () => {
  assert.deepEqual(faults.map(c => c.fault), ['evaluation', 'recording', 'revision']);
  const rows = faults.map((c, i) => ({ sequence: i + 1, outcome: c.fault === 'recording' ? 'recording' : 'error' }));
  assert.deepEqual(reconcile(0, 3, rows),
    { total: 3, match: 0, diff: 0, error: 2, pending: 0, missing: 1, recordingFailures: 1 });
  assert.deepEqual(reconcile(2, 5, [{ sequence: 4, outcome: 'pending' }]),
    { total: 3, match: 0, diff: 0, error: 0, pending: 1, missing: 2, recordingFailures: 0 });
  assert.throws(() => reconcile(0, 3, [...rows, rows[0]]));
  assert.throws(() => reconcile(2, 1, []));
  assert.throws(() => reconcile(0, 2, rows));
});
