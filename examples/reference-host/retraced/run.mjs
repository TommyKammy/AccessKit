// I1-09: runs the I09 integration test against a real Retraced (compose.yaml), then removes the stack.
//
// 1. Generates the secrets of this run (PostgreSQL password, HMAC secrets, admin root token, the
//    publisher API key). They live only in this process's environment and its children's; they are
//    never written to a file or printed.
// 2. `docker compose up --wait` (images pinned by digest; see compose.yaml), then bootstraps one test
//    project with retracedctl and reads the API's loopback port with `docker compose port`.
// 3. Runs `node --test i09.integration.mjs` with the API's base URL, project and key in the environment.
// 4. Always `docker compose down -v --remove-orphans` (unless --keep), even when a step fails.
//
// Usage: pnpm run test:retraced [-- --keep]     (needs Docker; pulls nothing that is not pinned)
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const COMPOSE = join(here, 'compose.yaml');
const PROJECT_ID = 'accesskit-i109';
const ENVIRONMENT_ID = 'accesskit-i109-env';
const keep = process.argv.includes('--keep');
const secret = (bytes) => randomBytes(bytes).toString('hex');

const env = {
  ...process.env,
  AK_RETRACED_PG_PASSWORD: secret(16),
  AK_RETRACED_HMAC_ADMIN: secret(32),
  AK_RETRACED_HMAC_VIEWER: secret(32),
  AK_RETRACED_ADMIN_ROOT_TOKEN: secret(32),
};
const apiKey = secret(24);

/** Runs `docker compose …`; the output is shown only when asked (it never holds a secret we print). */
function compose(args, { capture = false, check = true } = {}) {
  const r = spawnSync('docker', ['compose', '-f', COMPOSE, ...args], { env, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit'] });
  if (check && r.status !== 0) throw new Error(`docker compose ${args[0]} failed (exit ${r.status})${capture ? `: ${(r.stderr ?? '').trim().slice(0, 500)}` : ''}`);
  return r;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let status = 1;
try {
  compose(['up', '--detach', '--wait', '--wait-timeout', '180', '--quiet-pull']);
  // The API is up once bootstrap succeeds (it writes through the same database).
  let boot;
  for (let i = 0; i < 30; i++) {
    boot = compose(['exec', '-T', 'api', 'node', 'build/src/retracedctl', 'bootstrap', '--projectName', PROJECT_ID, '--projectId', PROJECT_ID, '--environmentId', ENVIRONMENT_ID, '--apiKey', apiKey], { capture: true, check: false });
    if (boot.status === 0) break;
    await sleep(1000);
  }
  if (boot.status !== 0) throw new Error('retracedctl bootstrap failed');
  const port = compose(['port', 'api', '3000'], { capture: true }).stdout.trim();
  if (!/^127\.0\.0\.1:[0-9]{1,5}$/.test(port)) throw new Error('the API is not published on the loopback address only');
  const baseUrl = `http://${port}/auditlog`;
  const t = spawnSync(process.execPath, ['--test', '--test-concurrency=1', join(here, 'i09.integration.mjs')], {
    stdio: 'inherit',
    env: { ...env, AK_RETRACED_URL: baseUrl, AK_RETRACED_PROJECT: PROJECT_ID, AK_RETRACED_ENVIRONMENT: ENVIRONMENT_ID, AK_RETRACED_TOKEN: apiKey, AK_RETRACED_COMPOSE: COMPOSE },
  });
  status = t.status ?? 1;
} catch (e) {
  console.error(`test:retraced: ${e.message}`);
  if (!keep) compose(['logs', '--no-color', '--tail', '50'], { check: false });
} finally {
  if (keep) console.error('test:retraced: --keep: the stack is left running (docker compose -p accesskit-retraced-i109 down -v to remove it)');
  else compose(['down', '--volumes', '--remove-orphans', '--timeout', '5'], { check: false });
}
process.exit(status);
