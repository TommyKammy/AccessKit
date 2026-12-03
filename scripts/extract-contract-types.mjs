// Extracts the TypeScript block of contracts/11 §1 from the frozen plan pack into a generated
// file, so the core type test compares the exported types with the contract text itself.
// Usage: node scripts/extract-contract-types.mjs [outFile]
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const CONTRACT_PATH = join(root, 'docs/plan/v0.1/contracts/11_Public_Contracts.md');

/** Returns the source of the first ```ts block under "## 1. 型とport". */
export function extractSection1(markdown) {
  const start = markdown.indexOf('## 1. 型とport');
  if (start < 0) throw new Error('contracts/11: section 1 not found');
  const m = /```ts\n([\s\S]*?)```/.exec(markdown.slice(start));
  if (!m) throw new Error('contracts/11 §1: ts block not found');
  return m[1];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = process.argv[2] ?? join(root, 'packages/core/test/contract-11.generated.ts');
  const body = extractSection1(readFileSync(CONTRACT_PATH, 'utf8'));
  writeFileSync(out, `// GENERATED from docs/plan/v0.1/contracts/11_Public_Contracts.md §1 by scripts/extract-contract-types.mjs. Do not edit.\n${body}`);
}
