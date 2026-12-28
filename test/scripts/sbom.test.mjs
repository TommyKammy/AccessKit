// Tests for scripts/sbom.mjs: each product package gets the edges its package.json declares
// (PR #93 review: `pnpm sbom` hangs them all on the workspace root).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addPackageEdges, workspaceManifests } from '../../scripts/sbom.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');

const component = (group, name, version) => ({ type: 'library', ...(group ? { group } : {}), name, version, 'bom-ref': `pkg:npm/${group ? `${encodeURIComponent(group)}/` : ''}${name}@${version}` });
const bom = () => ({
  bomFormat: 'CycloneDX',
  components: [component(null, 'hono', '4.13.23'), component('@accesskit-js', 'gateway', '0.0.0'), component('@accesskit-js', 'core', '0.0.0'), component(null, 'hono', '4.0.0')],
  dependencies: [
    { ref: 'pkg:npm/accesskit-workspace@0.0.0', dependsOn: ['pkg:npm/%40accesskit-js/gateway@0.0.0', 'pkg:npm/hono@4.13.23'] },
    { ref: 'pkg:npm/%40accesskit-js/core@0.0.0' },
    { ref: 'pkg:npm/%40accesskit-js/gateway@0.0.0' },
    { ref: 'pkg:npm/hono@4.13.23' },
  ],
});
const manifests = [
  { name: '@accesskit-js/core', version: '0.0.0' },
  { name: '@accesskit-js/gateway', version: '0.0.0', dependencies: { hono: '4.13.23' }, peerDependencies: { '@accesskit-js/core': 'workspace:*' } },
];

test('addPackageEdges: runtime and peer dependencies become the package\'s own edges, at the declared version', () => {
  const input = bom();
  const out = addPackageEdges(input, manifests);
  assert.deepEqual(out.dependencies, [
    { ref: 'pkg:npm/%40accesskit-js/core@0.0.0', dependsOn: [] },
    { ref: 'pkg:npm/%40accesskit-js/gateway@0.0.0', dependsOn: ['pkg:npm/%40accesskit-js/core@0.0.0', 'pkg:npm/hono@4.13.23'] },
    { ref: 'pkg:npm/accesskit-workspace@0.0.0', dependsOn: ['pkg:npm/%40accesskit-js/gateway@0.0.0', 'pkg:npm/hono@4.13.23'] },
    { ref: 'pkg:npm/hono@4.13.23' },
  ]);
  assert.deepEqual(out.components.map((c) => c['bom-ref']), ['pkg:npm/%40accesskit-js/core@0.0.0', 'pkg:npm/%40accesskit-js/gateway@0.0.0', 'pkg:npm/hono@4.0.0', 'pkg:npm/hono@4.13.23'], 'sorted by bom-ref');
  assert.deepEqual(input, bom(), 'the input is not changed');
});

test('addPackageEdges: a dependency that is not one component of the SBOM fails', () => {
  assert.throws(() => addPackageEdges(bom(), [{ name: '@accesskit-js/core', version: '0.0.0', dependencies: { jose: '6.2.19' } }]), /jose@6\.2\.19 is not one component/);
  assert.throws(() => addPackageEdges(bom(), [{ name: '@accesskit-js/core', version: '0.0.0', dependencies: { hono: '4.13.22' } }]), /hono@4\.13\.22/);
  assert.throws(() => addPackageEdges(bom(), [{ name: '@accesskit-js/core', version: '0.0.0', peerDependencies: { '@accesskit-js/x': 'workspace:*' } }]), /not a workspace package/);
  assert.throws(() => addPackageEdges(bom(), [{ name: '@accesskit-js/audit', version: '0.0.0' }]), /@accesskit-js\/audit@0\.0\.0/);
});

test('the committed workspace SBOM gives each product package the edges of its package.json', () => {
  const committed = JSON.parse(readFileSync(join(root, 'docs/measurements/npm-scope/workspace.cdx.json'), 'utf8'));
  const manifests = workspaceManifests();
  assert.equal(manifests.length, 13);
  const products = committed.components.filter(c => c.group === '@accesskit-js');
  assert.deepEqual(products.map(c => '@accesskit-js/' + c.name + '@' + c.version).sort(),
    manifests.map(m => m.name + '@' + m.version).sort());
  assert.deepEqual(addPackageEdges(committed, manifests).dependencies, committed.dependencies);
  const byRef = new Map(committed.components.map((c) => [c['bom-ref'], `${c.group ? `${c.group}/` : ''}${c.name}`]));
  for (const m of manifests) {
    const entry = committed.dependencies.find((d) => byRef.get(d.ref) === m.name);
    assert.ok(entry, m.name);
    const names = (entry.dependsOn ?? []).map((r) => byRef.get(r)).sort();
    assert.deepEqual(names, Object.keys({ ...m.peerDependencies, ...m.dependencies }).sort(), m.name);
  }
});
