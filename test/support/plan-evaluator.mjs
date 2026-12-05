// Test-only evaluator of a QueryPlan over one resource snapshot, written from the text of ADR-038
// (and contracts/11 §2). It shares no code with packages/core. A row is in the plan's set exactly
// when: it belongs to the plan's tenant and type, every attribute it has is registered and has its
// catalog type, every required attribute is present, some grant group matches and no deny group
// matches. `deny` and `error` plans contain no row.

const typeOf = (v) => (typeof v === 'string' ? 'string' : typeof v === 'boolean' ? 'boolean' : Number.isSafeInteger(v) ? 'integer' : 'invalid');

const matches = (c, attributes) =>
  c.op === 'eq' ? attributes[c.field] === c.value : c.op === 'in' ? c.values.includes(attributes[c.field]) : (() => { throw new Error(`plan op ${c.op}`); })();

export function inPlan(plan, resource) {
  if (plan.status !== 'ok') return false;
  if (resource.tenantId !== plan.tenantId || resource.type !== plan.subjectType) return false;
  const types = new Map(plan.attributes.map((a) => [a.name, a.type]));
  for (const [k, v] of Object.entries(resource.attributes)) if (types.get(k) !== typeOf(v)) return false;
  if (!plan.requiredAttributes.every((a) => Object.hasOwn(resource.attributes, a))) return false;
  if (!plan.anyGrant.some((g) => g.every((c) => matches(c, resource.attributes)))) return false;
  return !plan.noDeny.some((g) => g.every((c) => matches(c, resource.attributes)));
}
