// Public contract types of AccessKit strict/1 (contracts/11 §1, v0.1.1).
// Pure data and port types only: no DOM, Node, HTTP or provider-internal types (INV: pure core).
// Names and shapes must stay identical to contracts/11 §1; changes need an ADR and, for
// semantics, a new semanticsVersion. test/contract.typetest.ts checks the equivalence.

/** Condition value. Numbers must be finite safe integers (checked at compile/authorize time). */
export type Scalar = string | boolean | number;
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type PrincipalKind = 'human' | 'service';

export type Condition =
  | { field: string; op: 'eq'; value: Scalar }
  | { field: string; op: 'in'; values: readonly Scalar[] }
  | { field: string; op: 'eqPrincipalId' };

export interface Rule {
  id: string;
  /** ADR-014. Must not be empty. */
  principalKinds: readonly PrincipalKind[];
  /** For a mandatory deny, [] means every role. For a grant it must not be empty. */
  roles: readonly string[];
  action: string;
  subjectType: string;
  conditions: readonly Condition[];
}

export interface Grant extends Rule {
  fields: readonly string[];
}

export interface PolicyDefinition {
  schemaVersion: 1;
  semanticsVersion: 'strict/1';
  id: string;
  tenantId: string;
  revision: number;
  mandatoryDenies: readonly Rule[];
  grants: readonly Grant[];
}

/** ADR-012: the host's registry, fixed as admin configuration and referenced by revision/digest. */
export type AttributeType = 'string' | 'boolean' | 'integer';

export interface CatalogDefinition {
  catalogVersion: 1;
  id: string;
  revision: number;
  roles: readonly { id: string }[];
  resourceTypes: readonly {
    type: string;
    /** Attributes usable in conditions. */
    attributes: readonly { name: string; type: AttributeType }[];
    /** Fields of disclosed / accepted DTOs. */
    fields: readonly { name: string; type: AttributeType }[];
    hardProhibitedFields: readonly string[];
    actions: readonly { id: string; direction: 'read' | 'write'; fields: readonly string[] }[];
  }[];
}

/** The host computes and verifies digests; the evaluator uses refs that already match. */
export interface PolicyRef {
  id: string;
  revision: number;
  digest: string;
  semanticsVersion: 'strict/1';
}

export interface CatalogRef {
  id: string;
  revision: number;
  digest: string;
}

/** ADR-015. The internal representation is private, frozen and shareable within a process. */
export interface CompiledPolicy {
  readonly policyRef: PolicyRef;
  readonly catalogRef: CatalogRef;
  readonly tenantId: string;
  readonly providerVersion: string;
}

export type CompileResult =
  | { status: 'ok'; compiled: CompiledPolicy }
  | {
      status: 'error';
      reasonCode: 'INVALID_POLICY' | 'UNSUPPORTED' | 'LIMIT_EXCEEDED';
      stage: 'schema' | 'semantic' | 'provider';
    };

export interface PrincipalSnapshot {
  /** ADR-014: unique across kinds within the host (human and service never share a value). */
  id: string;
  kind: PrincipalKind;
  tenantId: string;
  active: boolean;
  membershipActive: boolean;
  roles: readonly string[];
  /** ADR-016: opaque value composed by the host (tenant policy epoch + principal epoch). */
  accessEpoch: string;
}

export interface ResourceSnapshot {
  type: string;
  id: string;
  tenantId: string;
  version: string;
  /** Catalog-registered keys only. Missing keys are allowed; unknown keys and type errors are not. */
  attributes: Readonly<Record<string, Scalar>>;
}

export interface AuthorizationRequest {
  principal: PrincipalSnapshot;
  resource: ResourceSnapshot;
  action: string;
  /** The epoch the host confirmed as current. */
  expectedAccessEpoch: string;
}

/**
 * Delta from contracts/11 §1 (ADR-022): the third member is the minimal error evidence that the
 * contract text asks for when the request or the compiled policy cannot be validated (§1.2 ranks
 * 1-2). Every other decision carries the complete DecisionEvidence.
 */
export type AuthorizationDecision =
  | { outcome: 'allow'; fields: readonly string[]; evidence: DecisionEvidence }
  | { outcome: 'deny' | 'error'; reasonCode: ReasonCode; evidence: DecisionEvidence }
  | { outcome: 'error'; reasonCode: ErrorEvidence['reasonCode']; evidence: ErrorEvidence };

/**
 * ADR-022. Evidence of an error found before the request and the compiled policy were both
 * validated. Holds nothing taken from the request. The refs and provider version are present
 * only when the CompiledPolicy was returned by compilePolicy (they are never copied from a
 * forged object).
 */
export interface ErrorEvidence {
  outcome: 'error';
  reasonCode: 'INVALID_INPUT' | 'LIMIT_EXCEEDED' | 'INVALID_POLICY' | 'UNSUPPORTED';
  policyRef?: PolicyRef;
  catalogRef?: CatalogRef;
  providerVersion?: string;
}

export type ReasonCode =
  | 'TENANT_MISMATCH'
  | 'INACTIVE'
  | 'STALE_CONTEXT'
  | 'MANDATORY_DENY'
  | 'NO_GRANT'
  | 'INVALID_INPUT'
  | 'INVALID_POLICY'
  | 'UNSUPPORTED'
  | 'PROVIDER_ERROR'
  | 'LIMIT_EXCEEDED';

export interface DecisionEvidence {
  policyRef: PolicyRef;
  catalogRef: CatalogRef;
  providerVersion: string;
  tenantId: string;
  principalId: string;
  principalKind: PrincipalKind;
  resourceType: string;
  resourceId: string;
  action: string;
  accessEpoch: string;
  resourceVersion: string;
  outcome: 'allow' | 'deny' | 'error';
  reasonCode?: ReasonCode;
  /** Internal only, bounded in size. */
  matchedRuleIds: readonly string[];
  /** Number of the principal's unregistered roles (names are never recorded). */
  ignoredRoleCount: number;
}

/**
 * Port to the rule-matching library. AccessKit validates every return value: IDs must be among
 * the candidates, without duplicates; anything else is an error, never a permit.
 */
export interface RuleMatchProvider {
  readonly version: string;
  /** Converts validated rules to the upstream public API at compile time (failure: UNSUPPORTED). */
  prepare(
    rules: readonly Rule[],
  ): { status: 'ok'; handle: unknown } | { status: 'error'; code: 'unsupported' | 'provider_error' };
  /** Receives validated candidates only. Grants and mandatory denies are queried separately. */
  matchRules(
    handle: unknown,
    candidateRuleIds: readonly string[],
    request: AuthorizationRequest,
  ):
    | { status: 'ok'; matchedRuleIds: readonly string[] }
    | { status: 'error'; code: 'unsupported' | 'invalid' | 'provider_error' };
}

/**
 * ADR-025 (contract delta): the catalog entries one action can disclose or accept, as compiled.
 * Projection (D1) and write DTO validation (D1-03) read field types from here, so that they use
 * the very catalog the decision was made with and need no copy of it.
 */
export interface ActionDescription {
  readonly catalogRef: CatalogRef;
  readonly resourceType: string;
  readonly action: string;
  readonly direction: 'read' | 'write';
  /** Every field of the resource type, in catalog order (what a host may pass to a projection). */
  readonly typeFields: readonly { readonly name: string; readonly type: AttributeType }[];
  /** action.fields minus hardProhibitedFields, in the action's order (the most a decision can allow). */
  readonly actionFields: readonly string[];
  /**
   * ADR-026: fields that any write action of the type accepts, minus hardProhibitedFields, in
   * catalog order. A read projection must not mask these (a client could write the mask back).
   */
  readonly writableFields: readonly string[];
}

/**
 * ADR-038 (contract delta of contracts/11 §2, I1-02): one condition of a query plan. `eqPrincipalId`
 * is already bound to the principal's ID, so a plan holds only `eq` and `in` on catalog attributes.
 */
export type PlanCondition =
  | { readonly field: string; readonly op: 'eq'; readonly value: Scalar }
  | { readonly field: string; readonly op: 'in'; readonly values: readonly Scalar[] };

/**
 * ADR-038: the logical list plan for one principal, resource type and action (not SQL). A row of
 * the type is in the plan's set exactly when `authorize` would allow it:
 *   - the row belongs to `tenantId`, and every attribute it has is valid for its catalog type;
 *   - every attribute in `requiredAttributes` (all those the candidate rules refer to) is present;
 *   - at least one group of `anyGrant` matches (an empty group always matches);
 *   - no group of `noDeny` matches.
 * `deny` and `error` mean no row is in the set. The plan does not replace the final per-row
 * `authorize`, which also decides each row's fields.
 * ADR-039: `disclosedFields` are the fields every row of the set discloses (in every candidate
 * grant), so a host may filter or sort on them without revealing a field a row would not show.
 */
export type QueryPlan =
  | { readonly status: 'deny' | 'error'; readonly reasonCode: ReasonCode }
  | {
      readonly status: 'ok';
      readonly tenantId: string;
      readonly subjectType: string;
      readonly action: string;
      /** Every catalog attribute of the type, with its type, in catalog order. */
      readonly attributes: readonly { readonly name: string; readonly type: AttributeType }[];
      /** The attributes the candidate rules refer to, in catalog order; each must be present. */
      readonly requiredAttributes: readonly string[];
      readonly anyGrant: readonly (readonly PlanCondition[])[];
      readonly noDeny: readonly (readonly PlanCondition[])[];
      /** ADR-039: fields in every candidate grant (within the action's fields, without hard-prohibited ones), in the action's order. */
      readonly disclosedFields: readonly string[];
      readonly accessEpoch: string;
      readonly policyRef: PolicyRef;
      readonly catalogRef: CatalogRef;
      readonly principalId: string;
    };
