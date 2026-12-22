// REL-01. Apply the same metadata and entry policy before and after pnpm pack.
import { isDeepStrictEqual } from 'node:util';
import { NODE_RANGE, PRODUCT_VERSION } from './product-packages.mjs';

export function productExports(spec) {
  const entries = spec.entries ?? ['index'];
  const paths = { './package.json': './package.json' };
  for (const entry of entries) {
    const key = entry === 'index' ? '.' : './' + entry.replace(/\/index$/, '');
    paths[key] = { types: './dist/' + entry + '.d.ts', default: './dist/' + entry + '.js' };
  }
  return paths;
}

export function checkProductManifest(manifest, spec) {
  const errors = [];
  const allowed = ['name', 'version', 'private', 'description', 'license', 'type', 'sideEffects',
    'engines', 'exports', 'files', 'dependencies', 'peerDependencies', 'peerDependenciesMeta', 'devDependencies'];
  for (const key of Object.keys(manifest)) {
    if (!allowed.includes(key)) errors.push(spec.name + ': unexpected manifest key ' + key);
  }
  const expect = (key, value) => {
    if (!isDeepStrictEqual(manifest[key], value)) errors.push(spec.name + ': unexpected ' + key);
  };
  expect('name', spec.name);
  expect('version', PRODUCT_VERSION);
  expect('private', true);
  expect('engines', { node: NODE_RANGE });
  expect('type', 'module');
  expect('license', 'MIT');
  expect('sideEffects', false);
  expect('files', ['dist']);
  expect('peerDependenciesMeta', spec.optionalPeers &&
    Object.fromEntries(spec.optionalPeers.map(name => [name, { optional: true }])));
  expect('exports', productExports(spec));
  // Order is significant within a conditional export, even for equal key sets.
  for (const [key, entry] of Object.entries(manifest.exports ?? {})) {
    if (entry?.types && Object.keys(entry)[0] !== 'types') errors.push(spec.name + ': types must precede default for ' + key);
  }
  return errors;
}
