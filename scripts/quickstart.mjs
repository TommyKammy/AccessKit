// Run the user-facing files in a freshly installed consumer, before any test helpers are copied in.
import { spawnSync } from 'node:child_process';
import { cpSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';

const expected = 'org-a {"email":"a***@example.test"}\norg-b DENY\n';

export function checkQuickstart(root, consumer, run) {
  if (realpathSync(consumer).startsWith(realpathSync(root) + sep)) {
    throw new Error('Quickstart requires a temporary directory outside the workspace. Check TMPDIR.');
  }
  for (const name of ['contact.ts', 'run.mjs']) {
    cpSync(join(root, 'examples/quickstart', name), join(consumer, name));
  }
  run(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'),
    '--noEmit', '--strict', '--module', 'nodenext', '--target', 'es2023', 'contact.ts'], consumer);
  const launch = (...args) => spawnSync(process.execPath, ['run.mjs', ...args], { cwd: consumer, encoding: 'utf8' });
  const normal = launch();
  if (normal.status !== 0 || normal.stdout !== expected || normal.stderr !== '') {
    throw new Error('Quickstart: unexpected masked output or tenant denial');
  }
  const invalid = launch('--invalid-policy');
  if (invalid.status !== 1 || invalid.stdout !== '' || invalid.stderr !== 'POLICY_SETUP_FAILED\n') {
    throw new Error('Quickstart: invalid policy must stop before any output');
  }
  return normal.stdout;
}
