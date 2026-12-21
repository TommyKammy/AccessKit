// I3-01a: runs the PostgreSQL tests of the plan adapter (*.pg.mjs) against a throwaway PostgreSQL
// container, then removes it.
//
// 1. Generates this run's password (crypto.randomBytes). It lives only in this process's environment
//    and its children's; it is never written to a file or printed.
// 2. `docker run` of the official image pinned by digest (pulls nothing that is not pinned), data on a
//    tmpfs, the port published on the loopback address only (an ephemeral port), labelled
//    org.accesskit.owner=i3-01a. Waits until the server accepts TCP connections.
// 3. Runs `node --test` on the *.pg.mjs files with the connection in the environment; or, with
//    `--run <script> [args...]` (I3-01d), runs that script with node instead (the list benchmark).
// 4. Always removes the container (unless --keep), even when a step fails.
//
// Usage: pnpm run test:postgres [-- --keep]     (needs Docker)
//        pnpm run bench:postgres [-- <the benchmark's options>]
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
// postgres:17 (17.12, Debian 13), the multi-arch index digest (docs/measurements/I3-01a-plan-kysely.md §2).
const IMAGE = 'postgres@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9';
const OWNER_LABEL = 'org.accesskit.owner=i3-01a';
const runAt = process.argv.indexOf('--run');
const script = runAt === -1 ? undefined : process.argv[runAt + 1];
const scriptArgs = runAt === -1 ? [] : process.argv.slice(runAt + 2);
const keep = process.argv.slice(2, runAt === -1 ? undefined : runAt).includes('--keep');
if (runAt !== -1 && script === undefined) throw new Error('--run <script>');
const name = `accesskit-pg-i301a-${randomBytes(4).toString('hex')}`;
const password = randomBytes(18).toString('hex');
const env = { ...process.env, POSTGRES_PASSWORD: password };

function docker(args, { capture = true, check = true } = {}) {
  const r = spawnSync('docker', args, { env, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit'] });
  if (check && r.status !== 0) throw new Error(`docker ${args[0]} failed (exit ${r.status}): ${(r.stderr ?? '').trim().slice(0, 500)}`);
  return r;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let status = 1;
try {
  docker([
    'run', '--detach', '--name', name, '--label', OWNER_LABEL, '--pull', 'never',
    // The password is passed by name: its value comes from this process's environment.
    '--env', 'POSTGRES_PASSWORD', '--env', 'POSTGRES_USER=accesskit_owner', '--env', 'POSTGRES_DB=accesskit',
    '--env', 'POSTGRES_INITDB_ARGS=--encoding=UTF8 --locale=C.UTF-8',
    '--tmpfs', '/var/lib/postgresql/data', '--publish', '127.0.0.1::5432',
    IMAGE,
  ]);
  const port = docker(['port', name, '5432/tcp']).stdout.trim().split('\n')[0];
  if (!/^127\.0\.0\.1:[0-9]{1,5}$/.test(port)) throw new Error('PostgreSQL is not published on the loopback address only');
  // The image first runs a temporary server on the Unix socket only; TCP answers once the real one is up.
  let ready = false;
  for (let i = 0; i < 60 && !ready; i++) {
    ready = docker(['exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'accesskit_owner', '-d', 'accesskit'], { check: false }).status === 0;
    if (!ready) await sleep(500);
  }
  if (!ready) throw new Error('PostgreSQL did not become ready');
  // ADR-067: verify the running server as well as the multi-arch image digest.
  const server = docker(['exec', name, 'psql', '-XAtw', '-U', 'accesskit_owner', '-d', 'accesskit',
    '-c', 'SHOW server_version_num', '-c', 'SHOW server_encoding']).stdout.trim();
  if (server !== '170012\nUTF8') throw new Error('Expected PostgreSQL 17.12 and UTF8');
  console.log('PostgreSQL 17.12 UTF8 verified', IMAGE);
  const [host, p] = port.split(':');
  const files = readdirSync(here).filter((f) => f.endsWith('.pg.mjs')).map((f) => join(here, f));
  const argv = script === undefined ? ['--test', '--test-concurrency=1', ...files] : [script, ...scriptArgs];
  const t = spawnSync(process.execPath, argv, {
    stdio: 'inherit',
    env: { ...env, AK_PG_HOST: host, AK_PG_PORT: p, AK_PG_USER: 'accesskit_owner', AK_PG_PASSWORD: password, AK_PG_DATABASE: 'accesskit' },
  });
  status = t.status ?? 1;
} catch (e) {
  console.error(`test:postgres: ${e.message}`);
  if (!keep) docker(['logs', '--tail', '30', name], { capture: false, check: false });
} finally {
  if (keep) console.error(`test:postgres: --keep: the container is left running (docker rm -f ${name} to remove it)`);
  else docker(['rm', '--force', '--volumes', name], { check: false });
}
process.exit(status);
