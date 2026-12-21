import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as baseline from '../../examples/baseline-casl/src/app.js';
import * as reference from '../../examples/v2-mvp/src/app.js';
import * as mcp from '../../examples/v2-mvp/src/project.mcp.js';

export async function comparisonApps(variant: 'initial' | 'current' | 'ticketExtended') {
  if (variant === 'current') return { ...baseline, ...reference, ...mcp };
  const copies: string[] = [];
  function copy(name: string) {
    const dir = join(import.meta.dirname, '../../examples', name);
    const dest = mkdtempSync(join(dir, '.d10-'));
    copies.push(dest);
    cpSync(join(dir, 'src'), dest, { recursive: true });
    return dest;
  }
  function change(file: string, from: string, to: string) {
    const src = readFileSync(file, 'utf8');
    assert.equal(src.split(from).length, 2);
    writeFileSync(file, src.replace(from, to));
  }
  try {
    const a = copy('baseline-casl'), d = copy('v2-mvp');
    if (variant === 'initial') {
      change(join(a, 'project.ts'), 'const billingRestricted = true;', 'const billingRestricted = false;');
      change(join(d, 'project.contract.ts'), "sensitivity: 'RESTRICTED'", "sensitivity: 'INTERNAL'");
    } else {
      change(join(a, 'helpers.ts'), "['internal_note'];", "['internal_note', 'compliance_hold_code'];");
      const source = new URL('./ticket-variant.ts', import.meta.url).href;
      writeFileSync(join(d, 'ticket.contract.ts'), `export { ExtendedTicketContract as TicketContract } from '${source}';\n`);
    }
    const load = (dir: string, file: string) => import(pathToFileURL(join(dir, file)).href);
    const first: typeof baseline = await load(a, 'app.ts');
    const second: typeof reference = await load(d, 'app.ts');
    const tools: typeof mcp = await load(d, 'project.mcp.ts');
    return { ...first, ...second, ...tools };
  } finally {
    for (const path of copies) rmSync(path, { recursive: true, force: true });
  }
}
