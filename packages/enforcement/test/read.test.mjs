// enforceRead (E1-01; acceptance E01; 04 §4). Unit cases over the typed test catalog: the order of
// the host callbacks, the stale retry, every refusal stage, and that only sealed bytes come out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authorize, compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { compileProtectionProfile, protectRead } from '@accesskit-js/protector-json';
import * as enforcement from '@accesskit-js/enforcement';
import { enforceRead, ENFORCEMENT_REASON_CODES } from '@accesskit-js/enforcement';
import { typedCatalog, typedCatalogRef, typedPolicy, typedPolicyRef } from '../../../test/support/typed-catalog.mjs';

/** A result without its evidence (E1-03), for comparing the E1-01/E1-02 shape. */
const bare = ({ evidence, ...rest }) => rest;

const compileWith = (policyRef = typedPolicyRef) => {
  const r = compilePolicy(typedPolicy, policyRef, typedCatalog, typedCatalogRef, createCaslProvider());
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.compiled;
};
const compiled = compileWith();
const protect = (c, rules = [], mask) => {
  const r = compileProtectionProfile(c, { profileId: 'ticket-read', revision: 1, resourceType: 'Ticket', action: 'read', ...(mask ? { mask } : {}), rules });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  return r.protection;
};
const protection = protect(compiled);

const principal = (id, roles, epoch = 'e1') => ({ id, kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles, accessEpoch: epoch });
const RESOURCE = Object.freeze({ type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', attributes: { ownerId: 'u-emp', restricted: false, status: 'open', priority: 2 } });
const VALUES = Object.freeze({ id: 't-1', title: 'Printer on fire', status: 'open', internalNote: 'NOTE-SECRET', priority: 2, escalated: false, secretKey: 'KEY-SECRET' });
const SECRETS = ['NOTE-SECRET', 'KEY-SECRET', 'Printer on fire'];

/** A plan whose callbacks record the order they were called in. */
function planOf(o = {}) {
  const calls = [];
  const row = { resource: structuredClone(RESOURCE), values: { ...VALUES } };
  const plan = {
    compiled, protection, resourceId: 't-1', principal: principal('u-agent', ['agent']), expectedAccessEpoch: 'e1',
    load: async () => { calls.push('load'); return row; },
    finalCheck: async () => { calls.push('finalCheck'); return true; },
    ...o,
  };
  return { plan, calls, row };
}
const sourceOf = (row) => ({ type: row.resource.type, id: row.resource.id, tenantId: row.resource.tenantId, version: row.resource.version, values: row.values });
const refused = (r, stage, reasonCode, staleRetry = false) => assert.deepEqual(bare(r), { status: 'refused', stage, reasonCode, staleRetry });
const noSecrets = (r) => {
  const text = JSON.stringify(r, (k, v) => (k === 'response' ? '[sealed]' : v));
  for (const s of SECRETS) assert.ok(!text.includes(s), s);
};

test('exports: the read and write compositions, the owner, and the closed list of their own reason codes', () => {
  assert.deepEqual(Object.keys(enforcement).sort(), ['ENFORCEMENT_REASON_CODES', 'METRIC_NAMES', 'createOwner', 'enforceRead', 'enforceWrite', 'listPresenterOf']);
  assert.deepEqual(ENFORCEMENT_REASON_CODES, ['NOT_FOUND', 'RESOURCE_MISMATCH', 'FINAL_CHECK_FAILED', 'HOST_ERROR', 'ABORTED', 'DEADLINE_EXCEEDED']);
  assert.ok(Object.isFrozen(ENFORCEMENT_REASON_CODES));
});

test('E01: deliver holds only the sealed response: the bytes protectRead makes of the same row and decision', async () => {
  const { plan, calls, row } = planOf();
  const r = await enforceRead(plan);
  assert.equal(r.status, 'deliver', JSON.stringify(r));
  assert.deepEqual(Object.keys(r).sort(), ['evidence', 'response', 'staleRetry', 'status']);
  assert.ok(Object.isFrozen(r));
  assert.equal(r.staleRetry, false);
  const decision = authorize(compiled, { principal: plan.principal, resource: row.resource, action: 'read', expectedAccessEpoch: 'e1' });
  const expected = protectRead(protection, decision, sourceOf(row));
  assert.deepEqual(Buffer.from(r.response.copyBytes()), Buffer.from(expected.response.copyBytes()));
  assert.deepEqual(JSON.parse(Buffer.from(r.response.copyBytes()).toString()), { id: 't-1', title: 'Printer on fire', status: 'open', internalNote: 'NOTE-SECRET', priority: 2, escalated: false });
  assert.deepEqual(calls, ['load', 'finalCheck']);
});

test('E01: the final check runs after sealing: it can withhold the bytes, never change them', async () => {
  let during;
  const { plan, row } = planOf({
    finalCheck: () => {
      row.values.title = 'changed during the final check';
      row.values.internalNote = 'changed during the final check';
      during = true;
      return true;
    },
  });
  const r = await enforceRead(plan);
  assert.ok(during);
  assert.equal(JSON.parse(Buffer.from(r.response.copyBytes()).toString()).title, 'Printer on fire');
  for (const [name, check, reason] of [
    ['false', () => false, 'FINAL_CHECK_FAILED'], ['truthy but not true', () => 1, 'FINAL_CHECK_FAILED'], ['async false', async () => false, 'FINAL_CHECK_FAILED'],
    ['throws', () => { throw new Error('epoch moved'); }, 'HOST_ERROR'], ['rejects', () => Promise.reject(new Error('x')), 'HOST_ERROR'],
  ]) {
    const w = await enforceRead(planOf({ finalCheck: check }).plan);
    refused(w, 'final_check', reason, false);
    noSecrets(w);
    assert.ok(!('response' in w), name);
  }
  // Without a final check the sealed response is delivered.
  assert.equal((await enforceRead(planOf({ finalCheck: undefined }).plan)).status, 'deliver');
});

test('load: no row, a host error or another row refuses before any decision; nothing later runs', async () => {
  const cases = [
    ['no row', () => undefined, 'NOT_FOUND'],
    ['async no row', async () => undefined, 'NOT_FOUND'],
    ['throws', () => { throw new Error('db down'); }, 'HOST_ERROR'],
    ['rejects', () => Promise.reject(new Error('db down')), 'HOST_ERROR'],
    ['another id', () => ({ resource: { ...RESOURCE, id: 't-2' }, values: { ...VALUES, id: 't-2' } }), 'RESOURCE_MISMATCH'],
    ['another type', () => ({ resource: { ...RESOURCE, type: 'Project' }, values: VALUES }), 'RESOURCE_MISMATCH'],
    ['no values', () => ({ resource: RESOURCE }), 'RESOURCE_MISMATCH'],
    ['null', () => null, 'RESOURCE_MISMATCH'],
    ['a bare snapshot', () => RESOURCE, 'RESOURCE_MISMATCH'],
  ];
  for (const [name, load, reason] of cases) {
    const { plan, calls } = planOf({ load, refreshPrincipal: () => { calls.push('refresh'); }, finalCheck: () => { calls.push('finalCheck'); return true; } });
    refused(await enforceRead(plan), 'load', reason);
    assert.deepEqual(calls, [], name);
  }
});

test('authorize: a deny or error refuses with the core reason code; no bytes, no final check', async () => {
  const restricted = { resource: { ...RESOURCE, attributes: { ...RESOURCE.attributes, restricted: true } }, values: VALUES };
  for (const [name, o, reason] of [
    ['mandatory deny', { load: () => restricted }, 'MANDATORY_DENY'],
    ['no matching grant', { principal: principal('u-other', ['employee']) }, 'NO_GRANT'],
    ['another tenant', { principal: { ...principal('u-agent', ['agent']), tenantId: 'org-b' } }, 'TENANT_MISMATCH'],
  ]) {
    const { plan, calls } = planOf(o);
    const r = await enforceRead(plan);
    assert.equal(r.status, 'refused', name);
    assert.equal(r.stage, 'authorize', name);
    assert.equal(r.reasonCode, reason, name);
    noSecrets(r);
    assert.ok(!calls.includes('finalCheck'), name);
  }
});

test('STALE_CONTEXT: at most one retry with the refreshed principal (03 §2)', async () => {
  const stale = principal('u-agent', ['agent'], 'e0');
  // Refreshed: decided again and delivered, marked as retried.
  let refreshes = 0;
  let r = await enforceRead(planOf({ principal: stale, refreshPrincipal: async () => { refreshes++; return { principal: principal('u-agent', ['agent'], 'e2'), expectedAccessEpoch: 'e2' }; } }).plan);
  assert.equal(r.status, 'deliver');
  assert.equal(r.staleRetry, true);
  assert.equal(refreshes, 1);
  // Still stale after the refresh: refused, never a second refresh.
  refreshes = 0;
  r = await enforceRead(planOf({ principal: stale, refreshPrincipal: () => { refreshes++; return { principal: stale, expectedAccessEpoch: 'e1' }; } }).plan);
  refused(r, 'authorize', 'STALE_CONTEXT', true);
  assert.equal(refreshes, 1);
  // The refreshed principal decides: it may lose the permission.
  r = await enforceRead(planOf({ principal: stale, refreshPrincipal: () => ({ principal: principal('u-agent', ['auditor'], 'e2'), expectedAccessEpoch: 'e2' }) }).plan);
  assert.equal(r.status, 'refused');
  assert.equal(r.reasonCode, 'NO_GRANT');
  // No refreshed principal, no refresh callback, or a refresh that throws.
  refused(await enforceRead(planOf({ principal: stale, refreshPrincipal: () => undefined }).plan), 'authorize', 'STALE_CONTEXT', true);
  refused(await enforceRead(planOf({ principal: stale }).plan), 'authorize', 'STALE_CONTEXT', false);
  refused(await enforceRead(planOf({ principal: stale, refreshPrincipal: () => { throw new Error('directory down'); } }).plan), 'authorize', 'HOST_ERROR', false);
  // A fresh principal is never refreshed.
  refreshes = 0;
  await enforceRead(planOf({ refreshPrincipal: () => { refreshes++; } }).plan);
  assert.equal(refreshes, 0);
});

test('protect: a blocked profile, a profile of another policy or an invalid row refuses with the protection reason', async () => {
  const blocking = protect(compiled, [{ field: 'internalNote', effect: 'block' }]);
  const other = protect(compileWith({ ...typedPolicyRef, digest: 'sha256:other' }));
  for (const [name, o, reason] of [
    ['blocked', { protection: blocking }, 'BLOCKED_FIELD'],
    ['profile of another compiled policy', { protection: other }, 'BINDING_MISMATCH'],
    ['ill-typed value', { load: () => ({ resource: RESOURCE, values: { ...VALUES, priority: '2' } }) }, 'INVALID_SOURCE'],
    ['column outside the catalog', { load: () => ({ resource: RESOURCE, values: { ...VALUES, ownerId: 'u-emp' } }) }, 'INVALID_SOURCE'],
  ]) {
    const { plan, calls } = planOf(o);
    const r = await enforceRead(plan);
    refused(r, 'protect', reason);
    noSecrets(r);
    assert.ok(!calls.includes('finalCheck'), name);
  }
  // A masked field: the sealed bytes hold the mask, never the value.
  const masked = await enforceRead(planOf({ protection: protect(compiled, [{ field: 'internalNote', effect: 'mask' }], '[withheld]') }).plan);
  assert.equal(JSON.parse(Buffer.from(masked.response.copyBytes()).toString()).internalNote, '[withheld]');
});

test('never throws: a plan whose properties throw, or callbacks that are not functions, are a host error', async () => {
  const throwing = new Proxy(planOf().plan, { get: (t, k) => { if (k === 'load') throw new Error('trap'); return t[k]; } });
  refused(await enforceRead(throwing), 'load', 'HOST_ERROR');
  refused(await enforceRead(planOf({ load: 'not a function' }).plan), 'load', 'HOST_ERROR');
  refused(await enforceRead(planOf({ finalCheck: 'not a function' }).plan), 'final_check', 'HOST_ERROR');
  // Callbacks may use `this` (the plan).
  const self = planOf().plan;
  self.row = { resource: RESOURCE, values: VALUES };
  self.load = function () { return this.row; };
  assert.equal((await enforceRead(self)).status, 'deliver');
});
