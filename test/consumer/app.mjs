// Runtime check run inside the throwaway consumer of scripts/package-check.mjs (Q03, ADR-011).
// It imports the packages the way an application does, from the installed tarballs, and runs the
// frozen fixtures through them. Usage: node app.mjs <fixtures-dir>   (exit 1 on any failure)
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import * as core from '@accesskit/core';
import * as casl from '@accesskit/provider-casl';

const fx = process.argv[2];
const load = (f) => JSON.parse(readFileSync(join(fx, f), 'utf8'));
const catalog = load('catalog.example.json');
const policy = load('policy.example.json');
const policyRef = { id: policy.id, revision: policy.revision, digest: 'sha256:consumer-policy', semanticsVersion: 'strict/1' };
const catalogRef = { id: catalog.id, revision: catalog.revision, digest: 'sha256:consumer-catalog' };

// The packages resolve to this consumer's node_modules, never to the workspace sources.
const resolveHere = createRequire(join(process.cwd(), 'package.json')).resolve;
for (const name of ['@accesskit/core', '@accesskit/provider-casl']) {
  const real = realpathSync(resolveHere(name));
  assert.ok(real.startsWith(realpathSync(process.cwd())), `${name} resolved outside the consumer: ${real}`);
}

assert.deepEqual(Object.keys(core).sort(), [
  'ATTRIBUTE_TYPES', 'CATALOG_VERSION', 'CONDITION_OPS', 'PRINCIPAL_KINDS', 'REASON_CODES', 'SCHEMA_VERSION', 'SEMANTICS_VERSION',
  'authorize', 'compilePolicy',
]);
assert.deepEqual(Object.keys(casl).sort(), ['CASL_VERSION', 'PACKAGE_VERSION', 'PROVIDER_VERSION', 'createCaslProvider']);

for (const deep of ['@accesskit/core/dist/authorize.js', '@accesskit/core/dist/compiled-registry.js', '@accesskit/provider-casl/dist/provider.js']) {
  await assert.rejects(import(deep), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }, deep);
}

const r = core.compilePolicy(policy, policyRef, catalog, catalogRef, casl.createCaslProvider());
assert.equal(r.status, 'ok', JSON.stringify(r));
let n = 0;
for (const c of load('authorization-cases.json').cases) {
  const d = core.authorize(r.compiled, { principal: c.principal, resource: c.resource, action: c.action, expectedAccessEpoch: c.expectedAccessEpoch });
  assert.equal(d.outcome, c.expected.outcome, c.id);
  if (c.expected.reasonCode) assert.equal(d.reasonCode, c.expected.reasonCode, c.id);
  if (c.expected.fields) assert.deepEqual([...d.fields].sort(), [...c.expected.fields].sort(), c.id);
  n++;
}
// No provider: compile fails closed (A01).
assert.deepEqual({ ...core.compilePolicy(policy, policyRef, catalog, catalogRef, undefined) }, { status: 'error', reasonCode: 'INVALID_POLICY', stage: 'provider' });
console.log(JSON.stringify({ authorizationCases: n, providerVersion: r.compiled.providerVersion }));
