import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Type } from '@sinclair/typebox';
import { akField, defineResourceContract } from '@accesskit/contract';
import { TicketContract } from '../../examples/v2-mvp/src/ticket.contract.js';

// Only the contract varies. The storage projection and the policy version stay fixed.
export const ExtendedTicketContract = defineResourceContract({
  ...TicketContract,
  readSchema: Type.Object({
    ...TicketContract.readSchema.properties,
    compliance_hold_code: akField(Type.Union([Type.String(), Type.Null()]), {
      sensitivity: 'RESTRICTED', mask: 'remove', auditAccess: true, writable: true,
    }),
  }, { additionalProperties: false }),
});

// A separate ESM graph lets the real registrar and both adapters import the same
// contract at startup, without mutating the normal app or adding runtime switches.
export async function loadExtendedTicketApp() {
  const root = join(import.meta.dirname, '../../examples/v2-mvp');
  const copy = mkdtempSync(join(root, '.propagation-'));
  try {
    cpSync(join(root, 'src'), copy, { recursive: true });
    writeFileSync(join(copy, 'ticket.contract.ts'),
      `export { ExtendedTicketContract as TicketContract } from '${import.meta.url}';\n`);
    const moduleUrl = (name: string) => pathToFileURL(join(copy, 'ticket.' + name + '.ts')).href;
    const policy: typeof import('../../examples/v2-mvp/src/ticket.policy.js') = await import(moduleUrl('policy'));
    const http: typeof import('../../examples/v2-mvp/src/ticket.routes.js') = await import(moduleUrl('routes'));
    const mcp: typeof import('../../examples/v2-mvp/src/ticket.mcp.js') = await import(moduleUrl('mcp'));
    return { ...policy, ...http, ...mcp, TicketContract: ExtendedTicketContract };
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}
