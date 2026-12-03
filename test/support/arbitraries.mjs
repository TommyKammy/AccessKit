// fast-check arbitraries for valid policies and well-formed requests over the example catalog
// (A1-06, ADR-020). Shared by the property tests; not product code.
//
// Policies never use the same Mongo operator twice on one field, so that every generated policy
// is expressible by the CASL provider (A1-04 §6). Requests are well-formed at rank 1, but may
// miss attributes, carry unregistered roles, or fail the context/tenant checks.
import fc from 'fast-check';
import { catalog, policy } from './fixtures.mjs';

export const ROLES = catalog.roles.map((r) => r.id);
export const TICKET = catalog.resourceTypes[0];
export const VALUES = {
  string: ['user-a', 'user-b', 'svc-l1', 'open', 'resolved', 'closed', '', 'あ', '\u{1F600}'],
  boolean: [true, false],
  integer: [0, 1, 2, -1, 2 ** 53 - 1],
};
export const PRINCIPAL_IDS = ['user-a', 'user-b', 'svc-l1'];

/** One condition on a Ticket attribute, typed by the catalog. */
export const condition = fc.constantFrom(...TICKET.attributes).chain((attr) => {
  const value = fc.constantFrom(...VALUES[attr.type]);
  const field = fc.constant(attr.name);
  const ops = [
    fc.record({ field, op: fc.constant('eq'), value }),
    fc.record({ field, op: fc.constant('in'), values: fc.uniqueArray(value, { minLength: 1, maxLength: 3 }) }),
  ];
  if (attr.type === 'string') ops.push(fc.record({ field, op: fc.constant('eqPrincipalId') }));
  return fc.oneof(...ops);
});

const opClass = (c) => `${c.field}:${c.op === 'in' ? 'in' : 'eq'}`;

/** A deny or grant without its id. Denies may have `roles: []` (every principal). */
export const rule = (isDeny) =>
  fc
    .record({
      principalKinds: fc.subarray(['human', 'service'], { minLength: 1 }),
      roles: isDeny
        ? fc.oneof(fc.constant([]), fc.subarray(ROLES, { minLength: 1 }))
        : fc.subarray(ROLES, { minLength: 1 }),
      action: fc.constantFrom(...TICKET.actions),
      conditions: fc.uniqueArray(condition, { maxLength: 3, selector: opClass }),
    })
    .chain(({ action, ...r }) => {
      const base = { ...r, action: action.id, subjectType: TICKET.type };
      return isDeny ? fc.constant(base) : fc.subarray(action.fields).map((fields) => ({ ...base, fields }));
    });

const withIds = (prefix) => (rules) => rules.map((r, i) => ({ id: `${prefix}${i}`, ...r }));

/** A valid policy for the example catalog: 0-2 denies and 1-8 grants. */
export const validPolicy = fc
  .record({
    mandatoryDenies: fc.array(rule(true), { maxLength: 2 }).map(withIds('d')),
    grants: fc.array(rule(false), { minLength: 1, maxLength: 8 }).map(withIds('g')),
  })
  .map((rules) => ({ ...structuredClone(policy), ...rules }));

/** Mostly complete Ticket attributes; an attribute is missing about 1 time in 20. */
export const attributes = fc
  .tuple(...TICKET.attributes.map((a) => fc.option(fc.constantFrom(...VALUES[a.type]), { freq: 19, nil: undefined })))
  .map((vs) => Object.fromEntries(TICKET.attributes.map((a, i) => [a.name, vs[i]]).filter(([, v]) => v !== undefined)));

const mostly = (usual, rare, weight = 19) => fc.oneof({ arbitrary: fc.constant(usual), weight }, { arbitrary: fc.constant(rare), weight: 1 });

/** A rank-1 well-formed request for a Ticket in tenant org-a. */
export const request = fc
  .record({
    id: fc.constantFrom(...PRINCIPAL_IDS),
    kind: fc.constantFrom('human', 'service'),
    tenantId: mostly('org-a', 'org-b'),
    active: mostly(true, false, 32),
    membershipActive: mostly(true, false, 32),
    roles: fc.subarray(ROLES),
    unregistered: fc.oneof({ arbitrary: fc.constant([]), weight: 9 }, { arbitrary: fc.subarray(['ghost', 'Admin', 'admin '], { minLength: 1 }), weight: 1 }),
    attributes,
    action: fc.constantFrom(...TICKET.actions.map((a) => a.id)),
    expectedAccessEpoch: mostly('e1', 'e0', 32),
  })
  .map(({ id, kind, tenantId, active, membershipActive, roles, unregistered, attributes, action, expectedAccessEpoch }) => ({
    principal: { id, kind, tenantId, active, membershipActive, roles: [...roles, ...unregistered], accessEpoch: 'e1' },
    resource: { type: TICKET.type, id: 't1', tenantId: 'org-a', version: 'r1', attributes },
    action,
    expectedAccessEpoch,
  }));
