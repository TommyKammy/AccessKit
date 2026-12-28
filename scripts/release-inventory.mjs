// REL-06. Only follow installed dependency and peer edges from the packed products.
// Never inherit the host, tooling or scope flags from the workspace SBOM.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PACKAGES, PRODUCT_VERSION } from './product-packages.mjs';

const products = Object.values(PACKAGES).map(p => p.name).sort();
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const read = path => readFileSync(path, 'utf8');
const nameOf = c => c.group ? c.group + '/' + c.name : c.name;

function unique(items, key) {
  const map = new Map(items.map(item => [key(item), item]));
  assert.equal(map.size, items.length, 'ambiguous inventory');
  return map;
}

// The two BSD license files omit attribution present in the distributed JS and README.
function notices(dir, pkg) {
  const files = readdirSync(dir).filter(f => /^(licen[cs]e|notice|copying|copyright)/i.test(f)).sort();
  assert.ok(files.some(f => /^licen[cs]e/i.test(f)), pkg.name + ': missing license');
  const parts = files.map(file => [file, read(join(dir, file))]);
  if (pkg.license === 'BSD-2-Clause') {
    for (const file of ['README.md', pkg.main]) {
      const line = read(join(dir, file)).match(/^ *Copyright \(C\) .+$/m)?.[0];
      assert.ok(line, pkg.name + ': missing attribution');
      parts.push([file, line.trim()]);
    }
  }
  return parts.map(([file, text]) => {
    const normalized = text.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').trimEnd();
    assert.ok(normalized, pkg.name + ': empty ' + file);
    return [pkg.name + '@' + pkg.version + ' / ' + file, normalized];
  });
}

export function releaseInventory(bom, installed, archives, license) {
  assert.equal(bom.bomFormat, 'CycloneDX');
  assert.equal(bom.specVersion, '1.7');
  const byName = unique(bom.components, nameOf);
  const edges = unique(bom.dependencies, d => d.ref);
  const queue = new Set(products);
  const components = [], dependencies = [], texts = new Map();
  const ref = name => {
    const component = byName.get(name);
    assert.ok(component, 'missing component ' + name);
    return component['bom-ref'];
  };
  for (const name of queue) {
    const id = ref(name);
    const c = byName.get(name);
    assert.ok(installed.has(name), name + ': not installed');
    const { dir, pkg } = installed.get(name);
    assert.equal(pkg.name, name);
    assert.equal(pkg.version, c.version, name);
    assert.ok(['MIT', 'BSD-2-Clause', 'Apache-2.0'].includes(pkg.license), name + ': review license');
    assert.deepEqual(c.licenses, [{ license: { id: pkg.license } }], name);
    assert.equal(id, c.purl);
    assert.equal(id, 'pkg:npm/' + name.replace('@', '%40') + '@' + pkg.version);
    const requested = { ...pkg.dependencies, ...pkg.peerDependencies };
    assert.deepEqual(Object.keys(pkg.optionalDependencies ?? {}), [], name + ': review optional dependencies');
    const children = Object.keys(requested).sort();
    const dependsOn = children.map(ref).sort();
    assert.deepEqual([...edges.get(id).dependsOn].sort(), dependsOn, name + ': installed edges');
    for (const child of children) queue.add(child);
    const source = c.externalReferences.find(r => r.type === 'distribution');
    const integrity = source.hashes.find(h => h.alg === 'SHA-512');
    assert.match(integrity.content, /^[0-9a-f]{128}$/);
    const hashes = [integrity];
    if (products.includes(name)) {
      assert.equal(pkg.version, PRODUCT_VERSION);
      assert.equal(pkg.license, 'MIT');
      assert.equal(read(join(dir, 'LICENSE')), license, name + ': packed LICENSE');
      for (const child of children) assert.equal(byName.get(child).version, requested[child], child);
      const bytes = archives(name);
      assert.equal(createHash('sha512').update(bytes).digest('hex'), integrity.content, name);
      hashes.unshift({ alg: 'SHA-256', content: sha256(bytes) });
    } else {
      assert.ok(!name.startsWith('@accesskit-js/'), name + ': unexpected product');
      assert.ok(source.url.startsWith('https://registry.npmjs.org/'), name);
      for (const [label, text] of notices(dir, pkg)) {
        if (!texts.has(text)) texts.set(text, []);
        texts.get(text).push(label);
      }
    }
    components.push({ type: 'library', 'bom-ref': id, group: c.group, name: c.name,
      version: c.version, purl: id, hashes, licenses: c.licenses });
    dependencies.push({ ref: id, dependsOn });
  }

  const root = 'accesskit-preview';
  const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const result = {
    bomFormat: 'CycloneDX', specVersion: '1.7', version: 1,
    metadata: { component: { type: 'application', name: 'AccessKit', version: PRODUCT_VERSION, 'bom-ref': root } },
    components: components.sort((a, b) => compare(a.purl, b.purl)),
    dependencies: [{ ref: root, dependsOn: products.map(ref).sort() },
      ...dependencies.sort((a, b) => compare(a.ref, b.ref))],
  };
  const notice = [
    'AccessKit ' + PRODUCT_VERSION + ' — third-party notices',
    'AccessKit is distributed under the MIT license in LICENSE.\n' +
    'The following notices cover dependencies and peers of the full product set.\n' +
    'Those packages are installed separately. Identical texts are grouped below.',
    ...[...texts].map(([text, labels]) => labels.sort().join('\n') + '\n\n' + text).sort(),
  ].join('\n\n' + '='.repeat(72) + '\n\n') + '\n';
  const sbom = JSON.stringify(result, null, 2) + '\n';
  return { sbom, notice, hashes: { sbom: sha256(sbom), notice: sha256(notice) } };
}
