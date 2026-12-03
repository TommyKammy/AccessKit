// Shared test support (A1-06: moved from packages/core/test/support): the frozen plan-pack fixtures,
// synthetic refs and a stub provider. Used by the core, provider-casl and root tests; not product code.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(here, '../..');
const fx = join(ROOT, 'docs/plan/v0.1/fixtures');
export const load = (f) => JSON.parse(readFileSync(join(fx, f), 'utf8'));

export const catalog = Object.freeze(load('catalog.example.json'));
export const policy = Object.freeze(load('policy.example.json'));
export const invalidCases = load('policy-invalid-cases.json').cases;
export const authzCases = load('authorization-cases.json').cases;

// Digests are computed and verified by the host (contracts/11 §1); synthetic values here.
export const policyRef = Object.freeze({ id: policy.id, revision: policy.revision, digest: 'sha256:test-policy', semanticsVersion: 'strict/1' });
export const catalogRef = Object.freeze({ id: catalog.id, revision: catalog.revision, digest: 'sha256:test-catalog' });

/** Provider that records what it was given. matchRules is not used before A1-03. */
export function stubProvider(overrides = {}) {
  const calls = [];
  const provider = {
    version: 'stub-1',
    prepare(rules) { calls.push({ self: this, rules }); return { status: 'ok', handle: { rules } }; },
    matchRules: () => ({ status: 'ok', matchedRuleIds: [] }),
    ...overrides,
  };
  return { provider, calls };
}

/** Minimal RFC 6902 subset used by policy-invalid-cases.json (add/replace/remove). Returns a copy. */
export function applyPatch(doc, ops) {
  const d = structuredClone(doc);
  for (const op of ops) {
    const parts = op.path.split('/').slice(1).map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
    const last = parts.pop();
    const parent = parts.reduce((o, k) => o[k], d);
    if (op.op === 'remove') {
      if (Array.isArray(parent)) parent.splice(Number(last), 1);
      else delete parent[last];
    } else if (op.op === 'add' && Array.isArray(parent)) {
      parent.splice(last === '-' ? parent.length : Number(last), 0, op.value);
    } else if (op.op === 'add' || op.op === 'replace') parent[last] = op.value;
    else throw new Error(`unsupported op ${op.op}`);
  }
  return d;
}

/** Deterministic PRNG (mulberry32) so generated cases are reproducible from a seed. */
export function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const SEED = Number(process.env.AK_SEED ?? 20261203);
export const RUNS = Number(process.env.AK_RUNS ?? 2000);
