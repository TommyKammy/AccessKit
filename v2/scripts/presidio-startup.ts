import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { compose as runCompose, connectFixture, newFixture } from './fixture-services.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { identifyCandidate } from './candidate.js';
import { startupCases, startupObservation, startupResult } from './startup-results.js';

// Own a fresh fixture. Never restart a caller's existing project or share the D03 benchmark DB.
const fixture = newFixture();
const compose = (...args: string[]) => runCompose(fixture, ...args);
mkdirSync('docs/measurements', { recursive: true });
const output = 'docs/measurements/v2-startup.json';

type Attempt = Pick<(typeof startupCases)[number], 'scenario' | 'restart'> & {
  failureObservation?: ReturnType<typeof startupObservation>;
  started: string; afterWait?: string; boots?: Record<string, string>; exit?: number | null;
} & Partial<Omit<ReturnType<typeof startupResult>, 'exit'>>;
const startup: Attempt[] = [];
const report = { candidate: identifyCandidate(), startup, complete: false };
const save = () => writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
writeFileSync(output, JSON.stringify(report) + '\n', { flag: 'wx' });
try {
  const lastBoot = new Map<string, string>();
  for (const { scenario, restart } of startupCases) {
    const attempt: Attempt = { scenario, restart, started: new Date().toISOString() };
    startup.push(attempt);
    save();
    if (restart.length) compose('restart', ...restart);
    compose('up', '-d', '--wait', '--wait-timeout', '180');
    const afterWait = new Date().toISOString();
    const env = connectFixture(fixture);
    if (scenario === 'cold') execFileSync('bash', ['scripts/check-db-isolation.sh'], { env, stdio: 'inherit' });

    // Verify actual boots, including that the other service stayed up on a single restart.
    const boots: Record<string, string> = {};
    for (const service of ['postgres', 'presidio-analyzer', 'presidio-anonymizer']) {
      const id = compose('ps', '-q', service);
      const boot = execFileSync('docker', ['inspect', '-f', '{{.State.StartedAt}}', id], { encoding: 'utf8' }).trim();
      assert.ok(Number.isFinite(Date.parse(boot)));
      if (lastBoot.has(service)) {
        assert.equal(boot !== lastBoot.get(service), restart.some(name => name === service), 'Unexpected restart');
      }
      lastBoot.set(service, boot);
      boots[service] = boot;
    }
    attempt.afterWait = afterWait;
    attempt.boots = boots;
    save();
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=tap',
      'test/gate/presidio-startup.live.test.ts'], { env, encoding: 'utf8', timeout: 60_000 });
    attempt.exit = child.status;
    if (child.status !== 0) {
      attempt.failureObservation = startupObservation(child.stdout ?? '');
      console.error('[startup-failed]', JSON.stringify(attempt));
    }
    save();
    // A marker alone cannot establish success. Child output may include fixture values.
    Object.assign(attempt, startupResult(child.status, child.stdout));
    save();
    console.log('[startup]', JSON.stringify(attempt));
  }
  assert.deepEqual(identifyCandidate(), report.candidate);
} finally {
  compose('down');
}
report.complete = true;
save();
