// Type-level test (tsc --noEmit): every exported contract type is identical to the type of the
// same name in contracts/11 §1 (extracted verbatim into contract-11.generated.ts).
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
  Assert<Equal<Core.AuthorizationDecision, C.AuthorizationDecision>>,
  Assert<Equal<Core.ReasonCode, C.ReasonCode>>,
  Assert<Equal<Core.DecisionEvidence, C.DecisionEvidence>>,
  Assert<Equal<Core.RuleMatchProvider, C.RuleMatchProvider>>,
  // Functions (A1-02 onward): the exported signature is the contract's declaration.
  Assert<Equal<typeof Core.compilePolicy, typeof C.compilePolicy>>,
];

// Sanity check that Equal can fail (keeps the test honest).
// @ts-expect-error - Rule and Grant differ.
export type MustFail = Assert<Equal<Core.Rule, C.Grant>>;
