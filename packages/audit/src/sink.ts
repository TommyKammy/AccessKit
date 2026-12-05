// The audit port (I1-07; 05 §3 delivery; ADR-010, ADR-043): what a host's outbox delivery calls.
// A sink delivers one event and classifies the result; it never retries, sleeps or keeps state.
// The host owns the outbox, the retry schedule, the attempt count, the dead letters and the
// deadline (it passes a signal, as to the enforcement composition, E1-02).

import type { AuditEvent } from './event.js';

/**
 * The part of an AbortSignal a sink uses. A DOM or Node AbortSignal is one; the package stays free
 * of DOM and Node types. A reason named TimeoutError is the deadline; anything else a cancel.
 */
export interface AbortSignalLike {
  readonly aborted: boolean;
  readonly reason?: unknown;
  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

/** Why a delivery should be tried again later: the event itself may be accepted then. */
export type AuditRetryReason =
  | 'network' // no answer (connection refused, reset, DNS)
  | 'timeout' // the host's deadline passed: the backend may have stored the event (a later try may duplicate it)
  | 'aborted' // the host cancelled
  | 'unavailable' // 408, 5xx
  | 'rate_limited' // 429
  | 'unauthorized' // 401, 403: the sink's credentials or permissions, not the event
  | 'not_found' // 404: the sink's configuration (project), not the event
  | 'unknown_response' // a status the sink does not classify (1xx, 3xx)
  | 'sink_error'; // the sink failed in an unexpected way

/** Why the event can never be accepted as it is: no retry (dead letter and an operator's attention, 05 §3). */
export type AuditRejectReason = 'invalid_event' | 'too_large' | 'client_error';

export type AuditDeliveryResult =
  /** Accepted. `receipt`: the backend's own ID and hash of the stored event, when it returned them. */
  | { readonly status: 'delivered'; readonly receipt?: { readonly id: string; readonly hash: string } }
  /** `retryAfterMs`: the backend asked to wait at least this long. */
  | { readonly status: 'retry'; readonly reason: AuditRetryReason; readonly retryAfterMs?: number }
  | { readonly status: 'rejected'; readonly reason: AuditRejectReason };

export interface AuditSink {
  /**
   * Delivers one validated event. Never throws for a delivery failure (a throw is a sink error the
   * host retries). The result carries no response body, header value, error message or credential.
   */
  deliver(event: AuditEvent, options: { readonly signal: AbortSignalLike }): Promise<AuditDeliveryResult>;
}
