import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { build } from 'esbuild';

const root = process.cwd();
const consumer = realpathSync(mkdtempSync(join(tmpdir(), 'accesskit-consumer-')));
const packages = ['contract', 'authz-casl', 'protect', 'enforce', 'adapter-mcp'];
interface Manifest {
  name: string;
  version: string;
  packageManager?: string;
  dependencies?: Record<string, string>;
}
const manifest = (dir: string): Manifest => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
const run = (command: string, args: string[]) =>
  execFileSync(command, args, { cwd: consumer, stdio: 'inherit', env: { ...process.env, NODE_PATH: '' } });

try {
  const tarballs: Record<string, string> = {};
  const integrities = new Map<string, string>();
  const manifests = createHash('sha256');
  for (const dir of packages) {
    const cwd = join(root, 'packages', dir);
    const { name, version } = manifest(cwd);
    execFileSync('pnpm', ['pack', '--ignore-scripts', '--pack-destination', consumer], { cwd });
    const file = 'accesskit-' + dir + '-' + version + '.tgz';
    const packed: Manifest = JSON.parse(execFileSync('tar', ['-xOf', file, 'package/package.json'], {
      cwd: consumer, encoding: 'utf8',
    }));
    if (packed.name !== '@accesskit/' + dir || packed.name !== name || packed.version !== version ||
        JSON.stringify(packed.dependencies ?? {}).includes('workspace:')) {
      throw new Error('Incorrect packed manifest for ' + dir);
    }
    for (const [dep, spec] of Object.entries(packed.dependencies ?? {})) {
      if (dep.startsWith('@accesskit/') && (!tarballs[dep] ||
          spec !== manifest(join(root, 'packages', dep.slice('@accesskit/'.length))).version)) {
        throw new Error('Incorrect packed dependency ' + name + ' -> ' + dep);
      }
    }
    tarballs[name] = 'file:./' + file;
    manifests.update(JSON.stringify(packed) + '\n');
    integrities.set(file, 'sha512-' + createHash('sha512').update(readFileSync(join(consumer, file))).digest('base64'));
    console.log('Packed', name, version);
  }

  // Resolve every internal edge from its archive, including transitive workspace dependencies.
  const host: Record<string, string> = {};
  for (const name of ['@sinclair/typebox', 'jose', '@modelcontextprotocol/sdk', 'pg', '@types/pg', '@types/node']) {
    host[name] = manifest(join(root, 'node_modules', name)).version;
  }
  host.hono = manifest(join(root, 'packages/enforce/node_modules/hono')).version;
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({
    private: true, type: 'module', packageManager: manifest(root).packageManager,
    dependencies: { ...host, ...tarballs },
  }));
  writeFileSync(join(consumer, 'pnpm-workspace.yaml'), JSON.stringify({
    overrides: tarballs, strictPeerDependencies: true, minimumReleaseAge: 20160, onlyBuiltDependencies: [],
  }));
  copyFileSync('test/consumer/smoke.ts', join(consumer, 'smoke.ts'));
  copyFileSync('.npmrc', join(consumer, '.npmrc'));
  // Bind the reviewed external graph to the packed manifests. Only our five local
  // archives change when we rebuild the same manifests from updated sources.
  const lockPath = join(consumer, 'pnpm-lock.yaml');
  const fixture = join(root, 'test/consumer/consumer-lock.yaml');
  const header = '# Packed manifests SHA-256 ' + manifests.digest('hex') + '\n';
  const prepare = process.argv.slice(2).includes('--prepare-lock');
  if (prepare) run('pnpm', ['install', '--lockfile-only', '--ignore-scripts']);
  let lock = prepare ? header + readFileSync(lockPath, 'utf8') : readFileSync(fixture, 'utf8');
  if (!lock.startsWith(header)) throw new Error('Packed manifests changed. Review the consumer lock before updating it.');
  for (const [file, sri] of integrities) {
    const entry = (value: string) => 'integrity: ' + value + ', tarball: file:' + file + '}';
    const from = entry(prepare ? sri : 'LOCAL_ARCHIVE');
    if (lock.split(from).length !== 2) throw new Error('Expected one consumer lock entry for ' + file);
    lock = lock.replace(from, entry(prepare ? 'LOCAL_ARCHIVE' : sri));
  }
  if (prepare) {
    // Generate a separate review artifact. This mode never installs the proposed graph.
    writeFileSync(fixture + '.proposed', lock, { flag: 'wx' });
    console.log('Review consumer-lock.yaml.proposed before replacing the fixture.');
  } else {
    writeFileSync(lockPath, lock.slice(header.length));
    // A clean runner may lack the release metadata required by minimumReleaseAge,
    // even after the workspace install. Keep the default consumer test offline.
    const mode = process.argv.slice(2).includes('--prefer-offline') ? '--prefer-offline' : '--offline';
    run('pnpm', ['install', '--ignore-scripts', mode, '--frozen-lockfile']);
    if (readFileSync(lockPath, 'utf8') !== lock.slice(header.length)) {
      throw new Error('Consumer lock changed during frozen install');
    }
    console.log('Consumer lock SHA-256', createHash('sha256')
      .update(readFileSync(join(consumer, 'pnpm-lock.yaml'))).digest('hex'));
    for (const name of Object.keys(tarballs)) {
      if (!realpathSync(join(consumer, 'node_modules', name)).startsWith(consumer + sep)) {
        throw new Error('External workspace link for ' + name);
      }
    }
    run(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '--strict', '--noUncheckedIndexedAccess',
      '--target', 'ES2023', '--module', 'NodeNext', '--verbatimModuleSyntax', 'smoke.ts']);
    run(process.execPath, ['--input-type=module', '-e', "import smoke from './smoke.js'; await smoke.test()"]);
    console.log('Consumer passed on Node', process.version);

    await build({
      absWorkingDir: consumer, entryPoints: ['smoke.js'], bundle: true, platform: 'browser',
      format: 'esm', target: 'es2023', outfile: 'worker.js',
    });
    writeFileSync(join(consumer, 'wrangler.json'), JSON.stringify({
      main: 'worker.js', compatibility_date: '2026-12-03', compatibility_flags: [], no_bundle: true,
    }));
    const workerd = resolve('node_modules/.bin/workerd');
    run(workerd, ['--version']);
    run(workerd, ['test', 'wrangler.json']);
  }
} finally {
  rmSync(consumer, { recursive: true, force: true });
}
