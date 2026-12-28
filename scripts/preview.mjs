// The reviewed target set is independent of workspace discovery. No network or publishing.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import preview from '../release/preview.json' with { type: 'json' };
import { PACKAGES, PRODUCT_VERSION } from './product-packages.mjs';
import { checkProductManifest } from './product-manifest.mjs';
import { checkArchive } from './public-surface.mjs';

const target = { registry: 'https://registry.npmjs.org/', access: 'public', tag: 'preview' };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function checkPreview(plan = preview) {
  assert.deepEqual(plan, { version: PRODUCT_VERSION, ...target, packages: plan.packages });
  assert.equal(plan.version, '0.1.0');
  const specs = Object.values(PACKAGES);
  assert.equal(plan.packages.length, 13);
  assert.deepEqual([...plan.packages].sort(), specs.map(p => p.name).sort());
  const ordered = new Set();
  for (const name of plan.packages) {
    const spec = specs.find(s => s.name === name);
    for (const [child, version] of Object.entries({ ...spec.dependencies, ...spec.peerDependencies })) {
      if (!child.startsWith('@accesskit-js/')) continue;
      assert.ok(ordered.has(child), name + ': must follow ' + child);
      assert.equal(version, plan.version);
    }
    ordered.add(name);
  }
  return plan;
}

export function previewManifest(source) {
  const { packages } = checkPreview();
  assert.ok(packages.includes(source.name), 'outside preview');
  const spec = Object.values(PACKAGES).find(p => p.name === source.name);
  assert.deepEqual(checkProductManifest(source, spec), []);
  assert.deepEqual(source.dependencies ?? {}, spec.dependencies);
  assert.deepEqual(source.peerDependencies ?? {}, spec.peerDependencies);
  return { ...source, private: false, publishConfig: { ...target } };
}

export function archiveName(name) {
  return name.replace('@accesskit-js/', 'accesskit-js-') + '-' + PRODUCT_VERSION + '.tgz';
}

// Repack only the inspected contents in an isolated temporary directory. Prove that
// neither the dependency graph nor any JS, declaration or license byte changed.
export function packPreview({ source, unpacked, destination, run }) {
  const manifest = previewManifest(source);
  const file = archiveName(source.name);
  const dir = join(unpacked, 'package');
  const archive = join(destination, file);
  const verified = join(unpacked, 'verified');
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, null, 2));
  run('pnpm', ['pack', '--ignore-scripts', '--pack-destination', destination], dir);
  const entries = run('tar', ['-tzf', archive]).trim().split('\n');
  checkArchive(source.name, entries);
  mkdirSync(verified);
  run('tar', ['-xzf', archive, '-C', verified]);
  for (const entry of entries) {
    const actual = join(verified, entry);
    assert.ok(lstatSync(actual).isFile(), entry);
    assert.ok(readFileSync(actual).equals(readFileSync(join(unpacked, entry))), source.name + ': changed ' + entry);
  }
  return manifest;
}

// Validate the exact set retained for a later operator. A matching pair is not PO approval.
export function checkPreviewFiles(dir, report) {
  const { packages } = checkPreview();
  assert.equal(report.mode, 'candidate');
  assert.equal(report.ok, true);
  assert.deepEqual(readdirSync(dir).sort(), ['NOTICE', 'distribution.cdx.json', 'tarballs']);
  assert.ok(lstatSync(dir).isDirectory());
  const read = file => {
    const path = join(dir, file);
    assert.ok(lstatSync(path).isFile(), file);
    return readFileSync(path);
  };
  const sbom = read('distribution.cdx.json');
  assert.equal(sha256(sbom), report.release.sbom);
  const notice = read('NOTICE');
  assert.equal(sha256(notice), report.release.notice);
  assert.ok(notice.equals(readFileSync(new URL('../NOTICE', import.meta.url))));
  const products = JSON.parse(sbom).components.filter(c => c.group === '@accesskit-js');
  assert.deepEqual(products.map(c => c.group + '/' + c.name).sort(), [...packages].sort());
  assert.ok(lstatSync(join(dir, 'tarballs')).isDirectory());
  assert.deepEqual(readdirSync(join(dir, 'tarballs')).sort(), packages.map(archiveName).sort());
  for (const name of packages) {
    const item = report.packages[name];
    const file = archiveName(name);
    assert.equal(item.tarball, file);
    const bytes = read(join('tarballs', file));
    assert.equal(sha256(bytes), item.sha256, name);
    const archive = join(dir, 'tarballs', file);
    const tar = (...args) => execFileSync('tar', args, { encoding: 'utf8' });
    checkArchive(name, tar('-tzf', archive).trim().split('\n'));
    const manifest = JSON.parse(tar('-xzOf', archive, 'package/package.json'));
    assert.equal(manifest.name, name);
    const base = { ...manifest };
    delete base.publishConfig;
    assert.deepEqual(manifest, previewManifest({ ...base, private: true }));
    const c = products.find(c => c.group + '/' + c.name === name);
    assert.equal(c.version, PRODUCT_VERSION);
    assert.equal(c.hashes.find(h => h.alg === 'SHA-256').content, item.sha256);
  }
}
