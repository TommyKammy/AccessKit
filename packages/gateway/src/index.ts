/**
 * @accesskit/gateway (G1-02b, ADR-059): the limited-API gateway. G1-02c: Bearer authentication
 * (createBearerAuthenticator, bearer.ts, ADR-059 §7) and the limit on concurrent requests (§4).
 *
 * createGateway({ routes, authenticate, log?, limits? }) returns { fetch(Request): Promise<Response> }.
 * Hono (pinned) dispatches the fixed routes; no Hono type leaves this package (ADR-059 §1). Everything
 * that decides whether a request reaches a handler happens here, in this order:
 *
 *   1. The URL: at most maxUrlBytes of path and query (414), no fragment (400); the path must be canonical, checked
 *      undecoded (404); some route must match it (404); the method must be one registered for that
 *      path (405 with Allow; HEAD and OPTIONS too, so Hono never runs a GET handler for a HEAD).
 *   2. Concurrency: at most maxConcurrent requests past step 1 at once (503 at once past it, nothing
 *      runs). A request holds its place until its answer is made and every host function it started
 *      (authenticate, the handler) has settled: a handler that ignores its signal still counts.
 *   3. Hono dispatches to the route's handler (its own path matching must agree, or 500).
 *   4. The request's deadline starts (deadlineMs, and the client going away): authentication, the
 *      body and the handler all run within it (503 when it passes). Its timer is cleared once the
 *      answer is made (G1-02e), so a request that ends early leaves no timer behind.
 *   5. authenticate(headers, signal): rejected is 401 with WWW-Authenticate: Bearer, unavailable 503.
 *   6. The query: declared keys only, each once, strictly percent-decoded (400).
 *   7. Content-Encoding: none accepted (415). A route without a body refuses a body (400). A JSON
 *      route takes application/json (charset utf-8 only; 415), a declared Content-Length within
 *      maxBodyBytes (413), the read bytes and chunks within their limits (413), and strict JSON:
 *      fatal UTF-8, no duplicate key, depth and values within limits, JSON.parse (400).
 *   8. The handler's answer: a status from ANSWER_STATUSES with a JSON value (or JSON bytes), within
 *      maxResponseBytes, or 500. Bytes are measured before they are copied or decoded (G1-02e). A 200 or
 *      201 may carry an etag (1 to 256 of %x21 / %x23-7E), sent as ETag: "<etag>" (DOC-10 (b)). The gateway writes the
 *      body and every header itself.
 *
 * Errors are {"code", "correlationId"} only: no exception text, path, token or body (INV-14). The codes
 * are the reference host's (DOC-10 (d)). The host's log, if given, receives a closed kind and the
 * route's registered pattern only.
 *
 * The strict JSON check is also exported on its own, as @accesskit/gateway/json (DOC-10 (c)).
 *
 * G1-03c (ADR-060 §2, §6):
 *   - Every route must carry the mark of @accesskit/gateway/route (markRoute), which only the
 *     stage-composing layer (@accesskit/facade) applies; an unmarked route is a TypeError at construction.
 *   - The optional `metrics` port gets one counter per answer, after the answer is made:
 *     gateway_answer { route, status }, the route's registered pattern (or "unmatched" before a route
 *     is known) and the status as a string. No ID, path or value; a port that throws or rejects changes
 *     nothing.
 */
import { Hono } from 'hono';
import { readBody } from './body.js';
import { parseStrictJson, type JsonValue } from './json.js';
import { isMarked, takeSealedLength } from './mark.js';
import {
  METHODS,
  QUERY_KEY,
  canonicalSegments,
  compilePath,
  matchParts,
  overlap,
  parseQuery,
  type GatewayMethod,
  type Part,
  type QueryRule,
} from './route.js';

export type { GatewayMethod, JsonValue, QueryRule };
export { METHODS };
export { bearerToken, createBearerAuthenticator } from './bearer.js';
export type { BearerAuthenticator, BearerOptions, VerifiedIdentity } from './bearer.js';

export interface GatewayLimits {
  /** Path and query of the request target, in bytes (414 past it). */
  readonly maxUrlBytes: number;
  /** A request body, declared or read (413 past it). */
  readonly maxBodyBytes: number;
  /** Chunks read from a request body (413 past it). */
  readonly maxBodyChunks: number;
  /** An answer's body (500 past it). */
  readonly maxResponseBytes: number;
  /** From dispatch to the handler's answer (503 past it). */
  readonly deadlineMs: number;
  /** Depth of a JSON request body (04 §5). */
  readonly maxDepth: number;
  /** Values in a JSON request body (04 §5). */
  readonly maxNodes: number;
  /** Requests past routing at once, until their host functions settle (503 past it). */
  readonly maxConcurrent: number;
}

export const GATEWAY_LIMITS: GatewayLimits = Object.freeze({
  maxUrlBytes: 2048,
  maxBodyBytes: 1024 * 1024,
  maxBodyChunks: 4096,
  maxResponseBytes: 1024 * 1024,
  deadlineMs: 5000,
  maxDepth: 16,
  maxNodes: 10000,
  maxConcurrent: 64,
});

const LIMIT_RANGES: { readonly [K in keyof GatewayLimits]: readonly [number, number] } = Object.freeze({
  maxUrlBytes: [256, 8192],
  maxBodyBytes: [1024, 16 * 1024 * 1024],
  maxBodyChunks: [1, 1024 * 1024],
  maxResponseBytes: [1024, 16 * 1024 * 1024],
  deadlineMs: [100, 60000],
  maxDepth: [1, 64],
  maxNodes: [1, 1000000],
  maxConcurrent: [1, 65536],
});

/** The closed error codes, by status. */
export const ERROR_CODES: {
  readonly 400: 'bad_request';
  readonly 401: 'unauthenticated';
  readonly 404: 'not_found';
  readonly 405: 'method_not_allowed';
  readonly 413: 'payload_too_large';
  readonly 414: 'uri_too_long';
  readonly 415: 'unsupported_media_type';
  readonly 500: 'internal_error';
  readonly 503: 'unavailable';
} = Object.freeze({
  400: 'bad_request',
  401: 'unauthenticated',
  404: 'not_found',
  405: 'method_not_allowed',
  413: 'payload_too_large',
  414: 'uri_too_long',
  415: 'unsupported_media_type',
  500: 'internal_error',
  503: 'unavailable',
} as const);
type ErrorStatus = keyof typeof ERROR_CODES;

/** The statuses a handler may answer with. */
export type AnswerStatus = 200 | 201 | 400 | 403 | 404 | 409 | 412 | 422 | 428 | 503;
export const ANSWER_STATUSES: readonly AnswerStatus[] = Object.freeze([200, 201, 400, 403, 404, 409, 412, 422, 428, 503] as const);

/** What the host's log may receive: a closed kind and the route's registered pattern. */
export type GatewayEventKind = 'authenticate_error' | 'handler_error' | 'answer_invalid' | 'routing_mismatch';
export const GATEWAY_EVENT_KINDS: readonly GatewayEventKind[] = Object.freeze(['authenticate_error', 'handler_error', 'answer_invalid', 'routing_mismatch'] as const);
export interface GatewayEvent {
  readonly kind: GatewayEventKind;
  /** "METHOD /registered/:pattern", never the request's own path. */
  readonly route: string;
}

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

/**
 * An answer's etag: 1 to 256 visible ASCII characters other than '"' (RFC 9110 etagc, DOC-10 (b)). Not
 * exported: a shared RegExp could be changed by its holder (RegExp.prototype.compile).
 */
const ETAG_VALUE = /^[\x21\x23-\x7e]{1,256}$/;
const ETAG_STATUSES: readonly AnswerStatus[] = Object.freeze([200, 201] as const);

export interface GatewayRoute<P> {
  readonly method: GatewayMethod;
  /** Fixed segments and ":name" segments, e.g. "/v1/tickets/:id". */
  readonly path: string;
  /** "none" (the default; required for GET and DELETE) or "json". */
  readonly body?: 'none' | 'json';
  /** The query keys this route accepts. Any other key is 400. */
  readonly query?: Readonly<Record<string, QueryRule>>;
  handle(input: RouteInput<P>): Promise<RouteAnswer>;
}

/** The route label of an answer made before any route matched (bad URL, 404, 405, 414). */
export const UNMATCHED_ROUTE = 'unmatched';

/** The labels of gateway_answer: the registered pattern ("METHOD /path/:param") or UNMATCHED_ROUTE, and the status. */
export interface GatewayAnswerLabels {
  readonly route: string;
  readonly status: string;
}

/**
 * The metrics hook (ADR-060 §6, DOC-09 M-2(3)): the shape of ADR-018's MetricsPort, declared here so the
 * gateway imports no authorization package. Called once per answer, after it is made.
 */
export interface GatewayMetricsPort {
  increment(name: 'gateway_answer', labels: GatewayAnswerLabels): unknown;
}

export interface GatewayOptions<P> {
  /** Host monotonic milliseconds for synchronous deadline checks in addition to the timer. */
  readonly monotonicNow?: () => number;
  /** Routes built by @accesskit/facade (marked by @accesskit/gateway/route); any other is a TypeError. */
  readonly routes: readonly GatewayRoute<P>[];
  /** Every route authenticates first; it sees the request's headers only. */
  authenticate(headers: Headers, signal: AbortSignal): Promise<AuthResult<P>>;
  log?(event: GatewayEvent): void;
  readonly limits?: Partial<GatewayLimits>;
  readonly metrics?: GatewayMetricsPort;
}

export interface Gateway {
  fetch(request: Request): Promise<Response>;
}

interface Compiled<P> {
  readonly method: GatewayMethod;
  readonly pattern: string;
  readonly parts: readonly Part[];
  readonly body: 'none' | 'json';
  readonly query: Readonly<Record<string, QueryRule>>;
  readonly handle: GatewayRoute<P>['handle'];
  readonly registered: object;
  readonly name: string;
}

interface Pending {
  readonly route: number;
  readonly params: Readonly<Record<string, string>>;
  readonly search: string;
  readonly correlationId: string;
  /** The request's place among maxConcurrent. */
  readonly place: Place;
}

/**
 * A request's place: given back once its answer is made (`answered`) and no host function it started
 * is still running. Both are counted synchronously, so a request whose host functions have all settled
 * gives its place back before its fetch resolves; one still running gives it back when it settles.
 */
interface Place {
  running: number;
  answered: boolean;
  readonly leave: () => void;
}

const JSON_TYPE = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
const LENGTH = /^[0-9]{1,16}$/;
const ABORTED = Symbol('aborted');

const isFn = (v: unknown): v is (...a: never[]) => unknown => typeof v === 'function';
const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const exactKeys = (v: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));

function compileLimits(given: unknown): GatewayLimits {
  if (given === undefined) return GATEWAY_LIMITS;
  if (!isPlain(given)) throw new TypeError('limits must be a plain object');
  const out: Record<string, number> = { ...GATEWAY_LIMITS };
  for (const [key, value] of Object.entries(given)) {
    if (!Object.hasOwn(LIMIT_RANGES, key)) throw new TypeError(`limits.${key} is not a limit`);
    const [min, max] = LIMIT_RANGES[key as keyof GatewayLimits];
    if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
      throw new TypeError(`limits.${key} must be an integer from ${min} to ${max}`);
    }
    out[key] = value as number;
  }
  return Object.freeze(out) as unknown as GatewayLimits;
}

function compileQuery(pattern: string, given: unknown): Readonly<Record<string, QueryRule>> {
  if (given === undefined) return Object.freeze({});
  if (!isPlain(given)) throw new TypeError(`route ${pattern}: query must be a plain object`);
  const out: Record<string, QueryRule> = {};
  for (const [key, rule] of Object.entries(given)) {
    if (!QUERY_KEY.test(key)) throw new TypeError(`route ${pattern}: query key ${JSON.stringify(key)} is not allowed`);
    if (!isPlain(rule) || !exactKeys(rule, ['maxLength']) || !Number.isInteger(rule.maxLength)
      || (rule.maxLength as number) < 1 || (rule.maxLength as number) > 8192) {
      throw new TypeError(`route ${pattern}: query.${key} must be { maxLength: 1 to 8192 }`);
    }
    out[key] = Object.freeze({ maxLength: rule.maxLength as number });
  }
  return Object.freeze(out);
}

function compileRoutes<P>(given: unknown): readonly Compiled<P>[] {
  if (!Array.isArray(given) || given.length < 1 || given.length > 256) throw new TypeError('routes must be an array of 1 to 256 routes');
  const routes = given.map((r: unknown): Compiled<P> => {
    if (!isPlain(r)) throw new TypeError('a route must be a plain object');
    // ADR-060 §2: only a route the stage-composing layer built (and marked) is registered.
    if (!isMarked(r)) throw new TypeError('a route must be built by @accesskit/facade (it carries no mark of @accesskit/gateway/route)');
    const method = r.method;
    if (typeof method !== 'string' || !(METHODS as readonly string[]).includes(method)) throw new TypeError(`a route's method must be one of ${METHODS.join(', ')}`);
    const parts = compilePath(r.path);
    const pattern = r.path as string;
    const body = r.body ?? 'none';
    if (body !== 'none' && body !== 'json') throw new TypeError(`route ${method} ${pattern}: body must be "none" or "json"`);
    if (body === 'json' && (method === 'GET' || method === 'DELETE')) throw new TypeError(`route ${method} ${pattern}: ${method} takes no body`);
    if (!isFn(r.handle)) throw new TypeError(`route ${method} ${pattern}: handle must be a function`);
    return Object.freeze({
      method: method as GatewayMethod, pattern, parts, body, query: compileQuery(pattern, r.query),
      registered: r, handle: r.handle as GatewayRoute<P>['handle'], name: `${method} ${pattern}`,
    });
  });
  for (let i = 0; i < routes.length; i++) {
    for (let j = i + 1; j < routes.length; j++) {
      const a = routes[i]!;
      const b = routes[j]!;
      if (a.pattern === b.pattern && a.method === b.method) throw new TypeError(`route ${a.name} is registered twice`);
      if (overlap(a.parts, b.parts)) throw new TypeError(`routes ${a.pattern} and ${b.pattern} can match the same path`);
    }
  }
  return Object.freeze(routes);
}

/** 16 random bytes, base64url (22 characters). */
function newCorrelationId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const encoder = new TextEncoder();

function respond(status: number, bytes: Uint8Array<ArrayBuffer>, extra: Readonly<Record<string, string>> = {}): Response {
  return new Response(bytes, {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(bytes.byteLength),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...extra,
    },
  });
}

/**
 * G1-03d: an answer made while the request's body may be unread (refused by its headers, too large,
 * malformed, or the deadline while reading) closes the connection, so the rest of the body is neither
 * read nor kept waiting for (the reference host's rule, PR #22 review).
 */
const CLOSE: Readonly<Record<string, string>> = Object.freeze({ connection: 'close' });

/**
 * RV-08 (DOC-17 R-11): whether the request may still carry a body nobody read. Any answer made then
 * closes the connection too (fetch below), not only the body checks' answers: a request refused
 * before its body is read (400 or 414 on its target, 404, 405, 503 at the limit, 401, 503 or 500
 * from authentication, 400 on its query) would otherwise leave the body on a kept-alive connection.
 * A body the gateway read (the stream disturbed) is not left over.
 */
function bodyLeft(request: Request): boolean {
  if (request.bodyUsed) return false;
  if (request.body !== null) return true;
  const length = request.headers.get('content-length');
  return request.headers.get('transfer-encoding') !== null || (length !== null && length.trim() !== '0');
}

function failure(status: ErrorStatus, correlationId: string, extra?: Readonly<Record<string, string>>): Response {
  return respond(status, encoder.encode(JSON.stringify({ code: ERROR_CODES[status], correlationId })), extra);
}

/**
 * The promise's outcome, or ABORTED as a rejection once the signal aborts. Sync throws become
 * rejections. The host function counts as running in its request's place until it settles, aborted or
 * not; it stops counting before its outcome is passed on.
 */
function within<T>(run: () => Promise<T>, signal: AbortSignal, place: Place): Promise<T> {
  if (signal.aborted) return Promise.reject(ABORTED);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(ABORTED);
    signal.addEventListener('abort', onAbort, { once: true });
    place.running++;
    const settled = (): void => {
      signal.removeEventListener('abort', onAbort);
      place.running--;
      place.leave();
    };
    new Promise<T>((r) => r(run())).then(
      (v) => { settled(); resolve(v); },
      (e) => { settled(); reject(e); },
    );
  });
}

/**
 * True for a JSON value made of plain objects and plain arrays (neither with toJSON), strings, finite numbers, booleans and
 * null, at most 64 deep and 1,000,000 values (so a cycle ends the walk).
 */
function isJsonValue(value: unknown): boolean {
  const stack: [unknown, number][] = [[value, 1]];
  let nodes = 0;
  while (stack.length > 0) {
    const [v, depth] = stack.pop()!;
    if (depth > 64 || ++nodes > 1000000) return false;
    if (v === null || typeof v === 'string' || typeof v === 'boolean') continue;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) return false;
      continue;
    }
    if (Array.isArray(v)) {
      // A toJSON hook (own or inherited) would be called by JSON.stringify after this check.
      if (Object.getPrototypeOf(v) !== Array.prototype || 'toJSON' in v) return false;
      for (const c of v) stack.push([c, depth + 1]);
      continue;
    }
    if (!isPlain(v) || 'toJSON' in v) return false;
    for (const c of Object.values(v)) stack.push([c, depth + 1]);
  }
  return true;
}

interface Answer {
  readonly status: AnswerStatus;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly etag: string | undefined;
}

/**
 * The answer's status, body bytes and etag, or null if the answer is not one the gateway sends. The size
 * is checked before the body is encoded, copied or decoded (G1-02e): a JSON text has at least as many
 * UTF-8 bytes as UTF-16 code units, so a text longer than the limit is refused unencoded.
 */
function answerOf(answer: unknown, limits: GatewayLimits, registered: object): Answer | null {
  if (!isPlain(answer) || !(ANSWER_STATUSES as readonly unknown[]).includes(answer.status)) return null;
  const status = answer.status as AnswerStatus;
  const tagged = Object.hasOwn(answer, 'etag');
  const etag = answer.etag;
  if (tagged && (typeof etag !== 'string' || !ETAG_VALUE.test(etag) || !ETAG_STATUSES.includes(status))) return null;
  const keys = (k: string): readonly string[] => (tagged ? ['status', k, 'etag'] : ['status', k]);
  let bytes: Uint8Array<ArrayBuffer>;
  if (exactKeys(answer, keys('body'))) {
    if (!isJsonValue(answer.body)) return null;
    const text = JSON.stringify(answer.body);
    if (text.length > limits.maxResponseBytes) return null;
    bytes = encoder.encode(text);
  } else if (exactKeys(answer, keys('bytes'))) {
    // ADR-063: consume only an exact Facade-owned answer. A raw answer,
    // including a copy, still needs the full ADR-059 UTF-8 and JSON check.
    const length = status === 200 ? takeSealedLength(registered, answer) : undefined;
    if (length !== undefined && length > limits.maxResponseBytes) return null;
    const source = answer.bytes;
    if (!(source instanceof Uint8Array)) return null;
    if (source.byteLength > limits.maxResponseBytes) return null;
    if (length !== undefined && length !== source.byteLength) return null;
    bytes = new Uint8Array(source);
    if (length === undefined) {
      try {
        JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
      } catch {
        return null;
      }
    }
  } else return null;
  if (bytes.byteLength > limits.maxResponseBytes) return null;
  return { status, bytes, etag: tagged ? (etag as string) : undefined };
}

function authOf<P>(result: unknown): AuthResult<P> | null {
  if (!isPlain(result)) return null;
  if (result.status === 'authenticated' && exactKeys(result, ['status', 'principal']) && result.principal !== undefined) {
    return result as AuthResult<P>;
  }
  if ((result.status === 'rejected' || result.status === 'unavailable') && exactKeys(result, ['status'])) return result as AuthResult<P>;
  return null;
}

export function createGateway<P>(options: GatewayOptions<P>): Gateway {
  if (!isPlain(options)) throw new TypeError('options must be a plain object');
  const routes = compileRoutes<P>(options.routes);
  const authenticate = options.authenticate;
  if (!isFn(authenticate)) throw new TypeError('authenticate must be a function');
  const log = options.log;
  if (log !== undefined && !isFn(log)) throw new TypeError('log must be a function');
  const limits = compileLimits(options.limits);
  const clock = options.monotonicNow;
  if (clock !== undefined && !isFn(clock)) throw new TypeError('monotonicNow must be a function');
  const metrics = options.metrics;
  if (metrics !== undefined && (typeof metrics !== 'object' || metrics === null || !isFn(metrics.increment))) {
    throw new TypeError('metrics must be { increment(name, labels) }');
  }

  /** One gateway_answer per answer; the port never changes it (a throw or a rejection is ignored). */
  const count = (route: string, response: Response): Response => {
    if (metrics === undefined) return response;
    try {
      const r: unknown = metrics.increment('gateway_answer', Object.freeze({ route, status: String(response.status) }));
      if (typeof r === 'object' && r !== null && isFn((r as { then?: unknown }).then)) {
        (r as PromiseLike<unknown>).then(undefined, () => {});
      }
    } catch {
      // the port never changes an answer
    }
    return response;
  };

  const note = (kind: GatewayEventKind, route: string): void => {
    if (log === undefined) return;
    try {
      log(Object.freeze({ kind, route }));
    } catch {
      // the host's log never changes an answer
    }
  };

  const pending = new WeakMap<Request, Pending>();
  let active = 0;

  /**
   * The request's deadline is a timer cleared once the answer is made (G1-02e): a request that ends
   * before its deadline leaves no timer, and its signal never aborts afterwards.
   */
  async function run(route: Compiled<P>, request: Request, p: Pending): Promise<Response> {
    // The timer interrupts pending work. A monotonic check also catches a
    // writer releasing its queue in a microtask before the timer can run.
    let deadlineExpired: (() => boolean) | undefined;
    if (clock !== undefined) {
      let last: number;
      try { last = clock(); } catch { return failure(503, p.correlationId, CLOSE); }
      if (!Number.isFinite(last)) return failure(503, p.correlationId, CLOSE);
      const end = last + limits.deadlineMs;
      if (!Number.isFinite(end) || end <= last) return failure(503, p.correlationId, CLOSE);
      deadlineExpired = () => {
        try {
          const now = clock();
          if (Number.isFinite(now) && now >= last && now < end) {
            last = now;
            return false;
          }
        } catch { /* The deadline cannot be confirmed. */ }
        last = end;
        return true;
      };
    }
    const deadline = new AbortController();
    // G1-02d: the deadline's reason is a TimeoutError, so a handler can tell it from the client going
    // away (an AbortError): @accesskit/enforcement reports it as DEADLINE_EXCEEDED, not ABORTED.
    const timer = setTimeout(() => deadline.abort(new DOMException('The request deadline passed', 'TimeoutError')), limits.deadlineMs);
    try {
      const result = await steps(route, request, p, AbortSignal.any([request.signal, deadline.signal]), deadlineExpired);
      if (!deadlineExpired?.()) return result;
      return failure(503, p.correlationId, result.headers.get('connection') === 'close' ? CLOSE : undefined);
    } finally {
      clearTimeout(timer);
    }
  }

  async function steps(route: Compiled<P>, request: Request, p: Pending, signal: AbortSignal, deadlineExpired?: () => boolean): Promise<Response> {
    const id = p.correlationId;
    const headers = request.headers;

    let auth: AuthResult<P> | null;
    try {
      auth = authOf<P>(await within(() => authenticate(headers, signal), signal, p.place));
    } catch (e) {
      if (e === ABORTED) return failure(503, id);
      auth = null;
    }
    if (auth === null) {
      note('authenticate_error', route.name);
      return failure(500, id);
    }
    if (auth.status === 'rejected') return failure(401, id, { 'www-authenticate': 'Bearer' });
    if (auth.status === 'unavailable') return failure(503, id);

    const query = parseQuery(p.search, route.query);
    if (query === null) return failure(400, id);

    if (headers.get('content-encoding') !== null) return failure(415, id, CLOSE);
    const declared = headers.get('content-length');
    let body: JsonValue | undefined;
    if (route.body === 'none') {
      if (headers.get('transfer-encoding') !== null || (declared !== null && declared !== '0')) return failure(400, id, CLOSE);
      // The headers do not prove there is no body: a Request built by the host can carry one without
      // either header. Any byte of it is refused; an empty stream (an adapter's, for POST) is read.
      if (request.body !== null) {
        const read = await readBody(request.body, { maxBodyBytes: 0, maxBodyChunks: limits.maxBodyChunks }, signal);
        if (read.status === 'aborted') return failure(503, id, CLOSE);
        if (read.status !== 'ok') return failure(400, id, CLOSE);
      }
    } else {
      const type = headers.get('content-type');
      if (type === null || !JSON_TYPE.test(type.trim())) return failure(415, id, CLOSE);
      if (declared !== null) {
        if (!LENGTH.test(declared)) return failure(400, id, CLOSE);
        if (Number(declared) > limits.maxBodyBytes) return failure(413, id, CLOSE);
      }
      const read = await readBody(request.body, limits, signal);
      if (read.status === 'aborted') return failure(503, id, CLOSE);
      if (read.status === 'too_large') return failure(413, id, CLOSE);
      if (read.status === 'bad_body') return failure(400, id, CLOSE);
      const parsed = parseStrictJson(read.bytes, limits);
      if (parsed.status !== 'ok') return failure(400, id);
      body = parsed.value;
    }

    if (deadlineExpired?.()) return failure(503, id);
    const input: RouteInput<P> = Object.freeze({
      ...(deadlineExpired === undefined ? {} : { deadlineExpired }),
      principal: auth.principal, params: p.params, query: Object.freeze(query), body, signal, correlationId: id,
    });
    let answer: unknown;
    try {
      answer = await within(() => route.handle(input), signal, p.place);
    } catch (e) {
      if (e === ABORTED) return failure(503, id);
      note('handler_error', route.name);
      return failure(500, id);
    }
    const out = answerOf(answer, limits, route.registered);
    if (out === null) {
      note('answer_invalid', route.name);
      return failure(500, id);
    }
    return respond(out.status, out.bytes, out.etag === undefined ? {} : { etag: `"${out.etag}"` });
  }

  const app = new Hono({ strict: true, getPath: (request: Request) => new URL(request.url).pathname });
  routes.forEach((route, index) => {
    app.on(route.method, route.pattern, (c) => {
      const request = c.req.raw;
      const p = pending.get(request);
      pending.delete(request);
      if (p === undefined || p.route !== index) {
        note('routing_mismatch', route.name);
        return failure(500, p?.correlationId ?? newCorrelationId());
      }
      return run(route, request, p);
    });
  });
  app.notFound((c) => {
    const p = pending.get(c.req.raw);
    note('routing_mismatch', p === undefined ? '' : routes[p.route]!.name);
    return failure(500, p?.correlationId ?? newCorrelationId());
  });
  app.onError(() => failure(500, newCorrelationId()));

  /** The answer to one request; `matched` names its route once one is known (the gateway_answer label). */
  const answering = Object.freeze({
    async answer(request: Request, matched: (route: string) => void): Promise<Response> {
      const correlationId = newCorrelationId();
      let url: URL;
      try {
        url = new URL(request.url);
      } catch {
        return failure(400, correlationId);
      }
      if (url.pathname.length + url.search.length > limits.maxUrlBytes) return failure(414, correlationId);
      if (url.hash !== '') return failure(400, correlationId); // a request target has no fragment
      const segments = canonicalSegments(url.pathname);
      if (segments === null) return failure(404, correlationId);
      let params: Record<string, string> | null = null;
      const allowed: GatewayMethod[] = [];
      let index = -1;
      for (let i = 0; i < routes.length; i++) {
        const route = routes[i]!;
        const m = matchParts(route.parts, segments);
        if (m === null) continue;
        allowed.push(route.method);
        if (route.method === request.method) {
          index = i;
          params = m;
        }
      }
      if (allowed.length === 0) return failure(404, correlationId);
      if (index < 0 || params === null) return failure(405, correlationId, { allow: allowed.join(', ') });
      matched(routes[index]!.name);
      if (active >= limits.maxConcurrent) return failure(503, correlationId);
      active++;
      let left = false;
      const place: Place = {
        running: 0,
        answered: false,
        leave(): void {
          if (left || !place.answered || place.running > 0) return;
          left = true;
          active--;
        },
      };
      pending.set(request, Object.freeze({
        route: index, params: Object.freeze(params), search: url.search.slice(1), correlationId, place,
      }));
      try {
        return await app.fetch(request);
      } finally {
        pending.delete(request);
        // Every host function was started before the answer: the place is free now if they have all
        // settled, else when the last one does.
        place.answered = true;
        place.leave();
      }
    },
  });

  return Object.freeze({
    async fetch(request: Request): Promise<Response> {
      let name = UNMATCHED_ROUTE;
      const response = await answering.answer(request, (route) => { name = route; });
      if (bodyLeft(request)) {
        try {
          response.headers.set('connection', 'close');
        } catch {
          // headers that cannot change (never the gateway's own answers): answered as they are
        }
      }
      return count(name, response);
    },
  });
}
