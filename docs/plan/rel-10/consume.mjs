// REL-10. Run from the frozen candidate, with a trusted REL-07 rehearsal directory.
// Reinstall the saved bytes without packing, editing the checkout or resolving new versions.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const revisionFlag = process.argv[3];
assert.ok(process.argv.length === 3 ||
  (process.argv.length === 4 && (revisionFlag === '--rel-13' || revisionFlag === '--rel-14' || revisionFlag === '--rel-14-f315bf9')));
const verifier = revisionFlag === '--rel-14-f315bf9' ? '../rel-14-f315bf9/verify.sh'
  : revisionFlag === '--rel-14' ? '../rel-14/verify.sh'
  : revisionFlag === '--rel-13' ? '../rel-13/verify.sh' : '../rel-09/verify.sh';
const root = process.cwd();
const out = realpathSync(process.argv[2]);
const verify = fileURLToPath(new URL(verifier, import.meta.url));
const verifyPair = () => execFileSync('bash', [verify, '--artifacts', out]);
verifyPair();
const { consumerLock } = await import(pathToFileURL(join(root, 'scripts/consumer-lock.mjs')));
const { checkQuickstart } = await import(pathToFileURL(join(root, 'scripts/quickstart.mjs')));
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8' });
const gateway = ['@accesskit/gateway', '@accesskit/identity-jose'];
const external = { kysely: '0.29.9', '@sinclair/typebox': '0.34.52', '@hono/node-server': '2.1.11' };
const optional = ['@accesskit/core', '@accesskit/enforcement', '@accesskit/protector-json'];

// Use ESM conditions at each import site, including for dual-mode dependencies.
function resolvePeers(dir, names) {
  if (!names.length) return {};
  return JSON.parse(run(process.execPath, ['--input-type=module', '-e', `
    import { fileURLToPath } from 'node:url';
    import { realpathSync } from 'node:fs';
    function resolve(name) {
      try {
        return realpathSync(fileURLToPath(import.meta.resolve(name)));
      } catch (error) {
        if (error.code === 'ERR_MODULE_NOT_FOUND') return null;
        throw error;
      }
    }
    console.log(JSON.stringify(Object.fromEntries(process.argv.slice(1).map(n => [n, resolve(n)]))));
  `, ...names], dir));
}

function files(dir) {
  return readdirSync(dir, { recursive: true }).filter(file => {
    const stat = lstatSync(join(dir, file));
    assert.ok(stat.isDirectory() || stat.isFile(), file);
    return stat.isFile();
  }).sort();
}

function consume(work, profile) {
  const minimal = profile === 'gateway-only';
  const source = profile === 'postgres' ? profile : 'standard';
  const report = json(join(out, source + '.json'));
  const names = minimal ? gateway : Object.keys(report.packages);
  const dir = join(work, 'app');
  const tarballs = join(work, 'tarballs');
  mkdirSync(dir);
  mkdirSync(tarballs);
  const manifests = new Map();
  const archives = {};
  for (const name of names) {
    const { tarball, sha256 } = report.packages[name];
    const path = join(tarballs, tarball);
    copyFileSync(join(out, source, 'tarballs', tarball), path);
    assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), sha256);
    const dest = join(work, name);
    mkdirSync(dest, { recursive: true });
    run('tar', ['-xzf', path, '-C', dest], work);
    manifests.set(name, json(join(dest, 'package/package.json')));
    archives[name] = 'file:../tarballs/' + tarball;
  }

  // Recreate the reviewed inputs. consumerLock checks the fingerprint before install.
  const dependencies = minimal ? archives : { ...archives, ...external };
  if (profile === 'postgres') dependencies.pg = '8.23.1';
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'accesskit-' + profile, private: true, type: 'module',
    packageManager: json(join(root, 'package.json')).packageManager, dependencies,
  }));
  copyFileSync(join(root, '.npmrc'), join(dir, '.npmrc'));
  writeFileSync(join(dir, 'pnpm-workspace.yaml'), JSON.stringify({
    minimumReleaseAge: 20160, onlyBuiltDependencies: [], ignoreScripts: true,
    strictPeerDependencies: true, overrides: archives,
  }));
  const lock = consumerLock({ root, dir, profile, manifests, run, offline: true, candidate: true });
  assert.deepEqual(lock, minimal ? report.consumer.gatewayLock : report.consumer.lock);

  const peerNames = [...new Set(Array.from(manifests.values()).flatMap(m => Object.keys(m.peerDependencies ?? {})))];
  const host = resolvePeers(dir, peerNames);
  const peers = {};
  let count = 0;
  for (const [name, manifest] of manifests) {
    const packed = join(work, name, 'package');
    const installed = realpathSync(join(dir, 'node_modules', name));
    assert.ok(installed.startsWith(dir + sep));
    const list = files(packed);
    assert.deepEqual(files(installed), list);
    for (const file of list) {
      assert.ok(readFileSync(join(packed, file)).equals(readFileSync(join(installed, file))), name + '/' + file);
      count++;
    }
    const fromPackage = resolvePeers(installed, Object.keys(manifest.peerDependencies ?? {}));
    for (const [peer, version] of Object.entries(manifest.peerDependencies ?? {})) {
      if (minimal && optional.includes(peer)) {
        assert.equal(manifest.peerDependenciesMeta[peer].optional, true);
        assert.equal(host[peer], null);
        assert.equal(fromPackage[peer], null);
        continue;
      }
      const peerDir = realpathSync(join(dir, 'node_modules', peer));
      assert.ok(peerDir.startsWith(dir + sep) && host[peer]?.startsWith(peerDir + sep), peer);
      assert.equal(fromPackage[peer], host[peer], name + ' → ' + peer);
      assert.equal(json(join(peerDir, 'package.json')).version, version);
      (peers[peer] ??= []).push(name);
    }
  }
  if (minimal) {
    writeFileSync(join(dir, 'minimal.ts'), `
      import { createGateway } from '@accesskit/gateway';
      import { parseStrictJson } from '@accesskit/gateway/json';
      import { createUpstream } from '@accesskit/gateway/upstream';
      for (const fn of [createGateway, parseStrictJson, createUpstream]) {
        if (typeof fn !== 'function') throw new Error('Missing gateway export');
      }
    `);
    run(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict',
      '--module', 'nodenext', '--target', 'es2023', '--skipLibCheck', 'false', 'minimal.ts'], dir);
    run(process.execPath, ['minimal.ts'], dir);
    run(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      await assert.rejects(import('@accesskit/gateway/facade'), {
        code: 'ERR_MODULE_NOT_FOUND', message: /Cannot find package '@accesskit\\/(core|enforcement|protector-json)'/,
      });
    `], dir);
  } else {
    checkQuickstart(root, dir, run);
  }
  return { profile, lock: lock.sha256, packages: names.length, files: count, peers };
}

const results = [];
for (const profile of ['standard', 'postgres', 'gateway-only']) {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'ak-rel10-consumer-')));
  try {
    assert.ok(!work.startsWith(root + sep));
    results.push(consume(work, profile));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
verifyPair();
console.log(JSON.stringify({ commit: run('git', ['rev-parse', 'HEAD'], root).trim(), results }, null, 2));
