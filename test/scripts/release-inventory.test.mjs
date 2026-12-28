import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import bom from '../../docs/measurements/npm-scope/distribution.cdx.json' with { type: 'json' };
import { PACKAGES, PRODUCT_VERSION } from '../../scripts/product-packages.mjs';

const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const nameOf = c => c.group ? c.group + '/' + c.name : c.name;
const byName = new Map(bom.components.map(c => [nameOf(c), c]));
const ref = name => byName.get(name)['bom-ref'];
const graph = new Map(bom.dependencies.map(row => [row.ref, row.dependsOn]));
const products = Object.values(PACKAGES);

test('REL-06: all products and peers are reachable and host-only packages are absent', () => {
  const root = bom.metadata.component['bom-ref'];
  assert.deepEqual(graph.get(root), products.map(p => ref(p.name)).sort());
  for (const spec of products) {
    const deps = { ...spec.dependencies, ...spec.peerDependencies };
    assert.equal(byName.get(spec.name).version, PRODUCT_VERSION);
    assert.deepEqual(graph.get(ref(spec.name)), Object.keys(deps).map(ref).sort());
    for (const [name, version] of Object.entries(deps)) assert.equal(byName.get(name).version, version);
  }
  const reached = new Set([root]);
  for (const id of reached) for (const child of graph.get(id)) reached.add(child);
  assert.deepEqual([...reached].sort(), bom.dependencies.map(d => d.ref).sort());
  assert.deepEqual([...reached].sort(), [root, ...bom.components.map(c => c['bom-ref'])].sort());
  for (const c of bom.components) assert.notEqual(c.scope, 'excluded');
  for (const name of ['pg', '@hono/node-server', 'typescript', 'ajv', 'esbuild']) assert.ok(!byName.has(name));
});

test('REL-06: every external archive matches the reviewed version, integrity, license and notice', () => {
  const previous = read('docs/measurements/V2-24-dependencies.csv').trim().split('\n').slice(1).map(line => line.split(','));
  const review = previous.filter(([name]) => name !== 'hono').concat(
    read('docs/measurements/DEL-hono/dependencies.csv').trim().split('\n').slice(1).map(line => line.split(',')),
  );
  const notice = read('NOTICE');
  const external = bom.components.filter(c => c.group !== '@accesskit-js');
  assert.equal(external.length, 19);
  for (const c of external) {
    const name = nameOf(c);
    const matches = review.filter(r => r[0] === name && r[1] === c.version);
    assert.equal(matches.length, 1, name);
    const [, , , consumers, , , license, , , sri] = matches[0];
    assert.ok(consumers.includes('standard') && consumers.includes('postgres'), name);
    assert.equal(c.licenses[0].license.id, license, name);
    const digest = c.hashes.find(h => h.alg === 'SHA-512').content;
    assert.equal('sha512-' + Buffer.from(digest, 'hex').toString('base64'), sri, name);
    const prefix = name + '@' + c.version + ' / ';
    assert.ok(notice.toLowerCase().includes(prefix.toLowerCase() + 'license'), name);
    if (license === 'Apache-2.0') assert.ok(notice.includes(prefix + 'NOTICE'), name);
  }
  assert.match(notice, /libphonenumber-js@[^ ]+ \/ LICENSE\.Apache/);
  assert.match(notice, /boundary@[^ ]+ \/ LICENSE\.LIBCXX/);
  assert.match(notice, /Copyright \(C\) 2014 Yusuke Suzuki/);
});
