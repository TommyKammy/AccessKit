// G0 PoC: AccessKit strict/1 composition (contracts/11 §1). NOT product code.
// Pure: no Date, no randomness, no I/O. Provider is injected (RuleMatchProvider).

const KINDS = new Set(['human', 'service']);
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const RESERVED = new Set(['__proto__', 'constructor', 'prototype', 'all', 'manage']);
const MAX_RULES = 256;
const MAX_SCALAR_BYTES = 2048;
export const MAX_POLICY_BYTES = 64 * 1024;
const encoder = new TextEncoder();

const isId = (s) => typeof s === 'string' && ID_RE.test(s) && !RESERVED.has(s);
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const typeOf = (v) => (typeof v === 'boolean' ? 'boolean' : typeof v === 'string' ? 'string'
  : Number.isSafeInteger(v) ? 'integer' : 'invalid');
const ownKeys = (o) => Object.keys(o);
const deepFreeze = (o) => { Object.freeze(o); for (const v of Object.values(o)) if (v && typeof v === 'object' && !Object.isFrozen(v)) deepFreeze(v); return o; };

/** Build fast lookups from a validated catalog. */
function indexCatalog(catalog) {
  const roles = new Set();
  for (const r of catalog.roles) { if (roles.has(r.id)) return null; roles.add(r.id); }
  const types = new Map();
  for (const t of catalog.resourceTypes) {
    if (types.has(t.type)) return null;
    const attributes = new Map();
    for (const a of t.attributes) { if (attributes.has(a.name)) return null; attributes.set(a.name, a.type); }
    const fields = new Map();
    for (const f of t.fields) { if (fields.has(f.name)) return null; fields.set(f.name, f.type); }
    const prohibited = new Set(t.hardProhibitedFields);
    for (const f of prohibited) if (!fields.has(f)) return null;
    const actions = new Map();
    for (const a of t.actions) {
      if (actions.has(a.id)) return null;
      for (const f of a.fields) if (!fields.has(f)) return null;
      actions.set(a.id, { direction: a.direction, fields: new Set(a.fields) });
    }
    types.set(t.type, { attributes, fields, prohibited, actions });
  }
  return { roles, types };
}

function semanticCheckRule(rule, isGrant, cat) {
  for (const role of rule.roles) if (!cat.roles.has(role)) return 'INVALID_POLICY';
  const t = cat.types.get(rule.subjectType);
  if (!t) return 'INVALID_POLICY';
  const act = t.actions.get(rule.action);
  if (!act) return 'INVALID_POLICY';
  for (const c of rule.conditions) {
    const attrType = t.attributes.get(c.field);
    if (!attrType) return 'INVALID_POLICY';
    if (c.op === 'eqPrincipalId') { if (attrType !== 'string') return 'INVALID_POLICY'; continue; }
    const values = c.op === 'eq' ? [c.value] : c.values;
    const seen = new Set();
    for (const v of values) {
      if (typeOf(v) !== attrType) return 'INVALID_POLICY';
      if (typeof v === 'string' && encoder.encode(v).byteLength > MAX_SCALAR_BYTES) return 'LIMIT_EXCEEDED';
      if (seen.has(v)) return 'INVALID_POLICY';
      seen.add(v);
    }
  }
  if (isGrant) for (const f of rule.fields) if (!act.fields.has(f) || t.prohibited.has(f)) return 'INVALID_POLICY';
  return null;
}

/**
 * compilePolicy(policy, policyRef, catalog, catalogRef, provider, validators) -> CompileResult
 * validators: { validatePolicy, validateCatalog } (Ajv standalone, generated at build time)
 */
export function compilePolicy(policy, policyRef, catalog, catalogRef, provider, validators) {
  const fail = (reasonCode, stage) => ({ status: 'error', reasonCode, stage });
  // Aggregate budget (04 §5: policy UTF-8 ≤ 64 KiB), checked before schema validation and cloning.
  // Measured on the compact JSON serialisation of the given policy object.
  let policyBytes;
  try { policyBytes = encoder.encode(JSON.stringify(policy)).byteLength; } catch { return fail('INVALID_POLICY', 'schema'); }
  if (policyBytes > MAX_POLICY_BYTES) return fail('LIMIT_EXCEEDED', 'semantic');
  if (!validators.validateCatalog(catalog)) return fail('INVALID_POLICY', 'schema');
  if (!validators.validatePolicy(policy)) return fail('INVALID_POLICY', 'schema');
  if (policy.semanticsVersion !== 'strict/1' || policyRef.semanticsVersion !== 'strict/1') return fail('UNSUPPORTED', 'semantic');
  if (policyRef.id !== policy.id || policyRef.revision !== policy.revision) return fail('INVALID_POLICY', 'semantic');
  const cat = indexCatalog(catalog);
  if (!cat) return fail('INVALID_POLICY', 'semantic');
  if (policy.mandatoryDenies.length + policy.grants.length > MAX_RULES) return fail('LIMIT_EXCEEDED', 'semantic');
  const ids = new Set();
  const rules = [];
  for (const [list, kind] of [[policy.mandatoryDenies, 'deny'], [policy.grants, 'grant']]) {
    for (const r of list) {
      if (ids.has(r.id)) return fail('INVALID_POLICY', 'semantic');
      ids.add(r.id);
      const err = semanticCheckRule(r, kind === 'grant', cat);
      if (err) return fail(err, 'semantic');
      rules.push(deepFreeze(structuredClone({ ...r, kind })));
    }
  }
  // Freeze the rule list BEFORE the provider sees it: preparation must not be able to drop or
  // reorder rules (e.g. mandatory denies) that AccessKit later uses for candidate selection.
  Object.freeze(rules);
  let prepared;
  try { prepared = provider.prepare(rules); } catch { return fail('INVALID_POLICY', 'provider'); }
  if (prepared === null || typeof prepared !== 'object' || !Object.hasOwn(prepared, 'status')) return fail('INVALID_POLICY', 'provider');
  if (prepared.status !== 'ok') return fail(prepared.code === 'unsupported' ? 'UNSUPPORTED' : 'INVALID_POLICY', 'provider');
  if (!Object.hasOwn(prepared, 'handle')) return fail('INVALID_POLICY', 'provider');
  const compiled = Object.freeze({
    policyRef: Object.freeze({ ...policyRef }),
    catalogRef: Object.freeze({ ...catalogRef }),
    tenantId: policy.tenantId,
    providerVersion: provider.version,
    // internal
    _cat: cat, _rules: rules, _byId: new Map(rules.map((r) => [r.id, r])),
    _provider: provider, _handle: prepared.handle,
  });
  return { status: 'ok', compiled };
}

function validRequestShape(q) {
  if (!isPlainObject(q) || !isPlainObject(q.principal) || !isPlainObject(q.resource)) return false;
  const p = q.principal, r = q.resource;
  if (!isId(p.id) || !KINDS.has(p.kind) || !isId(p.tenantId) || typeof p.active !== 'boolean' ||
      typeof p.membershipActive !== 'boolean' || !Array.isArray(p.roles) || p.roles.length > 64 ||
      typeof p.accessEpoch !== 'string' || p.accessEpoch.length > 128) return false;
  for (const role of p.roles) if (typeof role !== 'string' || role.length > 128) return false;
  if (!isId(r.type) || !isId(r.id) || !isId(r.tenantId) || typeof r.version !== 'string' || !isPlainObject(r.attributes)) return false;
  if (typeof q.action !== 'string' || q.action.length > 128 || typeof q.expectedAccessEpoch !== 'string') return false;
  if (ownKeys(r.attributes).length > 64) return false;
  for (const [k, v] of Object.entries(r.attributes)) {
    if (!isId(k)) return false;
    if (typeOf(v) === 'invalid') return false;
    if (typeof v === 'string' && encoder.encode(v).byteLength > MAX_SCALAR_BYTES) return false;
  }
  return true;
}

/** authorize(compiled, request) -> AuthorizationDecision, precedence per contracts/11 §1.2 */
export function authorize(compiled, q) {
  const evidence = (outcome, reasonCode, matched = [], ignoredRoleCount = 0) => Object.freeze({
    policyRef: compiled.policyRef, catalogRef: compiled.catalogRef, providerVersion: compiled.providerVersion,
    tenantId: q?.principal?.tenantId, principalId: q?.principal?.id, principalKind: q?.principal?.kind,
    resourceType: q?.resource?.type, resourceId: q?.resource?.id, action: q?.action,
    accessEpoch: q?.principal?.accessEpoch, resourceVersion: q?.resource?.version,
    outcome, ...(reasonCode ? { reasonCode } : {}), matchedRuleIds: Object.freeze([...matched]), ignoredRoleCount,
  });
  const out = (outcome, reasonCode, extra = {}) => Object.freeze({ outcome, reasonCode, evidence: evidence(outcome, reasonCode, extra.matched, extra.ignored) });

  // 1. shape / limits
  if (!validRequestShape(q)) return out('error', 'INVALID_INPUT');
  const { principal: p, resource: r, action } = q;
  // 3. registered action/type/attribute keys/types
  const t = compiled._cat.types.get(r.type);
  if (!t || !t.actions.has(action)) return out('error', 'INVALID_INPUT');
  for (const [k, v] of Object.entries(r.attributes)) {
    const at = t.attributes.get(k);
    if (!at || typeOf(v) !== at) return out('error', 'INVALID_INPUT');
  }
  // 4. stale
  if (q.expectedAccessEpoch !== p.accessEpoch) return out('deny', 'STALE_CONTEXT');
  // 5. tenant
  if (compiled.tenantId !== p.tenantId || p.tenantId !== r.tenantId) return out('deny', 'TENANT_MISMATCH');
  // 6. inactive
  if (!p.active || !p.membershipActive) return out('deny', 'INACTIVE');
  // candidates
  const known = new Set(p.roles.filter((role) => compiled._cat.roles.has(role)));
  const ignored = new Set(p.roles).size - known.size;
  const applies = (rule) => rule.principalKinds.includes(p.kind) && rule.action === action && rule.subjectType === r.type &&
    (rule.roles.length === 0 ? rule.kind === 'deny' : rule.roles.some((x) => known.has(x)));
  const denies = [], grants = [];
  for (const rule of compiled._rules) if (applies(rule)) (rule.kind === 'deny' ? denies : grants).push(rule);
  // 7. candidate attribute presence
  for (const rule of [...denies, ...grants]) for (const c of rule.conditions) if (!Object.hasOwn(r.attributes, c.field)) return out('error', 'INVALID_INPUT', { ignored });
  // 8. mandatory deny (separate query; never mixed with grants)
  const match = (cands) => {
    if (cands.length === 0) return { status: 'ok', matchedRuleIds: [] };
    const ids = cands.map((x) => x.id);
    let res;
    try { res = compiled._provider.matchRules(compiled._handle, ids, q); } catch { return { status: 'error', code: 'provider_error' }; }
    if (!res || res.status !== 'ok' || !Array.isArray(res.matchedRuleIds)) return { status: 'error', code: res?.code ?? 'provider_error' };
    const allowedIds = new Set(ids);
    if (new Set(res.matchedRuleIds).size !== res.matchedRuleIds.length || !res.matchedRuleIds.every((id) => allowedIds.has(id))) return { status: 'error', code: 'invalid' };
    return res;
  };
  const d = match(denies);
  if (d.status !== 'ok') return out('error', d.code === 'unsupported' ? 'UNSUPPORTED' : 'PROVIDER_ERROR', { ignored });
  if (d.matchedRuleIds.length) return out('deny', 'MANDATORY_DENY', { matched: d.matchedRuleIds, ignored });
  // 9. grants
  const g = match(grants);
  if (g.status !== 'ok') return out('error', g.code === 'unsupported' ? 'UNSUPPORTED' : 'PROVIDER_ERROR', { ignored });
  if (!g.matchedRuleIds.length) return out('deny', 'NO_GRANT', { ignored });
  // 10. allow: union of matched grants' fields ∩ action fields − prohibited
  const act = t.actions.get(action);
  const fields = new Set();
  for (const id of g.matchedRuleIds) for (const f of compiled._byId.get(id).fields) if (act.fields.has(f) && !t.prohibited.has(f)) fields.add(f);
  return Object.freeze({ outcome: 'allow', fields: Object.freeze([...fields]), evidence: evidence('allow', undefined, g.matchedRuleIds, ignored) });
}
