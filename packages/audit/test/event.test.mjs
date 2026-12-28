// I1-07: the closed audit event shape (05 §3, INV-14). Only listed keys, only identifiers, opaque IDs,
// timestamps and digests: nothing that could carry a value, a document, a token or an error message.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateAuditEvent } from '@accesskit-js/audit';
import { ticketEvent, publishEvent, activateEvent } from './support.mjs';

const at = (o, path, value) => {
  const keys = path.split('.');
  const copy = structuredClone(o);
  let cur = copy;
  for (const k of keys.slice(0, -1)) cur = cur[k];
  if (value === undefined) delete cur[keys.at(-1)];
  else cur[keys.at(-1)] = value;
  return copy;
};

test('the host\'s events validate, as frozen copies with the same content', () => {
  for (const e of [ticketEvent(), publishEvent(), activateEvent(), activateEvent(null)]) {
    const r = validateAuditEvent(e);
    assert.equal(r.status, 'ok', JSON.stringify(r));
    assert.deepEqual(r.event, e);
    assert.notEqual(r.event, e);
    assert.ok(Object.isFrozen(r) && Object.isFrozen(r.event) && Object.isFrozen(r.event.scope) && Object.isFrozen(r.event.decision) && Object.isFrozen(r.event.operation));
    if (r.event.operation.changedFields) assert.ok(Object.isFrozen(r.event.operation.changedFields));
  }
});

test('the shape is closed: an unknown key anywhere is invalid, and its name is not echoed', () => {
  for (const [path, base] of [['event', ticketEvent()], ['event.scope', ticketEvent()], ['event.decision', ticketEvent()], ['event.operation', ticketEvent()], ['event.decision.policyRef', ticketEvent()], ['event.operation.policyRef', publishEvent()]]) {
    const where = path.split('.').slice(1).join('.');
    const e = where === '' ? { ...base, 'body secret': 'x' } : at(base, `${where}.body secret`, 'x');
    assert.deepEqual({ ...validateAuditEvent(e) }, { status: 'invalid', path: `${path}.*` }, path);
  }
});

test('a missing required key is invalid at its path', () => {
  for (const k of ['eventId', 'type', 'occurredAt', 'scope', 'decision', 'operation', 'scope.tenantId', 'scope.resourceType', 'scope.resourceId',
    'decision.subjectId', 'decision.subjectKind', 'decision.action', 'decision.outcome', 'operation.operationId', 'operation.decisionId', 'operation.status', 'operation.resourceVersion']) {
    assert.deepEqual({ ...validateAuditEvent(at(ticketEvent(), k)) }, { status: 'invalid', path: `event.${k}` }, k);
  }
});

test('values that could carry free text, a value or a token are invalid', () => {
  const cases = [
    ['type', 'ticket update'], ['type', 'x'.repeat(65)], ['type', '1ticket'], ['type', ''],
    ['occurredAt', '2026-12-05 01:02:03Z'], ['occurredAt', '2026-12-05T01:02:03+09:00'],
    ['scope.tenantId', 'tenant a'], ['scope.tenantId', 'x'.repeat(257)], ['scope.resourceId', ''], ['scope.resourceId', 'é'],
    ['scope.resourceType', 'Ticket type'], ['decision.subjectId', 'u\n1'], ['decision.subjectKind', 'agent'],
    ['decision.action', 'update!'], ['decision.outcome', 'maybe'], ['decision.policyRef.revision', 0], ['decision.policyRef.revision', 1.5], ['decision.policyRef.revision', '1'],
    ['decision.policyRef.digest', 'sha256:ABC'], ['operation.status', 'done'], ['operation.resourceVersion', 2], ['operation.resourceVersion', 'rev a'], ['operation.resourceVersion', 'x'.repeat(257)], ['operation.resourceVersion', ''],
    ['operation.changedFields', []], ['operation.changedFields', ['title', 'title']], ['operation.changedFields', ['a value']], ['operation.changedFields', 'title'],
    ['operation.changedFields', Array.from({ length: 257 }, (_, i) => `f${i}`)],
  ];
  for (const [path, value] of cases) {
    const r = validateAuditEvent(at(ticketEvent(), path, value));
    assert.equal(r.status, 'invalid', `${path}=${JSON.stringify(value)}`);
    assert.match(r.path, /^event(?:\.(?:[A-Za-z]+|[0-9]+|\*))*$/, path); // keys and indexes only, never the value
  }
  assert.deepEqual({ ...validateAuditEvent(at(activateEvent(), 'operation.policyEpoch', 0)) }, { status: 'invalid', path: 'event.operation.policyEpoch' });
  assert.deepEqual({ ...validateAuditEvent(at(activateEvent(), 'operation.previous', {})) }, { status: 'invalid', path: 'event.operation.previous.id' });
});

test('the decision names exactly one source: the tenant policy, or the host\'s permission', () => {
  const both = at(ticketEvent(), 'decision.authority', 'host');
  both.decision.permission = 'policy.publish';
  const none = at(ticketEvent(), 'decision.policyRef');
  const hostWithoutPermission = at(publishEvent(), 'decision.permission');
  const hostWithoutAuthority = at(publishEvent(), 'decision.authority');
  for (const e of [both, none, hostWithoutPermission, hostWithoutAuthority]) assert.deepEqual({ ...validateAuditEvent(e) }, { status: 'invalid', path: 'event.decision' });
  assert.deepEqual({ ...validateAuditEvent(at(publishEvent(), 'decision.authority', 'tenant')) }, { status: 'invalid', path: 'event.decision.authority' });
});

test('anything but a plain object is invalid; a throwing getter or Proxy does not escape', () => {
  for (const v of [undefined, null, 'event', 1, [], new Map(), Object.create(null)]) assert.equal(validateAuditEvent(v).status, 'invalid');
  const getter = ticketEvent();
  Object.defineProperty(getter, 'type', { enumerable: true, get() { throw new Error('secret'); } });
  assert.deepEqual({ ...validateAuditEvent(getter) }, { status: 'invalid', path: 'event' });
  const proxy = new Proxy(ticketEvent(), { ownKeys() { throw new Error('secret'); } });
  assert.deepEqual({ ...validateAuditEvent(proxy) }, { status: 'invalid', path: 'event' });
});

test('catalog-derived values (resource type, action, changed fields) take any catalog identifier', () => {
  const long = `a${'b'.repeat(127)}`;
  for (const [path, value] of [['scope.resourceType', '3DModel'], ['scope.resourceType', long], ['decision.action', '2fa_reset'], ['operation.changedFields', ['custom__field', long, '9lives', 'with-dash']]]) {
    const r = validateAuditEvent(at(ticketEvent(), path, value));
    assert.equal(r.status, 'ok', `${path}=${JSON.stringify(value)}`);
  }
  for (const [path, value] of [['scope.resourceType', `${long}c`], ['scope.resourceType', 'Ticket.Type'], ['decision.action', '_update'], ['operation.changedFields', ['a.b']], ['operation.changedFields', [`${long}c`]]]) {
    assert.equal(validateAuditEvent(at(ticketEvent(), path, value)).status, 'invalid', `${path}=${JSON.stringify(value).slice(0, 40)}`);
  }
  // Event types and host permissions keep the dotted name syntax.
  assert.equal(validateAuditEvent(at(publishEvent(), 'decision.permission', 'policy.publish')).status, 'ok');
  assert.equal(validateAuditEvent(at(ticketEvent(), 'type', '3d.update')).status, 'invalid');
});

test('changed fields up to the catalog limit (256 per resource type): an update allowed by several grants may change more than one grant lists', () => {
  // A policy grant lists at most 64 fields (policy.schema.json $defs.grant.fields) and authorize unions the fields of every
  // matching grant, so 65 and up are legitimate; a catalog resource type has at most 256 fields.
  for (const n of [64, 65, 256]) {
    const fields = Array.from({ length: n }, (_, i) => `f${i}`);
    const r = validateAuditEvent(at(ticketEvent(), 'operation.changedFields', fields));
    assert.equal(r.status, 'ok', String(n));
    assert.equal(r.event.operation.changedFields.length, n);
  }
  assert.deepEqual({ ...validateAuditEvent(at(ticketEvent(), 'operation.changedFields', Array.from({ length: 257 }, (_, i) => `f${i}`))) }, { status: 'invalid', path: 'event.operation.changedFields' });
});

test('a resource version is any opaque token, as core accepts it (not only the reference host\'s numbers)', () => {
  for (const v of ['2', 'rev-a', '6f1c1f0e-8a52-4a8e-9c1c-0d1f3a2b4c5d', 'W/"etag"', '1'.repeat(20), 'x'.repeat(256)]) {
    const r = validateAuditEvent(at(ticketEvent(), 'operation.resourceVersion', v));
    assert.equal(r.status, 'ok', v.slice(0, 40));
    assert.equal(r.event.operation.resourceVersion, v);
  }
});
