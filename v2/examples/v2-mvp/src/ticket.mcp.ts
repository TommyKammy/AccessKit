import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { err } from '@accesskit/contract';
import { Type } from '@sinclair/typebox';
import { ticketRunner, type TicketHost } from './ticket.session.js';
import {
  AccessKitMcpAdapter,
  type McpTokenResolver,
} from '@accesskit/adapter-mcp';
import { TicketContract } from './ticket.contract.js';
import { ticketArrayFilters } from './ticket.protect.js';
import { decodeTicketCursor, loadTicketPage, loadTicketWithComments } from './ticket.routes.js';

const TicketGetContextInputSchema = Type.Object(
  {
    ticketId: Type.Optional(Type.String({ minLength: 36, maxLength: 36 })),
    status: Type.Optional(
      Type.Union([
        Type.Literal('open'),
        Type.Literal('in_progress'),
        Type.Literal('resolved'),
        Type.Literal('closed'),
      ]),
    ),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  },
  { additionalProperties: false },
);

export function createV2TicketMcpServer(deps: TicketHost & {
  readonly resolveToken?: McpTokenResolver;
  readonly requireDelegation?: boolean;
}): { readonly server: Server; readonly adapter: AccessKitMcpAdapter } {
  const run = ticketRunner(deps);
  const server = new Server(
    { name: 'accesskit-v2-tickets-mcp', version: '2.0.0-mvp' },
    { capabilities: { tools: {} } },
  );

  const adapter = new AccessKitMcpAdapter(deps.jwtFactory, {
    resolveToken: deps.resolveToken,
    requireDelegation: deps.requireDelegation ?? true,
  });

  adapter.registerTool({
    name: 'tickets.get_context',
    description:
      'Retrieve authorized, PII-protected ticket details or a bounded list of tickets for AI assistant context.',
    inputSchema: TicketGetContextInputSchema,
    handler: async ({ ctx, input, signal }) => {
      const { ticketId } = input;
      const cursor = input.cursor === undefined ? undefined : decodeTicketCursor(input.cursor);
      if (input.cursor !== undefined && !cursor) {
        return err({
          code: 'VALIDATION_FAILED', publicMessage: 'Invalid cursor',
          httpStatus: 400, reasonTag: 'mcp.invalid_cursor',
        });
      }
      if (ticketId) {
        return run(ctx, signal, (session) => session.enforcer.enforceRead({
          ctx,
          contract: TicketContract,
          action: 'ticket:mcp_get_context',
          resourceId: ticketId,
          signal,
          arrayItemFilters: ticketArrayFilters,
          loadRecord: () => session.load((db) => loadTicketWithComments(db, ctx.tenantId, ticketId)),
        }));
      }

      return run(ctx, signal, (session) => session.enforcer.enforceList({
        ctx,
        contract: TicketContract,
        action: 'ticket:mcp_list_context',
        tableAlias: 't',
        requestedLimit: input.limit,
        signal,
        arrayItemFilters: ticketArrayFilters,
        loadPage: ({ sqlWhere, limit }) =>
          session.load((db) => loadTicketPage(db, {
            tenantId: ctx.tenantId,
            sqlWhere,
            limit,
            statusFilter: input.status,
            cursor,
          })),
      }));
    },
  });

  adapter.attachToServer(server);
  return { server, adapter };
}
