/**
 * @accesskit-js/gateway/upstream (G1-03b, ADR-060 §4; 05 §1; acceptance G05 "許可先のみ", part of G04):
 * calling a registered upstream endpoint, and nothing else.
 *
 * createUpstream({ endpoints, fetch, credentials?, limits?, observe? }) returns { call(name, params, signal?) }.
 * The host injects fetch (globalThis.fetch is one): the package imports no network module, as the JWKS
 * fetch (G1-01c) and the audit sink (I1-07) do.
 *
 * - Where: only a registered endpoint, by its name. Each has a fixed origin (https:, or http: only when
 *   registered with `internal: true`), the method GET, a fixed path pattern ("/api/articles/:id", the
 *   gateway's own route rules) and the status table. The caller gives the path's parameters only, each
 *   one canonical path segment (unreserved characters, never "." or ".."); anything else makes no request
 *   (`not_found`, observed as `bad_param`). No query is sent.
 * - What is sent: Accept (the endpoint's content type), Accept-Encoding: identity, a fixed User-Agent,
 *   and the Authorization value the host's credentials(name) gives, if any. Nothing of the incoming
 *   request is forwarded. redirect: 'manual', so a redirect is a status like any other.
 * - What is taken: a status in the endpoint's table (anything else, 3xx included, is `bad_status`); no
 *   Content-Encoding but identity (refused before the body is read: fetch decodes gzip by itself, G1-03a
 *   §3); the endpoint's content type, with at most a UTF-8 charset; a declared Content-Length within
 *   maxBytes; the read bytes (after any decoding by fetch) and chunks within maxBytes and maxChunks,
 *   the reader cancelled past them; strict JSON (@accesskit-js/gateway/json: fatal UTF-8, no duplicate key,
 *   depth and values within limits).
 * - When: the earlier of the caller's signal and the endpoint's deadline (deadlineMs). The fetch, the
 *   credentials and every read race them, so a peer that ignores the abort is not waited for; its late
 *   Response is cancelled when it comes (G04). The deadline's timer is cleared when the call ends.
 * - The result is closed and the call never throws (only createUpstream does, for wrong options):
 *   ok with the value, not_found, unavailable with a closed reason, deadline (the endpoint's), aborted
 *   (the caller's signal, whatever its reason). A body is always read to the end or cancelled.
 * - observe, if given, gets the endpoint's name and a closed outcome only: no URL, parameter, body or
 *   error text (INV-14). Its exceptions are ignored.
 *
 * Read-only in v0.1 (06 S15): there is no other method. Checking where a name resolves (loopback,
 * metadata, private addresses) and the network's egress allow-list stay deployment requirements (05 §1).
 */
import { parseStrictJson, type JsonValue } from './json.js';
import { readBody } from './body.js';
import { canonicalSegments, compilePath, type Part } from './route.js';

export type { JsonValue };

/** Why an answer was not used. */
export type UnavailableReason = 'bad_status' | 'encoding' | 'bad_type' | 'too_large' | 'bad_json' | 'network' | 'credentials';
export const UNAVAILABLE_REASONS: readonly UnavailableReason[] = Object.freeze(['bad_status', 'encoding', 'bad_type', 'too_large', 'bad_json', 'network', 'credentials'] as const);

export type UpstreamResult =
  | { readonly status: 'ok'; readonly value: JsonValue }
  | { readonly status: 'not_found' }
  | { readonly status: 'unavailable'; readonly reason: UnavailableReason }
  | { readonly status: 'deadline' }
  | { readonly status: 'aborted' };

/** What observe sees: the result's kind, the reason for unavailable, or bad_param (no request made). */
export type UpstreamOutcome = 'ok' | 'not_found' | 'deadline' | 'aborted' | 'bad_param' | UnavailableReason;

export interface UpstreamLimits {
  /** The endpoint's deadline for the whole call (fetch, credentials and body). */
  readonly deadlineMs: number;
  /** The body, declared or read (after fetch's own decoding). */
  readonly maxBytes: number;
  /** Chunks of the body. */
  readonly maxChunks: number;
  /** JSON depth and values, as @accesskit-js/gateway/json counts them. */
  readonly maxDepth: number;
  readonly maxNodes: number;
}

export const UPSTREAM_LIMITS: UpstreamLimits = Object.freeze({
  deadlineMs: 5000,
  maxBytes: 1024 * 1024,
  maxChunks: 4096,
  maxDepth: 32,
  maxNodes: 100000,
});

const LIMIT_RANGES: { readonly [K in keyof UpstreamLimits]: readonly [number, number] } = Object.freeze({
  deadlineMs: [100, 60000],
  maxBytes: [1024, 16 * 1024 * 1024],
  maxChunks: [1, 1024 * 1024],
  maxDepth: [1, 64],
  maxNodes: [1, 1000000],
});

/** How an answer's status is taken. */
export type StatusMeaning = 'ok' | 'not_found';

export interface UpstreamEndpoint {
  /** "https://host[:port]" exactly as URL writes an origin: no path, query, user or trailing slash. */
  readonly origin: string;
  /** Required (true) for an http: origin; it says the peer is inside the deployment's network. */
  readonly internal?: boolean;
  /** GET only (v0.1 is read-only). May be left out. */
  readonly method?: 'GET';
  /** A fixed pattern with :name parameters, under the gateway's route rules. */
  readonly path: string;
  /** "application/json" or another "…/…+json" type, in lower case. */
  readonly contentType: string;
  /** Status codes (as strings) and how each is taken. ok: 200 to 299 but 204 and 205; not_found: 404, 410. */
  readonly statuses: Readonly<Record<string, StatusMeaning>>;
  /** This endpoint's limits, over createUpstream's. */
  readonly limits?: Partial<UpstreamLimits>;
}

/** The request this module makes. */
export interface UpstreamRequestInit {
  readonly method: 'GET';
  readonly headers: Readonly<Record<string, string>>;
  readonly redirect: 'manual';
  readonly signal: AbortSignal;
}
/** A fetch function (globalThis.fetch is one). */
export type UpstreamFetch = (url: string, init: UpstreamRequestInit) => Promise<Response>;

export interface UpstreamEvent {
  readonly endpoint: string;
  readonly outcome: UpstreamOutcome;
}

export interface UpstreamOptions {
  readonly endpoints: Readonly<Record<string, UpstreamEndpoint>>;
  readonly fetch: UpstreamFetch;
  /**
   * The Authorization value for an endpoint, or undefined for none. Called once per request made, by
   * name only. A throw or a value that is not a header value is `unavailable` (`credentials`).
   */
  readonly credentials?: (endpoint: string) => string | undefined | Promise<string | undefined>;
  /** Defaults for every endpoint, over UPSTREAM_LIMITS. */
  readonly limits?: Partial<UpstreamLimits>;
  readonly observe?: (event: UpstreamEvent) => void;
}

export interface Upstream {
  /** The endpoint's names, as registered. */
  readonly endpoints: readonly string[];
  /**
   * Calls the endpoint `name` with the path's parameters. Never throws, except a TypeError for a name
   * that is not registered or parameters that are not exactly the pattern's, as strings.
   */
  call(name: string, params: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<UpstreamResult>;
}

export const USER_AGENT = 'AccessKit-upstream';

const NAME = /^[a-z][A-Za-z0-9_-]{0,63}$/;
const TOKEN = '[a-z0-9][a-z0-9!#$&^_.+-]{0,126}';
const MEDIA_TYPE = new RegExp(`^${TOKEN}/${TOKEN}$`);
const STATUS_KEY = /^[1-5][0-9]{2}$/;
/** A header value: visible ASCII and spaces, not starting or ending with a space (no CR, LF or NUL). */
const HEADER_VALUE = /^[\x21-\x7e](?:[\x20-\x7e]{0,4094}[\x21-\x7e])?$/;
const DECLARED_LENGTH = /^[0-9]{1,16}$/;
const MAX_PARAM = 256;

interface Compiled {
  readonly origin: string;
  readonly parts: readonly Part[];
  readonly params: ReadonlySet<string>;
  readonly contentType: string;
  readonly statuses: ReadonlyMap<number, StatusMeaning>;
  readonly limits: UpstreamLimits;
}

const freeze = <T extends object>(o: T): T => Object.freeze(o);
const NOT_FOUND: UpstreamResult = freeze({ status: 'not_found' });
const DEADLINE: UpstreamResult = freeze({ status: 'deadline' });
const ABORTED: UpstreamResult = freeze({ status: 'aborted' });
const UNAVAILABLE: Readonly<Record<UnavailableReason, UpstreamResult>> = freeze(Object.fromEntries(
  UNAVAILABLE_REASONS.map((reason) => [reason, freeze({ status: 'unavailable', reason })]),
) as Record<UnavailableReason, UpstreamResult>);

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/** Limits over a base, read once and checked. */
function limitsOver(base: UpstreamLimits, given: unknown, where: string): UpstreamLimits {
  if (given === undefined) return base;
  if (!isPlainObject(given)) throw new TypeError(`${where} must be an object of limits`);
  const out: Record<string, number> = { ...base };
  for (const key of Object.keys(given)) {
    if (!Object.hasOwn(LIMIT_RANGES, key)) throw new TypeError(`${where}.${key} is not a limit`);
    const [min, max] = LIMIT_RANGES[key as keyof UpstreamLimits];
    const value = given[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw new TypeError(`${where}.${key} must be an integer from ${min} to ${max}`);
    }
    out[key] = value;
  }
  return freeze(out as unknown as UpstreamLimits);
}

/** The origin, exactly as URL writes it, or a TypeError. */
function originOf(name: string, origin: unknown, internal: unknown): string {
  if (internal !== undefined && typeof internal !== 'boolean') throw new TypeError(`endpoint ${name}: internal must be a boolean`);
  if (typeof origin !== 'string') throw new TypeError(`endpoint ${name}: origin must be a string`);
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new TypeError(`endpoint ${name}: origin is not a URL`);
  }
  if (url.origin !== origin) throw new TypeError(`endpoint ${name}: origin must be scheme://host[:port] only, as URL writes it`);
  if (url.protocol === 'https:') return origin;
  if (url.protocol === 'http:' && internal === true) return origin;
  throw new TypeError(`endpoint ${name}: origin must be https: (http: only with internal: true)`);
}

function statusesOf(name: string, given: unknown): ReadonlyMap<number, StatusMeaning> {
  if (!isPlainObject(given)) throw new TypeError(`endpoint ${name}: statuses must be an object`);
  const out = new Map<number, StatusMeaning>();
  for (const key of Object.keys(given)) {
    const meaning = given[key];
    const code = Number(key);
    if (!STATUS_KEY.test(key)) throw new TypeError(`endpoint ${name}: status ${key} is not a status code`);
    if (meaning === 'ok' && code >= 200 && code <= 299 && code !== 204 && code !== 205) out.set(code, 'ok');
    else if (meaning === 'not_found' && (code === 404 || code === 410)) out.set(code, 'not_found');
    else throw new TypeError(`endpoint ${name}: status ${key} cannot be taken as ${String(meaning)}`);
  }
  if (![...out.values()].includes('ok')) throw new TypeError(`endpoint ${name}: statuses need an ok status`);
  return out;
}

function compileEndpoint(name: string, given: unknown, base: UpstreamLimits): Compiled {
  if (!NAME.test(name)) throw new TypeError(`endpoint name ${JSON.stringify(name)} must match ${NAME.source}`);
  if (!isPlainObject(given)) throw new TypeError(`endpoint ${name} must be an object`);
  const known = new Set(['origin', 'internal', 'method', 'path', 'contentType', 'statuses', 'limits']);
  for (const key of Object.keys(given)) if (!known.has(key)) throw new TypeError(`endpoint ${name}: ${key} is not an endpoint field`);
  const { origin, internal, method, path, contentType, statuses, limits } = given;
  if (method !== undefined && method !== 'GET') throw new TypeError(`endpoint ${name}: method must be GET`);
  let parts: readonly Part[];
  try {
    parts = compilePath(path);
  } catch {
    throw new TypeError(`endpoint ${name}: path must be a fixed pattern of canonical segments and :name parameters`);
  }
  if (typeof contentType !== 'string' || !MEDIA_TYPE.test(contentType) || !(contentType === 'application/json' || contentType.endsWith('+json'))) {
    throw new TypeError(`endpoint ${name}: contentType must be application/json or a lower-case …+json type`);
  }
  return freeze({
    origin: originOf(name, origin, internal),
    parts: freeze([...parts]),
    params: new Set(parts.flatMap((p) => ('param' in p ? [p.param] : []))),
    contentType,
    statuses: statusesOf(name, statuses),
    limits: limitsOver(base, limits, `endpoint ${name}: limits`),
  });
}

/** The request URL, or null if a parameter is not one canonical path segment. */
function urlOf(e: Compiled, params: Readonly<Record<string, string>>): string | null {
  let path = '';
  for (const p of e.parts) {
    if ('fixed' in p) {
      path += `/${p.fixed}`;
      continue;
    }
    const v = params[p.param]!;
    const segments = v.length <= MAX_PARAM ? canonicalSegments(`/${v}`) : null;
    if (segments === null || segments.length !== 1) return null;
    path += `/${v}`;
  }
  return e.origin + path;
}

/** True for the endpoint's content type, with no parameter or a UTF-8 charset only. */
function acceptableType(value: string | null, expected: string): boolean {
  if (value === null) return false;
  const [type, ...params] = value.split(';').map((p) => p.trim().toLowerCase());
  if (type !== expected) return false;
  return params.every((p) => p === 'charset=utf-8' || p === 'charset="utf-8"');
}

/** No Content-Encoding, or identity only. */
function identityEncoding(value: string | null): boolean {
  return value === null || value.trim().toLowerCase() === 'identity';
}

class Stop {
  readonly result: UpstreamResult;
  constructor(result: UpstreamResult) {
    this.result = result;
  }
}
const ABANDONED = Symbol('abandoned');

/**
 * The value of `work`, or ABANDONED as soon as `signal` aborts. Work given up on goes on; if it later
 * gives a Response, its body is cancelled (a peer that ignores the abort is not read, G04).
 */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T | typeof ABANDONED> {
  if (signal.aborted) {
    discard(work);
    return Promise.resolve(ABANDONED);
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      discard(work);
      resolve(ABANDONED);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e: unknown) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

function discard(work: Promise<unknown>): void {
  work.then((v) => {
    if (v instanceof Response) v.body?.cancel().catch(() => undefined);
  }, () => undefined);
}

function cancelBody(res: Response): void {
  try {
    res.body?.cancel().catch(() => undefined);
  } catch {
    // Already locked by a reader that was released: nothing more to read.
  }
}

/** A registered set of upstream endpoints (ADR-060 §4). Throws TypeError on wrong options. */
export function createUpstream(options: UpstreamOptions): Upstream {
  if (!isPlainObject(options)) throw new TypeError('options must be an object');
  const { endpoints, fetch, credentials, limits, observe } = options;
  if (typeof fetch !== 'function') throw new TypeError('fetch must be a function');
  if (credentials !== undefined && typeof credentials !== 'function') throw new TypeError('credentials must be a function');
  if (observe !== undefined && typeof observe !== 'function') throw new TypeError('observe must be a function');
  const base = limitsOver(UPSTREAM_LIMITS, limits, 'limits');
  if (!isPlainObject(endpoints)) throw new TypeError('endpoints must be an object');
  const compiled = new Map<string, Compiled>();
  for (const name of Object.keys(endpoints)) compiled.set(name, compileEndpoint(name, endpoints[name], base));
  if (compiled.size === 0) throw new TypeError('endpoints must name at least one endpoint');

  const report = (endpoint: string, outcome: UpstreamOutcome): void => {
    try {
      observe?.(freeze({ endpoint, outcome }));
    } catch {
      // A metric never changes a call.
    }
  };

  async function request(name: string, e: Compiled, url: string, signal: AbortSignal | undefined): Promise<UpstreamResult> {
    if (signal?.aborted === true) return ABORTED;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new DOMException('The upstream deadline passed', 'TimeoutError')), e.limits.deadlineMs);
    const both = signal === undefined ? deadline.signal : AbortSignal.any([signal, deadline.signal]);
    // Which signal ended the call: the caller's first, then the endpoint's deadline.
    const ended = (): UpstreamResult | undefined => (signal?.aborted === true ? ABORTED : deadline.signal.aborted ? DEADLINE : undefined);
    let res: Response | undefined;
    try {
      const headers: Record<string, string> = { accept: e.contentType, 'accept-encoding': 'identity', 'user-agent': USER_AGENT };
      if (credentials !== undefined) {
        let value: unknown;
        try {
          value = await unlessAborted(Promise.resolve().then(() => credentials(name)), both);
        } catch {
          throw new Stop(UNAVAILABLE.credentials);
        }
        if (value === ABANDONED) throw new Stop(ended() ?? ABORTED);
        if (value !== undefined) {
          if (typeof value !== 'string' || !HEADER_VALUE.test(value)) throw new Stop(UNAVAILABLE.credentials);
          headers['authorization'] = value;
        }
      }
      const got = await unlessAborted(Promise.resolve().then(() => fetch(url, freeze({ method: 'GET', headers: freeze(headers), redirect: 'manual', signal: both }))), both);
      if (got === ABANDONED) throw new Stop(ended() ?? ABORTED);
      if (!(got instanceof Response)) throw new Stop(UNAVAILABLE.network);
      res = got;
      const meaning = e.statuses.get(res.status);
      if (meaning === undefined) throw new Stop(UNAVAILABLE.bad_status);
      if (meaning === 'not_found') throw new Stop(NOT_FOUND);
      if (!identityEncoding(res.headers.get('content-encoding'))) throw new Stop(UNAVAILABLE.encoding);
      if (!acceptableType(res.headers.get('content-type'), e.contentType)) throw new Stop(UNAVAILABLE.bad_type);
      const declared = res.headers.get('content-length');
      if (declared !== null && (!DECLARED_LENGTH.test(declared.trim()) || Number(declared.trim()) > e.limits.maxBytes)) throw new Stop(UNAVAILABLE.too_large);
      const read = await readBody(res.body, { maxBodyBytes: e.limits.maxBytes, maxBodyChunks: e.limits.maxChunks }, both);
      if (read.status === 'aborted') throw new Stop(ended() ?? ABORTED);
      if (read.status === 'too_large') throw new Stop(UNAVAILABLE.too_large);
      if (read.status !== 'ok') throw new Stop(UNAVAILABLE.network);
      const json = parseStrictJson(read.bytes, { maxDepth: e.limits.maxDepth, maxNodes: e.limits.maxNodes });
      if (json.status !== 'ok') return UNAVAILABLE.bad_json;
      return freeze({ status: 'ok', value: json.value });
    } catch (err) {
      if (res !== undefined) cancelBody(res);
      if (err instanceof Stop) return err.result;
      return ended() ?? UNAVAILABLE.network;
    } finally {
      clearTimeout(timer);
    }
  }

  const names = freeze([...compiled.keys()]);
  return freeze({
    endpoints: names,
    async call(name: string, params: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<UpstreamResult> {
      const e = typeof name === 'string' ? compiled.get(name) : undefined;
      if (e === undefined) throw new TypeError('name must be a registered endpoint');
      if (!isPlainObject(params)) throw new TypeError('params must be an object');
      const keys = Object.keys(params);
      if (keys.length !== e.params.size || keys.some((k) => !e.params.has(k) || typeof params[k] !== 'string')) {
        throw new TypeError(`params must be exactly the endpoint's parameters, as strings`);
      }
      if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('signal must be an AbortSignal');
      const url = urlOf(e, params);
      if (url === null) {
        report(name, 'bad_param');
        return NOT_FOUND;
      }
      const result = await request(name, e, url, signal);
      report(name, result.status === 'unavailable' ? result.reason : result.status);
      return result;
    },
  });
}
