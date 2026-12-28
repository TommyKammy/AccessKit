// Dependency-boundary check (01 §5, Q03). Each package under packages/ needs a rule here.
// @accesskit-js/core (A1-01) has no dependencies at all; @accesskit-js/provider-casl (A1-04) may use
// only @casl/ability and the core contract types; @accesskit-js/protector-json (D1-01) only the core;
// @accesskit-js/enforcement (E1-01) only the core and protector-json (never a provider: 01 §5);
// @accesskit-js/audit (I1-07) nothing at all (the host injects fetch); @accesskit-js/dlp (D2-01) nothing at
// all (detectors are injected, and it does not depend on the core: ADR-008).
// Every package is checked for:
// - no dependencies in package.json beyond its allow-list;
// - compiler settings expose neither DOM nor Node types (lib without DOM unless the rule lists it in
//   allowedLibs, types: []);
// - sources import relative modules inside the package, or the allow-listed packages only
//   (no other bare, node: or URL specifiers);
// - no ambient escapes (/// <reference>, declare global/module) and no clock or randomness
//   (the pure core never generates time or random values: contracts/11 §1). A rule may name source
//   files (`secureRandomIn`, relative to src/) that may draw random bytes from Web Crypto's
//   crypto.getRandomValues only: never Math.random, randomUUID or the clock;
// - no timers (I3-04c): setTimeout, setInterval, setImmediate, AbortSignal.timeout. A rule may name
//   source files (`deadlineIn`) that may make a deadline with AbortSignal.timeout only (ADR-057 §4),
//   or (`clearedTimerIn`, G1-02e) with setTimeout only, in a file that also calls clearTimeout.
// - a rule may list dependencies in `rootOnly`: only their root entry may be imported, no subpath
//   (G1-02b: Hono's middleware and helpers stay out of the gateway, ADR-059 §2);
// - emitted .d.ts files reference no external type packages.
// G1-03c (ADR-060 §2): repository-wide, the Gateway's route mark (@accesskit-js/gateway/route, or its module
// dist/mark.js or src/mark.ts by path) may be imported only by the Gateway's designated source files and the
// Gateway's own tests (MARK_IMPORTERS). Every other package, the reference host, the shared tests and the
// scripts are checked (checkMarkImports).
// Usage: node scripts/check-boundaries.mjs   (exit 1 and one line per violation on failure)
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, resolve, sep } from 'node:path';

import ts from 'typescript';
import { checkWorkspace, cycles } from './check-workspace.mjs';
import { PACKAGES } from './product-packages.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Packages and the workspace dependencies each may use. Anything else is a violation. */
const sourceRules = {
  // ADR-065: only the build-time generator can import TypeBox.
  contract: { pure: true, rootOnly: ['@sinclair/typebox'] },
  core: { pure: true, internalSelf: '@accesskit-js/core' },
  'provider-casl': { pure: true },
  'protector-json': { pure: true },
  enforcement: { pure: true },
  // I1-07: the audit port and its Retraced adapter. No dependencies; fetch is injected (no network import).
  audit: { pure: true },
  // D2-01: the Detector port, the DLP profile and the scanner. No dependencies, not even the core (ADR-008).
  dlp: { pure: true },
  // D2-02: fixed detectors; libphonenumber-js for ./phone, @accesskit-js/dlp for its types.
  'dlp-detectors': { pure: true },
  // D2-02b: the Secretlint adapter. Its own sources stay pure; @secretlint/core needs Node at run
  // time (package-check bundles it for Node), so it is a package of its own (ADR-052).
  'dlp-secretlint': { pure: true },
  // I3-01a: the Kysely plan adapter (ADR-037). Kysely is the host's instance (a peer); the core for
  // its types. Kysely's own declarations name AbortSignal, Blob and File, so the package compiles
  // with lib "dom" for those names only: its sources still import nothing outside the allow-list.
  // I3-04a: the shared cursor store (src/cursor.ts, ADR-055 P1) draws its handles' 32 random bytes from
  // Web Crypto, as ADR-055 decided (a secure source the host cannot weaken; neutral platform). Only
  // that file, and only crypto.getRandomValues.
  'plan-kysely': { pure: true, allowedLibs: ['dom'], secureRandomIn: ['cursor.ts'] },
  // I3-04c: the audit outbox on PostgreSQL (ADR-057, ADR-055 P3). Kysely is the host's instance;
  // @accesskit-js/audit for the event's validation and the sink port; lib "dom" for Kysely's declarations
  // and AbortSignal. The send's deadline is the package's own (ADR-057 §4 option A): only src/index.ts,
  // and only AbortSignal.timeout.
  'audit-kysely': { pure: true, allowedLibs: ['dom'], deadlineIn: ['index.ts'] },
  // G1-01b: the jose identity adapter (ADR-058). The verification entry is pure: the time and the key
  // sets are passed in. lib "dom" for jose's declarations (CryptoKey) and URL; jose only.
  // G1-01c: ./jwks (src/jwks.ts) fetches with the host's fetch and makes its deadline with
  // AbortSignal.timeout only (ADR-058 §5); the time is still the host's.
  'identity-jose': { pure: true, allowedLibs: ['dom'], deadlineIn: ['jwks.ts'] },
  // G1-02b: the limited-API gateway (ADR-059). Hono only, and only its root entry ("hono"): no
  // middleware, adapter, helper or JSX subpath may be imported (ADR-059 §2). lib "dom" for Request,
  // Response and streams. src/index.ts draws the correlation ID's 16 random bytes from Web Crypto;
  // nothing reads the clock.
  // G1-02c: @accesskit-js/identity-jose for the verification result's type only (createBearerAuthenticator).
  // G1-02e: src/index.ts makes the request's deadline with setTimeout and clears it once the answer is
  // made (DOC-09 H-2(2)), so it is a clearedTimerIn file, no longer a deadlineIn one.
  // G1-03b: ./upstream (ADR-060 §4) makes the endpoint's deadline with a setTimeout it clears when the
  // call ends, so upstream.ts is a clearedTimerIn file too. fetch is injected: no network import.
  // ADR-070: one package, two independent runtime entry points.
  gateway: { pure: true,
    splitGateway: true, rootOnly: ['hono'], allowedLibs: ['dom'], clearedTimerIn: ['index.ts', 'upstream.ts'], secureRandomIn: ['index.ts'] },
};

export const BOUNDARIES = Object.freeze(Object.fromEntries(Object.entries(PACKAGES).map(([dir, spec]) => {
  if (!Object.hasOwn(sourceRules, dir)) throw new Error('No source policy for ' + dir);
  return [dir, { ...sourceRules[dir], allowedDependencies: Object.keys({ ...spec.dependencies, ...spec.peerDependencies }) }];
})));

export const MARK_IMPORTERS = Object.freeze([
  'packages/gateway/src/index.ts', 'packages/gateway/src/facade/fixed.ts', 'packages/gateway/src/facade/response.ts',
  'packages/gateway/test/mark.test.mjs', 'packages/gateway/test/http.mjs',
]);
/** The mark's module files (repository-relative): reached by a relative path, they are the mark too. */
const MARK_FILES = Object.freeze(['packages/gateway/dist/mark.js', 'packages/gateway/src/mark.ts', 'packages/gateway/src/mark.js']);
/** True if `spec`, imported by `file`, reaches the mark: the subpath, a deep path into the Gateway, or its module file. */
const reachesMark = (base, file, spec) => spec === '@accesskit-js/gateway/route' || /^@accesskit-js\/gateway\/(?:dist|src)\//.test(spec)
  || (spec.startsWith('.') && MARK_FILES.includes(relative(base, resolve(dirname(file), spec)).split(sep).join('/')));
const MARK_ROOTS = ['packages', 'examples', 'test', 'scripts', 'integration', 'comparison'];
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git']);

const DEP_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies', 'bundleDependencies', 'bundledDependencies'];
const DOM_LIBS = /^(dom|dom\..*|webworker.*|scripthost)$/i;
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*|\bexport\s*\*\s*from\s*)(['"`])([^'"`]+)\1/g;
const WEAK_RANDOM = [/\bMath\s*\.\s*random\b|\bcrypto\s*\.\s*randomUUID\b/, 'randomness other than crypto.getRandomValues'];
const FORBIDDEN_SOURCE = [
  [/\/\/\/\s*<reference\b/, 'triple-slash reference'],
  [/\bdeclare\s+global\b/, 'declare global'],
  [/\bdeclare\s+module\b/, 'declare module'],
  [/\bDate\s*\.\s*now\b|\bnew\s+Date\s*\(/, 'clock access (Date)'],
  [/\bperformance\s*\.\s*now\b/, 'clock access (performance.now)'],
  [/\bMath\s*\.\s*random\b|\bcrypto\s*\.\s*(getRandomValues|randomUUID)\b/, 'randomness'],
  [/\bset(?:Timeout|Interval|Immediate)\s*\(|\bAbortSignal\s*\.\s*timeout\s*\(/, 'timer'],
];
const OTHER_TIMER = [/\bset(?:Timeout|Interval|Immediate)\s*\(/, 'timer other than AbortSignal.timeout'];
const UNCLEARED_TIMER = [/\bset(?:Interval|Immediate)\s*\(|\bAbortSignal\s*\.\s*timeout\s*\(/, 'timer other than a cleared setTimeout'];
const SET_TIMEOUT = /\bsetTimeout\s*\(/;
const CLEAR_TIMEOUT = /\bclearTimeout\s*\(/;

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const walk = (dir, ext) => (existsSync(dir) ? readdirSync(dir, { recursive: true }) : [])
  .map((f) => join(dir, String(f))).filter((f) => f.endsWith(ext) && statSync(f).isFile());

/** Effective compilerOptions after following relative `extends` chains (tsconfig files are plain JSON here). */
export function effectiveCompilerOptions(tsconfigPath) {
  const cfg = readJson(tsconfigPath);
  const base = cfg.extends ? effectiveCompilerOptions(resolve(dirname(tsconfigPath), cfg.extends)) : {};
  return { ...base, ...(cfg.compilerOptions ?? {}) };
}

// Read module references from syntax, including type-only imports and re-exports.
function moduleReferences(file, text, report) {
  const imports = [];
  const runtime = new Set();
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) {
        imports.push(node.moduleSpecifier.text);
        const erased = ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly;
        if (!erased) runtime.add(node.moduleSpecifier.text);
      }
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      imports.push(node.argument.literal.text);
    } else if (ts.isExternalModuleReference(node)) {
      imports.push(node.expression.text);
      runtime.add(node.expression.text);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg)) { imports.push(arg.text); runtime.add(arg.text); }
      else report('non-literal module reference');
    }
    ts.forEachChild(node, visit);
  }
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest));
  return { refs: imports, runtime };
}

/** Returns violation strings for one package directory. */
export function checkPackage(pkgDir, { pure = true, internalSelf, allowedDependencies = [], allowedLibs = [], secureRandomIn = [], deadlineIn = [], clearedTimerIn = [], rootOnly = [], splitGateway = false } = {}) {
  const v = [];
  const rel = (p) => relative(root, p).split(sep).join('/');
  const pkg = readJson(join(pkgDir, 'package.json'));
  for (const field of DEP_FIELDS) {
    const deps = pkg[field] ?? {};
    for (const name of Array.isArray(deps) ? deps : Object.keys(deps)) {
      if (!allowedDependencies.includes(name)) v.push(`${rel(pkgDir)}/package.json: ${field} "${name}" is not allowed`);
    }
  }
  if (pure) {
    const tsconfig = join(pkgDir, 'tsconfig.json');
    if (!existsSync(tsconfig)) v.push(`${rel(pkgDir)}: tsconfig.json missing`);
    else {
      const o = effectiveCompilerOptions(tsconfig);
      if (!Array.isArray(o.lib) || o.lib.some((l) => DOM_LIBS.test(l) && !allowedLibs.includes(l))) v.push(`${rel(tsconfig)}: lib must be set and exclude DOM (${JSON.stringify(o.lib)})`);
      if (!Array.isArray(o.types) || o.types.length !== 0) v.push(`${rel(tsconfig)}: types must be [] (${JSON.stringify(o.types)})`);
    }
  }
  const src = join(pkgDir, 'src');
  const internal = join(pkgDir, 'internal');
  const graph = new Map();
  // Private evaluators get the pure source rules without joining the emitted tree.
  for (const file of [...walk(src, '.ts'), ...(internalSelf ? walk(internal, '.ts') : [])]) {
    const privateFile = file.startsWith(internal + sep);
    const sourceRoot = privateFile ? internal : src;
    const text = readFileSync(file, 'utf8');
    const inFacade = file.startsWith(join(src, 'facade') + sep);
    const { refs, runtime } = moduleReferences(file, text, reason => v.push(rel(file) + ': ' + reason));
    graph.set(file, refs.filter(s => s.startsWith('.')).map(s => resolve(dirname(file), s.replace(/\.js$/, '.ts'))));
    for (const spec of refs) {
      if (!spec.startsWith('./') && !spec.startsWith('../')) {
        if (privateFile && spec === internalSelf) continue;
        if (splitGateway && (inFacade ? /^(?:hono|@accesskit-js\/identity-jose)(?:\/|$)/.test(spec)
          : spec !== 'hono' && spec !== '@accesskit-js/identity-jose')) {
          v.push(`${rel(file)}: import "${spec}" crosses the Gateway/Facade boundary`);
        }
        if (!allowedDependencies.some((d) => spec === d || spec.startsWith(`${d}/`))) v.push(`${rel(file)}: import "${spec}" is outside the package`);
        else if (rootOnly.some((d) => spec.startsWith(`${d}/`))) v.push(`${rel(file)}: import "${spec}" is a subpath of ${spec.split('/')[0]} (only its root entry is allowed)`);
      } else if (splitGateway && inFacade && runtime.has(spec) && spec !== '../mark.js' &&
          !resolve(dirname(file), spec).startsWith(join(src, 'facade') + sep)) {
        v.push(`${rel(file)}: import "${spec}" crosses the Gateway/Facade boundary`);
      } else if (splitGateway && !inFacade && resolve(dirname(file), spec).startsWith(join(src, 'facade') + sep)) {
        v.push(`${rel(file)}: import "${spec}" crosses the Gateway/Facade boundary`);
      } else if (!resolve(dirname(file), spec).startsWith(sourceRoot + sep)) {
        v.push(`${rel(file)}: import "${spec}" leaves ${privateFile ? 'internal' : 'src'}/`);
      }
    }
    const name = relative(src, file).split(sep).join('/');
    let rules = secureRandomIn.includes(name) ? [...FORBIDDEN_SOURCE.filter(([, what]) => what !== 'randomness'), WEAK_RANDOM] : FORBIDDEN_SOURCE;
    if (deadlineIn.includes(name)) rules = [...rules.filter(([, what]) => what !== 'timer'), OTHER_TIMER];
    const cleared = clearedTimerIn.includes(name);
    if (cleared) rules = [...rules.filter(([, what]) => what !== 'timer'), UNCLEARED_TIMER];
    if (pure) for (const [re, what] of rules) if (re.test(text)) v.push(`${rel(file)}: ${what} is not allowed in a pure package`);
    if (pure && cleared && SET_TIMEOUT.test(text) && !CLEAR_TIMEOUT.test(text)) v.push(`${rel(file)}: setTimeout without clearTimeout is not allowed in a pure package`);
  }
  v.push(...cycles(graph));
  for (const file of walk(join(pkgDir, 'dist'), '.d.ts')) {
    if (/\/\/\/\s*<reference\s+(types|lib)=/.test(readFileSync(file, 'utf8'))) v.push(`${rel(file)}: emitted declaration references external types`);
  }
  return v;
}

/** Source files under `dir` (.ts, .mjs, .js, .cjs), outside node_modules and dist. */
function sources(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sources(p));
    else if (/\.(?:ts|mts|mjs|js|cjs)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

/**
 * G1-03c: violations of the mark's importers under `base` (the repository root by default): a file outside
 * MARK_IMPORTERS that imports @accesskit-js/gateway/route, a deep path into the Gateway's dist/ or src/, or the
 * mark's module file by a relative path.
 */
export function checkMarkImports(base = root, roots = MARK_ROOTS) {
  const v = [];
  for (const r of roots) {
    for (const file of sources(join(base, r))) {
      const rel = relative(base, file).split(sep).join('/');
      if (MARK_IMPORTERS.includes(rel)) continue;
      const text = readFileSync(file, 'utf8');
      for (const [, , spec] of text.matchAll(SPECIFIER)) {
        if (reachesMark(base, file, spec)) v.push(`${rel}: import "${spec}" reaches the Gateway's route mark (only ${MARK_IMPORTERS.join(', ')} may)`);
      }
    }
  }
  return v;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const violations = Object.entries(BOUNDARIES).flatMap(([name, rule]) => checkPackage(join(root, 'packages', name), rule));
  violations.push(...checkWorkspace(root), ...checkMarkImports());
  const unknown = readdirSync(join(root, 'packages')).filter((d) => !(d in BOUNDARIES) && !d.startsWith('.'));
  for (const d of unknown) violations.push(`packages/${d}: no boundary rule (add it to BOUNDARIES)`);
  if (violations.length) {
    for (const line of violations) console.error(line);
    process.exit(1);
  }
  console.log(`boundaries ok: ${Object.keys(BOUNDARIES).join(', ')}`);
}
