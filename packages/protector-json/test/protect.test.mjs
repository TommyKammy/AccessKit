// compileProtectionProfile and protectRead (D1-02; acceptance D03; INV-09, INV-10; contracts/11 §3).
// Unit cases over the typed test catalog (every field type, a hard-prohibited and writable fields).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { authorize, compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { compileProtectionProfile, MAX_OUTPUT_BYTES, projectRead, protectedSchemaOf, protectRead } from '@accesskit-js/protector-json';
import { typedCatalog, typedCatalogRef, typedPolicy, typedPolicyRef } from '../../../test/support/typed-catalog.mjs';

const compileWith = (catalog, policyRef = typedPolicyRef) => {
  const r = compilePolicy(typedPolicy, policyRef, catalog, typedCatalogRef, createCaslProvider());
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.compiled;
};
const compiled = compileWith(typedCatalog);
// The same catalog with a second read action, for a profile of another action.
const t = typedCatalog.resourceTypes[0];
const twoReads = compileWith({ ...typedCatalog, resourceTypes: [{ ...t, actions: [...t.actions, { id: 'audit', direction: 'read', fields: ['id', 'status'] }] }] });

const principal = (id, roles) => ({ id, kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles, accessEpoch: 'e1' });
const RESOURCE = Object.freeze({ type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', attributes: { ownerId: 'u-emp', restricted: false, status: 'open', priority: 2 } });
const decideOn = (c, who, roles, action = 'read') => authorize(c, { principal: principal(who, roles), resource: RESOURCE, action, expectedAccessEpoch: 'e1' });
const agent = decideOn(compiled, 'u-agent', ['agent']);
const employee = decideOn(compiled, 'u-emp', ['employee']);

const VALUES = Object.freeze({
  id: 't-1', title: 'Printer on fire', status: 'open', internalNote: 'NOTE-SECRET', priority: 2, escalated: false, secretKey: 'KEY-SECRET',
});
const source = (values = VALUES, o = {}) => ({ type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', values: { ...values }, ...o });

const PROFILE = Object.freeze({ profileId: 'ticket-read', revision: 3, resourceType: 'Ticket', action: 'read', rules: [] });
const protect = (p, opts) => {
  const r = compileProtectionProfile(compiled, { ...PROFILE, ...p }, opts);
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.protection;
};
const sealed = (r) => {
  assert.equal(r.status, 'protected', JSON.stringify(r));
  return r.response;
};
const bodyOf = (response) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(response.copyBytes()));
const refused = (r, status, reasonCode, msg) => assert.deepEqual({ ...r }, { status, reasonCode }, msg);
const invalid = (profile, detail, opts, c = compiled) =>
  assert.deepEqual({ ...compileProtectionProfile(c, profile, opts) }, { status: 'error', reasonCode: 'INVALID_PROFILE', detail }, detail);

test('compile: a valid profile gives a frozen protection that shows only its identity', () => {
  const p = protect({ mask: '[masked]', rules: [{ field: 'internalNote', effect: 'mask' }, { field: 'priority', effect: 'remove' }, { field: 'escalated', effect: 'block' }] });
  assert.deepEqual({ ...p }, { profileId: 'ticket-read', revision: 3, resourceType: 'Ticket', action: 'read' });
  assert.ok(Object.isFrozen(p));
  // A mask text without mask rules is allowed (it is just unused).
  protect({ mask: 'x' });
});

test('compile: every violation is INVALID_PROFILE with its detail, and nothing is partially enabled', () => {
  const rules = (...r) => ({ ...PROFILE, mask: '***', rules: r });
  invalid({ ...PROFILE, extra: 1 }, 'shape');
  invalid({ profileId: 'p', revision: 1, resourceType: 'Ticket', action: 'read' }, 'shape'); // no rules
  for (const profileId of ['', 'has space', '-lead', 'a'.repeat(129), 7]) invalid({ ...PROFILE, profileId }, 'shape');
  for (const revision of [0, -1, 1.5, '1', 2 ** 53]) invalid({ ...PROFILE, revision }, 'shape');
  invalid({ ...PROFILE, resourceType: 1 }, 'shape');
  invalid({ ...PROFILE, rules: 'internalNote' }, 'shape');
  invalid({ ...PROFILE, rules: Object.assign([], { extra: 1 }) }, 'shape');
  invalid({ ...PROFILE, rules: [, { field: 'id', effect: 'remove' }] }, 'shape'); // eslint-disable-line no-sparse-arrays
  invalid(rules({ field: 'id' }), 'shape');
  invalid(rules({ field: 'id', effect: 'remove', note: 'x' }), 'shape');
  invalid(rules({ field: 'id', effect: 'hide' }), 'shape');
  invalid(rules({ field: 'id', effect: 'Remove' }), 'shape');
  invalid(Object.defineProperty({ ...PROFILE }, 'rules', { get: () => [], enumerable: true }), 'shape');
  invalid(null, 'shape');
  const { proxy, revoke } = Proxy.revocable({ ...PROFILE }, {});
  revoke();
  invalid(proxy, 'shape');

  for (const opts of [{ maxOutputBytes: 0 }, { maxOutputBytes: 1.5 }, { maxOutputBytes: MAX_OUTPUT_BYTES + 1 }, { maxOutputBytes: '10' }, { other: 1 }, null]) {
    invalid(PROFILE, 'options', opts);
  }

  invalid({ ...PROFILE, resourceType: 'Project' }, 'unknown_type_or_action');
  invalid({ ...PROFILE, action: 'delete' }, 'unknown_type_or_action');
  invalid(PROFILE, 'unknown_type_or_action', undefined, { ...compiled }); // not from compilePolicy
  invalid({ ...PROFILE, action: 'update' }, 'not_read');

  for (const field of ['secretKey', 'ownerId', 'nope', '__proto__']) invalid(rules({ field, effect: 'remove' }), 'field_not_disclosable');
  invalid(rules({ field: 'title', effect: 'remove' }, { field: 'title', effect: 'block' }), 'duplicate_field');
  invalid(rules({ field: 'priority', effect: 'mask' }), 'mask_not_string'); // numbers are removed, not masked
  invalid(rules({ field: 'escalated', effect: 'mask' }), 'mask_not_string');
  invalid(rules({ field: 'title', effect: 'mask' }), 'mask_writable'); // update accepts title
  invalid(rules({ field: 'status', effect: 'mask' }), 'mask_writable');
  invalid({ ...PROFILE, rules: [{ field: 'internalNote', effect: 'mask' }] }, 'mask_text'); // no mask text
  for (const mask of ['', 'x'.repeat(65), 'a\uD800', 7]) invalid({ ...PROFILE, mask, rules: [] }, 'mask_text');
  protect({ mask: 'x'.repeat(64), rules: [{ field: 'internalNote', effect: 'mask' }] });
  protect({ mask: '\u{1F512}', rules: [{ field: 'id', effect: 'mask' }] });
});

test('protected: the sealed bytes are the UTF-8 JSON of the projection when the profile has no rules', () => {
  const response = sealed(protectRead(protect(), agent, source()));
  assert.equal(response.contentType, 'application/json');
  const dto = projectRead(compiled, agent, source());
  assert.deepEqual(Buffer.from(response.copyBytes()), Buffer.from(JSON.stringify(dto.dto)));
  assert.deepEqual({ ...response.evidence }, { profileId: 'ticket-read', revision: 3, outcome: 'allow', detectorVersions: [], findingCount: 0 });
});

test('mask: an allowed string field becomes the fixed text; a field that is not allowed stays absent', () => {
  const p = protect({ mask: '[masked]', rules: [{ field: 'internalNote', effect: 'mask' }] });
  const a = sealed(protectRead(p, agent, source()));
  assert.equal(bodyOf(a).internalNote, '[masked]');
  assert.doesNotMatch(Buffer.from(a.copyBytes()).toString(), /NOTE-SECRET/);
  assert.equal(a.evidence.outcome, 'redact');
  const e = sealed(protectRead(p, employee, source()));
  assert.deepEqual(Object.keys(bodyOf(e)), ['id', 'title', 'status']); // no placeholder for what is not allowed
  assert.equal(e.evidence.outcome, 'allow');
  // An allowed field that the source does not have is not invented by the mask.
  const { internalNote: _n, ...rest } = VALUES;
  void _n;
  assert.ok(!('internalNote' in bodyOf(sealed(protectRead(p, agent, source(rest))))));
});

test('remove: the field is gone, key and value; precedence block > remove > mask is per field', () => {
  const p = protect({ mask: '#', rules: [{ field: 'priority', effect: 'remove' }, { field: 'internalNote', effect: 'mask' }] });
  const a = sealed(protectRead(p, agent, source()));
  assert.deepEqual(bodyOf(a), { id: 't-1', title: 'Printer on fire', status: 'open', internalNote: '#', escalated: false });
  assert.equal(a.evidence.outcome, 'redact');
});

test('block: an allowed, present field withholds the whole response; otherwise the block rule does nothing', () => {
  const p = protect({ rules: [{ field: 'escalated', effect: 'block' }] });
  refused(protectRead(p, agent, source()), 'blocked', 'BLOCKED_FIELD');
  assert.equal(sealed(protectRead(p, employee, source())).evidence.outcome, 'allow'); // employee: escalated not allowed
  const { escalated: _e, ...rest } = VALUES;
  void _e;
  sealed(protectRead(p, agent, source(rest))); // absent: nothing to block
  // Block wins over everything else in the same profile.
  refused(protectRead(protect({ mask: 'x', rules: [{ field: 'id', effect: 'block' }, { field: 'internalNote', effect: 'mask' }] }), employee, source()), 'blocked', 'BLOCKED_FIELD');
});

test('errors: a forged protection, projection failures, and a decision for another action than the profile', () => {
  const p = protect();
  refused(protectRead({ ...p }, agent, source()), 'error', 'INVALID_PROFILE');
  refused(protectRead(undefined, agent, source()), 'error', 'INVALID_PROFILE');
  refused(protectRead(p, decideOn(compiled, 'u-emp', ['nobody']), source()), 'error', 'NOT_ALLOWED');
  refused(protectRead(p, agent, source(VALUES, { version: '8' })), 'error', 'BINDING_MISMATCH');
  refused(protectRead(p, agent, source({ ...VALUES, title: 42 })), 'error', 'INVALID_SOURCE');
  // The profile was compiled against another CompiledPolicy than the decision.
  const other = compileWith(typedCatalog, { ...typedPolicyRef, digest: 'sha256:other' });
  refused(protectRead(p, decideOn(other, 'u-agent', ['agent']), source()), 'error', 'BINDING_MISMATCH');
  // Same compiled policy, profile of the other read action.
  const audit = compileProtectionProfile(twoReads, { ...PROFILE, action: 'audit' });
  assert.equal(audit.status, 'ok');
  refused(protectRead(audit.protection, decideOn(twoReads, 'u-agent', ['agent']), source()), 'error', 'PROFILE_MISMATCH');
});

test('LIMIT_EXCEEDED: the UTF-8 byte count is measured exactly; nothing is truncated or partly sent', () => {
  const values = { ...VALUES, title: 'é\u{1F600}あ'.repeat(10) };
  const n = sealed(protectRead(protect(), agent, source(values))).copyBytes().length;
  assert.equal(n, Buffer.byteLength(JSON.stringify(projectRead(compiled, agent, source(values)).dto)));
  assert.equal(sealed(protectRead(protect({}, { maxOutputBytes: n }), agent, source(values))).copyBytes().length, n);
  refused(protectRead(protect({}, { maxOutputBytes: n - 1 }), agent, source(values)), 'error', 'LIMIT_EXCEEDED');
  refused(protectRead(protect({}, { maxOutputBytes: 1 }), agent, source(values)), 'error', 'LIMIT_EXCEEDED');
  // The default limit is 1 MiB of output.
  const big = { ...VALUES, internalNote: 'x'.repeat(MAX_OUTPUT_BYTES) };
  refused(protectRead(protect(), agent, source(big)), 'error', 'LIMIT_EXCEEDED');
});

test('LIMIT_EXCEEDED is decided before serializing: the JSON text of an oversized field is never built', () => {
  // 1 Mi NUL characters: 6 bytes each once escaped (\u0000); the JSON text would be ~6 MiB.
  const huge = { ...VALUES, internalNote: '\u0000'.repeat(MAX_OUTPUT_BYTES) };
  // Escaping counted exactly: 170 escaped characters of each kind fit or not by the byte.
  const escapes = { ...VALUES, title: '"\\\b\t\n\f\r\u0000\u001f\u007f'.repeat(17) };
  const n = Buffer.byteLength(JSON.stringify(projectRead(compiled, agent, source(escapes)).dto));
  const fits = protect({}, { maxOutputBytes: n });
  const short = protect({}, { maxOutputBytes: n - 1 });
  const unlimited = protect();
  const original = JSON.stringify;
  const calls = [];
  JSON.stringify = (...args) => {
    calls.push(args[0]);
    return original.apply(JSON, args);
  };
  let results;
  try {
    results = [protectRead(unlimited, agent, source(huge)), protectRead(short, agent, source(escapes)), protectRead(fits, agent, source(escapes))];
  } finally {
    JSON.stringify = original;
  }
  refused(results[0], 'error', 'LIMIT_EXCEEDED');
  refused(results[1], 'error', 'LIMIT_EXCEEDED');
  assert.equal(sealed(results[2]).copyBytes().length, n);
  assert.equal(calls.length, 1, 'serialized only the response that fits');
});

test('D03: copyBytes returns a new copy each time; changing a copy or the source changes nothing sealed', () => {
  const src = source();
  const response = sealed(protectRead(protect(), agent, src));
  const first = response.copyBytes();
  const before = Buffer.from(first);
  assert.notEqual(response.copyBytes(), first);
  assert.notEqual(response.copyBytes().buffer, first.buffer);
  first.fill(0x41);
  src.values.title = 'changed after sealing';
  src.values.internalNote = 'changed after sealing';
  delete src.values.id;
  assert.deepEqual(Buffer.from(response.copyBytes()), before);
});

test('D03: the response and its evidence are frozen; the bytes cannot be replaced', () => {
  const response = sealed(protectRead(protect(), agent, source()));
  for (const o of [response, response.evidence, response.evidence.detectorVersions]) assert.ok(Object.isFrozen(o));
  assert.throws(() => { response.copyBytes = () => new Uint8Array([0x7b, 0x7d]); }, TypeError);
  assert.throws(() => { response.evidence.outcome = 'allow'; }, TypeError);
  assert.deepEqual(Object.keys(response).sort(), ['contentType', 'copyBytes', 'evidence']);
});

test('D03: toJSON hooks on the built-in prototypes do not reach the sealed bytes (null-prototype object of primitives)', () => {
  const p = protect();
  const expected = Buffer.from(sealed(protectRead(p, agent, source())).copyBytes());
  const hooks = [String.prototype, Number.prototype, Boolean.prototype, Object.prototype];
  try {
    for (const proto of hooks) Object.defineProperty(proto, 'toJSON', { value: () => 'HIJACKED', configurable: true, writable: true });
    assert.equal(JSON.stringify({ a: 'x' }), '"HIJACKED"'); // the hooks are live
    assert.deepEqual(Buffer.from(sealed(protectRead(p, agent, source())).copyBytes()), expected);
  } finally {
    for (const proto of hooks) delete proto.toJSON;
  }
  // A toJSON key in the values is an unknown field: the whole response is refused.
  refused(protectRead(p, agent, source({ ...VALUES, toJSON: 'x' })), 'error', 'INVALID_SOURCE');
});

test('escaping is JSON\'s: quotes, backslashes, control characters; non-ASCII stays as UTF-8 bytes', () => {
  const title = '"\\\b\f\n\r\t\u0000\u001f\u007f  é\u{1F600}</script>';
  const bytes = sealed(protectRead(protect(), agent, source({ ...VALUES, title }))).copyBytes();
  assert.deepEqual(Buffer.from(bytes), Buffer.from(JSON.stringify(projectRead(compiled, agent, source({ ...VALUES, title })).dto)));
  assert.equal(bodyOf({ copyBytes: () => bytes }).title, title);
});

test('protectedSchemaOf: removed and blocked fields are gone, masked fields are the constant; every response conforms', () => {
  const p = protect({ mask: '[masked]', rules: [{ field: 'internalNote', effect: 'mask' }, { field: 'priority', effect: 'remove' }, { field: 'escalated', effect: 'block' }] });
  const schema = protectedSchemaOf(p);
  assert.deepEqual(JSON.parse(JSON.stringify(schema.properties)), {
    id: { type: 'string' }, title: { type: 'string' }, status: { type: 'string' }, internalNote: { type: 'string', const: '[masked]' },
  });
  assert.equal(schema.additionalProperties, false);
  assert.ok(Object.isFrozen(schema) && Object.isFrozen(schema.properties));
  assert.equal(protectedSchemaOf({ ...p }), undefined);
  const validate = new Ajv2020({ strict: true }).compile(schema);
  const { escalated: _e, ...rest } = VALUES;
  void _e;
  for (const d of [agent, employee]) {
    const body = bodyOf(sealed(protectRead(p, d, source(rest))));
    assert.ok(validate(body), JSON.stringify(validate.errors));
  }
  assert.equal(validate({ internalNote: 'NOTE-SECRET' }), false);
  assert.equal(validate({ priority: 2 }), false);
});
