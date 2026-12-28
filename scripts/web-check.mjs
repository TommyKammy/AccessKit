// ADR-067. Build from the installed consumer, never from the workspace.
import { spawnSync } from 'node:child_process';
import { copyFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

const expected = ['audit', 'core', 'dlp', 'dlp-detectors', 'enforcement', 'gateway', 'identity-jose', 'protector-json', 'provider-casl'];
const vendors = ['@casl/ability', '@ucast/core', '@ucast/js', '@ucast/mongo', '@ucast/mongo2js', 'hono', 'jose', 'libphonenumber-js'];
const local = ['web.mjs', 'synthetic.json', 'catalog.example.json', 'policy.example.json', 'authorization-cases.json'];

export function checkWebInputs(inputs) {
  const packages = new Set();
  for (const file of Object.keys(inputs)) {
    if (local.includes(file)) continue;
    if (!file.startsWith('node_modules/') || file.split('/').includes('..')) throw new Error('Non-consumer Web input');
    const parts = file.slice(file.lastIndexOf('node_modules/') + 'node_modules/'.length).split('/');
    if (parts[0] === '@accesskit-js') packages.add(parts[1]);
    else if (!vendors.includes(parts.slice(0, parts[0].startsWith('@') ? 2 : 1).join('/'))) {
      throw new Error('Unexpected Web dependency');
    }
  }
  if ([...packages].sort().join() !== expected.join()) throw new Error('Unexpected Web package set');
  return expected;
}

export async function checkWeb(root, dir, run) {
  const copy = (source, dest) => copyFileSync(join(root, source), join(dir, dest));
  copy('test/consumer/web.mjs', 'web.mjs');
  for (const file of local.slice(2)) copy('docs/plan/v0.1/fixtures/' + file, file);
  // Sign once with the reference host's synthetic key. Only the public JWK,
  // synthetic test inputs and fixed clock enter the disposable bundle.
  copy('examples/reference-host/test/idp.mjs', 'issuer.mjs');
  copy('packages/audit/test/support.mjs', 'events.mjs');
  run(process.execPath, ['--input-type=module', '-e', `
    import { writeFileSync } from 'node:fs';
    import { AUDIENCE as audience, ISSUER as issuer, issue, strangerKey as signer } from './issuer.mjs';
    import { ticketEvent } from './events.mjs';
    const now = Date.parse('2026-12-03T00:00:00Z');
    const sign = offset => issue('user-a', { signer, claims: { iat: now / 1000 - 600, exp: now / 1000 + offset } });
    writeFileSync('synthetic.json', JSON.stringify({ now, audience, issuer, jwk: signer.jwk,
      valid: await sign(300), expired: await sign(-300), event: ticketEvent() }));
  `], dir);
  const invoke = file => run(process.execPath, ['--input-type=module', '-e',
    "import smoke from './" + file + "'; await smoke.test()"], dir);
  invoke('web.mjs');
  const bundle = await build({ absWorkingDir: dir, entryPoints: ['web.mjs'], outfile: 'worker.js',
    platform: 'browser', format: 'esm', target: 'es2023', bundle: true, metafile: true });
  const packages = checkWebInputs(bundle.metafile.inputs);
  invoke('worker.js');
  const date = '2026-12-03';
  const binary = join(root, 'node_modules/.bin/workerd');
  if (run(binary, ['--version'], dir).trim() !== 'workerd ' + date) throw new Error('Unexpected workerd version');
  writeFileSync(join(dir, 'wrangler.json'), JSON.stringify({
    main: 'worker.js', compatibility_date: date, compatibility_flags: [], no_bundle: true,
  }));
  const worker = spawnSync(binary, ['test', 'wrangler.json'], { cwd: dir, encoding: 'utf8', timeout: 30000 });
  if (worker.status !== 0 || !/\[\s*PASS\s*\] main\b/.test(worker.stdout + worker.stderr)) {
    throw new Error('workerd main did not pass');
  }
  return { node: 'ok', browserBundle: 'ok', workerd: date, packages };
}
