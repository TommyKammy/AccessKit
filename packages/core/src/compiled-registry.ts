// Internal state of compiled policies (ADR-015). Not exported from the package entry.
// A CompiledPolicy exposes only its four contract fields; everything the evaluator needs lives
// here, keyed by the compiled object itself. An object that compilePolicy did not return has no
// entry, so a forged or copied CompiledPolicy cannot be evaluated (A1-03 checks this first).
import type { AttributeType, CompiledPolicy, Grant, PolicyDefinition, Rule, RuleMatchProvider } from './contract.js';

export interface ActionIndex {
  readonly direction: 'read' | 'write';
  readonly fields: ReadonlySet<string>;
}

export interface ResourceTypeIndex {
  readonly attributes: ReadonlyMap<string, AttributeType>;
  readonly fields: ReadonlyMap<string, AttributeType>;
  readonly hardProhibitedFields: ReadonlySet<string>;
  readonly actions: ReadonlyMap<string, ActionIndex>;
}

export interface CatalogIndex {
  readonly roles: ReadonlySet<string>;
  readonly resourceTypes: ReadonlyMap<string, ResourceTypeIndex>;
}

export interface CompiledInternal {
  /** Deep-frozen copy of the validated policy (the JSON form that was checked). */
  readonly policy: PolicyDefinition;
  readonly catalog: CatalogIndex;
  /** Deep-frozen, in policy order. The same objects were handed to provider.prepare. */
  readonly mandatoryDenies: readonly Rule[];
  readonly grants: readonly Grant[];
  readonly ruleById: ReadonlyMap<string, Rule | Grant>;
  /** Provider captured at compile time; matchRules is called with the provider as `this`. */
  readonly provider: RuleMatchProvider;
  readonly matchRules: RuleMatchProvider['matchRules'];
  readonly handle: unknown;
}

const registry = new WeakMap<CompiledPolicy, CompiledInternal>();

export function register(compiled: CompiledPolicy, internal: CompiledInternal): void {
  registry.set(compiled, internal);
}

/** The internal state of a CompiledPolicy returned by compilePolicy, else undefined. */
export function internalOf(compiled: unknown): CompiledInternal | undefined {
  return typeof compiled === 'object' && compiled !== null ? registry.get(compiled as CompiledPolicy) : undefined;
}
