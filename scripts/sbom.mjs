// The workspace SBOM (CycloneDX) with each product package's own dependency edges (G1-03e).
//
// `pnpm sbom --sbom-format cyclonedx` hangs every workspace package's dependencies on the workspace
// root and leaves the packages themselves with no `dependsOn`. A consumer walking the graph from one
// AccessKit package would then see no third-party dependencies (PR #93 review). This script runs
// `pnpm sbom` and gives each `@accesskit-js/*` component the edges its package.json declares:
// `dependencies` and `peerDependencies` (both are needed at runtime; peers are provided by the
// consumer). Each edge must name a component of the SBOM (one version, the declared one); otherwise
// the script fails and writes nothing. Components and dependency entries are sorted by bom-ref
// (`pnpm sbom` lists components in a different order from run to run).
//
// Usage: pnpm run sbom:workspace -- <out.cdx.json>
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Component name as package.json writes it (`@group/name` or `name`). */
const fullName = (c) => (c.group ? `${c.group}/${c.name}` : c.name);

/**
 * Sets the `dependsOn` of each manifest's component from its `dependencies` and `peerDependencies`.
 * `workspace:` specifiers resolve to the workspace package's own version. Returns a new BOM.
 * @param {any} bom a CycloneDX BOM from `pnpm sbom`
 * @param {Array<{ name: string, version: string, dependencies?: Record<string, string>, peerDependencies?: Record<string, string> }>} manifests
 */
export function addPackageEdges(bom, manifests) {
  const byName = new Map();
  for (const c of bom.components) {
    const list = byName.get(fullName(c)) ?? [];
    list.push(c);
    byName.set(fullName(c), list);
  }
  const versions = new Map(manifests.map((m) => [m.name, m.version]));
  const refOf = (name, version, from) => {
    const found = (byName.get(name) ?? []).filter((c) => c.version === version);
    if (found.length !== 1) throw new Error(`${from}: ${name}@${version} is not one component of the SBOM (${found.length})`);
    return found[0]['bom-ref'];
  };
  const edges = new Map();
  for (const m of manifests) {
    const self = refOf(m.name, m.version, m.name);
    const wanted = { ...m.peerDependencies, ...m.dependencies };
    const refs = Object.entries(wanted).map(([name, spec]) => {
      const version = spec.startsWith('workspace:') ? versions.get(name) : spec;
      if (version === undefined) throw new Error(`${m.name}: ${name} is not a workspace package`);
      return refOf(name, version, m.name);
    });
    edges.set(self, [...new Set(refs)].sort());
  }
  const dependencies = bom.dependencies.map((d) => (edges.has(d.ref) ? { ...d, dependsOn: edges.get(d.ref) } : d));
  for (const ref of edges.keys()) {
    if (!dependencies.some((d) => d.ref === ref)) throw new Error(`${ref} has no entry in dependencies`);
  }
  const byRef = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
  return {
    ...bom,
    components: [...bom.components].sort((x, y) => byRef(x['bom-ref'], y['bom-ref'])),
    dependencies: dependencies.sort((x, y) => byRef(x.ref, y.ref)),
  };
}

/** The product packages' manifests (`packages/*`). */
export function workspaceManifests(dir = root) {
  return readdirSync(join(dir, 'packages'), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => JSON.parse(readFileSync(join(dir, 'packages', e.name, 'package.json'), 'utf8')))
    .sort((a, b) => a.name.localeCompare(b.name));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = process.argv.slice(2).find((a) => a !== '--');
  if (out === undefined) throw new Error('usage: node scripts/sbom.mjs <out.cdx.json>');
  const bom = JSON.parse(execFileSync('pnpm', ['sbom', '--sbom-format', 'cyclonedx'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
  writeFileSync(out, `${JSON.stringify(addPackageEdges(bom, workspaceManifests()), null, 2)}\n`);
}
