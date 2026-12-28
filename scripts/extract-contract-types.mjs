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

/** Protection types of §3 that @accesskit-js/protector-json implements (D1-02). */
export const SECTION3_TYPES = Object.freeze(['ProtectedResponse', 'ProtectionEvidence', 'ProtectionResult']);

/**
 * Returns the named top-level declarations (`export interface X {…}` or `export type X = …;`) of
 * the first ```ts block under "## 3. Protection契約候補", verbatim, in the requested order.
 */
export function extractSection3(markdown, names = SECTION3_TYPES) {
  const start = markdown.indexOf('## 3. Protection契約候補');
  if (start < 0) throw new Error('contracts/11: section 3 not found');
  const m = /```ts\n([\s\S]*?)```/.exec(markdown.slice(start));
  if (!m) throw new Error('contracts/11 §3: ts block not found');
  return names.map((name) => {
    const iface = new RegExp(`^export interface ${name} \\{[\\s\\S]*?^\\}`, 'm').exec(m[1]);
    const alias = new RegExp(`^export type ${name} =[\\s\\S]*?;\\s*$`, 'm').exec(m[1]);
    const found = iface ?? alias;
    if (!found) throw new Error(`contracts/11 §3: ${name} not found`);
    return found[0];
  }).join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = process.argv[2] ?? join(root, 'packages/core/test/contract-11.generated.ts');
  const markdown = readFileSync(CONTRACT_PATH, 'utf8');
  const header = (section) => `// GENERATED from docs/plan/v0.1/contracts/11_Public_Contracts.md ${section} by scripts/extract-contract-types.mjs. Do not edit.\n`;
  writeFileSync(out, `${header('§1')}${extractSection1(markdown)}`);
  if (process.argv[2] === undefined) {
    writeFileSync(join(root, 'packages/protector-json/test/contract-11-s3.generated.ts'), `${header('§3 (protection types)')}${extractSection3(markdown)}\n`);
  }
}
