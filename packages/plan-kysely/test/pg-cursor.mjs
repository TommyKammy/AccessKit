// I3-01d: a reference of the list cursors' shared store on PostgreSQL (test side, not product code;
// 03 §5, ADR-039, ADR-037; INV-11, INV-12, INV-14). The SQLite host keeps its cursor records in the
// process's memory (host.mjs, I1-03), so a cursor works only on the process that issued it. Here the
// records are rows of a table every process of the host reads:
//
// - The handle is 32 random bytes (base64url, 43 characters), as in the SQLite host. The table keeps
//   only its SHA-256 digest: a reader of the table (a backup, a replica, an operator) cannot use a
//   cursor. Lookups are by the digest (the primary key).
// - A record binds what the SQLite host binds: tenant, principal, subject type and action, policy
//   digest and revision, access epoch, filter, sort and position. Expiry is on the database clock
//   (clock_timestamp()), so processes with different clocks agree when a cursor ends.
// - RLS: the table has the tenant policy of the authorization context (as tickets, I3-01b). A lookup
//   runs in the session's tenant, so a handle of another tenant is not found at all (the same 400 as
//   an unknown handle; the record is kept).
// - Size: each issue first deletes the tenant's expired records (a bounded batch) and the principal's
//   oldest records beyond `maxPerPrincipal`. The SQLite host bounds all records together
//   (maxCursors), which in a shared store would let one principal's cursors push out everyone else's.
//   Concurrent issues of one principal may exceed the bound by the number of concurrent issuers
//   (each sees only committed records); the next issue trims it. `sweepExpired` deletes expired
//   records of every tenant (a maintenance job on a role the tenant policy does not limit).
// The refusals are the SQLite host's: unknown, expired (the record is deleted), another tenant or
// principal (kept: another's misuse does not end the owner's cursor), another filter (kept); after
// the plan, another plan (deleted) or a changed epoch or policy (deleted).
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'kysely';

/** The cursor table and its tenant policy, as the owner (statements in order; needs pg-host's tenants). */
export const CURSOR_SCHEMA = [
  `create table list_cursors (handle_digest bytea primary key check (octet_length(handle_digest) = 32),
     tenant_id text not null references tenants, principal_id text not null, subject_type text not null, action text not null,
     policy_digest text not null, policy_revision bigint not null, access_epoch text not null,
     filter_key text not null, sort text not null, position text not null,
     issued_at timestamptz not null default clock_timestamp(), expires_at timestamptz not null)`,
  `create index list_cursors_expiry on list_cursors (tenant_id, expires_at)`,
  `create index list_cursors_principal on list_cursors (tenant_id, principal_id, issued_at)`,
  `alter table list_cursors enable row level security`,
  `alter table list_cursors force row level security`,
  `create policy list_cursors_tenant on list_cursors
     using (tenant_id = current_setting('accesskit.tenant_id', true))
     with check (tenant_id = current_setting('accesskit.tenant_id', true))`,
];

/** The application role's privileges on the cursor table (a record is inserted, read and deleted, never changed). */
export const cursorGrantsTo = (role) => [`grant select, insert, delete on list_cursors to ${role}`];

const HANDLE = /^[A-Za-z0-9_-]{43}$/;
const digestOf = (handle) => createHash('sha256').update(handle, 'utf8').digest();
const positive = (n, name) => {
  if (!Number.isSafeInteger(n) || n < 1 || n > 2 ** 31 - 1) throw new TypeError(`${name}: a positive integer`);
};

/**
 * Stores `record` (the fields the next page is bound to) and returns its new handle. `db` is in the
 * record's tenant (withAuthzContext).
 *
 * @param {import('kysely').Kysely<any>} db
 * @param {{ tenantId: string, principalId: string, subjectType: string, action: string, policyDigest: string,
 *   policyRevision: number, accessEpoch: string, filterKey: string, sort: string, position: string }} record
 * @param {{ ttlMs?: number, maxPerPrincipal?: number, sweepBatch?: number }} [o]
 */
export async function issueCursor(db, record, { ttlMs = 5 * 60 * 1000, maxPerPrincipal = 100, sweepBatch = 100 } = {}) {
  positive(ttlMs, 'ttlMs');
  positive(maxPerPrincipal, 'maxPerPrincipal');
  positive(sweepBatch, 'sweepBatch');
  const r = record;
  // The tenant's expired records (a bounded batch), then the principal's oldest beyond the bound
  // (this record included in the count).
  await sql`delete from list_cursors where handle_digest in (select handle_digest from list_cursors
    where tenant_id = ${r.tenantId} and expires_at <= clock_timestamp() limit ${sweepBatch})`.execute(db);
  await sql`delete from list_cursors where handle_digest in (select handle_digest from list_cursors
    where tenant_id = ${r.tenantId} and principal_id = ${r.principalId}
    order by issued_at desc, handle_digest offset ${maxPerPrincipal - 1})`.execute(db);
  const handle = randomBytes(32).toString('base64url');
  await sql`insert into list_cursors (handle_digest, tenant_id, principal_id, subject_type, action, policy_digest, policy_revision,
      access_epoch, filter_key, sort, position, expires_at)
    values (${digestOf(handle)}, ${r.tenantId}, ${r.principalId}, ${r.subjectType}, ${r.action}, ${r.policyDigest}, ${r.policyRevision},
      ${r.accessEpoch}, ${r.filterKey}, ${r.sort}, ${r.position}, clock_timestamp() + cast(${ttlMs} as integer) * interval '1 millisecond')`.execute(db);
  return handle;
}

/** The record of `handle` in the session's tenant, with `expired` on the database clock; undefined if none. */
export async function findCursor(db, handle) {
  if (typeof handle !== 'string' || !HANDLE.test(handle)) return undefined;
  const row = (await sql`select tenant_id, principal_id, subject_type, action, policy_digest, policy_revision, access_epoch,
      filter_key, sort, position, expires_at <= clock_timestamp() as expired
    from list_cursors where handle_digest = ${digestOf(handle)}`.execute(db)).rows[0];
  if (row === undefined) return undefined;
  return Object.freeze({
    tenantId: row.tenant_id, principalId: row.principal_id, subjectType: row.subject_type, action: row.action,
    policyDigest: row.policy_digest, policyRevision: Number(row.policy_revision), accessEpoch: row.access_epoch,
    filterKey: row.filter_key, sort: row.sort, position: row.position, expired: row.expired,
  });
}

/** Deletes the record of `handle` (in the session's tenant); true if there was one. */
export async function forgetCursor(db, handle) {
  if (typeof handle !== 'string' || !HANDLE.test(handle)) return false;
  return Number((await sql`delete from list_cursors where handle_digest = ${digestOf(handle)}`.execute(db)).numAffectedRows ?? 0) === 1;
}

/** Deletes up to `limit` expired records of every tenant (a maintenance job's role); the number deleted. */
export async function sweepExpired(db, { limit = 1000 } = {}) {
  positive(limit, 'limit');
  return Number((await sql`delete from list_cursors where handle_digest in (select handle_digest from list_cursors
    where expires_at <= clock_timestamp() limit ${limit})`.execute(db)).numAffectedRows ?? 0);
}

/**
 * The refusal of a found record before the plan (the SQLite host's order): `unknown`, `expired`
 * (forget it), `actor` (another tenant or principal; keep it) or `filter` (keep it); undefined if it
 * may continue.
 */
export function refusalBeforePlan(found, { tenantId, principalId, filterKey }) {
  if (found === undefined) return { reason: 'unknown', forget: false };
  if (found.expired) return { reason: 'expired', forget: true };
  if (found.tenantId !== tenantId || found.principalId !== principalId) return { reason: 'actor', forget: false };
  if (found.filterKey !== filterKey) return { reason: 'filter', forget: false };
  return undefined;
}

/** The refusal of a record against the page's plan: `plan` or `stale` (forget it either way); undefined if it continues the plan. */
export function refusalAfterPlan(found, plan) {
  if (plan.status !== 'ok' || found.principalId !== plan.principalId || found.subjectType !== plan.subjectType || found.action !== plan.action) {
    return { reason: 'plan', forget: true };
  }
  if (found.accessEpoch !== plan.accessEpoch || found.policyDigest !== plan.policyRef.digest || found.policyRevision !== plan.policyRef.revision) {
    return { reason: 'stale', forget: true };
  }
  return undefined;
}
