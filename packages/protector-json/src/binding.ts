// Binding a decision to the compiled policy it came from (D1-01, D1-03; ADR-025, ADR-027).
// Shared by projectRead (read) and validateWrite (write): the decision must be an allow that this
// compiled policy produced for a registered action of the expected direction, and its fields must
// be the action's fields (INV-08: a read allow never stands for a write, nor the reverse).
import type { ActionDescription, AuthorizationDecision, CatalogRef, CompiledPolicy, DecisionEvidence, PolicyRef } from '@accesskit-js/core';
import { describeAction } from '@accesskit-js/core';

export interface Binding {
  readonly evidence: DecisionEvidence;
  readonly desc: ActionDescription;
  readonly allowed: ReadonlySet<string>;
}

/**
 * The evidence, action description and allowed fields of `decision`, or the reason it is not an
 * allow of `compiled` for a registered action of `direction`:
 *   NOT_ALLOWED       not an allow (or not shaped like one)
 *   BINDING_MISMATCH  another policy, catalog, provider or tenant; an unknown action or one of the
 *                     other direction; fields outside the action's fields or repeated
 * May throw if the decision is a Proxy; callers catch.
 */
export function bindDecision(compiled: CompiledPolicy, decision: AuthorizationDecision, direction: 'read' | 'write'): Binding | 'NOT_ALLOWED' | 'BINDING_MISMATCH' {
  if (typeof decision !== 'object' || decision === null || decision.outcome !== 'allow') return 'NOT_ALLOWED';
  const allowedIn: unknown = decision.fields;
  const ev = decision.evidence;
  if (!Array.isArray(allowedIn) || typeof ev !== 'object' || ev === null || ev.outcome !== 'allow') return 'NOT_ALLOWED';

  if (
    !samePolicyRef(ev.policyRef, compiled.policyRef) ||
    !sameCatalogRef(ev.catalogRef, compiled.catalogRef) ||
    ev.providerVersion !== compiled.providerVersion ||
    ev.tenantId !== compiled.tenantId
  ) {
    return 'BINDING_MISMATCH';
  }
  const desc = describeAction(compiled, ev.resourceType, ev.action);
  if (desc === undefined || desc.direction !== direction) return 'BINDING_MISMATCH';
  const allowed = new Set<string>();
  for (const f of allowedIn as unknown[]) {
    if (typeof f !== 'string' || allowed.has(f) || !desc.actionFields.includes(f)) return 'BINDING_MISMATCH';
    allowed.add(f);
  }
  return { evidence: ev, desc, allowed };
}

function samePolicyRef(a: PolicyRef | undefined, b: PolicyRef): boolean {
  return typeof a === 'object' && a !== null && a.id === b.id && a.revision === b.revision && a.digest === b.digest && a.semanticsVersion === b.semanticsVersion;
}

function sameCatalogRef(a: CatalogRef | undefined, b: CatalogRef): boolean {
  return typeof a === 'object' && a !== null && a.id === b.id && a.revision === b.revision && a.digest === b.digest;
}
