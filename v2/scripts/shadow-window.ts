import type { ShadowDiffSummary, ShadowError } from '@accesskit/enforce';

export const operations = ['httpList', 'httpRead', 'httpPatch', 'mcpList', 'mcpRead'] as const;
export type Operation = typeof operations[number];
export type Counters = Record<Operation, number>;
type Outcome = 'match' | 'diff' | 'error' | 'pending' | 'missing';

export function counters(): Counters {
  return { httpList: 0, httpRead: 0, httpPatch: 0, mcpList: 0, mcpRead: 0 };
}

// The host supplies independent per-operation cumulative counters at each boundary.
// Keep only sequence numbers and aggregate outcomes for this bounded reference window.
export class ShadowWindow {
  private readonly first: Counters;
  private readonly seen = new Map<Operation, Map<number, Outcome>>();
  private readonly failures = counters();
  private closed = false;
  constructor(start: Counters) {
    this.first = { ...start };
    for (const op of operations) this.seen.set(op, new Map());
  }

  begin(op: Operation, sequence: number) {
    const entries = this.seen.get(op)!;
    if (this.closed || !Number.isSafeInteger(sequence) || sequence <= this.first[op] || entries.has(sequence)) {
      throw new Error('Invalid observation sequence');
    }
    entries.set(sequence, 'pending');
    const finish = (outcome: Outcome) => {
      if (this.closed || entries.get(sequence) !== 'pending') return;
      entries.set(sequence, outcome);
    };
    return {
      onDiff: (summary: ShadowDiffSummary) => {
        const compared = summary.projection;
        if (summary.decisionMatch && summary.legacyAllowed && op !== 'httpPatch' && !compared) {
          finish('error');
          return;
        }
        finish(!summary.decisionMatch || (compared && Object.values(compared).some(Boolean)) ? 'diff' : 'match');
      },
      onError: (kind: ShadowError) => {
        if (kind === 'recording') {
          if (!this.closed && entries.get(sequence) === 'pending') this.failures[op]++;
          finish('missing');
        } else finish('error');
      },
    };
  }

  close(end: Counters) {
    if (this.closed) throw new Error('Window already closed');
    this.closed = true;
    return operations.map((op) => {
      const first = this.first[op], last = end[op];
      if (!Number.isSafeInteger(first) || first < 0 || !Number.isSafeInteger(last) || last < first) {
        throw new Error('Unknown host denominator');
      }
      const total = last - first;
      const counts = { match: 0, diff: 0, error: 0, pending: 0, missing: total };
      for (const [seq, outcome] of this.seen.get(op)!) {
        if (seq > last) throw new Error('Inconsistent host boundary');
        counts.missing--;
        counts[outcome]++;
      }
      return { op, first, last, total, ...counts, recordingFailures: this.failures[op] };
    });
  }
}
