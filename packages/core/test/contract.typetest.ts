// Type-level test (tsc --noEmit): every exported contract type is identical to the type of the
// same name in contracts/11 §1 (extracted verbatim into contract-11.generated.ts), except for the
// deltas recorded in ADRs, which are checked here against their exact intended shape.
import type * as Core from '../src/index.js';
import type * as C from './contract-11.generated.js';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

export type Checks = [
  Assert<Equal<Core.Scalar, C.Scalar>>,
  Assert<Equal<Core.JsonValue, C.JsonValue>>,
  Assert<Equal<Core.PrincipalKind, C.PrincipalKind>>,
  Assert<Equal<Core.Condition, C.Condition>>,
  Assert<Equal<Core.Rule, C.Rule>>,
  Assert<Equal<Core.Grant, C.Grant>>,
  Assert<Equal<Core.PolicyDefinition, C.PolicyDefinition>>,
  Assert<Equal<Core.AttributeType, C.AttributeType>>,
  Assert<Equal<Core.CatalogDefinition, C.CatalogDefinition>>,
  Assert<Equal<Core.PolicyRef, C.PolicyRef>>,
  Assert<Equal<Core.CatalogRef, C.CatalogRef>>,
  Assert<Equal<Core.CompiledPolicy, C.CompiledPolicy>>,
  Assert<Equal<Core.CompileResult, C.CompileResult>>,
  Assert<Equal<Core.PrincipalSnapshot, C.PrincipalSnapshot>>,
  Assert<Equal<Core.ResourceSnapshot, C.ResourceSnapshot>>,
  Assert<Equal<Core.AuthorizationRequest, C.AuthorizationRequest>>,
  // ADR-022: the contract's decision plus a member with the minimal error evidence.
  Assert<Equal<Core.ErrorEvidence, Adr022ErrorEvidence>>,
  Assert<Equal<Core.AuthorizationDecision, C.AuthorizationDecision | Adr022ErrorDecision>>,
  Assert<C.AuthorizationDecision extends Core.AuthorizationDecision ? true : false>,
  Assert<Equal<Core.ReasonCode, C.ReasonCode>>,
  Assert<Equal<Core.DecisionEvidence, C.DecisionEvidence>>,
  Assert<Equal<Core.RuleMatchProvider, C.RuleMatchProvider>>,
  // Functions (A1-02 onward): the exported signature is the contract's declaration.
  Assert<Equal<typeof Core.compilePolicy, typeof C.compilePolicy>>,
  // authorize: the contract's parameters; the result is the ADR-022 decision type.
  Assert<Equal<Parameters<typeof Core.authorize>, Parameters<typeof C.authorize>>>,
  Assert<Equal<ReturnType<typeof Core.authorize>, C.AuthorizationDecision | Adr022ErrorDecision>>,
  // ADR-025: describeAction and its result, not in contracts/11 §1.
  Assert<Equal<Core.ActionDescription, Adr025ActionDescription>>,
  Assert<Equal<typeof Core.describeAction, (compiled: C.CompiledPolicy, resourceType: string, action: string) => Adr025ActionDescription | undefined>>,
  // ADR-038: planAccess and its plan (contracts/11 §2 with the deltas of the ADR).
  Assert<Equal<Core.PlanCondition, Adr038PlanCondition>>,
  Assert<Equal<Core.QueryPlan, Adr038QueryPlan>>,
  Assert<Equal<typeof Core.planAccess, (compiled: C.CompiledPolicy, principal: C.PrincipalSnapshot, subjectType: string, action: string, expectedAccessEpoch: string) => Adr038QueryPlan>>,
];

/** ADR-038 as written in the ADR (docs/adr/ADR-038-query-plan-contract.md). */
type Adr038PlanCondition =
  | { readonly field: string; readonly op: 'eq'; readonly value: C.Scalar }
  | { readonly field: string; readonly op: 'in'; readonly values: readonly C.Scalar[] };
type Adr038QueryPlan =
  | { readonly status: 'deny' | 'error'; readonly reasonCode: C.ReasonCode }
  | {
      readonly status: 'ok';
      readonly tenantId: string;
      readonly subjectType: string;
      readonly action: string;
      readonly attributes: readonly { readonly name: string; readonly type: C.AttributeType }[];
      readonly requiredAttributes: readonly string[];
      readonly anyGrant: readonly (readonly Adr038PlanCondition[])[];
      readonly noDeny: readonly (readonly Adr038PlanCondition[])[];
      readonly disclosedFields: readonly string[]; // ADR-039
      readonly accessEpoch: string;
      readonly policyRef: C.PolicyRef;
      readonly catalogRef: C.CatalogRef;
      readonly principalId: string;
    };

/** ADR-022 as written in the ADR (docs/adr/ADR-022-minimal-error-evidence.md). */
type Adr022ErrorEvidence = {
  outcome: 'error';
  reasonCode: 'INVALID_INPUT' | 'LIMIT_EXCEEDED' | 'INVALID_POLICY' | 'UNSUPPORTED';
  policyRef?: C.PolicyRef;
  catalogRef?: C.CatalogRef;
  providerVersion?: string;
};
type Adr022ErrorDecision = { outcome: 'error'; reasonCode: Adr022ErrorEvidence['reasonCode']; evidence: Adr022ErrorEvidence };

/** ADR-025 as written in the ADR (docs/adr/ADR-025-flat-dto-projection.md). */
type Adr025ActionDescription = {
  readonly catalogRef: C.CatalogRef;
  readonly resourceType: string;
  readonly action: string;
  readonly direction: 'read' | 'write';
  readonly typeFields: readonly { readonly name: string; readonly type: C.AttributeType }[];
  readonly actionFields: readonly string[];
  /** ADR-026 */
  readonly writableFields: readonly string[];
};

// Sanity check that Equal can fail (keeps the test honest).
// @ts-expect-error - Rule and Grant differ.
export type MustFail = Assert<Equal<Core.Rule, C.Grant>>;
