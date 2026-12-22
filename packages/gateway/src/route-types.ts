// Shared declaration types. Neither authentication nor registration imports the entry point.
import type { GatewayMethod, QueryRule } from './route.js';
import type { JsonValue } from './json.js';

/** The statuses a handler may answer with. */
export type AnswerStatus = 200 | 201 | 400 | 403 | 404 | 409 | 412 | 422 | 428 | 503;

export type AuthResult<P> =
  | { readonly status: 'authenticated'; readonly principal: P }
  | { readonly status: 'rejected' }
  | { readonly status: 'unavailable' };

export interface RouteInput<P> {
  readonly principal: P;
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  /** The parsed JSON body of a JSON route; undefined for a route without a body. */
  readonly body: JsonValue | undefined;
  /** Aborts at the deadline or when the client goes away; the answer is then discarded. */
  readonly signal: AbortSignal;
  /** Recheck before committing when synchronous work can delay the timer. */
  readonly deadlineExpired?: () => boolean;
  readonly correlationId: string;
}

/**
 * An answer: a JSON value or JSON bytes. `etag`, if the key is present, must be 1 to 256 visible ASCII characters
 * other than '"', and the status 200 or 201 (else 500); it is sent as a strong ETag: "<etag>". The gateway never reads
 * If-Match or If-None-Match (DOC-10 (b)).
 */
export type RouteAnswer =
  | { readonly status: AnswerStatus; readonly body: JsonValue; readonly etag?: string }
  | { readonly status: AnswerStatus; readonly bytes: Uint8Array; readonly etag?: string };

// Nominal at compile time, identity checked by the private registry at runtime.
// A copied or handwritten handler is not a registered route.
declare class RegisteredRoute { private readonly registration: void }
export interface GatewayRoute<P> extends RegisteredRoute, RouteDefinition<P> {}

export interface RouteDefinition<P> {
  readonly method: GatewayMethod;
  /** Fixed segments and ":name" segments, e.g. "/v1/tickets/:id". */
  readonly path: string;
  /** "none" (the default; required for GET and DELETE) or "json". */
  readonly body?: 'none' | 'json';
  /** The query keys this route accepts. Any other key is 400. */
  readonly query?: Readonly<Record<string, QueryRule>>;
  handle(input: RouteInput<P>): Promise<RouteAnswer>;
}
