import { readdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, extname, relative, resolve } from 'node:path';
import ts from 'typescript';

const ROOT = process.cwd();
const PACKAGES_DIR = resolve(ROOT, 'packages');

type PackageName = 'contract' | 'authz-casl' | 'protect' | 'enforce' | 'adapter-mcp';

interface PackagePolicy {
  readonly fullName: `@accesskit/${PackageName}`;
  readonly allowedWorkspaceDeps: readonly string[];
  readonly allowedRuntimeExternal: readonly string[];
  readonly allowedTypeOnlyExternal: readonly string[];
  readonly forbidNodeApis: boolean;
  readonly forbiddenIndexExports?: readonly string[];
}

const POLICIES: Readonly<Record<PackageName, PackagePolicy>> = {
  contract: {
    fullName: '@accesskit/contract',
    allowedWorkspaceDeps: [],
    allowedRuntimeExternal: ['@sinclair/typebox', 'jose'],
    allowedTypeOnlyExternal: [],
    forbidNodeApis: true,
  },
  'authz-casl': {
    fullName: '@accesskit/authz-casl',
    allowedWorkspaceDeps: ['@accesskit/contract'],
    allowedRuntimeExternal: ['@casl/ability', '@casl/ability/extra'],
    allowedTypeOnlyExternal: ['@sinclair/typebox'],
    forbidNodeApis: true,
  },
  protect: {
    fullName: '@accesskit/protect',
    allowedWorkspaceDeps: ['@accesskit/contract', '@accesskit/authz-casl'],
    allowedRuntimeExternal: [],
    allowedTypeOnlyExternal: ['@sinclair/typebox'],
    forbidNodeApis: true,
    forbiddenIndexExports: ['sealJsonBytes'],
  },
  enforce: {
    fullName: '@accesskit/enforce',
    allowedWorkspaceDeps: [
      '@accesskit/contract',
      '@accesskit/authz-casl',
      '@accesskit/protect',
    ],
    allowedRuntimeExternal: ['@sinclair/typebox/value', '@opentelemetry/api'],
    allowedTypeOnlyExternal: ['hono', 'pg'],
    forbidNodeApis: true,
  },
  'adapter-mcp': {
    fullName: '@accesskit/adapter-mcp',
    allowedWorkspaceDeps: [
      '@accesskit/contract',
      '@accesskit/protect',
      '@accesskit/enforce',
    ],
    allowedRuntimeExternal: [
      '@modelcontextprotocol/sdk/*',
      '@sinclair/typebox/value',
    ],
    allowedTypeOnlyExternal: ['@sinclair/typebox', '@modelcontextprotocol/sdk/*'],
    forbidNodeApis: true,
  },
};

const NODE_BUILTINS = new Set<string>([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith('node:') ? m.slice(5) : `node:${m}`)),
]);

const FORBIDDEN_NODE_GLOBALS = new Set([
  'Buffer',
  'process',
  '__dirname',
  '__filename',
  'require',
  'module',
  'exports',
  'global',
]);

interface Violation {
  readonly pkg: string;
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly message: string;
}

interface ParsedImport {
  readonly specifier: string;
  readonly isTypeOnly: boolean;
  readonly line: number;
}

const violations: Violation[] = [];
const addViolation = (v: Violation): void => { violations.push(v); };

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = resolve(dir, entry);
    if (statSync(full).isDirectory()) results.push(...collectTsFiles(full));
    else if (extname(full) === '.ts' && !full.endsWith('.d.ts')) results.push(full);
  }
  return results.sort();
}

function getLine(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function matchesPattern(specifier: string, patterns: readonly string[]): boolean {
  for (const p of patterns) {
    if (p.endsWith('/*')) {
      if (specifier.startsWith(p.slice(0, -1))) return true;
    } else if (specifier === p) {
      return true;
    }
  }
  return false;
}

function extractPackageRoot(specifier: string): string {
  if (specifier.startsWith('@')) {
    const [scope, name] = specifier.split('/');
    return name ? `${scope}/${name}` : specifier;
  }
  return specifier.split('/')[0]!;
}

function extractImports(sf: ts.SourceFile): ParsedImport[] {
  const out: ParsedImport[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      let isTypeOnly = false;
      if (clause) {
        if (clause.isTypeOnly) isTypeOnly = true;
        else if (
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly)
        ) {
          isTypeOnly = true;
        }
      }
      out.push({ specifier: node.moduleSpecifier.text, isTypeOnly, line: getLine(sf, node.getStart(sf)) });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      let isTypeOnly = node.isTypeOnly;
      if (
        !isTypeOnly &&
        node.exportClause &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        isTypeOnly = true;
      }
      out.push({ specifier: node.moduleSpecifier.text, isTypeOnly, line: getLine(sf, node.getStart(sf)) });
    } else if (ts.isCallExpression(node)) {
      if (
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
        node.arguments.length >= 1 &&
        ts.isStringLiteral(node.arguments[0]!)
      ) {
        out.push({ specifier: node.arguments[0]!.text, isTypeOnly: false, line: getLine(sf, node.getStart(sf)) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function checkForbiddenNodeGlobals(pkgName: string, relFile: string, sf: ts.SourceFile): void {
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node) || ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isIdentifier(node) && FORBIDDEN_NODE_GLOBALS.has(node.text)) {
      const parent = node.parent;
      const isPropertyKey =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isPropertySignature(parent) && parent.name === node) ||
        (ts.isMethodDeclaration(parent) && parent.name === node) ||
        (ts.isParameter(parent) && parent.name === node) ||
        (ts.isVariableDeclaration(parent) && parent.name === node) ||
        (ts.isBindingElement(parent) && parent.name === node);

      if (!isPropertyKey) {
        addViolation({
          pkg: pkgName,
          file: relFile,
          line: getLine(sf, node.getStart(sf)),
          rule: 'no-node-globals',
          message: `Node-specific global "${node.text}" is forbidden in core packages.`,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function checkIndexExports(pkgName: string, relFile: string, sf: ts.SourceFile, forbidden: readonly string[]): void {
  const forbiddenSet = new Set(forbidden);
  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt)) {
      if (!stmt.exportClause) {
        addViolation({
          pkg: pkgName,
          file: relFile,
          line: getLine(sf, stmt.getStart(sf)),
          rule: 'no-wildcard-barrel',
          message: `Wildcard "export *" is forbidden in public barrel ${relFile}.`,
        });
      } else if (ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          const exportedName = el.name.text;
          const originalName = el.propertyName?.text ?? exportedName;
          if (forbiddenSet.has(exportedName) || forbiddenSet.has(originalName)) {
            addViolation({
              pkg: pkgName,
              file: relFile,
              line: getLine(sf, el.getStart(sf)),
              rule: 'forbidden-public-export',
              message: `Security-sensitive symbol "${exportedName}" must NOT be exported from public src/index.ts.`,
            });
          }
        }
      }
    }
  }
}

function detectCycles(graph: ReadonlyMap<string, ReadonlySet<string>>): string[][] {
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const cycles: string[][] = [];

  const dfs = (node: string): void => {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const nextState = state.get(next) ?? 0;
      if (nextState === 1) cycles.push([...stack.slice(stack.indexOf(next)), next]);
      else if (nextState === 0 && graph.has(next)) dfs(next);
    }
    stack.pop();
    state.set(node, 2);
  };

  for (const node of graph.keys()) {
    if ((state.get(node) ?? 0) === 0) dfs(node);
  }
  return cycles;
}

function checkPackageManifest(pkgDirName: PackageName, policy: PackagePolicy, pkgGraph: Map<string, Set<string>>): void {
  const pkgJsonPath = resolve(PACKAGES_DIR, pkgDirName, 'package.json');
  const relFile = relative(ROOT, pkgJsonPath);
  const raw = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
    name?: string;
    dependencies?: Record<string, string>;
  };

  if (raw.name !== policy.fullName) {
    addViolation({
      pkg: pkgDirName,
      file: relFile,
      line: 1,
      rule: 'manifest-name-mismatch',
      message: `Expected "${policy.fullName}", got "${String(raw.name)}".`,
    });
  }

  const allowedExternalRoots = new Set(policy.allowedRuntimeExternal.map(extractPackageRoot));
  const allowedTypeRoots = new Set(policy.allowedTypeOnlyExternal.map(extractPackageRoot));

  for (const depName of Object.keys(raw.dependencies ?? {})) {
    if (depName.startsWith('@accesskit/')) {
      pkgGraph.get(policy.fullName)!.add(depName);
      if (!policy.allowedWorkspaceDeps.includes(depName)) {
        addViolation({
          pkg: pkgDirName,
          file: relFile,
          line: 1,
          rule: 'forbidden-workspace-dep',
          message: `package.json declares disallowed workspace dependency "${depName}".`,
        });
      }
      continue;
    }
    if (!allowedExternalRoots.has(depName) && !allowedTypeRoots.has(depName)) {
      addViolation({
        pkg: pkgDirName,
        file: relFile,
        line: 1,
        rule: 'undeclared-external-dep',
        message: `package.json declares unapproved external dependency "${depName}".`,
      });
    }
  }
}

function main(): void {
  const pkgNames = Object.keys(POLICIES) as PackageName[];
  const pkgGraph = new Map<string, Set<string>>();
  for (const p of pkgNames) pkgGraph.set(POLICIES[p].fullName, new Set());

  for (const pkgName of pkgNames) {
    const policy = POLICIES[pkgName];
    checkPackageManifest(pkgName, policy, pkgGraph);

    const srcDir = resolve(PACKAGES_DIR, pkgName, 'src');
    const files = collectTsFiles(srcDir);
    const fileGraph = new Map<string, Set<string>>();
    for (const f of files) fileGraph.set(f, new Set());

    for (const filePath of files) {
      const relFile = relative(ROOT, filePath);
      const sf = ts.createSourceFile(filePath, readFileSync(filePath, 'utf8'), ts.ScriptTarget.ES2023, true);

      if (filePath === resolve(srcDir, 'index.ts')) {
        checkIndexExports(pkgName, relFile, sf, policy.forbiddenIndexExports ?? []);
      }
      if (policy.forbidNodeApis) checkForbiddenNodeGlobals(pkgName, relFile, sf);

      for (const imp of extractImports(sf)) {
        const spec = imp.specifier;

        if (spec.startsWith('.')) {
          const targetJs = resolve(dirname(filePath), spec);
          const targetTs = targetJs.endsWith('.js')
            ? `${targetJs.slice(0, -3)}.ts`
            : targetJs.endsWith('.ts')
              ? targetJs
              : `${targetJs}.ts`;
          if (!targetTs.startsWith(`${srcDir}/`)) {
            addViolation({
              pkg: pkgName,
              file: relFile,
              line: imp.line,
              rule: 'no-package-escape',
              message: `Relative import "${spec}" escapes packages/${pkgName}/src boundary.`,
            });
          } else {
            fileGraph.get(filePath)!.add(targetTs);
          }
          continue;
        }

        if (policy.forbidNodeApis && (spec.startsWith('node:') || NODE_BUILTINS.has(spec))) {
          addViolation({
            pkg: pkgName,
            file: relFile,
            line: imp.line,
            rule: 'no-node-builtins',
            message: `Node built-in module "${spec}" is forbidden in core packages.`,
          });
          continue;
        }

        if (spec.startsWith('@accesskit/')) {
          if (spec.split('/').length > 2) {
            addViolation({
              pkg: pkgName,
              file: relFile,
              line: imp.line,
              rule: 'no-internal-or-testing-subpath',
              message: `Subpath import "${spec}" is forbidden in production src/.`,
            });
            continue;
          }
          if (spec === policy.fullName) {
            addViolation({
              pkg: pkgName,
              file: relFile,
              line: imp.line,
              rule: 'no-self-package-import',
              message: `Self package import "${spec}" is forbidden.`,
            });
            continue;
          }
          pkgGraph.get(policy.fullName)!.add(spec);
          if (!policy.allowedWorkspaceDeps.includes(spec)) {
            addViolation({
              pkg: pkgName,
              file: relFile,
              line: imp.line,
              rule: 'layer-violation',
              message: `"${policy.fullName}" is not allowed to import "${spec}".`,
            });
          }
          continue;
        }

        const allowedRuntime = matchesPattern(spec, policy.allowedRuntimeExternal);
        const allowedTypeOnly = matchesPattern(spec, policy.allowedTypeOnlyExternal);
        if (imp.isTypeOnly) {
          if (!allowedRuntime && !allowedTypeOnly) {
            addViolation({
              pkg: pkgName,
              file: relFile,
              line: imp.line,
              rule: 'forbidden-external-import',
              message: `External type import "${spec}" is not allowed in "${policy.fullName}".`,
            });
          }
        } else if (!allowedRuntime) {
          addViolation({
            pkg: pkgName,
            file: relFile,
            line: imp.line,
            rule: allowedTypeOnly ? 'peer-must-be-type-only' : 'forbidden-external-import',
            message: `Runtime import "${spec}" is forbidden in "${policy.fullName}".`,
          });
        }
      }
    }

    for (const cycle of detectCycles(fileGraph)) {
      addViolation({
        pkg: pkgName,
        file: relative(ROOT, cycle[0]!),
        line: 1,
        rule: 'no-intra-package-cycle',
        message: `Circular import detected: ${cycle.map((p) => relative(srcDir, p)).join(' -> ')}`,
      });
    }
  }

  for (const cycle of detectCycles(pkgGraph)) {
    addViolation({
      pkg: 'workspace',
      file: 'packages/*',
      line: 1,
      rule: 'no-workspace-cycle',
      message: `Circular package dependency detected: ${cycle.join(' -> ')}`,
    });
  }

  if (violations.length > 0) {
    console.error(`\n[check-boundaries] FAILED with ${violations.length} violation(s):\n`);
    for (const v of violations) {
      console.error(`  ✗ [${v.rule}] ${v.file}:${v.line}\n    ${v.message}`);
    }
    process.exit(1);
  }
  console.log(`[check-boundaries] PASSED: verified ${pkgNames.length} packages (0 cycles, 0 layer violations, 0 Node API leaks).`);
}

main();
