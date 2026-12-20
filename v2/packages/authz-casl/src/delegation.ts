import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import { buildPolicyAbility } from './conditions.js';
import type { SecurityContext } from '@accesskit/contract';
import type {
  AccessKitAbility,
  EffectiveAuthority,
  PolicyRulesRegistrar,
} from './types.js';

export interface EvaluatedAbilities {
  readonly principalAuthority: EffectiveAuthority;
  readonly principalAbility: AccessKitAbility;
  readonly effectiveAuthority: EffectiveAuthority;
  readonly effectiveAbility: AccessKitAbility;
  readonly delegated: boolean;
}

export function intersectStrings(
  left: readonly string[],
  right: readonly string[],
): readonly string[] {
  if (left.length === 0 || right.length === 0) return Object.freeze([]);
  const rightSet = new Set(right);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of left) {
    if (rightSet.has(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return Object.freeze(out);
}

export function resolveEffectiveAuthorities(ctx: SecurityContext): {
  principalAuthority: EffectiveAuthority;
  effectiveAuthority: EffectiveAuthority;
  delegated: boolean;
} {
  const principalAuthority: EffectiveAuthority = Object.freeze({
    tenantId: ctx.tenantId,
    principalId: ctx.principal.id,
    principalKind: ctx.principal.kind,
    roles: ctx.principal.roles,
    scopes: ctx.principal.scopes,
    attributes: ctx.principal.attributes,
    channel: ctx.channel,
    delegated: false,
  });

  if (!ctx.actor) {
    return {
      principalAuthority,
      effectiveAuthority: principalAuthority,
      delegated: false,
    };
  }

  const effectiveAuthority: EffectiveAuthority = Object.freeze({
    tenantId: ctx.tenantId,
    principalId: ctx.principal.id,
    principalKind: ctx.principal.kind,
    roles: intersectStrings(ctx.principal.roles, ctx.actor.allowedRoles),
    scopes: intersectStrings(ctx.principal.scopes, ctx.actor.allowedScopes),
    attributes: ctx.principal.attributes,
    channel: ctx.channel,
    delegated: true,
    actorId: ctx.actor.id,
    actorKind: ctx.actor.kind,
  });

  return {
    principalAuthority,
    effectiveAuthority,
    delegated: true,
  };
}

export function buildEvaluatedAbilities(
  ctx: SecurityContext,
  registrar: PolicyRulesRegistrar,
): EvaluatedAbilities {
  const { principalAuthority, effectiveAuthority, delegated } =
    resolveEffectiveAuthorities(ctx);

  const principalAbility = compileSingleAbility(principalAuthority, registrar);
  const effectiveAbility = delegated
    ? compileSingleAbility(effectiveAuthority, registrar)
    : principalAbility;

  return Object.freeze({
    principalAuthority,
    principalAbility,
    effectiveAuthority,
    effectiveAbility,
    delegated,
  });
}

function compileSingleAbility(
  authority: EffectiveAuthority,
  registrar: PolicyRulesRegistrar,
): AccessKitAbility {
  const builder = new AbilityBuilder<AccessKitAbility>(createMongoAbility);
  if (authority.delegated && (!authority.roles.length || !authority.scopes.length)) {
    return builder.build();
  }
  registrar(authority, { can: builder.can, cannot: builder.cannot });
  return buildPolicyAbility(builder);
}
