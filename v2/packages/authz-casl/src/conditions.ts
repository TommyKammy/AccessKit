import { createMongoAbility, mongoQueryMatcher, type AbilityBuilder, type MatchConditions } from '@casl/ability';
import type { AccessKitAbility } from './types.js';

export const MAX_AST_DEPTH = 4;
export const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

// CASL 6's default matcher treats top-level $and/$or as literal field names.
// Only SQL-compile logical groups for abilities built with the matching semantics.
const logicalAbilities = new WeakSet<AccessKitAbility>();
const invalidAbilities = new WeakSet<AccessKitAbility>();

export function isInvalidPolicy(ability: AccessKitAbility): boolean {
  return invalidAbilities.has(ability);
}

export function supportsLogicalGroups(ability: AccessKitAbility): boolean {
  return logicalAbilities.has(ability);
}

function matchGroup(node: unknown, depth: number): MatchConditions | undefined {
  if (depth > MAX_AST_DEPTH || !isPlainObject(node) || !Object.keys(node).length) return;
  const predicates: MatchConditions[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (FORBIDDEN_KEYS.has(key)) return;
    if (key !== '$and' && key !== '$or') {
      if (key.startsWith('$')) return;
      predicates.push(mongoQueryMatcher({ [key]: value }));
      continue;
    }
    if (!Array.isArray(value) || !value.length) return;
    const children: MatchConditions[] = [];
    for (const child of value) {
      const match = matchGroup(child, depth + 1);
      if (!match) return;
      children.push(match);
    }
    predicates.push(key === '$and'
      ? (row) => children.every((match) => match(row))
      : (row) => children.some((match) => match(row)));
  }
  return (row) => predicates.every((match) => match(row));
}

export function buildPolicyAbility(builder: AbilityBuilder<AccessKitAbility>): AccessKitAbility {
  const groups = new Map<object, MatchConditions>();
  for (const rule of builder.rules) {
    const query = rule.conditions;
    if (!query || !Object.keys(query).some((key) => key.startsWith('$'))) continue;
    // Never turn an invalid inverted condition into a non-matching deny.
    let match: MatchConditions | undefined;
    try {
      match = matchGroup(query, 0);
    } catch {
      // CASL can reject invalid operands during parsing.
    }
    if (!match) {
      const denied = createMongoAbility<AccessKitAbility>();
      invalidAbilities.add(denied);
      return denied;
    }
    groups.set(query, match);
  }
  if (!groups.size) return builder.build();
  const ability = builder.build({
    conditionsMatcher: (query) => groups.get(query) ?? mongoQueryMatcher(query),
  });
  logicalAbilities.add(ability);
  ability.on('update', () => logicalAbilities.delete(ability));
  return ability;
}
