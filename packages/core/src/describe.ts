// describeAction (ADR-025; writableFields ADR-026): read-only view of the compiled catalog for one resource type and action.
// Pure, never throws. Only a CompiledPolicy returned by compilePolicy has a description.
import type { ActionDescription, CompiledPolicy } from './contract.js';
import { internalOf } from './compiled-registry.js';

/**
 * The fields of `resourceType` and the fields `action` can disclose or accept, from the catalog
 * compiled into `compiled`. Undefined if `compiled` did not come from compilePolicy or the type or
 * action is not registered. The result is frozen and shares nothing with the compiled state.
 */
export function describeAction(compiled: CompiledPolicy, resourceType: string, action: string): ActionDescription | undefined {
  const internal = internalOf(compiled);
  if (internal === undefined || typeof resourceType !== 'string' || typeof action !== 'string') return undefined;
  const type = internal.catalog.resourceTypes.get(resourceType);
  const act = type?.actions.get(action);
  if (type === undefined || act === undefined) return undefined;
  const typeFields = Object.freeze([...type.fields].map(([name, t]) => Object.freeze({ name, type: t })));
  const actionFields = Object.freeze([...act.fields].filter((f) => !type.hardProhibitedFields.has(f)));
  const written = new Set<string>();
  for (const a of type.actions.values()) if (a.direction === 'write') for (const f of a.fields) written.add(f);
  const writableFields = Object.freeze([...type.fields.keys()].filter((f) => written.has(f) && !type.hardProhibitedFields.has(f)));
  return Object.freeze({
    catalogRef: compiled.catalogRef,
    resourceType,
    action,
    direction: act.direction,
    typeFields,
    actionFields,
    writableFields,
  });
}
