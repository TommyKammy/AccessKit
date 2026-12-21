import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

// Freeze the denominator. A new helper needs an explicit assignment before comparison.
const aHttp = ['app.ts', 'db.ts', 'helpers.ts', 'routes.ts', 'project.ts'];
const dHttp = ['app.ts', 'ticket.contract.ts', 'ticket.policy.ts', 'ticket.protect.ts',
  'ticket.routes.ts', 'ticket.session.ts', 'project.contract.ts', 'project.routes.ts'];
const dMcp = ['ticket.mcp.ts', 'project.mcp.ts'];
const outside = ['audit.delivery.ts'];

export function countLines(source: string) {
  return source.split('\n').filter((line) => {
    const s = line.trim();
    return s && !s.startsWith('//') && !s.startsWith('*');
  }).length;
}

// Count direct calls at route sites, including callbacks nested in a handler.
export function manualSites(file: string, source: string) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const names = new Set(['can', 'cannot', 'permits', 'permittedFieldsOf', 'buildTicketAbility', 'projectPolicy',
    'authorizeRead', 'authorizeWriteFields', 'compileListWhere', 'caslReadRulesToSql', 'projectAndMaskTicket',
    'project', 'maskEmail', 'maskPhoneLast4', 'applyStructuredMask', 'protectText', 'protectList',
    'protectRead', 'anonymizeText', 'insertAuditOutbox', 'record']);
  const sites: string[] = [];
  function visit(node: ts.Node, inRoute: boolean) {
    if (ts.isCallExpression(node)) {
      const target = node.expression.getText(tree);
      if (['app.get', 'app.patch', 'app.post', 'app.put', 'app.delete'].includes(target) ||
          target.endsWith('.registerTool')) inRoute = true;
      if (inRoute && (names.has(target.split('.').at(-1)!) ||
          node.arguments.some((arg) => ts.isPropertyAccessExpression(arg) && arg.name.text === 'project') ||
          (target.endsWith('.query') && /INSERT\s+INTO\s+audit_outbox/i.test(node.getText(tree))))) {
        sites.push(file + ':' + (tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1));
      }
    }
    ts.forEachChild(node, (child) => visit(child, inRoute));
  }
  visit(tree, file.endsWith('.routes.ts') || file.endsWith('.mcp.ts'));
  return sites;
}

export function measureScope(root: string) {
  function inventory(dir: string, files: string[]) {
    const path = join(root, 'examples', dir, 'src');
    const actual = readdirSync(path, { recursive: true, encoding: 'utf8' }).filter((file) => /\.[cm]?[jt]sx?$/.test(file));
    if (actual.length !== files.length || files.some((file) => !actual.includes(file))) return;
    const sources = new Map(files.map((file) => [file, readFileSync(join(path, file), 'utf8')]));
    const lines = Object.fromEntries(files.map((file) => [file, countLines(sources.get(file)!)]));
    if (Object.values(lines).some((n) => !n)) return;
    const sites = files.flatMap((file) => manualSites(file, sources.get(file)!));
    return { lines, sites, sources };
  }
  const a = inventory('baseline-casl', aHttp);
  const d = inventory('v2-mvp', [...dHttp, ...dMcp, ...outside]);
  if (!a || !d) return;
  const session = d.sources.get('ticket.session.ts')!.split('export type Phase =');
  if (session.length !== 2) return;
  const optional = d.lines['ticket.session.ts']! - countLines(session[0]!);
  const sum = (lines: Record<string, number>, files: string[]) =>
    files.reduce((acc, file) => acc + lines[file]!, 0);
  const full = sum(d.lines, dHttp);
  return {
    A: { files: a.lines, http: sum(a.lines, aHttp), manual: a.sites },
    D: { files: d.lines, http: full - optional, withFreshness: full, mcp: sum(d.lines, dMcp),
      delivery: sum(d.lines, outside), manual: d.sites },
  };
}
