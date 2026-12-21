// strict/1 ranks 2–7 and the action ceiling (ADR-038). Select the same rules for
// a row and its list plan. Only the row evaluator asks the provider for matches.
import type { CompiledInternal, ResourceTypeIndex } from './compiled-registry.js';
import type { CompiledPolicy, Grant, PrincipalSnapshot, ResourceSnapshot, Rule } from './contract.js';

type Selection =
  | { status: 'error'; reasonCode: 'INVALID_POLICY' | 'INVALID_INPUT' }
  | { status: 'deny'; reasonCode: 'STALE_CONTEXT' | 'TENANT_MISMATCH' | 'INACTIVE' }
  | {
      status: 'ok';
      type: ResourceTypeIndex;
      denies: readonly Rule[];
      grants: readonly Grant[];
      required: ReadonlySet<string>;
      fields: readonly string[];
    };

export function selectCandidates(
  compiled: CompiledPolicy,
  internal: CompiledInternal,
  principal: PrincipalSnapshot,
  target: string | ResourceSnapshot,
  action: string,
  expectedAccessEpoch: string,
): Selection {
  try {
    if (internal.provider.version !== compiled.providerVersion) return { status: 'error', reasonCode: 'INVALID_POLICY' };
  } catch {
    return { status: 'error', reasonCode: 'INVALID_POLICY' };
  }

  // A row supplies its own type. Only a plan can select by type alone.
  const subjectType = typeof target === 'string' ? target : target.type;
  const row = typeof target === 'string' ? undefined : target;
  const type = internal.catalog.resourceTypes.get(subjectType);
  const act = type?.actions.get(action);
  if (!type || !act) return { status: 'error', reasonCode: 'INVALID_INPUT' };
  // Every supplied attribute, even an unused one, must agree with the catalog.
  // readRequest has already limited numbers to safe integers.
  if (row) {
    for (const [key, value] of Object.entries(row.attributes)) {
      const kind = typeof value === 'number' ? 'integer' : typeof value;
      if (type.attributes.get(key) !== kind) return { status: 'error', reasonCode: 'INVALID_INPUT' };
    }
  }

  if (expectedAccessEpoch !== principal.accessEpoch) return { status: 'deny', reasonCode: 'STALE_CONTEXT' };
  if (principal.tenantId !== compiled.tenantId || (row && row.tenantId !== compiled.tenantId)) {
    return { status: 'deny', reasonCode: 'TENANT_MISMATCH' };
  }
  if (!principal.active || !principal.membershipActive) return { status: 'deny', reasonCode: 'INACTIVE' };

  const roles = new Set(principal.roles.filter(role => internal.catalog.roles.has(role)));
  const applies = (rule: Rule, deny: boolean) =>
    rule.action === action && rule.subjectType === subjectType && rule.principalKinds.includes(principal.kind) &&
    ((deny && rule.roles.length === 0) || rule.roles.some(role => roles.has(role)));
  const denies = internal.mandatoryDenies.filter(rule => applies(rule, true));
  const grants = internal.grants.filter(rule => applies(rule, false));
  const required = new Set<string>();
  for (const rule of [...denies, ...grants]) {
    for (const condition of rule.conditions) required.add(condition.field);
  }
  // Missing is an error even if another rule would already decide the row.
  // The plan adapter applies this same set as IS NOT NULL before negation.
  if (row) {
    for (const key of required) if (!Object.hasOwn(row.attributes, key)) return { status: 'error', reasonCode: 'INVALID_INPUT' };
  }
  const fields = [...act.fields].filter(field => !type.hardProhibitedFields.has(field));
  return { status: 'ok', type, denies, grants, required, fields };
}
