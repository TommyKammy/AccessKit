// The audit event a host delivers from its outbox (I1-07; 05 §3; ADR-010, ADR-041, ADR-042, ADR-043;
// INV-14). The host builds it from its own decision evidence and the committed operation, writes it
// in the same transaction as the change (INV-15), and hands it to an AuditSink later. The shape is
// closed: every key is listed, and every string is an identifier, an opaque ID, a timestamp or a
// digest of a fixed syntax. No field can hold free text, a request or field value, a document, a
// token or an error message, so nothing of the kind reaches an audit backend (05 §3 "body原文…は
// 送らない"). validateAuditEvent is the check a host runs on each stored event before delivery.

/** The fixed scope of an event (05 §3: fixed when it is created, never widened later). */
export interface AuditScope {
  readonly tenantId: string;
  readonly resourceType: string;
  readonly resourceId: string;
}

/** A policy revision, by ID, revision and digest (never its content). */
export interface AuditPolicyRef {
  readonly id: string;
  readonly revision: number;
  readonly digest: string;
}

/** The decision that allowed the operation (05 §3 decision). */
export interface AuditDecision {
  readonly subjectId: string;
  readonly subjectKind: 'human' | 'service';
  readonly action: string;
  readonly outcome: 'allow' | 'deny';
  /** The tenant policy that decided (ticket operations). */
  readonly policyRef?: AuditPolicyRef;
  /** A permission held by the host itself, outside the tenant policy (PAP operations, ADR-042). */
  readonly authority?: 'host';
  readonly permission?: string;
}

/** The operation and its result (05 §3 operation). */
export interface AuditOperation {
  readonly operationId: string;
  readonly decisionId: string;
  readonly status: 'committed' | 'denied' | 'failed' | 'unknown';
  readonly resourceVersion: string;
  /** Names of the changed fields, never their values. */
  readonly changedFields?: readonly string[];
  readonly policyRef?: AuditPolicyRef;
  readonly previous?: AuditPolicyRef | null;
  readonly policyEpoch?: number;
}

export interface AuditEvent {
  /** Random, fixed for the event's life: the key a receiver deduplicates on (delivery is at-least-once). */
  readonly eventId: string;
  readonly type: string;
  readonly occurredAt: string;
  readonly scope: AuditScope;
  readonly decision: AuditDecision;
  readonly operation: AuditOperation;
}

export type AuditEventValidation =
  | { readonly status: 'ok'; readonly event: AuditEvent }
  /** `path`: where the event broke the shape (keys only, never a value). */
  | { readonly status: 'invalid'; readonly path: string };

const OPAQUE = /^[\x21-\x7e]{1,256}$/; // contracts/11 §1.1: ID-like values are visible ASCII, 1-256
const NAME = /^[A-Za-z][A-Za-z0-9]*(?:[._-][a-zA-Z0-9]+)*$/; // host names: event types, host permissions
const MAX_NAME = 64;
// Catalog identifiers (contracts/catalog.schema.json $defs.identifier): resource types, actions and
// field names come from the host's catalog, so any catalog identifier is accepted (PR #25 review).
const CATALOG_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_CATALOG_ID = 128;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const MAX_CHANGED_FIELDS = 256; // a catalog resource type has at most 256 fields; grants are unioned (PR #25 review)

class Invalid {
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }
}

type Obj = Readonly<Record<string, unknown>>;

const isObject = (v: unknown): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/** The object's own keys: all of `required`, any of `optional`, nothing else. */
function closed(v: unknown, path: string, required: readonly string[], optional: readonly string[] = []): Obj {
  if (!isObject(v)) throw new Invalid(path);
  for (const k of Object.keys(v)) if (!required.includes(k) && !optional.includes(k)) throw new Invalid(`${path}.*`); // an unknown key is not echoed
  for (const k of required) if (!Object.hasOwn(v, k)) throw new Invalid(`${path}.${k}`);
  return v;
}

function str(v: unknown, path: string, re: RegExp, max = 256): string {
  if (typeof v !== 'string' || v.length > max || !re.test(v)) throw new Invalid(path);
  return v;
}

function int(v: unknown, path: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) throw new Invalid(path);
  return v;
}

function oneOf<T extends string>(v: unknown, path: string, values: readonly T[]): T {
  if (typeof v !== 'string' || !(values as readonly string[]).includes(v)) throw new Invalid(path);
  return v as T;
}

function policyRefOf(v: unknown, path: string): AuditPolicyRef {
  const o = closed(v, path, ['id', 'revision', 'digest']);
  return Object.freeze({ id: str(o['id'], `${path}.id`, OPAQUE), revision: int(o['revision'], `${path}.revision`), digest: str(o['digest'], `${path}.digest`, DIGEST) });
}

function eventOf(v: unknown): AuditEvent {
  const e = closed(v, 'event', ['eventId', 'type', 'occurredAt', 'scope', 'decision', 'operation']);
  const s = closed(e['scope'], 'event.scope', ['tenantId', 'resourceType', 'resourceId']);
  const d = closed(e['decision'], 'event.decision', ['subjectId', 'subjectKind', 'action', 'outcome'], ['policyRef', 'authority', 'permission']);
  const o = closed(e['operation'], 'event.operation', ['operationId', 'decisionId', 'status', 'resourceVersion'], ['changedFields', 'policyRef', 'previous', 'policyEpoch']);

  const decision: Record<string, unknown> = {
    subjectId: str(d['subjectId'], 'event.decision.subjectId', OPAQUE),
    subjectKind: oneOf(d['subjectKind'], 'event.decision.subjectKind', ['human', 'service'] as const),
    action: str(d['action'], 'event.decision.action', CATALOG_ID, MAX_CATALOG_ID),
    outcome: oneOf(d['outcome'], 'event.decision.outcome', ['allow', 'deny'] as const),
  };
  if (Object.hasOwn(d, 'policyRef')) decision['policyRef'] = policyRefOf(d['policyRef'], 'event.decision.policyRef');
  if (Object.hasOwn(d, 'authority')) decision['authority'] = oneOf(d['authority'], 'event.decision.authority', ['host'] as const);
  if (Object.hasOwn(d, 'permission')) decision['permission'] = str(d['permission'], 'event.decision.permission', NAME, MAX_NAME);
  // Who decided: the tenant policy, or a permission of the host; exactly one of them.
  const byPolicy = Object.hasOwn(decision, 'policyRef');
  const byHost = Object.hasOwn(decision, 'authority') || Object.hasOwn(decision, 'permission');
  if (byPolicy === byHost || (byHost && !(Object.hasOwn(decision, 'authority') && Object.hasOwn(decision, 'permission')))) throw new Invalid('event.decision');

  const operation: Record<string, unknown> = {
    operationId: str(o['operationId'], 'event.operation.operationId', OPAQUE),
    decisionId: str(o['decisionId'], 'event.operation.decisionId', OPAQUE),
    status: oneOf(o['status'], 'event.operation.status', ['committed', 'denied', 'failed', 'unknown'] as const),
    resourceVersion: str(o['resourceVersion'], 'event.operation.resourceVersion', OPAQUE), // an opaque token, as core takes it (PR #25 review)
  };
  if (Object.hasOwn(o, 'changedFields')) {
    const f = o['changedFields'];
    if (!Array.isArray(f) || f.length === 0 || f.length > MAX_CHANGED_FIELDS) throw new Invalid('event.operation.changedFields');
    const names = f.map((x, i) => str(x, `event.operation.changedFields.${i}`, CATALOG_ID, MAX_CATALOG_ID));
    if (new Set(names).size !== names.length) throw new Invalid('event.operation.changedFields');
    operation['changedFields'] = Object.freeze(names);
  }
  if (Object.hasOwn(o, 'policyRef')) operation['policyRef'] = policyRefOf(o['policyRef'], 'event.operation.policyRef');
  if (Object.hasOwn(o, 'previous')) operation['previous'] = o['previous'] === null ? null : policyRefOf(o['previous'], 'event.operation.previous');
  if (Object.hasOwn(o, 'policyEpoch')) operation['policyEpoch'] = int(o['policyEpoch'], 'event.operation.policyEpoch');

  return Object.freeze({
    eventId: str(e['eventId'], 'event.eventId', OPAQUE),
    type: str(e['type'], 'event.type', NAME, MAX_NAME),
    occurredAt: str(e['occurredAt'], 'event.occurredAt', TIMESTAMP, 40),
    scope: Object.freeze({
      tenantId: str(s['tenantId'], 'event.scope.tenantId', OPAQUE),
      resourceType: str(s['resourceType'], 'event.scope.resourceType', CATALOG_ID, MAX_CATALOG_ID),
      resourceId: str(s['resourceId'], 'event.scope.resourceId', OPAQUE),
    }),
    decision: Object.freeze(decision) as unknown as AuditDecision,
    operation: Object.freeze(operation) as unknown as AuditOperation,
  });
}

/**
 * Checks a value (an event as parsed from the outbox) against the closed shape. Returns a frozen copy
 * with only the listed keys, or the path of the first key that broke it. Never throws.
 */
export function validateAuditEvent(value: unknown): AuditEventValidation {
  try {
    return Object.freeze({ status: 'ok', event: eventOf(value) });
  } catch (e) {
    if (e instanceof Invalid) return Object.freeze({ status: 'invalid', path: e.path });
    return Object.freeze({ status: 'invalid', path: 'event' }); // a getter or Proxy in the value
  }
}
