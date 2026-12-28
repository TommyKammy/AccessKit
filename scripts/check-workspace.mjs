// V2-24. Compare the effective pnpm workspace, build and publishable graph.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { NODE_RANGE, PACKAGES } from './product-packages.mjs';
import { checkProductManifest } from './product-manifest.mjs';

const host = 'examples/reference-host';
const products = Object.entries(PACKAGES);
const paths = new Map(products.map(([dir, spec]) => [spec.name, 'packages/' + dir]));
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

export function checkPolicy(config) {
  const required = {
    minimumReleaseAge: 20160, onlyBuiltDependencies: [], ignoreScripts: true,
    strictPeerDependencies: true, saveExact: true, registry: 'https://registry.npmjs.org/',
  };
  const errors = [];
  for (const [key, value] of Object.entries(required)) {
    if (JSON.stringify(config[key]) !== JSON.stringify(value)) errors.push('unexpected pnpm setting: ' + key);
  }
  if (config.minimumReleaseAgeExclude?.length) errors.push('minimumReleaseAge exclusions');
  return errors;
}

export function checkPins(manifest) {
  const errors = [];
  for (const field of ['dependencies', 'peerDependencies', 'devDependencies', 'optionalDependencies']) {
    for (const [name, version] of Object.entries(manifest[field] ?? {})) {
      const valid = name.startsWith('@accesskit-js/') ? paths.has(name) && version === 'workspace:*'
        : /^\d+\.\d+\.\d+$/.test(version);
      if (!valid) errors.push(manifest.name + ': unexpected ' + field + ' pin for ' + name);
    }
  }
  return errors;
}

export function cycles(graph) {
  const visiting = new Set();
  const done = new Set();
  const errors = [];
  function visit(key) {
    if (visiting.has(key)) errors.push('circular dependency: ' + key);
    if (done.has(key) || visiting.has(key)) return;
    visiting.add(key);
    for (const child of graph.get(key) ?? []) visit(child);
    visiting.delete(key);
    done.add(key);
  }
  for (const key of graph.keys()) visit(key);
  return errors;
}

export function checkWorkspace(root) {
  const pnpm = (...args) => JSON.parse(execFileSync('pnpm', [...args, '--json'], { cwd: root, encoding: 'utf8' }));
  const errors = checkPolicy(pnpm('config', 'list'));
  const members = pnpm('list', '-r', '--depth', '-1');
  const expected = new Map([...paths, ['accesskit-workspace', '.'], ['@accesskit-js/reference-host', host]]);
  if (!same(members.map(m => m.name), expected.keys())) errors.push('unexpected pnpm workspace membership');
  for (const { name, path } of members) {
    if (!expected.has(name) || resolve(root, expected.get(name)) !== path) {
      errors.push('unexpected workspace path: ' + name);
      continue;
    }
    const manifest = read(join(path, 'package.json'));
    if (manifest.private !== true) errors.push(name + ': must stay private');
    if (!paths.has(name) && manifest.engines?.node !== NODE_RANGE) errors.push(name + ': development Node range');
    errors.push(...checkPins(manifest));
  }
  const graph = new Map();
  function references(dir, target) {
    const config = read(join(root, dir, 'tsconfig.json'));
    const actual = (config.references ?? []).map(ref => resolve(root, dir, ref.path));
    if (!same(actual, target.map(p => resolve(root, p)))) errors.push(dir + ': unexpected TypeScript references');
  }
  references('.', [...paths.values()]);
  for (const [dir, spec] of products) {
    const path = 'packages/' + dir;
    const pkg = read(join(root, path, 'package.json'));
    errors.push(...checkProductManifest(pkg, spec));
    for (const field of ['dependencies', 'peerDependencies']) {
      const wanted = Object.entries(spec[field]).map(([n, v]) => [n, paths.has(n) ? 'workspace:*' : v]);
      if (!same(Object.entries(pkg[field] ?? {}), wanted)) errors.push(path + ': unexpected ' + field);
    }
    const edges = Object.keys({ ...spec.dependencies, ...spec.peerDependencies }).filter(n => paths.has(n));
    references(path, edges.map(n => paths.get(n)));
    graph.set(spec.name, [...edges, ...Object.keys(pkg.devDependencies ?? {}).filter(n => paths.has(n))]);
  }
  return [...errors, ...cycles(graph)];
}
