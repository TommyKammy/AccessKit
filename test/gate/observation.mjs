// Test-side port of the D11 page comparison and per-operation window.
// Compare values in memory. Export counts only, including at the final array element.
export function comparePage(left, right, masks = new Set()) {
  const counts = { rows: 0, order: 0, elements: 0, legacyOnly: 0, akOnly: 0, values: 0, masks: 0, cursor: 0 };
  const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  function visit(a, b, page = false) {
    if (Array.isArray(a) && Array.isArray(b)) {
      const keyed = row => record(row) && typeof row.id === 'string';
      let unmatched = Math.abs(a.length - b.length);
      if (a.every(keyed) && b.every(keyed)) {
        const peers = new Map(b.map((row, i) => [row.id, { row, i }]));
        if (peers.size !== b.length || new Set(a.map(row => row.id)).size !== a.length)
          throw new Error('Ambiguous comparison');
        unmatched = a.length + b.length;
        for (const [i, row] of a.entries()) {
          const peer = peers.get(row.id);
          if (!peer) continue;
          unmatched -= 2;
          if (peer.i !== i) counts.order++;
          visit(row, peer.row);
        }
      } else {
        for (let i = 0; i < Math.min(a.length, b.length); i++) visit(a[i], b[i]);
      }
      counts[page ? 'rows' : 'elements'] += unmatched;
    } else if (record(a) && record(b)) {
      for (const key of Object.keys(a)) {
        if (!Object.hasOwn(b, key)) counts.legacyOnly++;
        else if (key === 'nextCursor' && a[key] !== b[key]) counts.cursor++;
        else if (masks.has(key) && a[key] !== b[key]) counts.masks++;
        else visit(a[key], b[key], key === 'items');
      }
      for (const key of Object.keys(b)) if (!Object.hasOwn(a, key)) counts.akOnly++;
    } else if (a !== b) counts.values++;
  }
  visit(left, right);
  return counts;
}

// The host supplies the independent denominator. A recorded error is never a match.
export function reconcile(first, last, observations) {
  if (![first, last].every(Number.isSafeInteger) || first < 0 || last < first) throw new Error('Invalid window');
  const seen = new Set();
  const counts = { total: last - first, match: 0, diff: 0, error: 0, pending: 0, missing: last - first, recordingFailures: 0 };
  for (const { sequence, outcome } of observations) {
    if (!Number.isSafeInteger(sequence) || sequence <= first || sequence > last || seen.has(sequence))
      throw new Error('Invalid sequence');
    seen.add(sequence);
    if (outcome === 'recording') counts.recordingFailures++;
    else if (['match', 'diff', 'error', 'pending'].includes(outcome)) {
      counts.missing--;
      counts[outcome]++;
    } else throw new Error('Unknown outcome');
  }
  return counts;
}
