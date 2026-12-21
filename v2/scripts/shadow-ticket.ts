import { Value } from '@sinclair/typebox/value';
import type { SecurityContext } from '@accesskit/contract';
import { CaslAuthzProvider } from '@accesskit/authz-casl';
import type { ShadowEvaluation, SqlQueryable } from '@accesskit/enforce';
import { JsonProtector, type DlpProvider } from '@accesskit/protect';
import { TicketContract as contract } from '../examples/v2-mvp/src/ticket.contract.js';
import { ticketPolicyRegistrar } from '../examples/v2-mvp/src/ticket.policy.js';
import { ticketArrayFilters } from '../examples/v2-mvp/src/ticket.protect.js';
import { loadTicketPage, loadTicketWithComments } from '../examples/v2-mvp/src/ticket.routes.js';

export type TicketOperation =
  | { kind: 'list'; limit: number; cursor?: { createdAt: string; id: string } }
  | { kind: 'read'; id: string }
  | { kind: 'patch'; id: string; body: Record<string, unknown> };

// Only a read-only snapshot and a request-local replay of the host's DLP results.
// No transaction runner, audit sink, mutation callback or outbound client.
export async function evaluateTicketShadow(db: SqlQueryable, ctx: SecurityContext, input: TicketOperation,
  replay: DlpProvider, signal: AbortSignal): Promise<ShadowEvaluation> {
  if (ctx.policyVersion !== contract.version || (ctx.channel === 'mcp' && !ctx.actor)) throw new Error('Context mismatch');
  const authz = new CaslAuthzProvider(ticketPolicyRegistrar);
  const abilities = authz.evaluate(ctx);
  const protector = new JsonProtector(replay);
  const options = { signal, arrayItemFilters: ticketArrayFilters };
  if (input.kind === 'list') {
    const max = contract.channelDefaults[ctx.channel].maxItemsPerCall;
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > max) throw new Error('Invalid page');
    const where = authz.compileListWhere(ctx, contract, { tableAlias: 't' }, abilities);
    if (!where.ok) throw new Error('Cannot evaluate page');
    const page = await loadTicketPage(db, { tenantId: ctx.tenantId, sqlWhere: where.value,
      limit: input.limit, cursor: input.cursor });
    const entries = [];
    for (const record of page.rows) {
      const directive = authz.authorizeRead(ctx, contract, record, abilities);
      if (!directive.ok) return directive;
      entries.push({ record, directive: directive.value });
    }
    return protector.protectList(contract, entries, page.nextCursor, max, options);
  }
  const row = await loadTicketWithComments(db, ctx.tenantId, input.id);
  if (!row) return { decision: 'deny' };
  if (input.kind === 'patch') {
    const fields = Object.keys(input.body).filter((key) => key !== contract.versionColumn);
    const allowed = Value.Check(contract.patchSchema, input.body) &&
      authz.authorizeWriteFields(ctx, contract, row, fields, abilities).ok &&
      row.version === input.body[contract.versionColumn];
    return { decision: allowed ? 'allow' : 'deny' };
  }
  const directive = authz.authorizeRead(ctx, contract, row, abilities);
  if (!directive.ok) return directive;
  return protector.protectRead(contract, row, directive.value, options);
}
