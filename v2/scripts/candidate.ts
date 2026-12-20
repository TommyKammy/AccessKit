import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Candidate } from './week6-decision.js';

function sources(root: string, dir = '.'): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && ['packages', 'examples', 'db', 'test', 'scripts'].includes(path.split('/')[0]!)
        && !['node_modules', 'dist'].includes(entry.name)) files.push(...sources(root, path));
    if (dir === '.' && !/^(package\.json|tsconfig(\.[a-z-]+)?\.json|pnpm-(lock|workspace)\.yaml|docker-compose\.yml|\.npmrc|\.gitignore)$/.test(entry.name)) continue;
    if (entry.isFile() && (/\.(ts|sql|json|yml|yaml|py)$/.test(entry.name) || ['.npmrc', '.gitignore', 'check-db-isolation.sh'].includes(entry.name))) {
      files.push(path);
    }
  }
  return files;
}

// Hash the same inputs that are staged into the empty verification workspace.
export function identifyCandidate(copyTo?: string, workspace = process.cwd()): Candidate {
  const hash = createHash('sha256');
  const root = resolve(workspace, '..');
  const paths = sources(workspace).map(path => join('v2', path));
  paths.push('.github/workflows/accesskit-v2.yml');
  for (const path of paths.sort()) {
    const bytes = readFileSync(join(root, path));
    hash.update(createHash('sha256').update(bytes).digest('hex') + '  ' + path + '\n');
    if (copyTo) {
      const dest = join(copyTo, path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, bytes);
    }
  }
  return { source: hash.digest('hex'), lock: createHash('sha256').update(readFileSync(join(workspace, 'pnpm-lock.yaml'))).digest('hex') };
}
