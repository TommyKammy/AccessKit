import { Type } from '@sinclair/typebox';
import type { McpTokenResolver } from '@accesskit/adapter-mcp';
import type { createReferenceApp } from './app.js';
import { createV2TicketMcpServer } from './ticket.mcp.js';
import { ProjectContract } from './project.contract.js';
import { projectId, readProjects } from './project.routes.js';

export function createReferenceMcp(host: ReturnType<typeof createReferenceApp>, resolveToken: McpTokenResolver) {
  const mcp = createV2TicketMcpServer({ ...host, resolveToken, requireDelegation: true });
  const id = Type.String({ pattern: projectId.source, minLength: 36, maxLength: 36 });
  mcp.adapter.registerTool({
    name: 'projects.get_context',
    description: 'Read one visible project or a page of visible projects.',
    inputSchema: Type.Object({
      projectId: Type.Optional(id),
      cursor: Type.Optional(id),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: ProjectContract.channelDefaults.mcp.maxItemsPerCall })),
    }, { additionalProperties: false }),
    handler: ({ ctx, input, signal }) => readProjects(host, ctx, input, signal),
  });
  return mcp;
}
