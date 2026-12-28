// @accesskit-js/core public entry: contract types, constants, compilePolicy (A1-02), authorize (A1-03),
// describeAction (D1-01, ADR-025) and planAccess (I1-02, ADR-038).
export type {
  Scalar,
  JsonValue,
  PrincipalKind,
  Condition,
  Rule,
  Grant,
  PolicyDefinition,
  AttributeType,
  CatalogDefinition,
  PolicyRef,
  CatalogRef,
  CompiledPolicy,
  CompileResult,
  PrincipalSnapshot,
  ResourceSnapshot,
  AuthorizationRequest,
  AuthorizationDecision,
  ReasonCode,
  DecisionEvidence,
  ErrorEvidence,
  RuleMatchProvider,
  ActionDescription,
  PlanCondition,
  QueryPlan,
} from './contract.js';
export {
  SCHEMA_VERSION,
  CATALOG_VERSION,
  SEMANTICS_VERSION,
  PRINCIPAL_KINDS,
  CONDITION_OPS,
  ATTRIBUTE_TYPES,
  REASON_CODES,
} from './constants.js';
export { compilePolicy } from './compile.js';
export { authorize } from './authorize.js';
export { describeAction } from './describe.js';
export { planAccess } from './plan.js';
