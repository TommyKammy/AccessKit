// G0-04: initial bundle and performance measurements (08 §2). Raw samples are summarised, not hidden.
// Usage: node scripts/measure.mjs            -> bundles + 3 independent perf runs (child processes)
//        node scripts/measure.mjs --perf-once -> one perf run, prints JSON
import { build } from 'esbuild';
import { gzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

async function bundle(name, contents) {
  const r = await build({
    stdin: { contents, resolveDir: root, sourcefile: `${name}.mjs`, loader: 'js' },
    bundle: true, write: false, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'],
    minify: true, treeShaking: true, target: 'es2022', metafile: true, logLevel: 'silent',
  });
  const code = r.outputFiles[0].contents;
  const inputs = Object.keys(r.metafile.inputs).filter((p) => p.includes('node_modules')).map((p) => p.replace(/.*node_modules\/(\.pnpm\/[^/]+\/node_modules\/)?/, '').split('/').slice(0, p.includes('/@') ? 2 : 1).join('/'));
  return { name, minBytes: code.byteLength, gzipBytes: gzipSync(code, { level: 9 }).byteLength, upstreamPackages: [...new Set(inputs)].sort() };
}

function percentile(sorted, p) { return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]; }

async function perfOnce() {
  const { compilePolicy, authorize, MAX_POLICY_BYTES } = await import('../src/evaluator.mjs');
  const { caslProvider } = await import('../src/provider-casl.mjs');
  const { referenceProvider } = await import('../test/support/reference-provider.mjs');
  const { catalog, policyRef, catalogRef, validators } = await import('../test/support/fixtures.mjs');
  const roles = ['employee', 'agent', 'admin', 'auditor'];
  const mkPolicy = (n, withPrincipal) => ({
    schemaVersion: 1, semanticsVersion: 'strict/1', id: 'ticket-policy', tenantId: 'org-a', revision: 1,
    mandatoryDenies: [{ id: 'd0', principalKinds: ['human', 'service'], roles: [], action: 'read', subjectType: 'Ticket', conditions: [{ field: 'restricted', op: 'eq', value: true }] }],
    grants: Array.from({ length: n - 1 }, (_, i) => ({
      id: `g${i}`, principalKinds: ['human'], roles: [roles[i % roles.length]], action: 'read', subjectType: 'Ticket',
      conditions: [
        { field: 'status', op: 'in', values: ['open', 'resolved', `s${i}`] },
        { field: 'priority', op: 'eq', value: i % 3 },
        { field: 'restricted', op: 'eq', value: false },
        withPrincipal && i % 2 === 0 ? { field: 'ownerId', op: 'eqPrincipalId' } : { field: 'ownerId', op: 'in', values: ['user-a', 'user-b'] },
      ],
      fields: ['id', 'title', 'status'],
    })),
  });
  // 256-rule compile fixture: the rule-count limit (256) and the policy byte budget (64 KiB) both
  // hold, so each grant carries 2 conditions (half eqPrincipalId). 4 conditions x 256 rules exceed 64 KiB.
  const mkCompilePolicy = (n) => ({
    ...mkPolicy(1, false),
    grants: Array.from({ length: n - 1 }, (_, i) => ({
      id: `g${i}`, principalKinds: ['human'], roles: [roles[i % roles.length]], action: 'read', subjectType: 'Ticket',
      conditions: [
        { field: 'status', op: 'in', values: ['open', `s${i}`] },
        i % 2 === 0 ? { field: 'ownerId', op: 'eqPrincipalId' } : { field: 'ownerId', op: 'in', values: ['user-a'] },
      ],
      fields: ['id', 'title', 'status'],
    })),
  });
  const req = {
    principal: { id: 'user-a', kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles: ['employee', 'agent', 'auditor'], accessEpoch: 'e1' },
    resource: { type: 'Ticket', id: 't1', tenantId: 'org-a', version: 'r1', attributes: { ownerId: 'user-a', restricted: false, status: 'resolved', priority: 2 } },
    action: 'read', expectedAccessEpoch: 'e1',
  };
  const ref = { ...policyRef, id: 'ticket-policy', revision: 1 };
  const result = {};
  for (const [label, provider, withPrincipal] of [['casl/static', caslProvider, false], ['casl/eqPrincipalId', caslProvider, true], ['reference/eqPrincipalId', referenceProvider, true]]) {
    const { compiled, status } = compilePolicy(mkPolicy(32, withPrincipal), ref, catalog, catalogRef, provider, validators);
    if (status !== 'ok') throw new Error(`compile failed ${label}`);
    for (let i = 0; i < 1000; i++) authorize(compiled, req); // warm-up
    const samples = new Float64Array(10000);
    for (let i = 0; i < samples.length; i++) { const t = performance.now(); authorize(compiled, req); samples[i] = (performance.now() - t) * 1000; }
    const s = [...samples].sort((a, b) => a - b);
    result[`hotAuthorize_32rules_us/${label}`] = { p50: +percentile(s, 50).toFixed(2), p95: +percentile(s, 95).toFixed(2), p99: +percentile(s, 99).toFixed(2), n: s.length };
  }
  // compile 256 rules (cold-ish: first compile in this process, then warm repeats)
  const p256 = mkCompilePolicy(256);
  const p256Bytes = new TextEncoder().encode(JSON.stringify(p256)).byteLength;
  if (p256.grants.length + p256.mandatoryDenies.length !== 256 || p256Bytes > MAX_POLICY_BYTES) throw new Error(`compile256 fixture out of limits (${p256Bytes} bytes)`);
  result.compile_256rules_policyBytes = p256Bytes;
  for (const [label, provider] of [['casl', caslProvider], ['reference', referenceProvider]]) {
    const times = [];
    for (let i = 0; i < 30; i++) {
      const t = performance.now(); const r = compilePolicy(p256, ref, catalog, catalogRef, provider, validators); times.push(performance.now() - t);
      if (r.status !== 'ok') throw new Error(`compile256 ${label}: ${r.reasonCode}/${r.stage}`);
    }
    const s = [...times].slice(1).sort((a, b) => a - b);
    result[`compile_256rules_ms/${label}`] = { first: +times[0].toFixed(3), warmP50: +percentile(s, 50).toFixed(3), warmP95: +percentile(s, 95).toFixed(3) };
  }
  return result;
}

if (process.argv.includes('--perf-once')) {
  console.log(JSON.stringify(await perfOnce()));
} else {
  const bundles = [
    await bundle('core-only', `export { compilePolicy, authorize } from './src/evaluator.mjs';`),
    await bundle('core+validators', `export { compilePolicy, authorize } from './src/evaluator.mjs'; export * from './out/validators.mjs';`),
    await bundle('authz-profile(core+validators+casl)', `export { compilePolicy, authorize } from './src/evaluator.mjs'; export * from './out/validators.mjs'; export { caslProvider } from './src/provider-casl.mjs';`),
    await bundle('casl-provider-only', `export { caslProvider } from './src/provider-casl.mjs';`),
    await bundle('validators-only', `export * from './out/validators.mjs';`),
    await bundle('redact-only', `export { default } from '@pinojs/redact';`),
    await bundle('authz+redact', `export { compilePolicy, authorize } from './src/evaluator.mjs'; export * from './out/validators.mjs'; export { caslProvider } from './src/provider-casl.mjs'; export { default as redact } from '@pinojs/redact';`),
  ];
  const runs = [0, 1, 2].map(() => JSON.parse(execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--perf-once'], { cwd: root, encoding: 'utf8' })));
  const env = { node: process.version, platform: `${os.platform()}-${os.arch()}`, cpu: os.cpus()[0].model, cpus: os.cpus().length, esbuild: (await import('esbuild')).version };
  const report = { env, bundles, perfRuns: runs };
  mkdirSync(join(root, 'out'), { recursive: true });
  writeFileSync(join(root, 'out/measure.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
