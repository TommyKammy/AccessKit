// The Retraced adapter of the audit port (I1-07; 05 §3; ADR-010, ADR-043): one event, one call of
// the Publisher API `POST /publisher/v1/project/{projectId}/event` with `Authorization: token=<token>`
// (Retraced v1.13.1; its swagger.json is the same blob at that tag and at main when checked). The
// mock contract tests (packages/audit/test/retraced.test.mjs) hold the adapter to that request shape.
//
// - The event's fixed scope maps to Retraced's group (the tenant: viewer tokens are scoped by group),
//   its target (resource type, and an ID qualified by tenant and type: see retracedTargetIdOf) and its
//   actor (the subject's opaque ID; no name, e-mail or other personal data). Everything else goes into `fields` as strings: the event ID (Retraced has
//   no idempotency key, so a receiver deduplicates on fields.eventId), the decision and operation
//   IDs, the outcome and status, the policy revisions by ID, revision and digest, and the names of
//   changed fields. No description, source IP or free text is sent.
// - RV-06 (DOC-17 R-08): the base URL is https by default; plain http only with `allowHttp: true`
//   (a host's explicit choice, e.g. a local test backend). Each event is validated again at
//   `deliver` (validateAuditEvent), as the outbox does, so a host that calls the sink directly sends
//   only a well-formed event; anything else is rejected (invalid_event) without a request.
// - The host injects fetch and owns the deadline (signal). The adapter keeps no timer, clock or state
//   and never retries; it classifies the answer (AuditDeliveryResult). Redirects are refused. A
//   response body is read only on success, as a stream up to 64 KiB (the backend's event ID and
//   hash); no body, header value, error message or the token ever leaves the adapter.

import { validateAuditEvent, type AuditEvent } from '@accesskit-js/audit';
import type { AbortSignalLike, AuditDeliveryResult, AuditRetryReason, AuditSink } from '@accesskit-js/audit';

/** The Retraced API the adapter was written and contract-tested against. */
export const RETRACED_API: Readonly<{ release: string; swaggerBlob: string }> = Object.freeze({
  release: 'v1.13.1',
  swaggerBlob: 'ee54480a9d4153aafaad2efe12a9cf850a7ddd73',
});

export type RetracedCrud = 'c' | 'r' | 'u' | 'd';

/** The audit action -> Retraced crud. An action not listed is not delivered (rejected: invalid_event). */
export const DEFAULT_CRUD: Readonly<Record<string, RetracedCrud>> = Object.freeze({
  create: 'c', read: 'r', update: 'u', delete: 'd', publish: 'c', activate: 'u',
});

/** The part of a ReadableStream reader the adapter uses. */
export interface StreamReaderLike {
  read(): Promise<{ readonly done: boolean; readonly value?: Uint8Array }>;
  cancel(): Promise<void>;
  releaseLock(): void;
}

/**
 * The part of a fetch Response the adapter uses. The body is read only as a stream, with a byte limit
 * (a success's receipt); a response without a stream gives no receipt.
 */
export interface FetchResponseLike {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  readonly body?: { getReader?(): StreamReaderLike; cancel(): Promise<void> } | null;
}

export interface FetchInitLike {
  readonly method: 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly redirect: 'error';
  readonly signal: AbortSignalLike;
}

/** A fetch function (globalThis.fetch is one). */
export type FetchLike = (url: string, init: FetchInitLike) => Promise<FetchResponseLike>;

export interface RetracedEventOptions {
  readonly crud?: Readonly<Record<string, RetracedCrud>>;
  /** Retraced's `component` and `version` of the sending app (identifiers, not free text). */
  readonly component?: string;
  readonly version?: string;
}

export interface RetracedSinkOptions extends RetracedEventOptions {
  /** The Retraced API origin and optional path prefix, e.g. https://audit.example.internal (no query, fragment or credentials). */
  readonly baseUrl: string;
  /**
   * Allow a plain `http:` base URL (the token and the events then travel unencrypted). Default false:
   * only `https:` (RV-06, DOC-17 R-08). Meant for a local test backend.
   */
  readonly allowHttp?: boolean;
  readonly projectId: string;
  /** The publisher token. Sent only in the Authorization header. */
  readonly token: string;
  readonly fetch: FetchLike;
}

/** The request body sent to Retraced (CreateEventRequest, a subset of its properties). */
export interface RetracedEvent {
  readonly action: string;
  readonly crud: RetracedCrud;
  readonly group: { readonly id: string };
  readonly actor: { readonly id: string; readonly name: string };
  readonly target: { readonly id: string; readonly type: string };
  readonly created: string;
  readonly is_anonymous: false;
  readonly is_failure: boolean;
  readonly fields: Readonly<Record<string, string>>;
  readonly component?: string;
  readonly version?: string;
}

/**
 * Retraced's target ID of an event's scope: `<tenant>/<resource type>/<resource ID>`, each part with
 * `%` and `/` percent-encoded, so distinct scopes never share an ID (I1-09, ADR-048). Retraced keeps
 * one target per ID in a whole environment, across groups, and keeps the type the first event gave
 * it; with the bare resource ID, a Ticket and a Project with the same ID, or two tenants' resources,
 * would share one target, and the later events would be stored with the first one's type. A host
 * asks for a target-scoped viewer token with this ID.
 */
export function retracedTargetIdOf(scope: { readonly tenantId: string; readonly resourceType: string; readonly resourceId: string }): string {
  const part = (v: string): string => v.replaceAll('%', '%25').replaceAll('/', '%2F');
  return `${part(scope.tenantId)}/${part(scope.resourceType)}/${part(scope.resourceId)}`;
}

const BASE_URL = /^https?:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*)?$/;
const OPAQUE = /^[\x21-\x7e]{1,256}$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const RETRY_AFTER = /^[0-9]{1,6}$/;
const MAX_RETRY_AFTER_S = 86400;
const MAX_RECEIPT_BYTES = 64 * 1024;

/**
 * The Retraced request body of an event, or undefined if the event's action has no crud. Exported for
 * the contract tests and for hosts that want to inspect what would be sent.
 */
export function retracedEventOf(event: AuditEvent, options: RetracedEventOptions = {}): RetracedEvent | undefined {
  const table = options.crud ?? DEFAULT_CRUD;
  if (!Object.hasOwn(table, event.decision.action)) return undefined;
  const crud = table[event.decision.action];
  if (crud !== 'c' && crud !== 'r' && crud !== 'u' && crud !== 'd') return undefined;
  const d = event.decision;
  const o = event.operation;
  const fields: Record<string, string> = {
    eventId: event.eventId,
    decisionId: o.decisionId,
    operationId: o.operationId,
    outcome: d.outcome,
    status: o.status,
    resourceVersion: o.resourceVersion,
    subjectKind: d.subjectKind,
  };
  if (d.policyRef !== undefined) {
    fields['policyId'] = d.policyRef.id;
    fields['policyRevision'] = String(d.policyRef.revision);
    fields['policyDigest'] = d.policyRef.digest;
  }
  if (d.authority !== undefined) fields['authority'] = d.authority;
  if (d.permission !== undefined) fields['permission'] = d.permission;
  if (o.changedFields !== undefined) fields['changedFields'] = o.changedFields.join(',');
  if (o.policyRef !== undefined) {
    fields['targetPolicyId'] = o.policyRef.id;
    fields['targetPolicyRevision'] = String(o.policyRef.revision);
    fields['targetPolicyDigest'] = o.policyRef.digest;
  }
  if (o.previous !== undefined) {
    fields['previousPolicyId'] = o.previous === null ? '' : o.previous.id;
    fields['previousPolicyRevision'] = o.previous === null ? '' : String(o.previous.revision);
    fields['previousPolicyDigest'] = o.previous === null ? '' : o.previous.digest;
  }
  if (o.policyEpoch !== undefined) fields['policyEpoch'] = String(o.policyEpoch);
  return Object.freeze({
    action: event.type,
    crud,
    group: Object.freeze({ id: event.scope.tenantId }),
    actor: Object.freeze({ id: d.subjectId, name: d.subjectId }),
    target: Object.freeze({ id: retracedTargetIdOf(event.scope), type: event.scope.resourceType }),
    created: event.occurredAt,
    is_anonymous: false,
    is_failure: o.status !== 'committed' || d.outcome !== 'allow',
    fields: Object.freeze(fields),
    ...(options.component === undefined ? {} : { component: options.component }),
    ...(options.version === undefined ? {} : { version: options.version }),
  });
}

const retry = (reason: AuditRetryReason, retryAfterMs?: number): AuditDeliveryResult =>
  Object.freeze(retryAfterMs === undefined ? { status: 'retry', reason } : { status: 'retry', reason, retryAfterMs });

function retryAfterOf(res: FetchResponseLike): number | undefined {
  let v: string | null;
  try {
    v = res.headers.get('retry-after');
  } catch {
    return undefined;
  }
  // Seconds only: an HTTP-date would need a clock, which the adapter does not read.
  if (v === null || !RETRY_AFTER.test(v.trim())) return undefined;
  return Math.min(Number(v.trim()), MAX_RETRY_AFTER_S) * 1000;
}

async function discard(res: FetchResponseLike): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // nothing to do: the body is not used
  }
}

/**
 * The body as text, read incrementally and given up (cancelled) past MAX_RECEIPT_BYTES, so a large or
 * endless body is never buffered (PR #25 review). Bytes outside ASCII become U+0080, which no receipt
 * ID or hash may contain (visible ASCII only), so a non-ASCII ID or hash is dropped rather than turned
 * into a different, valid-looking one (PR #25 review). In valid JSON those bytes occur only inside
 * strings, where U+0080 is allowed, so the rest of the body still parses.
 */
async function boundedText(res: FetchResponseLike): Promise<string | undefined> {
  const reader = res.body?.getReader?.();
  if (reader === undefined) {
    await discard(res);
    return undefined;
  }
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text;
      if (value === undefined) continue;
      bytes += value.length;
      if (bytes > MAX_RECEIPT_BYTES) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      for (const b of value) text += b < 0x80 ? String.fromCharCode(b) : '\u0080';
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // released already
    }
  }
}

/** The backend's ID and hash of the stored event, if the body is a small JSON object with both. */
async function receiptOf(res: FetchResponseLike): Promise<{ id: string; hash: string } | undefined> {
  try {
    const text = await boundedText(res);
    if (text === undefined) return undefined;
    const v: unknown = JSON.parse(text);
    if (typeof v !== 'object' || v === null) return undefined;
    const { id, hash } = v as { id?: unknown; hash?: unknown };
    return typeof id === 'string' && OPAQUE.test(id) && typeof hash === 'string' && OPAQUE.test(hash) ? { id, hash } : undefined;
  } catch {
    return undefined;
  }
}

/** The result of a Retraced answer's status (the event was sent). */
async function classify(res: FetchResponseLike): Promise<AuditDeliveryResult> {
  const s = res.status;
  if (s === 200 || s === 201) {
    const receipt = await receiptOf(res);
    return Object.freeze(receipt === undefined ? { status: 'delivered' } : { status: 'delivered', receipt: Object.freeze(receipt) });
  }
  await discard(res);
  if (s === 429) return retry('rate_limited', retryAfterOf(res));
  if (s === 408 || (s >= 500 && s <= 599)) return retry('unavailable', retryAfterOf(res));
  if (s === 401 || s === 403) return retry('unauthorized');
  if (s === 404) return retry('not_found');
  if (s === 413) return Object.freeze({ status: 'rejected', reason: 'too_large' });
  if (s === 400 || s === 422) return Object.freeze({ status: 'rejected', reason: 'invalid_event' });
  if (s >= 400 && s <= 499) return Object.freeze({ status: 'rejected', reason: 'client_error' });
  return retry('unknown_response');
}

const isTimeout = (reason: unknown): boolean =>
  typeof reason === 'object' && reason !== null && (reason as { name?: unknown }).name === 'TimeoutError';

/**
 * A sink that delivers each event to Retraced. Throws a TypeError for a configuration that is not
 * well formed (never at delivery time).
 */
export function createRetracedSink(options: RetracedSinkOptions): AuditSink {
  const { baseUrl, projectId, token, fetch, crud, component, version, allowHttp = false } = options;
  if (typeof allowHttp !== 'boolean') throw new TypeError('allowHttp: a boolean');
  if (typeof baseUrl !== 'string' || !BASE_URL.test(baseUrl)) throw new TypeError('baseUrl: an http(s) origin with an optional path, no query, fragment or credentials');
  if (!allowHttp && !baseUrl.startsWith('https://')) throw new TypeError('baseUrl: https (plain http only with allowHttp: true)');
  if (typeof projectId !== 'string' || !OPAQUE.test(projectId)) throw new TypeError('projectId: visible ASCII, 1-256');
  if (typeof token !== 'string' || !OPAQUE.test(token)) throw new TypeError('token: visible ASCII, 1-256');
  if (typeof fetch !== 'function') throw new TypeError('fetch: a function');
  if (component !== undefined && (typeof component !== 'string' || !LABEL.test(component))) throw new TypeError('component: a label');
  if (version !== undefined && (typeof version !== 'string' || !LABEL.test(version))) throw new TypeError('version: a label');
  const url = `${baseUrl.replace(/\/+$/, '')}/publisher/v1/project/${encodeURIComponent(projectId)}/event`;
  const headers = Object.freeze({ 'content-type': 'application/json', authorization: `token=${token}` });
  const eventOptions: RetracedEventOptions = {
    ...(crud === undefined ? {} : { crud }),
    ...(component === undefined ? {} : { component }),
    ...(version === undefined ? {} : { version }),
  };

  return Object.freeze({
    async deliver(event: AuditEvent, { signal }: { readonly signal: AbortSignalLike }): Promise<AuditDeliveryResult> {
      try {
        // RV-06: the event validated again (a frozen copy), whoever calls the sink.
        const checked = validateAuditEvent(event);
        if (checked.status !== 'ok') return Object.freeze({ status: 'rejected', reason: 'invalid_event' });
        const body = retracedEventOf(checked.event, eventOptions);
        if (body === undefined) return Object.freeze({ status: 'rejected', reason: 'invalid_event' });
        if (signal.aborted) return retry(isTimeout(signal.reason) ? 'timeout' : 'aborted');
        let res: FetchResponseLike;
        try {
          res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal });
        } catch {
          if (signal.aborted) return retry(isTimeout(signal.reason) ? 'timeout' : 'aborted');
          return retry('network');
        }
        return await classify(res);
      } catch {
        return retry('sink_error');
      }
    },
  });
}
