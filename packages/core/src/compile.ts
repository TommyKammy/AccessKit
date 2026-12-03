// compilePolicy (contracts/11 §1, §1.3; ADR-012, ADR-015, ADR-021).
// Validates a policy against the host catalog in three stages and returns an immutable
// CompiledPolicy, or an error with no partial result:
//   schema   - JSON form of the inputs against the fixed schemas (generated validators)
//   semantic - limits, references, catalog consistency and every rule against the catalog
//   provider - RuleMatchProvider.prepare on the frozen, validated rules
// Never throws: any exception from inputs (getters, toJSON, proxies) or the provider becomes an
// error result. Pure: no clock, randomness or I/O.
import type {
  AttributeType,
  CatalogDefinition,
  CatalogRef,
  CompileResult,
  CompiledPolicy,
  Grant,
  PolicyDefinition,
  PolicyRef,
  Rule,
  RuleMatchProvider,
  Scalar,
} from './contract.js';
import type { ActionIndex, CatalogIndex, ResourceTypeIndex } from './compiled-registry.js';
import { register } from './compiled-registry.js';
import { validateCatalog, validatePolicy } from './generated/schema-validators.js';
import { isIdentifier, isOpaqueToken, isRevision, MAX_POLICY_BYTES, MAX_RULES, MAX_SCALAR_BYTES } from './limits.js';
import { utf8ByteLength } from './schema-runtime.js';
import { SEMANTICS_VERSION } from './constants.js';

type CompileError = Extract<CompileResult, { status: 'error' }>;
type ErrorCode = CompileError['reasonCode'];

const fail = (reasonCode: ErrorCode, stage: CompileError['stage']): CompileResult => Object.freeze({ status: 'error', reasonCode, stage });

/**
 * Compiles a policy for one tenant. Inputs are read through their JSON form (JSON.stringify), so
 * what is validated, measured and compiled is exactly the data a host would serialise and digest.
 * policyRef/catalogRef must name the given definitions (id, revision); their digests are verified
 * by the host (contracts/11 §1) and are only carried into the CompiledPolicy.
 */
export function compilePolicy(
  policy: PolicyDefinition,
  policyRef: PolicyRef,
  catalog: CatalogDefinition,
  catalogRef: CatalogRef,
  provider: RuleMatchProvider,
): CompileResult {
  // Budget first (04 §5): measured on the compact JSON before parsing or schema validation.
  const policyJson = serialize(policy);
  if (policyJson === undefined) return fail('INVALID_POLICY', 'schema');
  if (utf8ByteLength(policyJson) > MAX_POLICY_BYTES) return fail('LIMIT_EXCEEDED', 'semantic');
  const catalogJson = serialize(catalog);
  if (catalogJson === undefined) return fail('INVALID_POLICY', 'schema');

  // Fresh data-only copies: no getters, prototypes or shared references with the caller.
  const catalogData: unknown = JSON.parse(catalogJson);
  const policyData: unknown = JSON.parse(policyJson);
  if (!validateCatalog(catalogData)) return fail('INVALID_POLICY', 'schema');
  if (!validatePolicy(policyData)) return fail('INVALID_POLICY', 'schema');
  const p = deepFreeze(policyData as PolicyDefinition);
  const c = catalogData as CatalogDefinition;

  // References: exact shape, supported semantics, and they must name these definitions.
  const pRef = readPolicyRef(policyRef);
  const cRef = readCatalogRef(catalogRef);
  if (pRef === undefined || cRef === undefined) return fail('INVALID_POLICY', 'semantic');
  if (pRef.semanticsVersion !== SEMANTICS_VERSION) return fail('UNSUPPORTED', 'semantic');
  if (pRef.id !== p.id || pRef.revision !== p.revision) return fail('INVALID_POLICY', 'semantic');
  if (cRef.id !== c.id || cRef.revision !== c.revision) return fail('INVALID_POLICY', 'semantic');

  const cat = indexCatalog(c);
  if (cat === undefined) return fail('INVALID_POLICY', 'semantic');
  if (p.mandatoryDenies.length + p.grants.length > MAX_RULES) return fail('LIMIT_EXCEEDED', 'semantic');

  const ruleById = new Map<string, Rule | Grant>();
  for (const rule of p.mandatoryDenies) {
    const err = ruleById.has(rule.id) ? 'INVALID_POLICY' : checkRule(rule, undefined, cat);
    if (err !== undefined) return fail(err, 'semantic');
    ruleById.set(rule.id, rule);
  }
  for (const grant of p.grants) {
    const err = ruleById.has(grant.id) ? 'INVALID_POLICY' : checkRule(grant, grant.fields, cat);
    if (err !== undefined) return fail(err, 'semantic');
    ruleById.set(grant.id, grant);
  }

  // Provider stage. Its members are read once; the rule list is frozen before it sees it, so
  // preparation cannot drop or reorder rules (e.g. mandatory denies) that AccessKit selects from.
  let providerVersion: unknown;
  let prepare: unknown;
  let matchRules: unknown;
  try {
    providerVersion = provider.version;
    prepare = provider.prepare;
    matchRules = provider.matchRules;
  } catch {
    return fail('INVALID_POLICY', 'provider');
  }
  if (!isOpaqueToken(providerVersion) || typeof prepare !== 'function' || typeof matchRules !== 'function') {
    return fail('INVALID_POLICY', 'provider');
  }
  const rules: readonly Rule[] = Object.freeze([...p.mandatoryDenies, ...p.grants]);
  let handle: unknown;
  try {
    const prepared: unknown = Reflect.apply(prepare, provider, [rules]);
    if (!isObject(prepared)) return fail('INVALID_POLICY', 'provider');
    const status: unknown = prepared['status'];
    if (status === 'error') return fail(prepared['code'] === 'unsupported' ? 'UNSUPPORTED' : 'INVALID_POLICY', 'provider');
    if (status !== 'ok' || !Object.hasOwn(prepared, 'handle')) return fail('INVALID_POLICY', 'provider');
    handle = prepared['handle'];
  } catch {
    return fail('INVALID_POLICY', 'provider');
  }

  const compiled: CompiledPolicy = Object.freeze({
    policyRef: pRef,
    catalogRef: cRef,
    tenantId: p.tenantId,
    providerVersion,
  });
  register(compiled, Object.freeze({
    policy: p,
    catalog: cat,
    mandatoryDenies: p.mandatoryDenies,
    grants: p.grants,
    ruleById,
    provider,
    matchRules: matchRules as RuleMatchProvider['matchRules'],
    handle,
  }));
  return Object.freeze({ status: 'ok', compiled });
}

/** Compact JSON, or undefined if the value has no JSON form or serialisation throws. */
function serialize(value: unknown): string | undefined {
  try {
    const json: unknown = JSON.stringify(value);
    return typeof json === 'string' ? json : undefined;
  } catch {
    return undefined;
  }
}

function isObject(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === 'object' && v !== null;
}

function isPlainObject(v: unknown): v is Readonly<Record<string, unknown>> {
  if (!isObject(v) || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function hasExactKeys(o: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
  const own = Reflect.ownKeys(o);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(o, k));
}

const POLICY_REF_KEYS = Object.freeze(['id', 'revision', 'digest', 'semanticsVersion']);
const CATALOG_REF_KEYS = Object.freeze(['id', 'revision', 'digest']);

/** Frozen copy of a well-formed PolicyRef (each member read once), else undefined. */
function readPolicyRef(ref: unknown): PolicyRef | undefined {
  try {
    if (!isPlainObject(ref) || !hasExactKeys(ref, POLICY_REF_KEYS)) return undefined;
    const { id, revision, digest, semanticsVersion } = ref;
    if (!isIdentifier(id) || !isRevision(revision) || !isOpaqueToken(digest) || !isOpaqueToken(semanticsVersion)) return undefined;
    // semanticsVersion is checked against SEMANTICS_VERSION by the caller (UNSUPPORTED, not INVALID).
    return Object.freeze({ id, revision, digest, semanticsVersion: semanticsVersion as PolicyRef['semanticsVersion'] });
  } catch {
    return undefined;
  }
}

/** Frozen copy of a well-formed CatalogRef (each member read once), else undefined. */
function readCatalogRef(ref: unknown): CatalogRef | undefined {
  try {
    if (!isPlainObject(ref) || !hasExactKeys(ref, CATALOG_REF_KEYS)) return undefined;
    const { id, revision, digest } = ref;
    if (!isIdentifier(id) || !isRevision(revision) || !isOpaqueToken(digest)) return undefined;
    return Object.freeze({ id, revision, digest });
  } catch {
    return undefined;
  }
}

/** Lookups for a schema-valid catalog; undefined on a duplicate name or a dangling field name. */
function indexCatalog(c: CatalogDefinition): CatalogIndex | undefined {
  const roles = new Set<string>();
  for (const r of c.roles) {
    if (roles.has(r.id)) return undefined;
    roles.add(r.id);
  }
  const resourceTypes = new Map<string, ResourceTypeIndex>();
  for (const t of c.resourceTypes) {
    if (resourceTypes.has(t.type)) return undefined;
    const attributes = uniqueMap(t.attributes);
    const fields = uniqueMap(t.fields);
    if (attributes === undefined || fields === undefined) return undefined;
    const hardProhibitedFields = new Set(t.hardProhibitedFields);
    for (const f of hardProhibitedFields) if (!fields.has(f)) return undefined;
    const actions = new Map<string, ActionIndex>();
    for (const a of t.actions) {
      if (actions.has(a.id)) return undefined;
      for (const f of a.fields) if (!fields.has(f)) return undefined;
      actions.set(a.id, Object.freeze({ direction: a.direction, fields: new Set(a.fields) }));
    }
    resourceTypes.set(t.type, Object.freeze({ attributes, fields, hardProhibitedFields, actions }));
  }
  return Object.freeze({ roles, resourceTypes });
}

function uniqueMap(entries: readonly { name: string; type: AttributeType }[]): Map<string, AttributeType> | undefined {
  const m = new Map<string, AttributeType>();
  for (const e of entries) {
    if (m.has(e.name)) return undefined;
    m.set(e.name, e.type);
  }
  return m;
}

/** contracts/11 §1.3 for one rule; `fields` is given for grants only. First violation wins. */
function checkRule(rule: Rule, fields: readonly string[] | undefined, cat: CatalogIndex): ErrorCode | undefined {
  for (const role of rule.roles) if (!cat.roles.has(role)) return 'INVALID_POLICY';
  const type = cat.resourceTypes.get(rule.subjectType);
  const action = type?.actions.get(rule.action);
  if (type === undefined || action === undefined) return 'INVALID_POLICY';
  for (const cond of rule.conditions) {
    const attrType = type.attributes.get(cond.field);
    if (attrType === undefined) return 'INVALID_POLICY';
    if (cond.op === 'eqPrincipalId') {
      if (attrType !== 'string') return 'INVALID_POLICY';
      continue;
    }
    const values = cond.op === 'eq' ? [cond.value] : cond.values;
    const seen = new Set<Scalar>();
    for (const v of values) {
      if (scalarType(v) !== attrType || seen.has(v)) return 'INVALID_POLICY';
      if (typeof v === 'string' && utf8ByteLength(v) > MAX_SCALAR_BYTES) return 'LIMIT_EXCEEDED';
      seen.add(v);
    }
  }
  if (fields !== undefined) {
    for (const f of fields) if (!action.fields.has(f) || type.hardProhibitedFields.has(f)) return 'INVALID_POLICY';
  }
  return undefined;
}

function scalarType(v: Scalar): AttributeType | undefined {
  if (typeof v === 'string') return 'string';
  if (typeof v === 'boolean') return 'boolean';
  return Number.isSafeInteger(v) ? 'integer' : undefined;
}

/** Freezes a JSON value (fresh from JSON.parse) and everything below it. */
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}
