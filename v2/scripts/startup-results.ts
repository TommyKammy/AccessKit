import assert from 'node:assert/strict';

const analyzer = 'presidio-analyzer';
const anonymizer = 'presidio-anonymizer';
export const startupCases = [
  { scenario: 'cold', restart: [] },
  { scenario: 'both1', restart: [analyzer, anonymizer] },
  { scenario: 'both2', restart: [analyzer, anonymizer] },
  { scenario: 'analyzer', restart: [analyzer] },
  { scenario: 'anonymizer', restart: [anonymizer] },
] as const;

// Diagnostics for an interrupted matrix. These values can never establish success.
export function startupObservation(tap: string) {
  const match = /^# \[startup-observation\] (\d{3}) (\d+) (-?\d+) (\d+) (\d+) (\d+)$/m.exec(tap);
  if (!match) return undefined;
  const [status, elapsedMs, dlpMs, calls, analyzer, anonymizer] = match.slice(1).map(Number);
  return { status, elapsedMs, dlpMs, calls, analyzer, anonymizer };
}

export function startupResult(exit: number | null, tap: string) {
  assert.equal(exit, 0, 'Startup test failed');
  const lines = tap.split('\n');
  for (const line of ['tests 1', 'pass 1', 'fail 0', 'cancelled 0', 'skipped 0', 'todo 0']) {
    assert.ok(lines.includes('# ' + line), 'Incomplete startup test');
  }
  const prefix = '# [presidio-startup] ';
  const records = lines.filter(line => line.startsWith(prefix));
  assert.equal(records.length, 1);
  const { status, elapsedMs, dlpMs, calls, analyzer, anonymizer, audits, orderedTickets, changedAndMatched } =
    JSON.parse(records[0]!.slice(prefix.length));
  assert.ok(status === 200 && Number.isFinite(elapsedMs) && elapsedMs > 0 &&
    Number.isFinite(dlpMs) && dlpMs > 0 && dlpMs <= 300 && audits === 1 &&
    orderedTickets === 10 && [calls, analyzer, anonymizer, changedAndMatched].every(n => n === 20),
    'Invalid startup result');
  return { exit, status, elapsedMs, dlpMs, calls, analyzer, anonymizer, audits, orderedTickets, changedAndMatched };
}
