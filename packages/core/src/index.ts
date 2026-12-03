// @accesskit/core public entry: contract types, constants and compilePolicy (A1-02).
// authorize arrives in A1-03..A1-05.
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
  RuleMatchProvider,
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
