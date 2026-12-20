import { subject } from '@casl/ability';
import { permittedFieldsOf } from '@casl/ability/extra';
import { err, ok, type Result, type SecurityContext } from '@accesskit/contract';
import { buildEvaluatedAbilities, type EvaluatedAbilities } from './delegation.js';
import { compileAbilitiesToPgWhere } from './sql-compiler.js';
import type {
  AnyContract,
  CompiledSqlWhere,
  PolicyRulesRegistrar,
  ProtectionDirective,
  SqlCompileOptions,
} from './types.js';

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

    // A container can be declared without its own classification. Only its
    // descendants then appear in the leaf index. Never infer fields from a DB row.
    const topLevelFields = Object.keys(contract.readSchema.properties);
    const principalFields = new Set(
      permittedFieldsOf(ev.principalAbility, 'read', target, {
        fieldsFrom: (r) => r.fields ?? topLevelFields,
      }),
    );

    let allowedFields: Set<string>;
    if (ev.delegated) {
      const effectiveFields = new Set(
        permittedFieldsOf(ev.effectiveAbility, 'read', target, {
          fieldsFrom: (r) => r.fields ?? topLevelFields,
        }),
      );
      allowedFields = new Set([...principalFields].filter((f) => effectiveFields.has(f)));
    } else {
      allowedFields = principalFields;
    }

    if (allowedFields.size === 0) {
      return deny('authz.read.no_permitted_fields');
    }

    // A grant on a container covers its children unless a matching rule
    // denies a descendant. Resolve conditions and precedence per authority.
    const deniedPaths = new Set<string>();
    const denied = (field: string) =>
      ev.principalAbility.relevantRuleFor('read', target, field)?.inverted ||
      (ev.delegated && ev.effectiveAbility.relevantRuleFor('read', target, field)?.inverted);
    for (const path of contract.index.nestedPaths) {
      const dotted = path.replaceAll('[]', '');
      if (denied(path) || (dotted !== path && denied(dotted))) deniedPaths.add(path);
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
      const okPrincipal = ev.principalAbility.can('update', target, field);
      const okEffective = ev.delegated ? ev.effectiveAbility.can('update', target, field) : true;
      if (!okPrincipal || !okEffective) {
        return deny(`authz.write.field_denied.${field}`);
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
