// @accesskit/core public entry: contract types, constants, compilePolicy (A1-02), authorize (A1-03)
// and describeAction (D1-01, ADR-025).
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
