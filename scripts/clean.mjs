// Removes build outputs of every product package: dist/ and tsconfig.tsbuildinfo. Both go
// together: with a stale tsbuildinfo, `tsc -b` considers the project up to date and skips emit.
// Run before `pnpm run package:check`, so that files from an earlier build configuration (for
// example the source maps emitted before A1-06) never reach a tarball.
// Usage: node scripts/clean.mjs
import { readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const packages = join(dirname(fileURLToPath(import.meta.url)), '..', 'packages');
for (const dir of readdirSync(packages, { withFileTypes: true })) {
  if (!dir.isDirectory()) continue;
  for (const out of ['dist', 'tsconfig.tsbuildinfo']) rmSync(join(packages, dir.name, out), { recursive: true, force: true });
}
