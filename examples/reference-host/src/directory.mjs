// The reference host's principal directory and sessions (I1-01; ADR-006, ADR-014, ADR-016,
// ADR-032). Principals, memberships, roles and epochs live in the host's SQLite database
// (db.mjs); sessions are in memory. A real host resolves identity from its identity provider
// (G1); here tests create sessions directly. Tokens are random per process and never logged.
//
// - A principal snapshot (contracts/11 §1) is always for one tenant: the principal's membership
//   there, its roles there, and the composed access epoch. It is read with one SQL statement, so
//   the roles, the flags and the epoch are of the same committed state.
// - The access epoch is `t<tenant policy epoch>.p<principal epoch>` (ADR-016). The database moves
//   the principal epoch forward with every change of the principal, its memberships or roles
//   (triggers in db.mjs), so a snapshot taken before a change never matches the epoch after it.
// - A session is bound to one principal and one tenant at login; the tenant never changes for the
//   session. Every read of the host uses that tenant.
// - G1-02d (ADR-058 §3, ADR-059 §8): an identity an IdP vouched for (the token profile, the issuer and
//   the subject of a verified access token) is bound to one principal in one tenant, the way a session
//   is bound at login. Bindings are synthetic administration, in memory like sessions. The token says
//   nothing more (no role, tenant or flag is taken from it): each request reads the bound principal's
//   snapshot in the bound tenant now.
// - Nothing is resolved across tenants: no membership in the tenant, an unknown principal or an
//   unknown tenant gives no snapshot and no epoch (the host then refuses).
import { randomBytes } from 'node:crypto';
import { openReadWrite } from './db.mjs';

/** One principal's snapshot in one tenant, in one statement (also read inside the write transaction, write.mjs). */
export const PRINCIPAL_SNAPSHOT_SQL = `
SELECT p.id, p.kind, p.active, p.epoch, m.tenant_id, m.active AS membership_active, t.policy_epoch,
  (SELECT json_group_array(r.role ORDER BY r.role) FROM role_assignments r
     WHERE r.principal_id = m.principal_id AND r.tenant_id = m.tenant_id) AS roles
FROM principals p
  JOIN memberships m ON m.principal_id = p.id
  JOIN tenants t ON t.tenant_id = m.tenant_id
WHERE p.id = ? AND m.tenant_id = ?`;

const flag = (v) => (v === 1n ? true : v === 0n ? false : undefined);

/** The PrincipalSnapshot of a row of PRINCIPAL_SNAPSHOT_SQL, or undefined if the row breaks the stored rules. */
export function snapshotOfRow(row) {
  const active = flag(row.active);
  const membershipActive = flag(row.membership_active);
  const roles = JSON.parse(row.roles);
  if (active === undefined || membershipActive === undefined || (row.kind !== 'human' && row.kind !== 'service')) return undefined;
  if (!Array.isArray(roles) || roles.some((r) => typeof r !== 'string')) return undefined;
  return Object.freeze({
    id: row.id, kind: row.kind, tenantId: row.tenant_id, active, membershipActive,
    roles: Object.freeze(roles), accessEpoch: `t${row.policy_epoch}.p${row.epoch}`,
  });
}

/** Opens the directory of the database at `path`. */
export function openDirectory(path) {
  const db = openReadWrite(path);
  const snapshotStmt = db.prepare(PRINCIPAL_SNAPSHOT_SQL);
  const tenantsOf = db.prepare('SELECT tenant_id FROM memberships WHERE principal_id = ? ORDER BY tenant_id');
  const sessions = new Map();
  const identities = new Map(); // JSON [profileId, issuer, subject] -> { principalId, tenantId }
  const identityKey = ({ profileId, issuer, subject }) => JSON.stringify([profileId, issuer, subject]);

  /** The current PrincipalSnapshot of `id` in `tenantId`, or undefined (not a member there, unknown). */
  const snapshotOf = (id, tenantId) => {
    const row = snapshotStmt.get(id, tenantId);
    return row === undefined ? undefined : snapshotOfRow(row);
  };
  /** The tenant of `id` when it has exactly one membership (an admin shortcut for tests). */
  const onlyTenantOf = (id) => {
    const rows = tenantsOf.all(id);
    if (rows.length !== 1) throw new Error(`the principal has ${rows.length} memberships: name the tenant`);
    return rows[0].tenant_id;
  };
  const write = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };
  const setRoles = db.prepare('DELETE FROM role_assignments WHERE principal_id = ? AND tenant_id = ?');
  const addRole = db.prepare('INSERT INTO role_assignments (principal_id, tenant_id, role) VALUES (?, ?, ?)');
  const setMembership = db.prepare('UPDATE memberships SET active = ? WHERE principal_id = ? AND tenant_id = ?');
  const addMembership = db.prepare('INSERT INTO memberships (principal_id, tenant_id, active) VALUES (?, ?, 1)');
  const principalExists = db.prepare('SELECT 1 FROM principals WHERE id = ?');
  const membershipExists = db.prepare('SELECT 1 FROM memberships WHERE principal_id = ? AND tenant_id = ?');
  const setActive = db.prepare('UPDATE principals SET active = ? WHERE id = ?');
  const bumpTenant = db.prepare('UPDATE tenants SET policy_epoch = policy_epoch + 1 WHERE tenant_id = ?');
  const permitted = db.prepare('SELECT 1 FROM pap_permissions WHERE principal_id = ? AND tenant_id = ? AND permission = ?');
  const clearPermissions = db.prepare('DELETE FROM pap_permissions WHERE principal_id = ? AND tenant_id = ?');
  const addPermission = db.prepare('INSERT INTO pap_permissions (principal_id, tenant_id, permission) VALUES (?, ?, ?)');

  return {
    snapshotOf,
    /** The epoch the host confirms as current for `id` in `tenantId` now (expectedAccessEpoch), or undefined. */
    currentAccessEpoch: (id, tenantId) => snapshotOf(id, tenantId)?.accessEpoch,
    /**
     * Synthetic administration (I1-04 brings the host's own update transactions): changes the
     * principal (`active`), or its membership in `tenantId` (`membershipActive`, `roles`), in one
     * transaction. The database moves the principal epoch forward.
     */
    update(id, change) {
      const tenantId = change.tenantId ?? onlyTenantOf(id);
      write(() => {
        if (principalExists.get(id) === undefined) throw new Error('no such principal');
        if ((change.membershipActive !== undefined || change.roles !== undefined) && membershipExists.get(id, tenantId) === undefined) throw new Error('no such membership');
        if (change.active !== undefined) setActive.run(change.active ? 1 : 0, id);
        if (change.membershipActive !== undefined) setMembership.run(change.membershipActive ? 1 : 0, id, tenantId);
        if (change.roles !== undefined) {
          setRoles.run(id, tenantId);
          for (const r of change.roles) addRole.run(id, tenantId, r);
        }
      });
    },
    /** Synthetic administration: a new active membership of `id` in `tenantId`, with `roles`. */
    addMembership(id, tenantId, roles = []) {
      write(() => {
        addMembership.run(id, tenantId);
        for (const r of roles) addRole.run(id, tenantId, r);
      });
    },
    /**
     * I1-06: true if `id` is active, an active member of `tenantId` and holds the host's PAP
     * `permission` there, as the database has it now (the PAP transactions check it again under the
     * write lock).
     */
    papPermitted(id, tenantId, permission) {
      const s = snapshotOf(id, tenantId);
      return s !== undefined && s.active && s.membershipActive && permitted.get(id, tenantId, permission) !== undefined;
    },
    /** Synthetic administration (I1-06): replaces the PAP permissions of `id` in `tenantId`. */
    setPapPermissions(id, tenantId, permissions) {
      write(() => {
        clearPermissions.run(id, tenantId);
        for (const x of permissions) addPermission.run(id, tenantId, x);
      });
    },
    bumpTenantPolicyEpoch(tenantId) {
      if (Number(bumpTenant.run(tenantId).changes) !== 1) throw new Error('no such tenant');
    },
    /**
     * A new session of `id` in `tenantId` (the only membership if omitted) that caches the
     * snapshot taken now. Refused without a membership there. Returns the bearer token.
     */
    createSession(id, tenantId = onlyTenantOf(id)) {
      const snapshot = snapshotOf(id, tenantId);
      if (snapshot === undefined) throw new Error('no membership in this tenant');
      const token = randomBytes(32).toString('base64url');
      sessions.set(token, { principalId: id, tenantId, snapshot });
      return token;
    },
    session: (token) => sessions.get(token),
    /**
     * G1-02d: binds a verified identity ({ profileId, issuer, subject }: all three must match) to `id`
     * in `tenantId` (the only membership if omitted). Refused without a membership there, or if the
     * identity is already bound.
     */
    bindIdentity(identity, id, tenantId = onlyTenantOf(id)) {
      const key = identityKey(identity);
      if (identities.has(key)) throw new Error('the identity is already bound');
      if (snapshotOf(id, tenantId) === undefined) throw new Error('no membership in this tenant');
      identities.set(key, Object.freeze({ principalId: id, tenantId }));
    },
    /** G1-02d: the principal and tenant a verified identity is bound to, or undefined (not bound). */
    identity: (identity) => identities.get(identityKey(identity)),
    /** Replaces the cached snapshot of a session with the current one (undefined: no snapshot, the session is then unauthenticated). */
    refreshSession(token) {
      const s = sessions.get(token);
      if (s === undefined) return undefined;
      s.snapshot = snapshotOf(s.principalId, s.tenantId);
      return s.snapshot;
    },
    close: () => db.close(),
  };
}

/**
 * Directory rows for createDatabase from single-tenant principals of the I0 tests' shape
 * ({ id, kind, tenantId, active, membershipActive, roles }), or from principals that already
 * list their memberships.
 */
export function principalRecords(principals) {
  return principals.map((p) => (p.memberships !== undefined ? p : {
    id: p.id, kind: p.kind, active: p.active,
    memberships: [{ tenantId: p.tenantId, active: p.membershipActive, roles: p.roles, papPermissions: p.papPermissions }],
  }));
}
