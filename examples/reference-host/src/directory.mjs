// In-memory principal directory and session store of the I0 host. Synthetic: a real host resolves
// identity, membership and roles from its own sources (ADR-006). I0 has no login route; tests
// create sessions directly. Tokens are random per process and never logged.
import { randomBytes } from 'node:crypto';

/**
 * Principals keyed by ID. Each principal has a principal epoch that the directory bumps on every
 * change; the access epoch is composed from the tenant policy epoch and the principal epoch
 * (ADR-016). Values are opaque to AccessKit.
 */
export function createDirectory(principals, tenantPolicyEpochs) {
  const byId = new Map(principals.map((p) => [p.id, { ...p, roles: [...p.roles], epoch: 1 }]));
  const policyEpochs = new Map(Object.entries(tenantPolicyEpochs));
  const sessions = new Map();

  const accessEpochOf = (p) => `t${policyEpochs.get(p.tenantId) ?? 0}.p${p.epoch}`;
  /** The current PrincipalSnapshot (contracts/11 §1), as the host would build it from its sources. */
  const snapshotOf = (id) => {
    const p = byId.get(id);
    if (p === undefined) return undefined;
    return Object.freeze({
      id: p.id, kind: p.kind, tenantId: p.tenantId, active: p.active, membershipActive: p.membershipActive,
      roles: Object.freeze([...p.roles]), accessEpoch: accessEpochOf(p),
    });
  };

  return {
    snapshotOf,
    /** The epoch the host confirms as current for this principal now (expectedAccessEpoch). */
    currentAccessEpoch: (id) => {
      const p = byId.get(id);
      return p === undefined ? undefined : accessEpochOf(p);
    },
    /** Changes a principal (roles, active, membershipActive) and bumps its epoch. */
    update(id, change) {
      const p = byId.get(id);
      Object.assign(p, change, change.roles ? { roles: [...change.roles] } : {});
      p.epoch += 1;
    },
    bumpTenantPolicyEpoch(tenantId) {
      policyEpochs.set(tenantId, (policyEpochs.get(tenantId) ?? 0) + 1);
    },
    /** A new session that caches the principal snapshot taken now. Returns the bearer token. */
    createSession(id) {
      const token = randomBytes(32).toString('base64url');
      sessions.set(token, { principalId: id, snapshot: snapshotOf(id) });
      return token;
    },
    session: (token) => sessions.get(token),
    /** Replaces the cached snapshot of a session with the current one. */
    refreshSession(token) {
      const s = sessions.get(token);
      s.snapshot = snapshotOf(s.principalId);
      return s.snapshot;
    },
  };
}
