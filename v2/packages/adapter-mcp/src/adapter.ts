import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import type { TObject } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import {
  stripAkMeta,
  type JwtContextFactory,
  type SecurityError,
} from '@accesskit/contract';
import { decodeSealedJsonUtf8 } from '@accesskit/protect';
import type {
  AccessKitMcpToolDefinition,
  McpAdapterOptions,
  McpCallExtra,
  McpTokenResolver,
} from './types.js';

interface RegisteredTool {
  readonly def: AccessKitMcpToolDefinition<TObject>;
  readonly publicDescriptor: Tool;
}

const defaultTokenResolver: McpTokenResolver = (extra) => extra.authInfo?.token;

export class AccessKitMcpAdapter {
  private readonly tools = new Map<string, RegisteredTool>();
  private readonly requireDelegation: boolean;
  private readonly resolveToken: McpTokenResolver;

  constructor(
    private readonly jwtFactory: JwtContextFactory,
    options: McpAdapterOptions = {},
  ) {
    this.requireDelegation = options.requireDelegation ?? true;
    this.resolveToken = options.resolveToken ?? defaultTokenResolver;
  }

  registerTool<TInput extends TObject>(tool: AccessKitMcpToolDefinition<TInput>): this {
    if (this.tools.has(tool.name)) {
      throw new Error(`Duplicate MCP tool name: ${tool.name}`);
    }
    if (tool.inputSchema.additionalProperties !== false) {
      throw new Error(
        `MCP tool "${tool.name}" inputSchema must set additionalProperties: false to block argument smuggling.`,
      );
    }

    const strippedSchema = stripAkMeta(tool.inputSchema) as Tool['inputSchema'];

    this.tools.set(tool.name, {
      def: tool as unknown as AccessKitMcpToolDefinition<TObject>,
      publicDescriptor: {
        name: tool.name,
        description: tool.description,
        inputSchema: strippedSchema,
      },
    });
    return this;
  }

  attachToServer(server: Server): void {
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [...this.tools.values()].map((t) => t.publicDescriptor),
    }));

    server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
      this.handleCallTool(
        request.params.name,
        request.params.arguments ?? {},
        extra as McpCallExtra,
      ),
    );
  }

  async handleCallTool(
    toolName: string,
    rawArgs: unknown,
    extra: McpCallExtra = {},
  ): Promise<CallToolResult> {
    const registered = this.tools.get(toolName);
    if (!registered) {
      return toMcpErrorResult({
        code: 'VALIDATION_FAILED',
        publicMessage: 'Unknown tool.',
        httpStatus: 400,
        reasonTag: 'mcp.unknown_tool',
      });
    }

    const rawToken = await this.resolveToken(extra);
    const correlationFallback =
      extra.requestId !== undefined ? `mcp-${String(extra.requestId)}` : undefined;

    const ctxRes = await this.jwtFactory.fromBearerToken(
      rawToken,
      'mcp',
      correlationFallback,
    );
    if (!ctxRes.ok) {
      return toMcpErrorResult(ctxRes.error);
    }
    const ctx = ctxRes.value;

    if (this.requireDelegation && !ctx.actor) {
      return toMcpErrorResult({
        code: 'AUTH_INVALID_DELEGATION',
        publicMessage: 'Delegated actor token is required for MCP access.',
        httpStatus: 403,
        reasonTag: 'mcp.delegation_required',
      });
    }

    if (!Value.Check(registered.def.inputSchema, rawArgs)) {
      return toMcpErrorResult({
        code: 'VALIDATION_FAILED',
        publicMessage: 'Tool arguments failed schema validation.',
        httpStatus: 400,
        reasonTag: 'mcp.invalid_arguments',
      });
    }

    const enforceRes = await registered.def.handler({
      ctx,
      input: rawArgs as Record<string, unknown>,
      signal: extra.signal,
    });

    if (!enforceRes.ok) {
      return toMcpErrorResult(enforceRes.error);
    }

    const sealedText = decodeSealedJsonUtf8(enforceRes.value.bytes);
    const ev = enforceRes.value.evidence;

    return {
      content: [{ type: 'text', text: sealedText }],
      _meta: {
        accesskit: {
          channel: ctx.channel,
          policyVersion: ctx.policyVersion,
          dlpApplied: ev.dlpApplied,
          itemCount: ev.itemCount,
        },
      },
    };
  }
}

function toMcpErrorResult(error: SecurityError): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          code: error.code,
          message: error.publicMessage,
        }),
      },
    ],
  };
}
