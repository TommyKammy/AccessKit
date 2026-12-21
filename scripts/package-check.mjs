// Distribution check with real tarballs (Q03, ADR-011, 07 §4 "配布"). Run through
// `pnpm run package:check`, which first removes old build outputs (scripts/clean.mjs) and rebuilds.
//
// 1. `pnpm pack` each product package into a temporary directory and inspect the tarball:
//    only package.json, LICENSE and dist/*.js|*.d.ts; no workspace: specifiers; the dependency
//    sets are exactly the allowed ones (the core has none).
// 2. Install the tarballs into an empty consumer outside the workspace (ADR-019 settings, no
//    lifecycle scripts) and, from there:
//    - run test/consumer/app.mjs: imports resolve inside the consumer, the export surface, no deep
//      imports, the authorization-cases fixtures through the CASL provider;
//    - type-check test/consumer/app.ts against the published .d.ts files (strict, skipLibCheck off);
//    - bundle entry points with esbuild for a neutral platform (no Node built-ins) and check which
//      modules each bundle pulls in, the gzip budgets (08 §2) and the third-party licenses.
//
// Usage: node scripts/package-check.mjs [--keep] [--json <file>] [--ticket-postgres]   (exit 1 on any failure)
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import * as esbuild from 'esbuild';
import ts from 'typescript';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const keep = args.includes('--keep');
const ticketPg = args.includes('--ticket-postgres');
const jsonOut = args.includes('--json') ? args[args.indexOf('--json') + 1] : undefined;

/**
 * Product packages, the runtime dependencies each tarball may declare, and its peers.
 * `runtimePeers`: peers the runtime code imports. @accesskit/core must be one instance per
 * application (its CompiledPolicy registry is module state), so packages that call into it take it
 * as a peer, never as a dependency of their own. `entries`: the dist files every export points at
 * (default: index).
 */
export const PACKAGES = Object.freeze({
  contract: { name: '@accesskit/contract', dependencies: { '@sinclair/typebox': '0.34.52' }, peerDependencies: {} },
  core: { name: '@accesskit/core', dependencies: {}, peerDependencies: {} },
  'provider-casl': { name: '@accesskit/provider-casl', dependencies: { '@casl/ability': '7.1.3' }, peerDependencies: { '@accesskit/core': '0.0.0' } },
  'protector-json': { name: '@accesskit/protector-json', dependencies: {}, peerDependencies: { '@accesskit/core': '0.0.0' }, runtimePeers: ['@accesskit/core'] },
  enforcement: {
    name: '@accesskit/enforcement', dependencies: {},
    // D2-01b: @accesskit/dlp is a peer for its types only (the scanner is the host's object).
    peerDependencies: { '@accesskit/core': '0.0.0', '@accesskit/dlp': '0.0.0', '@accesskit/protector-json': '0.0.0' }, runtimePeers: ['@accesskit/core', '@accesskit/protector-json'],
  },
  // I1-07: the audit port (root) and the Retraced adapter (subpath ./retraced); fetch is injected.
  audit: { name: '@accesskit/audit', dependencies: {}, peerDependencies: {} },
  // D2-01: the Detector port, the DLP profile and the scanner; no dependency on the core (ADR-008).
  dlp: { name: '@accesskit/dlp', dependencies: {}, peerDependencies: {} },
  // D2-02a: the fixed detectors, one entry each (no root entry: importing ./email must not load the
  // phone library); @accesskit/dlp for its types only (ADR-051).
  'dlp-detectors': {
    name: '@accesskit/dlp-detectors', dependencies: { 'libphonenumber-js': '1.13.17' }, peerDependencies: { '@accesskit/dlp': '0.0.0' }, runtimePeers: [],
    entries: ['email', 'phone', 'offsets'],
  },
  // D2-02b: the Secretlint adapter; @secretlint/core (Node only) and the offsets of dlp-detectors.
  'dlp-secretlint': {
    name: '@accesskit/dlp-secretlint', dependencies: { '@accesskit/dlp-detectors': '0.0.0', '@secretlint/core': '14.1.0' }, peerDependencies: { '@accesskit/dlp': '0.0.0' }, runtimePeers: [],
  },
  // I3-01a: the Kysely plan adapter; Kysely is the host's instance (a runtime peer), the core is for types (ADR-037).
  'plan-kysely': {
    // I3-04b: ./list calls authorize and planAccess, so the core is a runtime peer (one instance, the host's).
    name: '@accesskit/plan-kysely', dependencies: {}, peerDependencies: { '@accesskit/core': '0.0.0', kysely: '0.29.9' }, runtimePeers: ['kysely', '@accesskit/core'],
    // I3-04a: the shared cursor store (subpath ./cursor, ADR-055 P1). I3-04b: the list page (./list, P2).
    entries: ['index', 'cursor', 'list'],
  },
  // I3-04c: the audit outbox on PostgreSQL (ADR-057, ADR-055 P3). Kysely is the host's instance; the
  // audit package validates the events and names the sink port (one instance, the host's).
  'audit-kysely': {
    name: '@accesskit/audit-kysely', dependencies: {}, peerDependencies: { '@accesskit/audit': '0.0.0', kysely: '0.29.9' }, runtimePeers: ['kysely', '@accesskit/audit'],
  },
  // G1-01b: the jose identity adapter (ADR-058); jose pinned, its own dependency.
  // G1-01c: ./jwks, the JWKS fetch and cache (the host's fetch).
  'identity-jose': { name: '@accesskit/identity-jose', dependencies: { jose: '6.2.19' }, peerDependencies: {}, runtimePeers: [], entries: ['index', 'jwks'] },
  // G1-02b: the limited-API gateway (ADR-059); hono pinned, its own dependency. The Node adapter is
  // the host's (a devDependency for the package's tests only, ADR-059 decision 2).
  // G1-02c: @accesskit/identity-jose is a peer for the verification result's type only (ADR-059 §1, §7).
  // G1-02e: ./json, the strict JSON check on its own (DOC-10 (c)).
  // G1-03b: ./upstream, the calls to registered upstream endpoints (the host's fetch, ADR-060 §4).
  // ADR-070: only ./facade imports authorization and enforcement.
  gateway: {
    name: '@accesskit/gateway', dependencies: { hono: '4.13.23' },
    peerDependencies: { '@accesskit/core': '0.0.0', '@accesskit/enforcement': '0.0.0', '@accesskit/identity-jose': '0.0.0', '@accesskit/protector-json': '0.0.0' },
    runtimePeers: ['@accesskit/core', '@accesskit/enforcement'], entries: ['index', 'json', 'facade/index', 'upstream'],
  },
});

/** Third-party schema builder and peers the consumer installs itself, as a host would (from the registry, ADR-019 settings). */
export const CONSUMER_DEPENDENCIES = Object.freeze({ kysely: '0.29.9', '@sinclair/typebox': '0.34.52', '@hono/node-server': '2.1.11' });

/**
 * Bundles a consumer could build, and what each may contain (08 §2 budgets, gzip -9 bytes).
 * `platform`: esbuild's platform (default neutral: no Node built-ins).
 * `modules` limits which package files the bundle pulls in: unused features must not be mixed in.
 */
export const BUNDLES = Object.freeze({
  'contract': {
    source: "export { akField, defineResourceContract, stripAkMeta } from '@accesskit/contract';",
    modules: (p) => p.startsWith('@accesskit/contract/') || p.startsWith('@sinclair/typebox/'),
  },
  'core-constants': {
    source: "export { REASON_CODES } from '@accesskit/core';",
    modules: (p) => p === '@accesskit/core/dist/index.js' || p === '@accesskit/core/dist/constants.js',
  },
  'core-authz': {
    source: "export { compilePolicy, authorize, planAccess } from '@accesskit/core';",
    modules: (p) => p.startsWith('@accesskit/core/'),
    gzipBudget: 20 * 1024, // pure core
  },
  'provider-casl': {
    source: "export { createCaslProvider } from '@accesskit/provider-casl';",
    modules: (p) => /^(@accesskit\/provider-casl|@casl\/ability|@ucast\/[a-z0-9-]+)\//.test(p),
  },
  'authz-profile': {
    source: "export { compilePolicy, authorize } from '@accesskit/core';\nexport { createCaslProvider } from '@accesskit/provider-casl';",
    modules: (p) => /^(@accesskit\/(core|provider-casl)|@casl\/ability|@ucast\/[a-z0-9-]+)\//.test(p),
    gzipBudget: 60 * 1024, // AuthZ standard profile (provisional)
  },
  'protector-json': {
    source: "export { projectRead, outputSchemaOf, compileProtectionProfile, protectRead, protectedSchemaOf, validateWrite, writeSchemaOf } from '@accesskit/protector-json';",
    modules: (p) => /^@accesskit\/(core|protector-json)\//.test(p),
  },
  enforcement: {
    source: "export { enforceRead, enforceWrite } from '@accesskit/enforcement';",
    modules: (p) => /^@accesskit\/(core|protector-json|enforcement)\//.test(p),
  },
  'json-protection-profile': {
    source: "export { compilePolicy, authorize } from '@accesskit/core';\nexport { createCaslProvider } from '@accesskit/provider-casl';\nexport { compileProtectionProfile } from '@accesskit/protector-json';\nexport { enforceRead, enforceWrite } from '@accesskit/enforcement';",
    modules: (p) => /^(@accesskit\/(core|provider-casl|protector-json|enforcement)|@casl\/ability|@ucast\/[a-z0-9-]+)\//.test(p),
    gzipBudget: 100 * 1024, // AuthZ + projection + protection + enforcement (redact not adopted: ADR-026), provisional (08 §2)
  },
  // I1-07: the port alone has no adapter in it; the adapter pulls in only the audit package.
  'audit-port': {
    source: "export { validateAuditEvent } from '@accesskit/audit';",
    modules: (p) => p === '@accesskit/audit/dist/index.js' || p === '@accesskit/audit/dist/event.js',
  },
  'audit-retraced': {
    source: "export { validateAuditEvent } from '@accesskit/audit';\nexport { createRetracedSink } from '@accesskit/audit/retraced';",
    modules: (p) => p.startsWith('@accesskit/audit/'),
  },
  // D2-01: the scanner alone pulls in only the dlp package (no core, no detector).
  dlp: {
    source: "export { compileDlpProfile, createScanner } from '@accesskit/dlp';",
    modules: (p) => p.startsWith('@accesskit/dlp/'),
  },
  // D2-02a: the email detector pulls in no library; the phone detector only libphonenumber-js (min
  // metadata). Neither pulls in the scanner (the port is a type).
  'dlp-email': {
    source: "export { emailDetector } from '@accesskit/dlp-detectors/email';",
    modules: (p) => p === '@accesskit/dlp-detectors/dist/email.js' || p === '@accesskit/dlp-detectors/dist/fold.js',
  },
  'dlp-phone': {
    source: "export { phoneDetector } from '@accesskit/dlp-detectors/phone';",
    modules: (p) => p === '@accesskit/dlp-detectors/dist/phone.js' || p === '@accesskit/dlp-detectors/dist/fold.js' || p.startsWith('libphonenumber-js/'),
  },
  'dlp-contacts': {
    source: "export { compileDlpProfile, createScanner } from '@accesskit/dlp';\nexport { emailDetector } from '@accesskit/dlp-detectors/email';\nexport { phoneDetector } from '@accesskit/dlp-detectors/phone';",
    modules: (p) => /^(@accesskit\/(dlp|dlp-detectors)|libphonenumber-js)\//.test(p),
  },
  // D2-02b: for Node (@secretlint/core imports node:perf_hooks, and debug imports tty and util). The
  // adapter pulls in only fold.js of dlp-detectors, never the phone library.
  // I3-01a: the plan adapter pulls in only itself and Kysely (neutral platform: no Node built-ins).
  // I3-04a: the root entry never pulls in the cursor store.
  'plan-kysely': {
    source: "export { whereOf, pageOf, attributesOf, checkMapping } from '@accesskit/plan-kysely';",
    modules: (p) => p === '@accesskit/plan-kysely/dist/index.js' || p === '@accesskit/plan-kysely/dist/names.js' || p.startsWith('kysely/'),
  },
  // I3-04a: the cursor store with Web Crypto (neutral platform: no Node built-ins); checkRls from the root entry.
  'plan-kysely-cursor': {
    source: "export { cursorTableStatements, checkCursorTable, issueCursor, findCursor, forgetCursor, sweepExpired, refusalBeforePlan, refusalAfterPlan } from '@accesskit/plan-kysely/cursor';",
    modules: (p) => /^@accesskit\/plan-kysely\/dist\/(cursor|index|names)\.js$/.test(p) || p.startsWith('kysely/'),
  },
  // I3-04b: the list page, its confirmation and the cursor store; authorize and planAccess from the core.
  'plan-kysely-list': {
    source: "export { listPage, rowsChanged, epochConfirmed, policyHolds, checkListResource } from '@accesskit/plan-kysely/list';",
    modules: (p) => /^@accesskit\/plan-kysely\/dist\/(list|cursor|index|names)\.js$/.test(p) || p.startsWith('@accesskit/core/') || p.startsWith('kysely/'),
  },
  // I3-04c: the outbox pulls in only itself, the audit port (never the Retraced adapter) and Kysely
  // (neutral platform: no Node built-ins).
  'audit-kysely': {
    source: "export { outboxTableStatements, outboxGrantStatements, checkOutboxTable, enqueueAuditEvent, claimNext, markDelivered, markRetry, markDead, release, deliverOnce } from '@accesskit/audit-kysely';",
    modules: (p) => p === '@accesskit/audit-kysely/dist/index.js' || p === '@accesskit/audit/dist/index.js' || p === '@accesskit/audit/dist/event.js' || p.startsWith('kysely/'),
  },
  // G1-01b: the verification entry pulls in only itself and jose's Web API build (neutral platform:
  // no Node built-ins).
  'identity-jose': {
    source: "export { compileTokenProfiles, createKeySet, verifyAccessToken } from '@accesskit/identity-jose';",
    modules: (p) => p.startsWith('@accesskit/identity-jose/') || p.startsWith('jose/'),
  },
  // G1-01c: the JWKS fetch and cache pulls in the verification entry and jose, nothing else (the
  // host's fetch; neutral platform).
  'identity-jose-jwks': {
    source: "export { createJwksVerifier } from '@accesskit/identity-jose/jwks';",
    modules: (p) => p.startsWith('@accesskit/identity-jose/') || p.startsWith('jose/'),
  },
  // G1-02b: the gateway pulls in itself and Hono's core (the Hono class, its routers, request,
  // context and utils): no middleware, adapter or JSX module, and of the helpers only
  // helper/route, which hono-base.js itself imports (ADR-059 §2; neutral platform).
  gateway: {
    source: "export { createGateway } from '@accesskit/gateway';",
    modules: (p) => (p.startsWith('@accesskit/gateway/') && !p.startsWith('@accesskit/gateway/dist/facade/')) || p === 'hono/dist/helper/route/index.js'
      || (p.startsWith('hono/') && !/^hono\/dist\/(middleware|adapter|helper|jsx)\//.test(p)),
  },
  // G1-02e: ./json pulls in its own module only: no Hono, nothing else of the gateway (DOC-10 (c)).
  'gateway-json': {
    source: "export { parseStrictJson, withinJsonLimits } from '@accesskit/gateway/json';",
    modules: (p) => p === '@accesskit/gateway/dist/json.js',
  },
  // G1-03b: ./upstream pulls in its own module, the JSON check, the body reader and the path rules: no
  // Hono, no network module (fetch is the host's), nothing else of the gateway (ADR-060 §4).
  'gateway-upstream': {
    source: "export { createUpstream } from '@accesskit/gateway/upstream';",
    modules: (p) => ['upstream', 'json', 'body', 'route'].some((m) => p === `@accesskit/gateway/dist/${m}.js`),
  },
  // The composer can share the private registry, never the router or Hono.
  'gateway-facade': {
    source: "export { readRoute, writeRoute, upstreamLoad, fixedRoute, listRoute, receiptRoute } from '@accesskit/gateway/facade';",
    modules: (p) => p.startsWith('@accesskit/gateway/dist/facade/') || p === '@accesskit/gateway/dist/mark.js'
      || p.startsWith('@accesskit/enforcement/') || p.startsWith('@accesskit/protector-json/') || p.startsWith('@accesskit/core/'),
  },
  'dlp-secretlint': {
    source: "export { secretlintDetector } from '@accesskit/dlp-secretlint';",
    platform: 'node',
    modules: (p) => p.startsWith('@accesskit/dlp-secretlint/') || p === '@accesskit/dlp-detectors/dist/offsets.js' || p === '@accesskit/dlp-detectors/dist/fold.js'
      || /^(@secretlint\/(core|profiler|types)|@textlint\/regexp-string-matcher|debug|ms|picomatch|structured-source|boundary)\//.test(p),
  },
});

// Static and dynamic import/export specifiers (as in check-boundaries.mjs).
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(['"`])([^'"`]+)\1/g;

const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); return ok; };
const run = (cmd, argv, cwd) => execFileSync(cmd, argv, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** "node_modules/.pnpm/x/node_modules/@scope/name/dist/a.js" -> "@scope/name/dist/a.js". */
export function packagePath(input) {
  const i = input.lastIndexOf('node_modules/');
  return i < 0 ? undefined : input.slice(i + 'node_modules/'.length);
}
const packageOf = (p) => p.split('/').slice(0, p.startsWith('@') ? 2 : 1).join('/');

const work = mkdtempSync(join(tmpdir(), 'ak-package-check-'));
const report = { packages: {}, consumer: {}, bundles: {} };
try {
  // 1. Tarballs.
  const tarballs = join(work, 'tarballs');
  mkdirSync(tarballs);
  for (const [dir, spec] of Object.entries(PACKAGES)) {
    const before = new Set(readdirSync(tarballs));
    run('pnpm', ['pack', '--pack-destination', tarballs], join(root, 'packages', dir));
    const file = readdirSync(tarballs).find((f) => !before.has(f));
    const entries = run('tar', ['-tzf', join(tarballs, file)]).trim().split('\n').sort();
    for (const e of entries) {
      check(/^package\/(package\.json|LICENSE|dist\/[A-Za-z0-9/_-]+(\.d\.ts|\.js))$/.test(e), `${spec.name}: unexpected file in tarball: ${e}`);
    }
    for (const ep of spec.entries ?? ['index']) {
      check(entries.includes(`package/dist/${ep}.js`) && entries.includes(`package/dist/${ep}.d.ts`), `${spec.name}: entry point ${ep} missing`);
    }
    const manifest = JSON.parse(run('tar', ['-xzOf', join(tarballs, file), 'package/package.json']));
    check(!JSON.stringify(manifest).includes('workspace:'), `${spec.name}: workspace: specifier left in the packed package.json`);
    check(JSON.stringify(manifest.dependencies ?? {}) === JSON.stringify(spec.dependencies), `${spec.name}: dependencies ${JSON.stringify(manifest.dependencies ?? {})}`);
    check(JSON.stringify(manifest.peerDependencies ?? {}) === JSON.stringify(spec.peerDependencies), `${spec.name}: peerDependencies ${JSON.stringify(manifest.peerDependencies ?? {})}`);
    if (dir === 'gateway') {
      check(JSON.stringify(Object.keys(manifest.exports).sort()) === JSON.stringify(['.', './facade', './json', './package.json', './upstream']),
        'gateway: unexpected public entry');
    }
    check(manifest.private === true, `${spec.name}: must stay private (no publish before PO approval)`);
    // Every import in the packed files: relative, or a declared package (or one of its subpaths). Runtime code may use the
    // dependencies and its runtime peers; declarations may also name the other peers (provider-casl
    // uses core for types only).
    const unpacked = join(work, 'unpacked', dir);
    mkdirSync(unpacked, { recursive: true });
    run('tar', ['-xzf', join(tarballs, file), '-C', unpacked]);
    for (const e of entries.filter((x) => /\.(js|d\.ts)$/.test(x))) {
      const allowed = Object.keys(spec.dependencies).concat(e.endsWith('.d.ts') ? Object.keys(spec.peerDependencies) : (spec.runtimePeers ?? []));
      for (const [, , s] of readFileSync(join(unpacked, e), 'utf8').matchAll(SPECIFIER)) {
        if (dir === 'gateway' && e.endsWith('.js')) {
          const inFacade = e.startsWith('package/dist/facade/');
          const local = s.startsWith('./') || s.startsWith('../');
          const permitted = inFacade ? (s.startsWith('./') || s === '../mark.js' || spec.runtimePeers.includes(s))
            : ((local && !s.includes('facade')) || s === 'hono');
          check(permitted, `gateway: ${e} imports "${s}" across entry points`);
        }
        check(s.startsWith('./') || s.startsWith('../') || allowed.includes(s) || allowed.includes(packageOf(s)), `${spec.name}: ${e.slice('package/'.length)} imports "${s}"`);
      }
    }
    report.packages[spec.name] = { tarball: file, files: entries.length, bytes: readFileSync(join(tarballs, file)).length };
  }

  // 2. An empty consumer outside the workspace.
  const consumer = join(work, 'consumer');
  mkdirSync(consumer);
  const tarballOf = (name) => `file:../tarballs/${report.packages[name].tarball}`;
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({
    name: 'accesskit-consumer', private: true, type: 'module',
    dependencies: { ...Object.fromEntries(Object.values(PACKAGES).map(({ name }) => [name, tarballOf(name)])), ...CONSUMER_DEPENDENCIES,
      ...(ticketPg ? { pg: '8.23.1' } : {}) },
  }, null, 2));
  // A product package that depends on another (dlp-secretlint on dlp-detectors) resolves it to the
  // tarball too, never to a registry.
  const overrides = Object.values(PACKAGES).map(({ name }) => `  '${name}': ${tarballOf(name)}\n`).join('');
  writeFileSync(join(consumer, 'pnpm-workspace.yaml'), `minimumReleaseAge: 20160\nonlyBuiltDependencies: []\noverrides:\n${overrides}`);
  for (const f of ['app.mjs', 'structured.mjs', 'app.ts', 'tsconfig.json', 'plan-kysely.ts', 'audit-kysely.ts', 'identity-jose.ts', 'gateway.ts', 'ticket-http.ts', 'tsconfig.plan-kysely.json']) cpSync(join(root, 'test/consumer', f), join(consumer, f));
  run('pnpm', ['install', '--ignore-scripts', '--prefer-offline', '--config.confirmModulesPurge=false'], consumer);
  check(!existsSync(join(consumer, 'node_modules/.ignored')), 'consumer: ignored builds');

  // V2-20: generate from the example alone, without the workspace or design
  // documents. Never let a stale committed artifact satisfy the runtime test.
  const host = join(consumer, 'host');
  const example = join(root, 'examples/reference-host');
  for (const part of ['src', 'config', 'db/ticket', 'db/project', 'build-ticket.mjs', 'build-project.mjs']) {
    cpSync(join(example, part), join(host, part), { recursive: true });
  }
  // Generate the previous Project revision only inside the disposable
  // consumer. Neither running host needs its definition or TypeBox.
  if (ticketPg) {
    const previous = run(process.execPath, ['--input-type=module', '-e',
      "import { projectDefinition } from './config/project-contract.mjs'; console.log(JSON.stringify(projectDefinition('INTERNAL')))"], host);
    writeFileSync(join(consumer, 'previous.json'), previous);
  }
  for (const [resource, name] of [['ticket', 'ticket-detail'], ['project', 'project']]) {
    const artifact = `config/${name}.generated.json`;
    const script = `build-${resource}.mjs`;
    rmSync(join(host, artifact));
    run(process.execPath, [script, '--write'], host);
    check(readFileSync(join(host, artifact)).equals(readFileSync(join(example, artifact))),
      `${resource} generated artifact differs from the reference`);
    rmSync(join(host, script));
    rmSync(join(host, `config/${resource}-contract.mjs`));
  }
  cpSync(join(root, 'test/consumer/ticket.mjs'), join(consumer, 'ticket.mjs'));
  if (ticketPg) {
    for (const f of ['idp.mjs', 'project-cases.mjs']) cpSync(join(example, 'test', f), join(host, 'test', f));
    run(process.execPath, [join(root, 'packages/plan-kysely/test/run-postgres.mjs'),
      '--run', 'ticket.mjs', '--postgres'], consumer);
  } else {
    run(process.execPath, ['ticket.mjs'], consumer);
  }
  report.consumer.project = ticketPg ? 'generated + PostgreSQL HTTP + classification change + delivery' : 'generated + loaded';
  report.consumer.ticket = ticketPg ? 'generated + PostgreSQL HTTP + delivery' : 'generated + loaded';

  // Resolve from the actual consumer, using NodeNext package exports for types.
  const resolves = name => ts.resolveModuleName(name, join(consumer, 'gateway.ts'), {
    module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
  }, ts.sys, undefined, undefined, ts.ModuleKind.ESNext).resolvedModule;
  check(!!resolves('@accesskit/gateway/facade'), 'gateway: missing route composer types');
  for (const hidden of ['@accesskit/facade', '@accesskit/gateway/route', '@accesskit/gateway/dist/mark.js']) {
    check(!resolves(hidden), `gateway: internal type resolution for ${hidden}`);
  }
  report.consumer.runtime = JSON.parse(run(process.execPath, ['app.mjs', join(root, 'docs/plan/v0.1/fixtures')], consumer).trim().split('\n').pop());
  try {
    run(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'], consumer);
    // I3-01a: Kysely's declarations name AbortSignal, Blob and File, so the plan adapter is checked
    // with lib "dom" (a host has those names from lib dom or Node's types); app.ts stays without it.
    run(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.plan-kysely.json'], consumer);
    report.consumer.typecheck = 'ok';
  } catch (e) {
    check(false, `consumer: tsc failed\n${e.stdout}${e.stderr}`);
  }

  // A gateway-only installation must not pull in the optional Facade peers.
  const minimal = join(work, 'gateway-only');
  mkdirSync(minimal);
  writeFileSync(join(minimal, 'package.json'), JSON.stringify({
    name: 'gateway-only', private: true, type: 'module',
    dependencies: { '@accesskit/gateway': tarballOf('@accesskit/gateway'), '@accesskit/identity-jose': tarballOf('@accesskit/identity-jose') },
  }));
  writeFileSync(join(minimal, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 20160\nonlyBuiltDependencies: []\nstrictPeerDependencies: true\n');
  run('pnpm', ['install', '--ignore-scripts', '--offline'], minimal);
  const tree = readdirSync(join(minimal, 'node_modules/.pnpm'));
  for (const peer of ['core', 'enforcement', 'protector-json']) {
    check(!tree.some(p => p.includes('accesskit+' + peer + '@')), `gateway-only installed ${peer}`);
  }
  writeFileSync(join(minimal, 'gateway.ts'), "import { createGateway } from '@accesskit/gateway';\nif (typeof createGateway !== 'function') throw new Error();\n");
  run(process.execPath, ['gateway.ts'], minimal);
  run(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict', '--module', 'nodenext', '--target', 'es2023', 'gateway.ts'], minimal);
  report.consumer.gatewayOnly = 'ok';

  // Third-party packages in the consumer's install tree, with their licenses.
  const installed = {};
  const store = join(consumer, 'node_modules/.pnpm');
  for (const entry of readdirSync(store)) {
    const nm = join(store, entry, 'node_modules');
    if (!existsSync(nm)) continue;
    for (const top of readdirSync(nm)) {
      for (const name of top.startsWith('@') ? readdirSync(join(nm, top)).map((n) => `${top}/${n}`) : [top]) {
        const dir = join(nm, name);
        const pkgFile = join(dir, 'package.json');
        if (!existsSync(pkgFile)) continue;
        const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
        // V2-13: include transitive dependencies and aliases in the installed consumer.
        check(pkg.name !== '@accesskit/adapter-mcp' && !pkg.name.startsWith('@modelcontextprotocol/'),
          `consumer: MCP package outside the initial release scope: ${pkg.name}`);
        if (name.startsWith('@accesskit/')) continue;
        installed[name] = { version: pkg.version, license: pkg.license, notice: readdirSync(dir).some((f) => /^NOTICE/i.test(f)) };
      }
    }
  }
  report.consumer.thirdParty = installed;

  // 3. Bundles.
  for (const [name, spec] of Object.entries(BUNDLES)) {
    const entry = join(consumer, `${name}.entry.mjs`);
    writeFileSync(entry, `${spec.source}\n`);
    const result = await esbuild.build({
      entryPoints: [entry], bundle: true, minify: true, format: 'esm', platform: spec.platform ?? 'neutral',
      mainFields: ['module', 'main'], write: false, metafile: true, logLevel: 'silent', absWorkingDir: consumer,
    });
    const code = result.outputFiles[0].contents;
    // Inputs that contribute bytes to the output (the metafile also lists tree-shaken inputs).
    const [output] = Object.values(result.metafile.outputs);
    const modules = Object.entries(output.inputs).filter(([, i]) => i.bytesInOutput > 0).map(([p]) => packagePath(p)).filter(Boolean).sort();
    for (const m of modules) check(spec.modules(m), `bundle ${name}: pulls in ${m}`);
    const gzip = gzipSync(code, { level: 9 }).length;
    if (spec.gzipBudget !== undefined) check(gzip <= spec.gzipBudget, `bundle ${name}: gzip ${gzip} > budget ${spec.gzipBudget}`);
    const packages = [...new Set(modules.map(packageOf))];
    report.bundles[name] = {
      bytes: code.length, gzip, budget: spec.gzipBudget ?? null, modules: modules.length, packages,
      licenses: Object.fromEntries(packages.filter((p) => installed[p]).map((p) => [p, installed[p].license + (installed[p].notice ? ' (NOTICE)' : '')])),
    };
  }
} catch (e) {
  failures.push(`${e.message}\n${e.stdout ?? ''}${e.stderr ?? ''}`);
} finally {
  if (keep) console.error(`kept: ${work}`);
  else rmSync(work, { recursive: true, force: true });
}

const out = JSON.stringify({ ok: failures.length === 0, failures, ...report }, null, 2);
if (jsonOut) writeFileSync(jsonOut, `${out}\n`);
console.log(out);
process.exitCode = failures.length === 0 ? 0 : 1;
