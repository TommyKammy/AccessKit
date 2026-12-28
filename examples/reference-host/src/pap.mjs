// I1-06: the reference host's PAP: publication and activation of a tenant's policy (03 §4 公開と失効;
// ADR-016, ADR-024, ADR-041, ADR-042; INV-18, INV-15, INV-11; acceptance I08).
//
// - Publish stores a policy document as an immutable revision: the UTF-8 bytes as sent, their
//   SHA-256 digest (ADR-024), and the digest of the host catalog it compiled against. Only a
//   document that compiles in full against the host catalog, for the publisher's own tenant, is
//   stored (no partial activation). A policy ID's revisions only grow; a stored revision is never
//   changed, replaced or deleted (db.mjs triggers). Publishing changes no decision.
// - Activate switches the tenant's active revision by compare-and-swap: the client names the active
//   revision it expects (or none) and the revision to activate, each by policy ID, revision and
//   digest. In the same statement the tenant policy epoch moves forward (db.mjs trigger), so every
//   decision, cursor and pending answer made on the old policy is stale (ADR-016). Activating an
//   earlier revision again is how a policy is rolled back.
// - The permissions are the host's (pap_permissions), not the tenant policy's: a published policy
//   cannot grant the right to publish or activate (S18). Each transaction reads the principal (active,
//   a member) and its permission again under the write lock.
// - As a ticket update (ADR-041), each operation has the client's operation ID: the transaction
//   commits the change, its receipt and its audit event together (INV-15). The event names the
//   policy by ID, revision and digest; never the document.
//
// openPolicySource is the read side: the host's live view of each tenant's active policy, read from
// the database at each use, its stored bytes checked again (ADR-024: at load as at publication) and
// compiled once per digest.
import { Database } from 'node:sqlite';
import { compilePolicy } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { compileProtectionProfile } from '@accesskit-js/protector-json';
import { PRINCIPAL_SNAPSHOT_SQL, snapshotOfRow } from './directory.mjs';
import { countingLog } from './metrics.mjs';
import { documentOf, readDocument, sha256 } from './policy.mjs';

export const PAP_PUBLISH = 'policy.publish';
export const PAP_ACTIVATE = 'policy.activate';
export const PUBLISH_PURPOSE = 'policy.publish';
export const ACTIVATE_PURPOSE = 'policy.activate';
const MAX_CACHED = 64; // compiled revisions (and profiles) kept per source; the oldest go first

const REVISION_COLUMNS = 'tenant_id, policy_id, revision, digest, document, catalog_digest';

/** A bounded cache: the oldest entry goes first. */
function boundedCache() {
  const m = new Map();
  return {
    get: (k) => m.get(k),
    set(k, v) {
      if (m.size >= MAX_CACHED) m.delete(m.keys().next().value);
      m.set(k, v);
      return v;
    },
  };
}

/** Two policy refs ({ policyId, revision, digest } or null) name the same revision. */
export const sameRef = (a, b) => (a === null || b === null ? a === b
  : a.policyId === b.policyId && a.revision === b.revision && a.digest === b.digest);

/**
 * The read side of the PAP.
 *
 * @param {string} path the database
 * @param {object} options
 * @param {string} options.catalogPath the host catalog (ADR-012); every revision is compiled against it
 * @param {Record<string, string | string[]>} options.profiles tenantId -> the read protection
 *   profiles (D1-02), compiled against the tenant's active policy. I1-08b: one per resource type (the
 *   type named in the profile); two profiles of one type for a tenant are refused here.
 * @param {(entry: object) => void} [options.log] the host log (a stored revision that is refused)
 * @param {{ increment: Function }} [options.hostMetrics] I1-08d: counts each refused revision (metrics.mjs)
 */
export function openPolicySource(path, { catalogPath, profiles, log: sourceLog = () => {}, hostMetrics }) {
  // I1-08d: `policy_refused` is also counted on the host port (metrics.mjs).
  const log = countingLog(sourceLog, hostMetrics);
  const catalog = readDocument(catalogPath);
  const catalogRef = Object.freeze({ id: catalog.value.id, revision: catalog.value.revision, digest: catalog.digest });
  const provider = createCaslProvider();
  // tenantId -> resource type -> the stored profile document.
  const profileDocs = new Map(Object.entries(profiles).map(([t, paths]) => {
    const byType = new Map();
    for (const p of [paths].flat()) {
      const doc = readDocument(p);
      const type = doc.value?.resourceType;
      if (typeof type !== 'string' || byType.has(type)) throw new TypeError('profiles: one read profile per resource type and tenant');
      byType.set(type, doc);
    }
    return [t, byType];
  }));
  const db = new Database(path, { readOnly: true, readBigInts: true });
  const activeStmt = db.prepare(`SELECT ${REVISION_COLUMNS.split(', ').map((c) => `r.${c}`).join(', ')}
    FROM tenants t JOIN policy_revisions r
      ON r.tenant_id = t.tenant_id AND r.policy_id = t.active_policy_id AND r.revision = t.active_revision
    WHERE t.tenant_id = ?`);
  const revisionStmt = db.prepare(`SELECT ${REVISION_COLUMNS} FROM policy_revisions WHERE tenant_id = ? AND policy_id = ? AND revision = ?`);
  const activeRefStmt = db.prepare(`SELECT t.active_policy_id, t.active_revision, r.digest
    FROM tenants t LEFT JOIN policy_revisions r
      ON r.tenant_id = t.tenant_id AND r.policy_id = t.active_policy_id AND r.revision = t.active_revision
    WHERE t.tenant_id = ?`);
  const compiledCache = boundedCache();
  const protectionCache = boundedCache();

  /**
   * A document's bytes compiled against the host catalog (ADR-024 checks first): { status: 'ok',
   * compiled, ref } or { status: 'error', reason } (the reason only for the log).
   */
  function compileBytes(bytes) {
    let doc;
    try {
      doc = documentOf(bytes);
    } catch {
      return { status: 'error', reason: 'document' };
    }
    const v = doc.value;
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return { status: 'error', reason: 'document' };
    const policyRef = { id: v.id, revision: v.revision, digest: doc.digest, semanticsVersion: 'strict/1' };
    const r = compilePolicy(v, policyRef, catalog.value, catalogRef, provider);
    if (r.status !== 'ok') return { status: 'error', reason: `${r.reasonCode}/${r.stage}` };
    return { status: 'ok', compiled: r.compiled, ref: Object.freeze({ policyId: v.id, revision: v.revision, digest: doc.digest }) };
  }

  /**
   * A stored revision, bound to its row. Every use checks this row (PR #24 review): the digest of its
   * bytes as read now against the stored digest, then the compiled document against the row's policy
   * ID, revision and tenant, and the row's catalog against the host's. Only the compile of the bytes
   * is cached (keyed by their digest as computed): another row that claims a cached digest, with
   * other bytes or other metadata, is refused, never answered from the cache.
   */
  function compiledOf(row) {
    const actual = sha256(row.document);
    if (actual !== row.digest) return { status: 'error', reason: 'digest_mismatch' };
    const key = `${row.tenant_id}\n${actual}`;
    const r = compiledCache.get(key) ?? compiledCache.set(key, compileBytes(row.document));
    if (r.status !== 'ok') return r;
    if (r.ref.policyId !== row.policy_id || BigInt(r.ref.revision) !== row.revision || r.compiled.tenantId !== row.tenant_id) return { status: 'error', reason: 'row_mismatch' };
    if (row.catalog_digest !== catalogRef.digest) return { status: 'error', reason: 'catalog_changed' };
    return r;
  }

  /** The read profile of `type` for `tenantId` compiled against `compiled` (once per policy digest). */
  function protectionOf(tenantId, type, compiled) {
    const key = `${tenantId}\n${type}\n${compiled.policyRef.digest}`;
    const hit = protectionCache.get(key);
    if (hit !== undefined) return hit;
    const profile = profileDocs.get(tenantId)?.get(type);
    if (profile === undefined) return protectionCache.set(key, { status: 'error', reason: 'no_profile' });
    const r = compileProtectionProfile(compiled, profile.value);
    return protectionCache.set(key, r.status === 'ok' ? { status: 'ok', protection: r.protection } : { status: 'error', reason: 'protection' });
  }

  const protectionsFor = (tenantId, type) => {
    const compiled = activeCompiled(tenantId);
    if (compiled === undefined) return undefined;
    const r = protectionOf(tenantId, type, compiled);
    return r.status === 'ok' ? r.protection : undefined;
  };

  const activeCompiled = (tenantId) => {
    const row = activeStmt.get(tenantId);
    if (row === undefined) return undefined;
    const r = compiledOf(row);
    if (r.status === 'ok') return r.compiled;
    log({ result: 'policy_refused', reason: r.reason });
    return undefined;
  };

  return {
    catalogRef,
    compileBytes,
    /** The live view the host reads (tenantId -> CompiledPolicy of the active revision, or undefined). */
    policies: Object.freeze({ get: activeCompiled }),
    /**
     * tenantId -> the read profile compiled against the active revision, or undefined: the tenant's
     * only profile (a tenant with profiles of several types has none here; use protectionsOf).
     */
    protections: Object.freeze({
      get(tenantId) {
        const types = profileDocs.get(tenantId);
        return types?.size === 1 ? protectionsFor(tenantId, types.keys().next().value) : undefined;
      },
    }),
    /** I1-08b: the live view of one resource type's read profiles (tenantId -> compiled profile, or undefined). */
    protectionsOf: (type) => Object.freeze({ get: (tenantId) => protectionsFor(tenantId, type) }),
    /**
     * A stored revision of the tenant by ref, ready to activate: { status: 'ok' }, 'not_found' (no
     * such revision, or another digest), or 'invalid' (it no longer compiles with the host catalog,
     * or one of the tenant's read profiles does not compile against it, or the tenant has none).
     */
    revision(tenantId, ref) {
      const row = revisionStmt.get(tenantId, ref.policyId, ref.revision);
      if (row === undefined || row.digest !== ref.digest) return { status: 'not_found' };
      const r = compiledOf(row);
      if (r.status !== 'ok') return { status: 'invalid', reason: r.reason };
      const types = [...(profileDocs.get(tenantId)?.keys() ?? [])];
      if (types.length === 0) return { status: 'invalid', reason: 'no_profile' };
      for (const type of types) {
        const p = protectionOf(tenantId, type, r.compiled);
        if (p.status !== 'ok') return { status: 'invalid', reason: p.reason };
      }
      return { status: 'ok' };
    },
    /** The tenant's active revision as { policyId, revision, digest }, or null (none). */
    activeRef(tenantId) {
      const row = activeRefStmt.get(tenantId);
      return row === undefined || row.active_policy_id === null ? null
        : Object.freeze({ policyId: row.active_policy_id, revision: Number(row.active_revision), digest: row.digest });
    },
    close: () => db.close(),
  };
}

/** The audit event of a committed PAP operation: the decision (the host's permission) and the operation; never the document. */
function papEventOf({ record, tenantId, principal, action, permission, operation, policyRef, previous, policyEpoch }) {
  return {
    eventId: record.eventId,
    type: operation.purpose,
    occurredAt: record.at,
    scope: { tenantId, resourceType: 'Policy', resourceId: policyRef.policyId },
    decision: { subjectId: principal.id, subjectKind: principal.kind, action, authority: 'host', permission, outcome: 'allow' },
    operation: {
      operationId: operation.operationId,
      decisionId: record.decisionId,
      status: 'committed',
      resourceVersion: String(policyRef.revision),
      policyRef: { id: policyRef.policyId, revision: policyRef.revision, digest: policyRef.digest },
      ...(action === 'activate' ? {
        previous: previous === null ? null : { id: previous.policyId, revision: previous.revision, digest: previous.digest },
        policyEpoch,
      } : {}),
    },
  };
}

/**
 * The write side of the PAP: one connection, one BEGIN IMMEDIATE transaction per operation (as the
 * ticket update, write.mjs). In each transaction, in this order:
 *   0. the principal's receipt of the same operation ID (`duplicate` / `operation_conflict`);
 *   1. the principal, active and a member of the tenant, with the permission (else `denied`);
 *   2. the operation's own checks (publish: the revision above every stored one of its policy ID,
 *      else `conflict`; activate: the active revision is the expected one, else `conflict`, and the
 *      target is stored with that digest, else `not_found`, against the host catalog, else `invalid`);
 *   3. the change, the audit event and the receipt, then COMMIT.
 *
 * @param {string} path
 * @param {{ busyTimeoutMs?: number }} [options]
 */
export function openPolicyAdmin(path, { busyTimeoutMs = 2000 } = {}) {
  const db = new Database(path, { readBigInts: true, timeout: busyTimeoutMs });
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA recursive_triggers = ON');
  const snapshotStmt = db.prepare(PRINCIPAL_SNAPSHOT_SQL);
  const permissionStmt = db.prepare('SELECT 1 FROM pap_permissions WHERE principal_id = ? AND tenant_id = ? AND permission = ?');
  const receiptStmt = db.prepare('SELECT * FROM operation_receipts WHERE tenant_id = ? AND principal_id = ? AND operation_id = ?');
  const insertEvent = db.prepare('INSERT INTO audit_outbox (event_id, tenant_id, created_at, event) VALUES (?, ?, ?, ?)');
  const insertReceipt = db.prepare(`INSERT INTO operation_receipts
    (tenant_id, principal_id, operation_id, purpose, fingerprint, status, resource_type, resource_id, resource_version, committed_at, event_id)
    VALUES (?, ?, ?, ?, ?, 'committed', ?, ?, ?, ?, ?)`);
  const latestStmt = db.prepare('SELECT max(revision) AS revision FROM policy_revisions WHERE tenant_id = ? AND policy_id = ?');
  const insertRevision = db.prepare(`INSERT INTO policy_revisions
    (tenant_id, policy_id, revision, digest, document, catalog_digest, published_at, published_by, event_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const activeStmt = db.prepare(`SELECT t.active_policy_id, t.active_revision, t.policy_epoch, r.digest
    FROM tenants t LEFT JOIN policy_revisions r
      ON r.tenant_id = t.tenant_id AND r.policy_id = t.active_policy_id AND r.revision = t.active_revision
    WHERE t.tenant_id = ?`);
  const targetStmt = db.prepare('SELECT digest, catalog_digest FROM policy_revisions WHERE tenant_id = ? AND policy_id = ? AND revision = ?');
  const activateStmt = db.prepare(`UPDATE tenants SET active_policy_id = ?, active_revision = ?, policy_epoch = policy_epoch + 1
    WHERE tenant_id = ? AND active_policy_id IS ? AND active_revision IS ?`);

  function run({ tenantId, principalId, permission, operation }, change) {
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (e) {
      if (e?.errcode === 5 || e?.errcode === 6) return { status: 'busy' }; // SQLITE_BUSY, SQLITE_LOCKED
      throw e;
    }
    let committed = false;
    try {
      // 0. The same operation, committed already?
      const prior = receiptStmt.get(tenantId, principalId, operation.operationId);
      if (prior !== undefined) return prior.fingerprint === operation.fingerprint ? { status: 'duplicate', receipt: prior } : { status: 'operation_conflict' };
      // 1. The principal and its permission, now that no other writer can commit.
      const row = snapshotStmt.get(principalId, tenantId);
      const principal = row === undefined ? undefined : snapshotOfRow(row);
      if (principal === undefined || !principal.active || !principal.membershipActive || permissionStmt.get(principalId, tenantId, permission) === undefined) {
        return { status: 'denied' };
      }
      // 2-3.
      const out = change(principal);
      if (out.status !== 'committed') return out;
      out.receipt = receiptStmt.get(tenantId, principalId, operation.operationId);
      db.exec('COMMIT');
      committed = true;
      return out;
    } finally {
      if (!committed && db.isTransaction) db.exec('ROLLBACK');
    }
  }

  /** The audit event and the receipt of a committed operation (step 3). */
  const writeRecord = (tenantId, principalId, operation, record, event, resourceType, ref) => {
    insertEvent.run(record.eventId, tenantId, record.at, JSON.stringify(event));
    insertReceipt.run(tenantId, principalId, operation.operationId, operation.purpose, operation.fingerprint, resourceType, ref.policyId, ref.revision, record.at, record.eventId);
  };

  return {
    /**
     * Stores a compiled document as a new revision.
     *
     * @param {{ tenantId: string, principalId: string, bytes: Uint8Array, ref: { policyId: string, revision: number, digest: string },
     *   catalogDigest: string, operation: { operationId: string, purpose: string, fingerprint: string },
     *   record: { decisionId: string, eventId: string, at: string } }} p
     * @returns {{ status: 'committed', receipt: object } | { status: 'duplicate', receipt: object }
     *   | { status: 'operation_conflict' | 'denied' | 'conflict' | 'busy' }}
     */
    publish({ tenantId, principalId, bytes, ref, catalogDigest, operation, record }) {
      return run({ tenantId, principalId, permission: PAP_PUBLISH, operation }, (principal) => {
        const latest = latestStmt.get(tenantId, ref.policyId).revision;
        if (latest !== null && BigInt(ref.revision) <= latest) return { status: 'conflict' };
        const event = papEventOf({ record, tenantId, principal, action: 'publish', permission: PAP_PUBLISH, operation, policyRef: ref });
        writeRecord(tenantId, principalId, operation, record, event, 'PolicyRevision', ref);
        insertRevision.run(tenantId, ref.policyId, ref.revision, ref.digest, bytes, catalogDigest, record.at, principalId, record.eventId);
        return { status: 'committed' };
      });
    },
    /**
     * Makes a stored revision the tenant's active one, if the active one is `expected`.
     *
     * @param {{ tenantId: string, principalId: string, expected: object | null, target: object,
     *   catalogDigest: string, operation: object, record: object }} p
     * @returns {{ status: 'committed', receipt: object, previous: object | null, policyEpoch: number }
     *   | { status: 'duplicate', receipt: object }
     *   | { status: 'operation_conflict' | 'denied' | 'conflict' | 'not_found' | 'invalid' | 'busy' }}
     */
    activate({ tenantId, principalId, expected, target, catalogDigest, operation, record }) {
      return run({ tenantId, principalId, permission: PAP_ACTIVATE, operation }, (principal) => {
        const cur = activeStmt.get(tenantId);
        if (cur === undefined) return { status: 'denied' };
        const current = cur.active_policy_id === null ? null
          : { policyId: cur.active_policy_id, revision: Number(cur.active_revision), digest: cur.digest };
        if (!sameRef(current, expected)) return { status: 'conflict' };
        const t = targetStmt.get(tenantId, target.policyId, target.revision);
        if (t === undefined || t.digest !== target.digest) return { status: 'not_found' };
        if (t.catalog_digest !== catalogDigest) return { status: 'invalid' };
        const r = activateStmt.run(target.policyId, target.revision, tenantId, cur.active_policy_id, cur.active_revision);
        if (Number(r.changes) !== 1) throw new Error('the activation did not change exactly one tenant');
        const after = activeStmt.get(tenantId);
        if (after.policy_epoch !== cur.policy_epoch + 1n || after.active_policy_id !== target.policyId || after.digest !== target.digest) {
          throw new Error('the activation changed more than it was asked to');
        }
        const policyEpoch = Number(after.policy_epoch);
        const event = papEventOf({ record, tenantId, principal, action: 'activate', permission: PAP_ACTIVATE, operation, policyRef: target, previous: current, policyEpoch });
        writeRecord(tenantId, principalId, operation, record, event, 'ActivePolicy', target);
        return { status: 'committed', previous: current, policyEpoch };
      });
    },
    close: () => db.close(),
  };
}
