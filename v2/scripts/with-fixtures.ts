import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { compose, connectFixture, localPresidio, newFixture } from './fixture-services.js';

const tasks = process.argv.slice(2);
const allowed = ['test:live', 'test:gate', 'bench:baseline', 'bench:d12', 'gate:week6', 'profile:read', 'profile:patch'];
if (!tasks.length || tasks.some(task => !allowed.includes(task))) throw new Error('Specify fixture test tasks');
mkdirSync('docs/measurements', { recursive: true });
const fixture = newFixture();
try {
  console.log(compose(fixture, 'config', '--images'));
  compose(fixture, 'up', '-d', '--wait', '--wait-timeout', '180');
  const env = connectFixture(fixture);
  // A different loopback service is not the project's analyzer.
  assert.throws(() => localPresidio({ ...env, PRESIDIO_ANALYZER_URL: env.PRESIDIO_ANONYMIZER_URL }),
    /Use the local AccessKit Compose Presidio endpoints/);
  console.log(compose(env, 'exec', '-T', 'postgres', 'psql', '-U', 'accesskit', '-d', 'accesskit_mvp', '-Atc', 'SHOW server_version'));
  execFileSync('bash', ['scripts/check-db-isolation.sh'], { env, stdio: 'inherit' });
  for (const task of tasks) execFileSync('pnpm', ['run', task], { env, stdio: 'inherit' });
} finally {
  compose(fixture, 'down', '-v');
}
