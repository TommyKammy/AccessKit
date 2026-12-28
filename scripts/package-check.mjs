// Distribution check with real tarballs (Q03, ADR-011, 07 §4 "配布"). Run through
// `pnpm run package:check`, which first removes old build outputs (scripts/clean.mjs) and rebuilds.
//
// 1. `pnpm pack` each product package into a temporary directory and inspect the tarball:
//    only package.json, LICENSE and dist/*.js|*.d.ts; no workspace: specifiers; the dependency
//    sets are exactly the allowed ones (the core has none).
// 2. Install the tarballs into an empty consumer outside the workspace (ADR-019 settings, no
//    lifecycle scripts) and, from there:
//    - type-check and run the Quickstart, including the invalid-policy example;
//    - run test/consumer/app.mjs: imports resolve inside the consumer, the export surface, no deep
//      imports, the authorization-cases fixtures through the CASL provider;
//    - type-check test/consumer/app.ts against the published .d.ts files (strict, skipLibCheck off);
//    - bundle entry points with esbuild for a neutral platform (no Node built-ins) and check which
//      modules each bundle pulls in, the gzip budgets (08 §2) and the third-party licenses.
//
// Usage: node scripts/package-check.mjs [--keep] [--json <file>] [--ticket-postgres] [--offline] [--prepare-lock]
//        node scripts/package-check.mjs --quickstart [--offline]  (retain the standard example only)
import { createHash } from 'node:crypto';
import { checkQuickstart } from './quickstart.mjs';
import { checkWeb } from './web-check.mjs';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import * as esbuild from 'esbuild';
import ts from 'typescript';
import { PACKAGES } from './product-packages.mjs';
import { checkProductManifest, productExports } from './product-manifest.mjs';
import { checkArchive, checkDeclarations } from './public-surface.mjs';
import { checkPreview, packPreview, archiveName } from './preview.mjs';
import { checkWorkspace } from './check-workspace.mjs';
import { releaseInventory } from './release-inventory.mjs';
import { consumerLock } from './consumer-lock.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const quickstart = args.includes('--quickstart');
if (quickstart && args.some(a => !['--', '--quickstart', '--offline'].includes(a))) {
  throw new Error('Usage: pnpm run quickstart [-- --offline]');
}
const prepare = args.includes('--prepare-lock');
const offline = args.includes('--offline');
const keep = args.includes('--keep');
const releaseDir = args.includes('--release-dir') ? args[args.indexOf('--release-dir') + 1] : undefined;
if (args.includes('--release-dir') && (!releaseDir || releaseDir.startsWith('-') || prepare || existsSync(releaseDir))) {
  throw new Error('--release-dir requires a new directory and a reviewed lock');
}
const ticketPg = args.includes('--ticket-postgres');
const candidate = args.includes('--candidate');
if (candidate && (!offline || keep || (!prepare && !releaseDir))) {
  throw new Error('Candidate requires --offline, no --keep and a fresh --release-dir or --prepare-lock');
}
const jsonOut = args.includes('--json') ? args[args.indexOf('--json') + 1] : undefined;

/** Third-party schema builder and peers the consumer installs itself, as a host would (from the registry, ADR-019 settings). */
export const CONSUMER_DEPENDENCIES = Object.freeze({ kysely: '0.29.9', '@sinclair/typebox': '0.34.52', '@hono/node-server': '2.1.11' });

/**
 * Bundles a consumer could build, and what each may contain (08 §2 budgets, gzip -9 bytes).
 * `platform`: esbuild's platform (default neutral: no Node built-ins).
 * `modules` limits which package files the bundle pulls in: unused features must not be mixed in.
 */
export const BUNDLES = Object.freeze({
  'contract': {
    source: "export { akField, defineResourceContract, stripAkMeta } from '@accesskit-js/contract';",
    modules: (p) => p.startsWith('@accesskit-js/contract/') || p.startsWith('@sinclair/typebox/'),
  },
  'core-constants': {
    source: "export { REASON_CODES } from '@accesskit-js/core';",
    modules: (p) => p === '@accesskit-js/core/dist/index.js' || p === '@accesskit-js/core/dist/constants.js',
  },
  'core-authz': {
    source: "export { compilePolicy, authorize, planAccess } from '@accesskit-js/core';",
    modules: (p) => p.startsWith('@accesskit-js/core/'),
    gzipBudget: 20 * 1024, // pure core
  },
  'provider-casl': {
    source: "export { createCaslProvider } from '@accesskit-js/provider-casl';",
    modules: (p) => /^(@accesskit-js\/provider-casl|@casl\/ability|@ucast\/[a-z0-9-]+)\//.test(p),
  },
  'authz-profile': {
    source: "export { compilePolicy, authorize } from '@accesskit-js/core';\nexport { createCaslProvider } from '@accesskit-js/provider-casl';",
    modules: (p) => /^(@accesskit-js\/(core|provider-casl)|@casl\/ability|@ucast\/[a-z0-9-]+)\//.test(p),
    gzipBudget: 60 * 1024, // AuthZ standard profile (provisional)
  },
  'protector-json': {
    source: "export { projectRead, outputSchemaOf, compileProtectionProfile, protectRead, protectedSchemaOf, validateWrite, writeSchemaOf } from '@accesskit-js/protector-json';",
    modules: (p) => /^@accesskit-js\/(core|protector-json)\//.test(p),
  },
  enforcement: {
    source: "export { enforceRead, enforceWrite } from '@accesskit-js/enforcement';",
    modules: (p) => /^@accesskit-js\/(core|protector-json|enforcement)\//.test(p),
  },
  'json-protection-profile': {
    source: "export { compilePolicy, authorize } from '@accesskit-js/core';\nexport { createCaslProvider } from '@accesskit-js/provider-casl';\nexport { compileProtectionProfile } from '@accesskit-js/protector-json';\nexport { enforceRead, enforceWrite } from '@accesskit-js/enforcement';",
    modules: (p) => /^(@accesskit-js\/(core|provider-casl|protector-json|enforcement)|@casl\/ability|@ucast\/[a-z0-9-]+)\//.test(p),
    gzipBudget: 100 * 1024, // AuthZ + projection + protection + enforcement (redact not adopted: ADR-026), provisional (08 §2)
  },
  // I1-07: the audit port includes no adapter.
  'audit-port': {
    source: "export { validateAuditEvent } from '@accesskit-js/audit';",
    modules: (p) => p === '@accesskit-js/audit/dist/index.js' || p === '@accesskit-js/audit/dist/event.js',
  },
  // D2-01: the scanner alone pulls in only the dlp package (no core, no detector).
  dlp: {
    source: "export { compileDlpProfile, createScanner } from '@accesskit-js/dlp';",
    modules: (p) => p.startsWith('@accesskit-js/dlp/'),
  },
  // D2-02a: the email detector pulls in no library; the phone detector only libphonenumber-js (min
  // metadata). Neither pulls in the scanner (the port is a type).
  'dlp-email': {
    source: "export { emailDetector } from '@accesskit-js/dlp-detectors/email';",
    modules: (p) => p === '@accesskit-js/dlp-detectors/dist/email.js' || p === '@accesskit-js/dlp-detectors/dist/fold.js',
  },
  'dlp-phone': {
    source: "export { phoneDetector } from '@accesskit-js/dlp-detectors/phone';",
    modules: (p) => p === '@accesskit-js/dlp-detectors/dist/phone.js' || p === '@accesskit-js/dlp-detectors/dist/fold.js' || p.startsWith('libphonenumber-js/'),
  },
  'dlp-contacts': {
    source: "export { compileDlpProfile, createScanner } from '@accesskit-js/dlp';\nexport { emailDetector } from '@accesskit-js/dlp-detectors/email';\nexport { phoneDetector } from '@accesskit-js/dlp-detectors/phone';",
    modules: (p) => /^(@accesskit-js\/(dlp|dlp-detectors)|libphonenumber-js)\//.test(p),
  },
  // I3-01a: the plan adapter pulls in only itself and Kysely (neutral platform: no Node built-ins).
  // I3-04a: the root entry never pulls in the cursor store.
  'plan-kysely': {
    source: "export { whereOf, pageOf, attributesOf, checkMapping } from '@accesskit-js/plan-kysely';",
    modules: (p) => p === '@accesskit-js/plan-kysely/dist/index.js' || p === '@accesskit-js/plan-kysely/dist/names.js' || p.startsWith('kysely/'),
  },
  // I3-04a: the cursor store with Web Crypto (neutral platform: no Node built-ins); checkRls from the root entry.
  'plan-kysely-cursor': {
    source: "export { cursorTableStatements, checkCursorTable, issueCursor, findCursor, forgetCursor, sweepExpired, refusalBeforePlan, refusalAfterPlan } from '@accesskit-js/plan-kysely/cursor';",
    modules: (p) => /^@accesskit-js\/plan-kysely\/dist\/(cursor|index|names)\.js$/.test(p) || p.startsWith('kysely/'),
  },
  // I3-04b: the list page, its confirmation and the cursor store; authorize and planAccess from the core.
  'plan-kysely-list': {
    source: "export { listPage, rowsChanged, epochConfirmed, policyHolds, checkListResource } from '@accesskit-js/plan-kysely/list';",
    modules: (p) => /^@accesskit-js\/plan-kysely\/dist\/(list|cursor|index|names)\.js$/.test(p) || p.startsWith('@accesskit-js/core/') || p.startsWith('kysely/'),
  },
  // I3-04c: the outbox pulls in only itself, the audit port (never the Retraced adapter) and Kysely
  // (neutral platform: no Node built-ins).
  'audit-kysely': {
    source: "export { outboxTableStatements, outboxGrantStatements, checkOutboxTable, enqueueAuditEvent, claimNext, markDelivered, markRetry, markDead, release, deliverOnce } from '@accesskit-js/audit-kysely';",
    modules: (p) => p === '@accesskit-js/audit-kysely/dist/index.js' || p === '@accesskit-js/audit/dist/index.js' || p === '@accesskit-js/audit/dist/event.js' || p.startsWith('kysely/'),
  },
  // G1-01b: the verification entry pulls in only itself and jose's Web API build (neutral platform:
  // no Node built-ins).
  'identity-jose': {
    source: "export { compileTokenProfiles, createKeySet, verifyAccessToken } from '@accesskit-js/identity-jose';",
    modules: (p) => p.startsWith('@accesskit-js/identity-jose/') || p.startsWith('jose/'),
  },
  // G1-01c: the JWKS fetch and cache pulls in the verification entry and jose, nothing else (the
  // host's fetch; neutral platform).
  'identity-jose-jwks': {
    source: "export { createJwksVerifier } from '@accesskit-js/identity-jose/jwks';",
    modules: (p) => p.startsWith('@accesskit-js/identity-jose/') || p.startsWith('jose/'),
  },
  // G1-02b: the gateway pulls in itself and Hono's core (the Hono class, its routers, request,
  // context and utils): no middleware, adapter or JSX module, and of the helpers only
  // helper/route, which hono-base.js itself imports (ADR-059 §2; neutral platform).
  gateway: {
    source: "export { createGateway } from '@accesskit-js/gateway';",
    modules: (p) => (p.startsWith('@accesskit-js/gateway/') && !p.startsWith('@accesskit-js/gateway/dist/facade/')) || p === 'hono/dist/helper/route/index.js'
      || (p.startsWith('hono/') && !/^hono\/dist\/(middleware|adapter|helper|jsx)\//.test(p)),
  },
  // G1-02e: ./json pulls in its own module only: no Hono, nothing else of the gateway (DOC-10 (c)).
  'gateway-json': {
    source: "export { parseStrictJson, withinJsonLimits } from '@accesskit-js/gateway/json';",
    modules: (p) => p === '@accesskit-js/gateway/dist/json.js',
  },
  // G1-03b: ./upstream pulls in its own module, the JSON check, the body reader and the path rules: no
  // Hono, no network module (fetch is the host's), nothing else of the gateway (ADR-060 §4).
  'gateway-upstream': {
    source: "export { createUpstream } from '@accesskit-js/gateway/upstream';",
    modules: (p) => ['upstream', 'json', 'body', 'route'].some((m) => p === `@accesskit-js/gateway/dist/${m}.js`),
  },
  // The composer can share the private registry, never the router or Hono.
  'gateway-facade': {
    source: "export { readRoute, writeRoute, upstreamLoad, fixedRoute, listRoute, receiptRoute } from '@accesskit-js/gateway/facade';",
    modules: (p) => p.startsWith('@accesskit-js/gateway/dist/facade/') || p === '@accesskit-js/gateway/dist/mark.js'
      || p.startsWith('@accesskit-js/enforcement/') || p.startsWith('@accesskit-js/protector-json/') || p.startsWith('@accesskit-js/core/'),
  },
  // Node only. ADR-071 keeps UTF-16 range validation inside this adapter,
  // so its bundle must exclude dlp-detectors and the phone library.
  'dlp-secretlint': {
    source: "export { secretlintDetector } from '@accesskit-js/dlp-secretlint';",
    platform: 'node',
    modules: (p) => p.startsWith('@accesskit-js/dlp-secretlint/')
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

const work = mkdtempSync(join(tmpdir(), quickstart ? 'ak-quickstart-' : 'ak-package-check-'));
const consumer = join(work, 'consumer');
const report = { mode: candidate ? 'candidate' : 'private', packages: {}, consumer: {}, bundles: {} };
async function checkDistribution() {
  const manifests = new Map();
  if (candidate) {
    report.preview = checkPreview();
    if (releaseDir && (realpathSync(dirname(releaseDir)) + sep).startsWith(realpathSync(root) + sep)) {
      throw new Error('Keep candidate archives outside the workspace');
    }
    if (JSON.parse(readFileSync(join(root, 'poc/g0/package.json'))).private !== true) {
      throw new Error('The isolated PoC must remain private');
    }
    const errors = checkWorkspace(root);
    if (errors.length) throw new Error(errors.join(', '));
  }
  // 1. Tarballs.
  const tarballs = join(work, 'tarballs');
  mkdirSync(tarballs);
  const initial = candidate ? join(work, 'private') : tarballs;
  if (candidate) mkdirSync(initial);
  for (const [dir, spec] of Object.entries(PACKAGES)) {
    const before = new Set(readdirSync(initial));
    run('pnpm', ['pack', '--ignore-scripts', '--pack-destination', initial], join(root, 'packages', dir));
    const file = readdirSync(initial).find((f) => !before.has(f));
    if (file !== archiveName(spec.name)) throw new Error('Unexpected archive name for ' + dir);
    const entries = run('tar', ['-tzf', join(initial, file)]).trim().split('\n').sort();
    for (const e of entries) {
      check(/^package\/(package\.json|LICENSE|dist\/[A-Za-z0-9/_-]+(\.d\.ts|\.js))$/.test(e), `${spec.name}: unexpected file in tarball: ${e}`);
    }
    for (const [key, entry] of Object.entries(productExports(spec))) {
      if (key === './package.json') continue;
      for (const file of [entry.types, entry.default]) {
        check(entries.includes('package/' + file.slice(2)), `${spec.name}: ${key} missing ${file}`);
      }
    }
    checkArchive(spec.name, entries);
    const manifest = JSON.parse(run('tar', ['-xzOf', join(initial, file), 'package/package.json']));
    if (manifest.name !== spec.name) throw new Error('Wrong packed name for ' + dir);
    check(!JSON.stringify(manifest).includes('workspace:'), `${spec.name}: workspace: specifier left in the packed package.json`);
    check(JSON.stringify(manifest.dependencies ?? {}) === JSON.stringify(spec.dependencies), `${spec.name}: dependencies ${JSON.stringify(manifest.dependencies ?? {})}`);
    check(JSON.stringify(manifest.peerDependencies ?? {}) === JSON.stringify(spec.peerDependencies), `${spec.name}: peerDependencies ${JSON.stringify(manifest.peerDependencies ?? {})}`);
    failures.push(...checkProductManifest(manifest, spec));
    // Every import in the packed files: relative, or a declared package (or one of its subpaths). Runtime code may use the
    // dependencies and its runtime peers; declarations may also name the other peers (provider-casl
    // uses core for types only).
    const unpacked = join(work, 'unpacked', dir);
    mkdirSync(unpacked, { recursive: true });
    run('tar', ['-xzf', join(initial, file), '-C', unpacked]);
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
    if (failures.length) return;
    manifests.set(spec.name, candidate ? packPreview({ source: manifest, unpacked, destination: tarballs, run }) : manifest);
    const bytes = readFileSync(join(tarballs, file));
    report.packages[spec.name] = { tarball: file, files: entries.length, bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex') };
  }

  // 2. Install only reviewed locks. Preparing proposals never installs or runs them.
  if (failures.length) return;
  const tarballOf = (name) => 'file:../tarballs/' + report.packages[name].tarball;
  const minimal = join(work, 'gateway-only');
  function setup(dir, profile, names, external) {
    mkdirSync(dir);
    const archives = Object.fromEntries(names.map(name => [name, tarballOf(name)]));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'accesskit-' + profile, private: true, type: 'module',
      packageManager: JSON.parse(readFileSync(join(root, 'package.json'))).packageManager,
      dependencies: { ...archives, ...external },
    }, null, 2));
    cpSync(join(root, '.npmrc'), join(dir, '.npmrc'));
    writeFileSync(join(dir, 'pnpm-workspace.yaml'), JSON.stringify({
      minimumReleaseAge: 20160, onlyBuiltDependencies: [], ignoreScripts: true, strictPeerDependencies: true,
      overrides: archives,
    }));
    return consumerLock({ root, dir, profile, manifests, run, prepare, offline, candidate });
  }
  const all = Object.keys(report.packages);
  if (!quickstart) report.consumer.gatewayLock = setup(minimal, 'gateway-only', ['@accesskit-js/gateway', '@accesskit-js/identity-jose'], {});
  if (prepare || !ticketPg) report.consumer.lock = setup(consumer, 'standard', all, CONSUMER_DEPENDENCIES);
  if (prepare || ticketPg) report.consumer.lock = setup(prepare ? join(work, 'postgres') : consumer,
    'postgres', all, { ...CONSUMER_DEPENDENCIES, pg: '8.23.1' });
  if (prepare) return;
  check(!existsSync(join(consumer, 'node_modules/.ignored')), 'consumer: ignored builds');
  if (failures.length) return;
  const output = checkQuickstart(root, consumer, run);
  report.consumer.quickstart = 'ok';
  if (quickstart) {
    process.stdout.write(output);
    console.log('Quickstart OK');
    console.log('cd ' + "'" + consumer.replaceAll("'", "'\\''") + "'");
    console.log('node run.mjs');
    return;
  }
  for (const f of ['app.mjs', 'public-surface.json', 'structured.mjs', 'app.ts', 'tsconfig.json', 'plan-kysely.ts', 'audit-kysely.ts', 'identity-jose.ts', 'gateway.ts', 'ticket-http.ts', 'tsconfig.plan-kysely.json']) cpSync(join(root, 'test/consumer', f), join(consumer, f));

  report.consumer.web = await checkWeb(root, consumer, run);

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
    // Pass only the four JSON examples. The guide cannot select requests or provide executable code.
    const guide = readFileSync(join(root, 'docs/api/ticket.md'), 'utf8');
    const examples = [...guide.matchAll(/^```json\n([\s\S]*?)^```$/gm)].map(m => JSON.parse(m[1]));
    writeFileSync(join(consumer, 'ticket-examples.json'), JSON.stringify(examples));
    for (const f of ['idp.mjs', 'project-cases.mjs']) cpSync(join(example, 'test', f), join(host, 'test', f));
    run(process.execPath, [join(root, 'packages/plan-kysely/test/run-postgres.mjs'),
      '--run', 'ticket.mjs', '--postgres'], consumer);
  } else {
    run(process.execPath, ['ticket.mjs'], consumer);
  }
  report.consumer.project = ticketPg ? 'generated + PostgreSQL HTTP + classification change + delivery' : 'generated + loaded';
  report.consumer.ticket = ticketPg ? 'generated + PostgreSQL HTTP + delivery' : 'generated + loaded';

  // Resolve from the actual consumer, using NodeNext package exports for types.
  const declarations = new Map();
  const resolves = name => ts.resolveModuleName(name, join(consumer, 'gateway.ts'), {
    module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
  }, ts.sys, undefined, undefined, ts.ModuleKind.ESNext).resolvedModule;
  for (const spec of Object.values(PACKAGES)) {
    for (const [key, entry] of Object.entries(productExports(spec))) {
      if (key === './package.json') continue;
      const name = spec.name + (key === '.' ? '' : key.slice(1));
      const resolved = resolves(name);
      check(resolved?.resolvedFileName.endsWith('/' + spec.name + '/' + entry.types.slice(2)),
        name + ': unexpected installed declaration');
      declarations.set(name, resolved?.resolvedFileName);
    }
  }
  report.consumer.surface = checkDeclarations(declarations);
  for (const hidden of ['@accesskit-js/audit/retraced', '@accesskit-js/dlp-detectors/offsets',
    '@accesskit-js/dlp-secretlint/dist/range.js', '@accesskit-js/facade', '@accesskit-js/gateway/route', '@accesskit-js/gateway/dist/mark.js']) {
    check(!resolves(hidden), `consumer: internal type resolution for ${hidden}`);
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
  const tree = readdirSync(join(minimal, 'node_modules/.pnpm'));
  for (const peer of ['core', 'enforcement', 'protector-json']) {
    check(!tree.some(p => p.includes('accesskit+' + peer + '@')), `gateway-only installed ${peer}`);
  }
  writeFileSync(join(minimal, 'gateway.ts'), "import { createGateway } from '@accesskit-js/gateway';\nif (typeof createGateway !== 'function') throw new Error();\n");
  run(process.execPath, ['gateway.ts'], minimal);
  run(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict', '--module', 'nodenext', '--target', 'es2023', 'gateway.ts'], minimal);
  report.consumer.gatewayOnly = 'ok';

  // Third-party packages in the consumer's install tree, with their licenses.
  const installed = {};
  const inventory = new Map();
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
        check(pkg.name !== '@accesskit-js/adapter-mcp' && !pkg.name.startsWith('@modelcontextprotocol/'),
          `consumer: MCP package outside the initial release scope: ${pkg.name}`);
        if (inventory.has(name) && inventory.get(name).pkg.version !== pkg.version) {
          throw new Error('Multiple installed versions of ' + name);
        }
        inventory.set(name, { dir, pkg });
        if (name.startsWith('@accesskit-js/')) continue;
        installed[name] = { version: pkg.version, license: pkg.license, notice: readdirSync(dir).some((f) => /^NOTICE/i.test(f)) };
      }
    }
  }
  report.consumer.thirdParty = installed;
  const bom = JSON.parse(run('pnpm', ['sbom', '--sbom-format', 'cyclonedx'], consumer));
  const release = releaseInventory(bom, inventory,
    name => readFileSync(join(tarballs, report.packages[name].tarball)), readFileSync(join(root, 'LICENSE'), 'utf8'));
  report.release = release.hashes;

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
  // Export for review only. A generated NOTICE does not approve changes to the tracked one.
  if (releaseDir && failures.length === 0) {
    mkdirSync(releaseDir);
    writeFileSync(join(releaseDir, 'distribution.cdx.json'), release.sbom);
    writeFileSync(join(releaseDir, 'NOTICE'), release.notice);
  }
  check(release.notice === readFileSync(join(root, 'NOTICE'), 'utf8'), 'Review third-party NOTICE changes');
  if (candidate && failures.length === 0) cpSync(tarballs, join(releaseDir, 'tarballs'), { recursive: true });
}

try {
  await checkDistribution();
} catch (e) {
  failures.push(`${e.message}\n${e.stdout ?? ''}${e.stderr ?? ''}`);
} finally {
  if (quickstart && failures.length === 0) {
    // Leave just the editable example, its reviewed installation and sibling archives.
    rmSync(join(work, 'unpacked'), { recursive: true, force: true });
  } else if (keep) console.error(`kept: ${work}`);
  else rmSync(work, { recursive: true, force: true });
}

const out = JSON.stringify({ ok: !prepare && failures.length === 0, prepare, failures, ...report }, null, 2);
if (jsonOut) writeFileSync(jsonOut, `${out}\n`);
if (!quickstart) console.log(out);
else if (failures.length) console.error('Quickstart failed', ...failures);
process.exitCode = failures.length === 0 ? 0 : 1;
