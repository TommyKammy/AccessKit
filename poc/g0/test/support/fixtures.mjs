import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as validators from '../../out/validators.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fx = join(here, '../../../../docs/plan/v0.1/fixtures');
export const load = (f) => JSON.parse(readFileSync(join(fx, f), 'utf8'));

export const catalog = load('catalog.example.json');
export const policy = load('policy.example.json');
export const authzCases = load('authorization-cases.json').cases;
export const invalidCases = load('policy-invalid-cases.json').cases;
export { validators };

// digests are host responsibilities; fixed synthetic values for the PoC
export const policyRef = { id: policy.id, revision: policy.revision, digest: 'sha256:poc-policy', semanticsVersion: 'strict/1' };
export const catalogRef = { id: catalog.id, revision: catalog.revision, digest: 'sha256:poc-catalog' };

/** Minimal RFC 6902 subset used by policy-invalid-cases.json (add/replace/remove). */
export function applyPatch(doc, ops) {
  const d = structuredClone(doc);
  for (const op of ops) {
    const parts = op.path.split('/').slice(1).map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
    const last = parts.pop();
    const parent = parts.reduce((o, k) => o[k], d);
    if (op.op === 'remove') delete parent[last];
    else if (op.op === 'add' || op.op === 'replace') parent[last] = op.value;
    else throw new Error(`unsupported op ${op.op}`);
  }
  return d;
}
