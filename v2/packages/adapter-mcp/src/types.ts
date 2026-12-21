import type { Static, TObject } from '@sinclair/typebox';
import type { SecurityContext } from '@accesskit/contract';
import type { EnforceResult } from '@accesskit/enforce';

export interface McpCallExtra {
  readonly signal?: AbortSignal;
  readonly authInfo?: {
    readonly token?: string;
  };
  readonly requestId?: string | number;
  readonly sessionId?: string;
}

export type McpTokenResolver = (
  extra: McpCallExtra,
) => string | undefined | Promise<string | undefined>;

export interface McpAdapterOptions {
  readonly requireDelegation?: boolean;
  readonly resolveToken?: McpTokenResolver;
}

export interface AccessKitMcpToolDefinition<TInput extends TObject = TObject> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: TInput;
  readonly handler: (args: {
    readonly ctx: SecurityContext;
    readonly input: Static<TInput>;
    readonly signal?: AbortSignal;
  }) => Promise<EnforceResult>;
}
