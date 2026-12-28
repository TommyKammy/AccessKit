// I3-01c: a reference of the PAP's publication and activation on PostgreSQL (test side, not product
// code; 03 §4 公開と失効; ADR-016, ADR-024, ADR-041, ADR-042; INV-11, INV-15, INV-18; acceptance I08).
// The semantics are the SQLite host's (examples/reference-host/src/pap.mjs); what changes is how the
// writers are ordered without BEGIN IMMEDIATE:
//
// - Activation is a compare-and-swap of the tenant's active revision that moves the tenant policy
//   epoch in the same statement (tenants_guard refuses one without the other). It takes the tenant
//   row FOR NO KEY UPDATE first: two activations are ordered on it, and so is every ticket update
//   (which holds the row FOR SHARE: an activation waits for updates in flight and the updates after it
//   read the new epoch, `stale`). The expected revision is compared under that lock, and the UPDATE
//   is guarded by it again. FOR NO KEY UPDATE does not conflict with the key-share locks of foreign
//   keys: inserts that reference the tenant (receipts, events) do not wait for it.
// - Publication inserts a revision above every earlier one of its policy. A plain "max(revision)
//   then INSERT" is not enough at READ COMMITTED: two publishers of revisions 2 and 3 do not see each
//   other's uncommitted row, and 3 could commit before 2. A transaction-scoped advisory lock on
//   (tenant, policy) orders the publishers of one policy; it does not touch the tenant row, so
//   publishing never waits for ticket updates nor makes them wait (publication changes no decision).
// - The principal, its membership and its PAP permission are locked FOR SHARE before they are read:
//   a revocation (which moves the principal epoch, or deletes the permission row) waits for the
//   operation, or the operation reads it and is `denied`.
// - The receipt is looked up after the locks; the receipts' primary key is the final arbiter between
//   two runs of one operation ID (unique_violation: the transaction is rolled back and answered from
//   the committed receipt), as in pg-host.mjs.
import { sql } from 'kysely';
import { withAuthzContext } from '@accesskit-js/plan-kysely';
import { enqueueAuditEvent } from '@accesskit-js/audit-kysely';
import { BUSY, answerOf, receiptOf, snapshotOf } from './pg-host.mjs';

export const PAP_PUBLISH = 'policy.publish';
export const PAP_ACTIVATE = 'policy.activate';
const UNIQUE = '23505';

/** Two policy refs ({ policyId, revision, digest } or null) name the same revision. */
export const sameRef = (a, b) => (a === null || b === null ? a === b
  : a.policyId === b.policyId && a.revision === b.revision && a.digest === b.digest);

/** The audit event of a committed PAP operation (as the SQLite host's): never the document. */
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

/** One PAP operation in its own transaction (see the header); `lock` takes the operation's own lock first. */
async function run(db, { tenantId, principalId, permission, operation, lockTimeoutMs = 2000 }, lock, change) {
  if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 1) throw new Error('lockTimeoutMs');
  try {
    return await db.transaction().setIsolationLevel('read committed').execute((trx) => withAuthzContext(trx, { 'accesskit.tenant_id': tenantId }, async (t) => {
      await sql`select set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`.execute(t);
      // The principal and its permission, held against revocation; then the operation's lock.
      const held = await sql`select 1 from principals p, pap_permissions g
        where p.id = ${principalId} and g.principal_id = p.id and g.tenant_id = ${tenantId} and g.permission = ${permission}
        for share of p, g`.execute(t);
      await lock(t);
      const prior = await receiptOf(t, tenantId, principalId, operation.operationId);
      if (prior !== undefined) return answerOf(prior, operation.fingerprint);
      const principal = await snapshotOf(t, principalId, tenantId);
      if (held.rows.length !== 1 || principal === undefined || !principal.active || !principal.membershipActive) return { status: 'denied' };
      const out = await change(t, principal);
      if (out.status !== 'committed') return out;
      return { ...out, receipt: await receiptOf(t, tenantId, principalId, operation.operationId) };
    }));
  } catch (e) {
    if (BUSY.has(e?.code)) return { status: 'busy' };
    if (e?.code === UNIQUE && e.constraint === 'operation_receipts_pkey') {
      const prior = await receiptOf(db, tenantId, principalId, operation.operationId);
      if (prior !== undefined) return answerOf(prior, operation.fingerprint);
    }
    throw e;
  }
}

/** The event and the receipt of a committed operation, in its transaction. */
async function writeRecord(t, { tenantId, principalId, operation, record, event, resourceType, ref }) {
  if (event.eventId !== record.eventId || event.scope.tenantId !== tenantId) throw new Error('the audit event is not this operation\'s');
  await enqueueAuditEvent(t, event);
  await sql`insert into operation_receipts
    (tenant_id, principal_id, operation_id, purpose, fingerprint, status, resource_type, resource_id, resource_version, committed_at, event_id)
    values (${tenantId}, ${principalId}, ${operation.operationId}, ${operation.purpose}, ${operation.fingerprint}, 'committed', ${resourceType},
      ${ref.policyId}, ${ref.revision}, clock_timestamp(), ${record.eventId})`.execute(t);
}

/**
 * Stores a (compiled, by the caller) document as a new revision of its policy.
 *
 * @param {import('kysely').Kysely<any>} db the application role's connection
 * @param {{ tenantId: string, principalId: string, bytes: Uint8Array, ref: { policyId: string, revision: number, digest: string },
 *   catalogDigest: string, operation: { operationId: string, purpose: string, fingerprint: string },
 *   record: { decisionId: string, eventId: string, at: string }, lockTimeoutMs?: number }} p
 * @returns {Promise<{ status: 'committed', receipt: object } | { status: 'duplicate', receipt: object }
 *   | { status: 'operation_conflict' | 'denied' | 'conflict' | 'busy' }>}
 */
export function publish(db, { tenantId, principalId, bytes, ref, catalogDigest, operation, record, lockTimeoutMs }) {
  const lock = (t) => sql`select pg_advisory_xact_lock(${publicationKey(tenantId, ref.policyId)})`.execute(t);
  return run(db, { tenantId, principalId, permission: PAP_PUBLISH, operation, lockTimeoutMs }, lock, async (t, principal) => {
    // A statement after the lock: it sees every publication of this policy committed before it.
    const latest = (await sql`select max(revision) as revision from policy_revisions
      where tenant_id = ${tenantId} and policy_id = ${ref.policyId}`.execute(t)).rows[0].revision;
    if (latest !== null && BigInt(ref.revision) <= BigInt(latest)) return { status: 'conflict' };
    const event = papEventOf({ record, tenantId, principal, action: 'publish', permission: PAP_PUBLISH, operation, policyRef: ref });
    await writeRecord(t, { tenantId, principalId, operation, record, event, resourceType: 'PolicyRevision', ref });
    await sql`insert into policy_revisions (tenant_id, policy_id, revision, digest, document, catalog_digest, published_at, published_by, event_id)
      values (${tenantId}, ${ref.policyId}, ${ref.revision}, ${ref.digest}, ${Buffer.from(bytes)}, ${catalogDigest}, clock_timestamp(),
        ${principalId}, ${record.eventId})`.execute(t);
    return { status: 'committed' };
  });
}

/** The advisory lock key of a policy's publications (a hash: a collision only orders two policies' publishers too). */
export const publicationKey = (tenantId, policyId) => sql`hashtextextended(${`policy\n${tenantId}\n${policyId}`}, 0)`;

const ACTIVE = (tenantId) => sql`select t.active_policy_id, t.active_revision, t.policy_epoch, r.digest
  from tenants t left join policy_revisions r
    on r.tenant_id = t.tenant_id and r.policy_id = t.active_policy_id and r.revision = t.active_revision
  where t.tenant_id = ${tenantId}`;

/** The tenant's active revision as { policyId, revision, digest } (or null) and its policy epoch. */
export async function activeOf(db, tenantId) {
  const row = (await ACTIVE(tenantId).execute(db)).rows[0];
  if (row === undefined) return undefined;
  return {
    ref: row.active_policy_id === null ? null : { policyId: row.active_policy_id, revision: Number(row.active_revision), digest: row.digest },
    policyEpoch: Number(row.policy_epoch),
  };
}

/**
 * Makes a stored revision the tenant's active one, if the active one is `expected`.
 *
 * @param {import('kysely').Kysely<any>} db
 * @param {{ tenantId: string, principalId: string, expected: object | null, target: { policyId: string, revision: number, digest: string },
 *   catalogDigest: string, operation: object, record: object, lockTimeoutMs?: number }} p
 * @returns {Promise<{ status: 'committed', receipt: object, previous: object | null, policyEpoch: number }
 *   | { status: 'duplicate', receipt: object }
 *   | { status: 'operation_conflict' | 'denied' | 'conflict' | 'not_found' | 'invalid' | 'busy' }>}
 */
export function activate(db, { tenantId, principalId, expected, target, catalogDigest, operation, record, lockTimeoutMs }) {
  const lock = (t) => sql`select 1 from tenants where tenant_id = ${tenantId} for no key update`.execute(t);
  return run(db, { tenantId, principalId, permission: PAP_ACTIVATE, operation, lockTimeoutMs }, lock, async (t, principal) => {
    const cur = await activeOf(t, tenantId);
    if (cur === undefined) return { status: 'denied' };
    if (!sameRef(cur.ref, expected)) return { status: 'conflict' };
    const found = (await sql`select digest, catalog_digest from policy_revisions
      where tenant_id = ${tenantId} and policy_id = ${target.policyId} and revision = ${target.revision}`.execute(t)).rows[0];
    if (found === undefined || found.digest !== target.digest) return { status: 'not_found' };
    if (found.catalog_digest !== catalogDigest) return { status: 'invalid' };
    const r = await sql`update tenants set active_policy_id = ${target.policyId}, active_revision = ${target.revision}, policy_epoch = policy_epoch + 1
      where tenant_id = ${tenantId} and active_policy_id is not distinct from cast(${cur.ref?.policyId ?? null} as text)
        and active_revision is not distinct from cast(${cur.ref?.revision ?? null} as bigint)
      returning policy_epoch`.execute(t);
    if (r.rows.length !== 1) throw new Error('the activation did not change exactly one tenant');
    const after = await activeOf(t, tenantId);
    if (after.policyEpoch !== cur.policyEpoch + 1 || !sameRef(after.ref, target)) throw new Error('the activation changed more than it was asked to');
    const event = papEventOf({ record, tenantId, principal, action: 'activate', permission: PAP_ACTIVATE, operation, policyRef: target, previous: cur.ref, policyEpoch: after.policyEpoch });
    await writeRecord(t, { tenantId, principalId, operation, record, event, resourceType: 'ActivePolicy', ref: target });
    return { status: 'committed', previous: cur.ref, policyEpoch: after.policyEpoch };
  });
}
