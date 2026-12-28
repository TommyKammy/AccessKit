// enforceWrite (E1-01; acceptance E01 with D04; 04 §4; 03 §4 更新). Unit cases over the write test
// catalog: the commit gets only validated changes and is never called after a refusal; a failed
// commit or response never looks like success; the response is re-authorized and sealed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { compileProtectionProfile } from '@accesskit-js/protector-json';
import { enforceWrite } from '@accesskit-js/enforcement';
import { writeCatalog, writeCatalogRef, writePolicy, writePolicyRef } from '../../../test/support/write-catalog.mjs';

/** A result without its evidence (E1-03), for comparing the E1-01/E1-02 shape. */
const bare = ({ evidence, ...rest }) => rest;

const r0 = compilePolicy(writePolicy, writePolicyRef, writeCatalog, writeCatalogRef, createCaslProvider());
assert.equal(r0.status, 'ok', JSON.stringify(r0));
const compiled = r0.compiled;
const p0 = compileProtectionProfile(compiled, { profileId: 'ticket-read', revision: 1, resourceType: 'Ticket', action: 'read', rules: [{ field: 'internalNote', effect: 'remove' }] });
assert.equal(p0.status, 'ok', JSON.stringify(p0));
const protection = p0.protection;

const principal = (id, roles, epoch = 'e1') => ({ id, kind: 'human', tenantId: 'org-a', active: true, membershipActive: true, roles, accessEpoch: epoch });
const RESOURCE = Object.freeze({ type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', attributes: { ownerId: 'u-emp', restricted: false, status: 'open', priority: 2 } });
const AFTER_VALUES = Object.freeze({ id: 't-1', title: 'Printer on fire', status: 'closed', internalNote: 'NOTE-SECRET', priority: 2, escalated: false, secretKey: 'KEY-SECRET' });
const after = (o = {}) => ({ resource: { ...RESOURCE, version: '8', attributes: { ...RESOURCE.attributes, status: 'closed' } }, values: { ...AFTER_VALUES }, ...o });

function planOf(o = {}) {
  const calls = [];
  const commands = [];
  const plan = {
    compiled, resourceType: 'Ticket', action: 'update', resourceId: 't-1', principal: principal('u-agent', ['agent']), expectedAccessEpoch: 'e1',
    input: { status: 'closed' },
    load: async () => { calls.push('load'); return structuredClone(RESOURCE); },
    commit: async (command) => { calls.push('commit'); commands.push(command); return { status: 'committed', after: after() }; },
    respond: { protection, finalCheck: async () => { calls.push('finalCheck'); return true; } },
    ...o,
  };
  return { plan, calls, commands };
}
const bodyOf = (r) => JSON.parse(Buffer.from(r.response.copyBytes()).toString());

test('E01/D04: the commit gets only the validated changes and the authorized target; the response is sealed', async () => {
  const input = { status: 'closed', priority: -0 };
  const { plan, calls, commands } = planOf({ input });
  const r = await enforceWrite(plan);
  assert.equal(r.status, 'committed', JSON.stringify(r));
  assert.deepEqual(Object.keys(r).sort(), ['evidence', 'response', 'staleRetry', 'status']);
  assert.ok(Object.isFrozen(r));
  assert.deepEqual(calls, ['load', 'commit', 'finalCheck']);
  assert.equal(commands.length, 1);
  const [command] = commands;
  assert.deepEqual(Object.keys(command).sort(), ['accessEpoch', 'changes', 'target']);
  assert.equal(command.accessEpoch, 'e1');
  assert.ok(Object.isFrozen(command) && Object.isFrozen(command.target) && Object.isFrozen(command.changes));
  assert.deepEqual({ ...command.target }, { type: 'Ticket', id: 't-1', tenantId: 'org-a', version: '7', action: 'update' });
  assert.notEqual(command.changes, input);
  assert.equal(Object.getPrototypeOf(command.changes), null);
  assert.equal(JSON.stringify(command.changes), '{"status":"closed","priority":0}');
  input.status = 'changed after the call';
  assert.equal(command.changes.status, 'closed');
  // The response: the committed row, re-authorized for read and sealed (internalNote removed, secretKey never).
  assert.deepEqual(bodyOf(r), { id: 't-1', title: 'Printer on fire', status: 'closed', priority: 2, escalated: false });
});

test('E01/D04: no commit after a refused load, decision or input; the reason and stage say why', async () => {
  const restricted = { ...RESOURCE, attributes: { ...RESOURCE.attributes, restricted: true } };
  const cases = [
    ['no row', { load: () => undefined }, 'load', 'NOT_FOUND'],
    ['load throws', { load: () => { throw new Error('db down'); } }, 'load', 'HOST_ERROR'],
    ['another row', { load: () => ({ ...RESOURCE, id: 't-2' }) }, 'load', 'RESOURCE_MISMATCH'],
    ['mandatory deny', { load: () => restricted }, 'authorize', 'MANDATORY_DENY'],
    ['no grant', { principal: principal('u-other', ['auditor']) }, 'authorize', 'NO_GRANT'],
    ['unknown field', { input: { status: 'closed', ownerId: 'u-agent' } }, 'validate', 'UNKNOWN_FIELD'],
    ['hard-prohibited field', { input: { status: 'closed', secretKey: 'k' } }, 'validate', 'FIELD_NOT_ALLOWED'],
    ['not granted to the employee', { principal: principal('u-emp', ['employee']), input: { status: 'closed' } }, 'validate', 'FIELD_NOT_ALLOWED'],
    ['ill-typed', { input: { priority: '1' } }, 'validate', 'INVALID_VALUE'],
    ['empty', { input: {} }, 'validate', 'INVALID_INPUT'],
    ['a read allow is no write allow', { action: 'read' }, 'validate', 'BINDING_MISMATCH'],
    ['another write action', { action: 'escalate', input: { status: 'closed' } }, 'authorize', 'NO_GRANT'],
  ];
  for (const [name, o, stage, reasonCode] of cases) {
    const { plan, calls } = planOf(o);
    const r = await enforceWrite(plan);
    assert.deepEqual(bare(r), { status: 'refused', stage, reasonCode, staleRetry: false }, name);
    assert.ok(!calls.includes('commit') && !calls.includes('finalCheck'), name);
  }
});

test('commit: rejected, thrown or malformed outcomes never look like a success, and nothing is sealed', async () => {
  for (const [name, commit, status] of [
    ['rejected', () => ({ status: 'rejected' }), { status: 'rejected' }],
    ['throws', () => { throw new Error('deadlock'); }, { status: 'commit_unknown', reasonCode: 'HOST_ERROR' }],
    ['rejects', () => Promise.reject(new Error('timeout')), { status: 'commit_unknown', reasonCode: 'HOST_ERROR' }],
    ['unknown status', () => ({ status: 'ok' }), { status: 'commit_unknown', reasonCode: 'HOST_ERROR' }],
    ['nothing', () => undefined, { status: 'commit_unknown', reasonCode: 'HOST_ERROR' }],
    ['a getter that throws', () => Object.defineProperty({}, 'status', { get: () => { throw new Error('x'); } }), { status: 'commit_unknown', reasonCode: 'HOST_ERROR' }],
  ]) {
    const { plan, calls } = planOf({ commit });
    const r = await enforceWrite(plan);
    assert.deepEqual(bare(r), { ...status, staleRetry: false }, name);
    assert.ok(!calls.includes('finalCheck'), name);
  }
});

test('response: re-authorized on the committed resource; withheld (never undoing the commit) when that fails', async () => {
  // Committed without a response plan.
  assert.deepEqual(bare(await enforceWrite(planOf({ respond: undefined }).plan)), { status: 'committed', staleRetry: false });
  const cases = [
    // The employee may retitle their own ticket, but has no read grant: committed, nothing to show.
    ['no read permission', { principal: principal('u-emp', ['employee']), input: { title: 'x' } }, 'authorize', 'NO_GRANT'],
    ['no committed resource', { commit: () => ({ status: 'committed' }) }, 'load', 'NOT_FOUND'],
    ['another resource', { commit: () => ({ status: 'committed', after: after({ resource: { ...RESOURCE, id: 't-2' } }) }) }, 'load', 'RESOURCE_MISMATCH'],
    ['ill-typed committed row', { commit: () => ({ status: 'committed', after: after({ values: { ...AFTER_VALUES, priority: '2' } }) }) }, 'protect', 'INVALID_SOURCE'],
    ['final check fails', { respond: { protection, finalCheck: () => false } }, 'final_check', 'FINAL_CHECK_FAILED'],
    ['final check throws', { respond: { protection, finalCheck: () => { throw new Error('x'); } } }, 'final_check', 'HOST_ERROR'],
  ];
  for (const [name, o, stage, reasonCode] of cases) {
    const r = await enforceWrite(planOf(o).plan);
    assert.deepEqual(bare(JSON.parse(JSON.stringify(r))), { status: 'committed', staleRetry: false, responseRefused: { stage, reasonCode } }, name);
    assert.ok(!('response' in r), name);
    assert.ok(!JSON.stringify(r).includes('SECRET'), name);
  }
  // Once the outcome says committed, a throwing `after` or response plan withholds only the
  // response: the result stays committed and enforceWrite still never throws.
  const throwingAfter = () => Object.defineProperty({ status: 'committed' }, 'after', { get: () => { throw new Error('x'); } });
  for (const [name, o] of [
    ['an `after` getter that throws', { commit: throwingAfter }],
    ['a `respond` getter that throws', {}],
    ['a `protection` getter that throws', { respond: Object.defineProperty({}, 'protection', { get: () => { throw new Error('x'); } }) }],
  ]) {
    const { plan, calls, commands } = planOf(o);
    const target = name.startsWith('a `respond`') ? Object.defineProperty(plan, 'respond', { get: () => { throw new Error('x'); } }) : plan;
    const r = await enforceWrite(target);
    assert.deepEqual(bare(JSON.parse(JSON.stringify(r))), { status: 'committed', staleRetry: false, responseRefused: { stage: 'load', reasonCode: 'HOST_ERROR' } }, name);
    assert.ok(!('response' in r), name);
    if (o.commit === undefined) assert.equal(commands.length, 1, name);
    assert.ok(!calls.includes('finalCheck'), name);
  }
  // Without a response plan, a throwing `after` is never read.
  assert.deepEqual(bare(await enforceWrite(planOf({ respond: undefined, commit: throwingAfter }).plan)), { status: 'committed', staleRetry: false });
  // The read is decided again on the committed snapshot, not taken over from the write decision.
  const moved = after({ resource: { ...RESOURCE, version: '8', tenantId: 'org-b' }, values: { ...AFTER_VALUES } });
  const hidden = await enforceWrite(planOf({ commit: () => ({ status: 'committed', after: moved }) }).plan);
  assert.deepEqual(bare(JSON.parse(JSON.stringify(hidden))), { status: 'committed', staleRetry: false, responseRefused: { stage: 'authorize', reasonCode: 'TENANT_MISMATCH' } });
});

test('STALE_CONTEXT: one retry with the refreshed principal; the write and its response use it', async () => {
  let refreshes = 0;
  const stale = principal('u-agent', ['agent'], 'e0');
  const { plan, commands } = planOf({ principal: stale, refreshPrincipal: () => { refreshes++; return { principal: principal('u-agent', ['agent'], 'e2'), expectedAccessEpoch: 'e2' }; } });
  const r = await enforceWrite(plan);
  assert.equal(r.status, 'committed');
  assert.equal(r.staleRetry, true);
  assert.ok(r.response);
  assert.equal(refreshes, 1);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].accessEpoch, 'e2'); // E02: the epoch of the decision the write was made on
  const still = await enforceWrite(planOf({ principal: stale, refreshPrincipal: () => ({ principal: stale, expectedAccessEpoch: 'e1' }) }).plan);
  assert.deepEqual(bare(still), { status: 'refused', stage: 'authorize', reasonCode: 'STALE_CONTEXT', staleRetry: true });
  const thrown = await enforceWrite(planOf({ principal: stale, refreshPrincipal: () => { throw new Error('x'); } }).plan);
  assert.deepEqual(bare(thrown), { status: 'refused', stage: 'authorize', reasonCode: 'HOST_ERROR', staleRetry: false });
});

test('never throws: a throwing plan or input is a refusal before any commit', async () => {
  const { proxy, revoke } = Proxy.revocable({ status: 'closed' }, {});
  revoke();
  const { plan, calls } = planOf({ input: proxy });
  assert.deepEqual(bare(await enforceWrite(plan)), { status: 'refused', stage: 'validate', reasonCode: 'INVALID_INPUT', staleRetry: false });
  assert.ok(!calls.includes('commit'));
  const throwing = new Proxy(planOf().plan, { get: (t, k) => { if (k === 'compiled') throw new Error('trap'); return t[k]; } });
  assert.deepEqual(bare(await enforceWrite(throwing)), { status: 'refused', stage: 'load', reasonCode: 'HOST_ERROR', staleRetry: false });
});

test('V2-18: a staged item cannot escape on rollback, unknown commit, repeated preparation, substitution or stale visibility', async () => {
  for (const mode of ['rollback', 'unknown', 'twice', 'replace', 'version', 'stale', 'missing', 'pending', 'copy']) {
    const { plan, calls } = planOf();
    if (mode === 'stale') plan.respond.finalCheck = () => 'stale';
    if (mode === 'missing') delete plan.respond.finalCheck;
    let verdict;
    plan.commit = async (_command, _context, prepare) => {
      const row = after();
      const pending = prepare(row);
      if (mode === 'pending') return { status: 'committed', after: row };
      verdict = await pending;
      if (mode === 'rollback') return { status: 'rejected' };
      if (mode === 'unknown') throw new Error('unknown');
      if (mode === 'twice') verdict = await prepare(row);
      if (mode === 'version') row.resource.version = '9';
      return { status: 'committed', after: mode === 'replace' ? after() : row, prepared: mode === 'copy' ? { ...verdict } : verdict };
    };
    const r = await enforceWrite(plan);
    if (mode !== 'pending') assert.equal(verdict.status, ['missing','twice'].includes(mode) ? 'refused' : 'ready', mode);
    assert.equal(r.status, mode === 'rollback' ? 'rejected' : mode === 'unknown' ? 'commit_unknown' : 'committed', mode);
    assert.equal(r.response, undefined, mode);
    assert.deepEqual(calls, ['load'], mode);
  }
});
