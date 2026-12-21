// strict/1 rank 1. Read untrusted members once. Keep the counts and elements
// separate so authorize can check the row's limits before reading any roles.
import type { PrincipalKind, PrincipalSnapshot } from './contract.js';
import { PRINCIPAL_KINDS } from './constants.js';
import { isOpaqueToken, MAX_OPAQUE_LENGTH, MAX_PRINCIPAL_ROLES } from './limits.js';

const PRINCIPAL_KEYS = Object.freeze(['id', 'kind', 'tenantId', 'active', 'membershipActive', 'roles', 'accessEpoch']);

export function isPlainObject(v: unknown): v is Readonly<Record<string, unknown>> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export function readExact(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) return undefined;
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length || !keys.every((k) => Object.hasOwn(value, k))) return undefined;
  const copy: Record<string, unknown> = {};
  for (const k of keys) copy[k] = value[k];
  return copy;
}

type Members = Omit<PrincipalSnapshot, 'roles'> & { roles: readonly unknown[] };

function isKind(v: unknown): v is PrincipalKind {
  return (PRINCIPAL_KINDS as readonly unknown[]).includes(v);
}

export function principalMembers(value: unknown): Members | undefined {
  const members = readExact(value, PRINCIPAL_KEYS);
  if (!members) return undefined;
  const { id, kind, tenantId, active, membershipActive, roles, accessEpoch } = members;
  if (!isOpaqueToken(id) || !isKind(kind) || !isOpaqueToken(tenantId) || typeof active !== 'boolean' ||
      typeof membershipActive !== 'boolean' || !Array.isArray(roles) || !isOpaqueToken(accessEpoch)) return undefined;
  return { id, kind, tenantId, active, membershipActive, roles, accessEpoch };
}

export function snapshotOf(members: Members): PrincipalSnapshot | 'INVALID_INPUT' | 'LIMIT_EXCEEDED' {
  const count = members.roles.length;
  if (!Number.isSafeInteger(count) || count < 0) return 'INVALID_INPUT';
  if (count > MAX_PRINCIPAL_ROLES) return 'LIMIT_EXCEEDED';
  const roles: string[] = [];
  for (let i = 0; i < count; i++) {
    const role = members.roles[i];
    if (typeof role !== 'string' || role.length === 0 || role.length > MAX_OPAQUE_LENGTH) return 'INVALID_INPUT';
    roles.push(role);
  }
  return Object.freeze({ ...members, roles: Object.freeze(roles) });
}
