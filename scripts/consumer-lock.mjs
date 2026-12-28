// A review covers the exact manifests, resolution policy and external graph.
// Only the bytes of the locally rebuilt AccessKit archives may vary.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';

const digest = data => createHash('sha256').update(data).digest('hex');

export function bindArchives(lock, archives, prepare = false) {
  for (const [file, sri] of archives) {
    const entry = value => 'integrity: ' + value + ', tarball: file:../tarballs/' + file + '}';
    const from = entry(prepare ? sri : 'LOCAL_ARCHIVE');
    if (lock.split(from).length !== 2) throw new Error('Expected one lock entry for ' + file);
    lock = lock.replace(from, entry(prepare ? 'LOCAL_ARCHIVE' : sri));
  }
  if (!prepare && lock.includes('LOCAL_ARCHIVE')) throw new Error('Unbound consumer archive');
  return lock;
}

export function verifyReview(candidate, reviewed) {
  if (reviewed !== digest(candidate)) throw new Error('Consumer inputs or lock changed. Review the proposed lock first.');
}

export function consumerLock({ root, dir, profile, manifests, run, prepare, offline, candidate = false }) {
  const path = join(dir, 'pnpm-lock.yaml');
  const fixture = join(root, 'test/consumer/locks', profile + '.yaml');
  const read = file => readFileSync(file, 'utf8');
  const manifest = JSON.parse(read(join(dir, 'package.json')));
  const archives = new Map();
  const inputs = [read(join(root, 'pnpm-lock.yaml')), manifest, read(join(dir, 'pnpm-workspace.yaml')), read(join(dir, '.npmrc'))];
  for (const [name, spec] of Object.entries(manifest.dependencies)) {
    if (!name.startsWith('@accesskit-js/')) continue;
    const file = spec.slice('file:../tarballs/'.length);
    if (spec !== 'file:../tarballs/' + file || !/^accesskit-js-[\w.-]+\.tgz$/.test(file)) throw new Error('Invalid archive for ' + name);
    inputs.push(manifests.get(name));
    archives.set(file, 'sha512-' + createHash('sha512').update(readFileSync(join(dir, '../tarballs', file))).digest('base64'));
  }
  const mode = offline ? '--offline' : '--prefer-offline';
  const fingerprint = lock => JSON.stringify([inputs, lock]);
  if (prepare) {
    run('pnpm', ['install', '--ignore-scripts', mode, '--lockfile-only'], dir);
    const lock = bindArchives(read(path), archives, true);
    if (candidate) {
      if (lock !== read(fixture)) throw new Error('Preview changed the reviewed graph: ' + profile);
    } else writeFileSync(fixture + '.proposed', lock, { flag: 'wx' });
    console.log(profile + ' proposed review SHA-256 ' + digest(fingerprint(lock)));
    return;
  }
  const template = read(fixture);
  const reviewed = JSON.parse(read(join(root, 'test/consumer/locks', candidate ? 'candidate-review.json' : 'review.json')))[profile];
  verifyReview(fingerprint(template), reviewed);
  const lock = bindArchives(template, archives);
  writeFileSync(path, lock);
  run('pnpm', ['install', '--ignore-scripts', mode, '--frozen-lockfile'], dir);
  if (read(path) !== lock) throw new Error('Frozen consumer lock changed');
  for (const name of Object.keys(manifest.dependencies)) {
    if (!realpathSync(join(dir, 'node_modules', name)).startsWith(realpathSync(dir) + sep)) {
      throw new Error('External consumer link for ' + name);
    }
  }
  return { profile, reviewed, sha256: digest(lock) };
}
