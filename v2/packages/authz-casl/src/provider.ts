import { subject } from '@casl/ability';
import { err, ok, type Result, type SecurityContext } from '@accesskit/contract';
import { buildEvaluatedAbilities, type EvaluatedAbilities } from './delegation.js';
import { compileAbilitiesToPgWhere } from './sql-compiler.js';
import type {
  AccessKitAbility,
  AnyContract,
  CompiledSqlWhere,
  PolicyRulesRegistrar,
  ProtectionDirective,
  SqlCompileOptions,
} from './types.js';

// Resolve conditions and rule precedence through CASL. Array paths in the
// contract contain [], while policy authors may also use dotted fields.
function fieldDecision(
  ability: AccessKitAbility,
  action: 'read' | 'update',
  target: Record<string, unknown>,
  path: string,
): 'allow' | 'deny' | undefined {
  const canonical = ability.relevantRuleFor(action, target, path);
  const dotted = path.includes('[]') ? ability.relevantRuleFor(action, target, path.replaceAll('[]', '')) : undefined;
  if (canonical?.inverted || dotted?.inverted) return 'deny';
  return canonical || dotted ? 'allow' : undefined;
}

export class CaslAuthzProvider {
  constructor(private readonly registrar: PolicyRulesRegistrar) {}

  evaluate(ctx: SecurityContext): EvaluatedAbilities {
    return buildEvaluatedAbilities(ctx, this.registrar);
  }

  compileListWhere(
    ctx: SecurityContext,
    contract: AnyContract,
    options?: SqlCompileOptions,
    evaluated?: EvaluatedAbilities,
  ): Result<CompiledSqlWhere> {
    const ev = evaluated ?? this.evaluate(ctx);
    const abilities = ev.delegated
      ? [ev.principalAbility, ev.effectiveAbility]
      : [ev.principalAbility];

    return compileAbilitiesToPgWhere(abilities, 'read', contract, ctx.tenantId, options);
  }

  authorizeRead(
    ctx: SecurityContext,
    contract: AnyContract,
    record: Record<string, unknown>,
    evaluated?: EvaluatedAbilities,
  ): Result<ProtectionDirective> {
    if (record[contract.tenantColumn] !== ctx.tenantId) {
      return deny('authz.read.tenant_mismatch');
    }

    const ev = evaluated ?? this.evaluate(ctx);
    const target = subject(contract.name, record);

    const allowedByPrincipal = ev.principalAbility.can('read', target);
    const allowedByEffective = ev.delegated ? ev.effectiveAbility.can('read', target) : true;
    if (!allowedByPrincipal || !allowedByEffective) {
      return deny(ev.delegated ? 'authz.read.delegated_denied' : 'authz.read.denied');
    }

    // Walk declared paths parent-first. Inherit grants independently, then
    // intersect on each path, so a child grant never opens its siblings.
    const allowedFields = new Set<string>();
    const deniedPaths = new Set<string>();
    const principal = new Set<string>();
    const effective = new Set<string>();
    const paths = [...Object.keys(contract.readSchema.properties), ...contract.index.nestedPaths];
    for (const path of paths) {
      const parent = path.endsWith('[]') ? path.slice(0, -2) : path.slice(0, Math.max(0, path.lastIndexOf('.')));
      const own = fieldDecision(ev.principalAbility, 'read', target, path);
      const actor = ev.delegated ? fieldDecision(ev.effectiveAbility, 'read', target, path) : own;
      if (deniedPaths.has(parent) || own === 'deny' || actor === 'deny') {
        deniedPaths.add(path);
        continue;
      }
      if (own === 'allow' || principal.has(parent)) principal.add(path);
      if (actor === 'allow' || effective.has(parent)) effective.add(path);
      if (principal.has(path) && effective.has(path) && !(principal.has(parent) && effective.has(parent))) {
        allowedFields.add(path);
      }
    }
    if (allowedFields.size === 0) {
      return deny('authz.read.no_permitted_fields');
    }

    const chDefaults = contract.channelDefaults[ctx.channel];
    if (chDefaults.forceStripRestricted) {
      for (const restrictedPath of contract.index.restrictedPaths) {
        allowedFields.delete(restrictedPath);
      }
    }

    const allowRawPii =
      !chDefaults.forceDlpOnFreeText &&
      ev.principalAbility.can('read_raw_pii', target) &&
      (!ev.delegated || ev.effectiveAbility.can('read_raw_pii', target));

    const allowInternalComments =
      !chDefaults.forceStripRestricted &&
      ev.principalAbility.can('read_internal_comments', target) &&
      (!ev.delegated || ev.effectiveAbility.can('read_internal_comments', target));

    return ok({
      allowedFields,
      deniedPaths,
      stripRestricted: chDefaults.forceStripRestricted,
      allowRawPii,
      runDlpOnFreeText: chDefaults.forceDlpOnFreeText || !allowRawPii,
      allowInternalComments,
      maxItemsPerCall: chDefaults.maxItemsPerCall,
    });
  }

  authorizeWriteFields(
    ctx: SecurityContext,
    contract: AnyContract,
    currentRecord: Record<string, unknown>,
    requestedFields: readonly string[],
    evaluated?: EvaluatedAbilities,
  ): Result<{ readonly permittedWriteFields: readonly string[] }> {
    if (currentRecord[contract.tenantColumn] !== ctx.tenantId) {
      return deny('authz.write.tenant_mismatch');
    }
    if (requestedFields.length === 0) {
      return deny('authz.write.empty_patch');
    }

    const ev = evaluated ?? this.evaluate(ctx);
    const target = subject(contract.name, currentRecord);

    for (const field of requestedFields) {
      if (!contract.index.writableFields.has(field)) {
        return deny(`authz.write.non_writable_field.${field}`);
      }
      const principal = fieldDecision(ev.principalAbility, 'update', target, field);
      const actor = ev.delegated ? fieldDecision(ev.effectiveAbility, 'update', target, field) : principal;
      if (principal !== 'allow' || actor !== 'allow') {
        return deny(`authz.write.field_denied.${field}`);
      }
      // Replacing a container can remove omitted properties or array items.
      // A denial anywhere in that subtree therefore blocks the entire write.
      for (const path of contract.index.nestedPaths) {
        if (!path.startsWith(field + '.') && !path.startsWith(field + '[]')) continue;
        const ownDenied = fieldDecision(ev.principalAbility, 'update', target, path) === 'deny';
        const actorDenied = ev.delegated && fieldDecision(ev.effectiveAbility, 'update', target, path) === 'deny';
        if (ownDenied || actorDenied) return deny(`authz.write.field_denied.${path}`);
      }
    }

    return ok({ permittedWriteFields: Object.freeze([...requestedFields]) });
  }
}

function deny(reasonTag: string): Result<never> {
  return err({
    code: 'AUTHZ_DENIED',
    publicMessage: 'Access denied.',
    httpStatus: 403,
    reasonTag,
  });
}
