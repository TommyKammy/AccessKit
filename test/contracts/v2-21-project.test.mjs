import assert from 'node:assert/strict';
import { test } from 'node:test';
import fc from 'fast-check';
import { params } from '../support/runs.mjs';
import { authorize, planAccess } from '@accesskit-js/core';
import { protectRead, validateWrite } from '@accesskit-js/protector-json';
import { projectDefinition } from '../../examples/reference-host/config/project-contract.mjs';
import { projectSettings } from '../../examples/reference-host/src/project/settings.mjs';

const principal = { id: 'alex', tenantId: 'org-a', kind: 'human', roles: ['agent'],
  accessEpoch: '1', active: true, membershipActive: true };
const row = { type: 'Project', tenantId: 'org-a', id: 'a', version: '1' };
const attributes = { ownerId: 'alex', archived: false };
const values = { id: 'a', name: 'Atlas', contact_email: 'alex@example.test', billing_code: 'AA-1001' };
const masked = { id: 'a', name: 'Atlas', contact_email: 'a***@example.test' };
const clean = () => ({ mask: '***', detectorVersions: ['text@1'], redactions: [], findingCount: 0 });

// Handwritten ceilings. Never derive expected rows, permissions or audit fields from the artifact.
for (const [billing, version, read, write, expected] of [
  ['INTERNAL', 'project/1', ['id','name','contact_email','billing_code'], ['name','billing_code'], { ...masked, billing_code: 'AA-1001' }],
  ['RESTRICTED', 'project/2', ['id','name','contact_email'], ['name'], masked],
]) {
  test('V2-21: Project ' + billing + ' classification controls disclosure and update independently of role', async () => {
    const data = JSON.parse(JSON.stringify(projectDefinition(billing)));
    const { compiled, protection } = projectSettings(data, version);
    const { publicSchemas } = data;
    assert.deepEqual(Object.keys(publicSchemas.read.properties), read);
    assert.deepEqual(Object.keys(publicSchemas.patch.properties.patch.properties), write);
    assert.doesNotMatch(JSON.stringify(publicSchemas), /x-ak|RESTRICTED|PII|auditAccess/);
    if (billing === 'RESTRICTED') assert.doesNotMatch(JSON.stringify(publicSchemas), /billing_code/);
    for (const role of ['manager', 'agent']) {
      const actor = { ...principal, roles: [role] };
      const decide = (action, change = {}, tenantId = 'org-a') => authorize(compiled, {
        principal: actor, resource: { ...row, tenantId, attributes: { ...attributes, ...change } },
        action, expectedAccessEpoch: '1',
      });
      for (const action of ['read', 'update']) {
        assert.equal(decide(action, { archived: true }).reasonCode, 'MANDATORY_DENY');
        assert.equal(decide(action, {}, 'org-b').outcome, 'deny');
        assert.equal(decide(action, { ownerId: 'other' }).outcome, role === 'manager' ? 'allow' : 'deny');
        assert.deepEqual(decide(action).fields, action === 'read' ? read : write);
      }
      assert.deepEqual(planAccess(compiled, actor, 'Project', 'read', '1').disclosedFields, read);
      const result = await protectRead(protection, decide('read'), { ...row, values }, clean);
      assert.equal(result.status, 'protected');
      assert.deepEqual(JSON.parse(new TextDecoder().decode(result.response.copyBytes())), expected);
      const check = patch => validateWrite(compiled, decide('update'), { ...row, action: 'update' }, patch).status;
      assert.equal(check({ name: 'Delta' }), 'ok');
      assert.equal(check({ name: 'Delta', billing_code: 'BB-2222' }), billing === 'INTERNAL' ? 'ok' : 'error');
      for (const key of ['id', 'owner_id', 'archived', 'contact_email', 'version']) assert.equal(check({ [key]: 'x' }), 'error');
    }
  });
}

test('V2-21: refuse a stale, mixed or unmapped Project artifact before startup', () => {
  const old = projectDefinition('INTERNAL');
  assert.throws(() => projectSettings(old));
  for (const change of [
    data => { data.catalog = old.catalog; },
    data => { data.policy = old.policy; },
    data => { data.readProtection.index.name.column = 'owner_id'; },
    data => { data.readProtection.index.billing_code.meta.mask = 'none'; },
    data => { data.publicSchemas = old.publicSchemas; },
    data => {
      data.readProtection.index.billing_code.meta.auditAccess = false;
      data.readProtection.schema.properties.billing_code['x-ak'].auditAccess = false;
    },
  ]) {
    const data = structuredClone(projectDefinition());
    change(data);
    assert.throws(() => projectSettings(data));
  }
});

test('V2-21: independent Project row and mixed-field update expectations across both revisions', () => {
  const old = projectSettings(JSON.parse(JSON.stringify(projectDefinition('INTERNAL'))), 'project/1');
  const current = projectSettings();
  fc.assert(fc.property(fc.record({
    roles: fc.subarray(['agent', 'manager']), member: fc.boolean(), owner: fc.boolean(),
    archived: fc.boolean(), foreign: fc.boolean(), stale: fc.boolean(),
    keys: fc.subarray(['name', 'billing_code', 'contact_email', 'owner_id'], { minLength: 1 }),
  }), ({ roles, member, owner, archived, foreign, stale, keys }) => {
    const allowed = member && !foreign && !stale && !archived &&
      (roles.includes('manager') || (roles.includes('agent') && owner));
    const resource = { ...row, tenantId: foreign ? 'org-b' : 'org-a',
      attributes: { ownerId: owner ? 'alex' : 'other', archived } };
    const patch = Object.fromEntries(keys.map(k => [k, k === 'billing_code' ? 'AA-1001' : 'Delta']));
    for (const { compiled } of [old, current]) {
      for (const action of ['read', 'update']) {
        const decision = authorize(compiled, { action, resource,
          principal: { ...principal, roles, membershipActive: member }, expectedAccessEpoch: stale ? '2' : '1' });
        assert.equal(decision.outcome === 'allow', allowed);
        if (action === 'read' && allowed) assert.equal(decision.fields.includes('billing_code'), compiled === old.compiled);
        if (action === 'update') {
          const valid = allowed && keys.every(k => k === 'name' || (k === 'billing_code' && compiled === old.compiled));
          const actual = validateWrite(compiled, decision, { ...row, tenantId: resource.tenantId, action }, patch);
          assert.equal(actual.status === 'ok', valid);
        }
      }
    }
  }), params(2000));
});

for (const [classification, version] of [['INTERNAL', 'project/1'], ['RESTRICTED', 'project/2']]) {
  test('REL-13 R-12: Project startup pins both role ceilings and the catalog for ' + version, () => {
    const fresh = () => JSON.parse(JSON.stringify(projectDefinition(classification)));
    for (const change of [
      data => { data.catalog.resourceTypes[0].actions[1].fields.push('id'); },
      data => { data.catalog.resourceTypes[0].actions[0].fields.push('extra'); },
      data => { data.policy.grants.find(g => g.id === 'agent-read').conditions = []; },
      data => { data.policy.grants.find(g => g.id === 'manager-update').roles = ['agent']; },
      data => { data.policy.grants.find(g => g.id === 'manager-read').fields.pop(); },
      data => { data.policy.grants.find(g => g.id === 'agent-update').fields.push('id'); },
      data => { data.policy.grants.pop(); },
      data => {
        data.readProtection.index.contact_email.meta.mask = 'remove';
        data.readProtection.schema.properties.contact_email['x-ak'].mask = 'remove';
        delete data.publicSchemas.read.properties.contact_email;
        delete data.publicSchemas.list.properties.items.items.properties.contact_email;
      },
      data => {
        const next = classification === 'INTERNAL' ? 'remove' : 'none';
        data.readProtection.index.billing_code.meta.mask = next;
        data.readProtection.schema.properties.billing_code['x-ak'].mask = next;
        for (const schema of [data.publicSchemas.read, data.publicSchemas.list.properties.items.items]) {
          if (next === 'remove') delete schema.properties.billing_code;
          else schema.properties.billing_code = { type: 'string' };
        }
      },
    ]) {
      const data = fresh();
      change(data);
      assert.throws(() => projectSettings(data, version), /Project contract mismatch/);
    }
  });
}

for (const [classification, version] of [['INTERNAL', 'project/1'], ['RESTRICTED', 'project/2']]) {
  const fresh = () => JSON.parse(JSON.stringify(projectDefinition(classification)));
  test('REL-14 R-17: Project pins the archived rule for each action and the attribute contract for ' + version, () => {
    for (const action of ['read', 'update']) {
      for (const change of [
        rules => rules.splice(rules.findIndex(r => r.action === action), 1),
        rules => { rules.find(r => r.action === action).conditions[0].value = false; },
        rules => { rules.find(r => r.action === action).principalKinds.pop(); },
        rules => { rules.find(r => r.action === action).roles.push('agent'); },
      ]) {
        const data = fresh();
        change(data.policy.mandatoryDenies);
        assert.throws(() => projectSettings(data, version), /Project contract mismatch/, action);
      }
    }
    for (const change of [
      r => { r.attributes.push({ name: 'category', type: 'string' }); },
      r => { r.attributes[1].type = 'string'; },
      r => { r.hardProhibitedFields.push('name'); },
    ]) {
      const data = fresh();
      change(data.catalog.resourceTypes[0]);
      assert.throws(() => projectSettings(data, version), /Project contract mismatch/);
    }
  });

  test('REL-14 R-17: Project checks the entire public read, list and PATCH schema for ' + version, () => {
    for (const change of [
      s => { s.read.required.pop(); s.list.properties.items.items.required.pop(); },
      s => { s.read.additionalProperties = true; s.list.properties.items.items.additionalProperties = true; },
      s => { s.read.properties.name['x-ak'] = {}; s.list.properties.items.items.properties.name['x-ak'] = {}; },
      s => { s.list.required = []; },
      s => { s.list.additionalProperties = true; },
      s => { s.list.properties.nextCursor['x-ak'] = {}; },
      s => { s.patch.required.pop(); },
      s => { s.patch.additionalProperties = true; },
      s => { s.patch.properties.patch.additionalProperties = true; },
      s => { s.patch.properties.patch.minProperties = 0; },
      s => { s.patch.properties.patch.properties.name.maxLength = 81; },
      s => { s.patch.properties.operationId['x-ak'] = {}; },
    ]) {
      const data = fresh();
      change(data.publicSchemas);
      assert.throws(() => projectSettings(data, version), /Project contract mismatch/, String(change));
    }
  });
}
