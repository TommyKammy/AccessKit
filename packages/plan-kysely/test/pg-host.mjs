// I3-01b: a reference of the host's update transaction on PostgreSQL (test side, not product code;
// ADR-016 and its DOC-01 conditions, ADR-037, ADR-040; INV-11, INV-13; acceptance I03, I10). The
// schema and the row type are this test's; a host follows the pattern with its own tables (I3-02).
//
// Method: row locks. PostgreSQL at READ COMMITTED does not serialize writers the way SQLite's
// BEGIN IMMEDIATE does, and a version CAS alone does not order a revocation: a revocation could
// commit between the update's re-check and its COMMIT. So the update transaction locks the rows that
// carry the composed access epoch before it reads anything it decides on:
//
//   select ... from principals p, tenants t where ... for share of p, t
//
// A revocation is a write that moves the principal epoch (or the tenant policy epoch) in the same
// transaction (the triggers below: every change of a principal, its memberships or roles updates the
// principal row). Writing that row needs a lock that conflicts with FOR SHARE, so every revocation of
// this principal or tenant is ordered by the database:
//
//   - committed before the update's lock is granted (or in flight while it is requested: the lock
//     waits for its COMMIT): the update then reads the new epoch and refuses (`stale`);
//   - started after the lock: it waits for the update's COMMIT, and the update was decided on the
//     state before it.
//
// Reads after the lock are separate statements: at READ COMMITTED each statement sees every commit
// before it began, so the snapshot read after the lock statement includes any revocation the lock
// waited for. A change of another principal does not touch these rows and neither waits nor is waited
// for (I10). FOR SHARE locks of concurrent updates on the same tenant row are compatible.
//
// Inside the transaction (03 §4, as ADR-040 §3; the receipt and the outbox are I3-01c):
//   1. lock the principal and tenant rows, then read the principal's snapshot; its composed access
//      epoch must be the decision's (else `stale`);
//   2. the ticket FOR UPDATE, in the tenant; its version must be the authorized one (else `conflict`);
//   3. the host's authorization on that snapshot and row (it may await: the locks hold) (else `denied`);
//   4. the ticket rules on the state after the change (else `invalid`);
//   5. one UPDATE of only the writable columns and the version, guarded by the version;
//   6. the row as returned: only the changed columns differ and the version moved by one.
// A lock not granted within lock_timeout, or a deadlock PostgreSQL broke, is `busy` (rolled back:
// nothing changed).
//
// RLS: tickets has a tenant policy on the authorization context; the update runs in
// withAuthzContext, on a role without BYPASSRLS that does not own the table (rls.pg.mjs checks the
// rules). FOR SHARE needs UPDATE privilege on a column of each locked table: the role gets UPDATE of
// the epoch columns only, which the triggers let only grow (a bump can only revoke).
import { sql } from 'kysely';
import { withAuthzContext } from '@accesskit/plan-kysely';

/** The schema, as the owner (statements in order). */
export const SCHEMA = [
  `create table tenants (tenant_id text primary key, policy_epoch bigint not null default 1)`,
  `create table principals (id text primary key, kind text not null check (kind in ('human', 'service')), active boolean not null, epoch bigint not null default 1)`,
  `create table memberships (principal_id text not null references principals, tenant_id text not null references tenants, active boolean not null,
     primary key (principal_id, tenant_id))`,
  `create table role_assignments (principal_id text not null, tenant_id text not null, role text not null,
     primary key (principal_id, tenant_id, role), foreign key (principal_id, tenant_id) references memberships)`,
  `create table tickets (tenant_id text not null references tenants, id text not null, version bigint not null default 1,
     owner_id text, restricted boolean, status text not null, title text not null, priority bigint, primary key (tenant_id, id))`,
  // Epochs only grow; a change of the principal itself moves its epoch in the same statement.
  `create function principals_guard() returns trigger language plpgsql as $$
   begin
     if new.id is distinct from old.id then raise exception 'a principal id never changes'; end if;
     if new.epoch < old.epoch then raise exception 'a principal epoch only grows'; end if;
     if (new.kind, new.active) is distinct from (old.kind, old.active) and new.epoch = old.epoch then new.epoch := old.epoch + 1; end if;
     return new;
   end $$`,
  `create trigger principals_guard before update on principals for each row execute function principals_guard()`,
  `create function tenants_guard() returns trigger language plpgsql as $$
   begin
     if new.tenant_id is distinct from old.tenant_id then raise exception 'a tenant id never changes'; end if;
     if new.policy_epoch < old.policy_epoch then raise exception 'a tenant policy epoch only grows'; end if;
     return new;
   end $$`,
  `create trigger tenants_guard before update on tenants for each row execute function tenants_guard()`,
  // Every change of a membership or a role assignment moves the principal epoch, in the same
  // transaction: that UPDATE of the principal row is what an update's FOR SHARE orders against.
  `create function bump_principal() returns trigger language plpgsql as $$
   begin
     if tg_op = 'UPDATE' and (new.principal_id, new.tenant_id) is distinct from (old.principal_id, old.tenant_id) then
       raise exception 'a membership key never changes';
     end if;
     update principals set epoch = epoch + 1 where id = (case when tg_op = 'DELETE' then old.principal_id else new.principal_id end);
     return null;
   end $$`,
  `create trigger memberships_bump after insert or update or delete on memberships for each row execute function bump_principal()`,
  `create trigger role_assignments_bump after insert or update or delete on role_assignments for each row execute function bump_principal()`,
  // A ticket's version identifies one committed state (ADR-040 §4).
  `create function tickets_guard() returns trigger language plpgsql as $$
   begin
     if tg_op = 'DELETE' then raise exception 'tickets are never deleted'; end if;
     if (new.tenant_id, new.id) is distinct from (old.tenant_id, old.id) then raise exception 'a ticket key never changes'; end if;
     if new.version <= old.version then raise exception 'every change of a ticket moves its version forward'; end if;
     return new;
   end $$`,
  `create trigger tickets_guard before update or delete on tickets for each row execute function tickets_guard()`,
  // RLS on the business table: the tenant of the authorization context, for reads and writes.
  `alter table tickets enable row level security`,
  `alter table tickets force row level security`,
  `create policy tickets_tenant on tickets
     using (tenant_id = current_setting('accesskit.tenant_id', true))
     with check (tenant_id = current_setting('accesskit.tenant_id', true))`,
];

/** The application role's privileges (`role` is a plain lower-case name). */
export const grantsTo = (role) => [
  `grant usage on schema public to ${role}`,
  `grant select on tenants, principals, memberships, role_assignments to ${role}`,
  `grant update (epoch) on principals to ${role}`,
  `grant update (policy_epoch) on tenants to ${role}`,
  `grant select, update (title, status, version) on tickets to ${role}`,
];

export const TICKET_MAPPING = Object.freeze({
  tenantColumn: 'tenant_id',
  idColumn: 'id',
  attributes: Object.freeze({
    ownerId: { column: 'owner_id', type: 'string', columnType: 'text' },
    restricted: { column: 'restricted', type: 'boolean', columnType: 'boolean' },
    status: { column: 'status', type: 'string', columnType: 'text' },
    priority: { column: 'priority', type: 'integer', columnType: 'bigint' },
  }),
});
export const TICKET_WRITABLE = Object.freeze({ title: 'title', status: 'status' });
const STATUSES = ['open', 'resolved', 'closed'];
const CONTROL = /[\u0000-\u001f\u007f]/;
const rulesHold = (row) => STATUSES.includes(row.status) && typeof row.title === 'string' && !CONTROL.test(row.title)
  && [...row.title].length >= 1 && [...row.title].length <= 200;

const SNAPSHOT = (principalId, tenantId) => sql`
  select p.id, p.kind, p.active, p.epoch, m.tenant_id, m.active as membership_active, t.policy_epoch,
    coalesce((select array_agg(r.role order by r.role collate "C") from role_assignments r
      where r.principal_id = m.principal_id and r.tenant_id = m.tenant_id), '{}') as roles
  from principals p join memberships m on m.principal_id = p.id join tenants t on t.tenant_id = m.tenant_id
  where p.id = ${principalId} and m.tenant_id = ${tenantId}`;

/** The principal's snapshot in the tenant (one statement), or undefined. */
export async function snapshotOf(db, principalId, tenantId) {
  const row = (await SNAPSHOT(principalId, tenantId).execute(db)).rows[0];
  if (row === undefined) return undefined;
  return Object.freeze({
    id: row.id, kind: row.kind, tenantId: row.tenant_id, active: row.active, membershipActive: row.membership_active,
    roles: Object.freeze([...row.roles]), accessEpoch: `t${row.policy_epoch}.p${row.epoch}`,
  });
}

const TICKET_COLUMNS = sql`tenant_id, id, version, owner_id, restricted, status, title, priority`;
const BUSY = new Set(['55P03', '40P01']); // lock_not_available (lock_timeout), deadlock_detected

/**
 * Updates one ticket, or changes nothing (see the header).
 *
 * @param {import('kysely').Kysely<any>} db the application role's connection
 * @param {object} u
 * @param {string} u.tenantId @param {string} u.id @param {string} u.principalId
 * @param {string} u.accessEpoch the access epoch of the write decision
 * @param {string} u.version the authorized resource version
 * @param {Readonly<Record<string, string>>} u.changes catalog write field -> value
 * @param {(principal: object, row: object) => Promise<boolean> | boolean} u.authorize the host's re-check
 * @param {number} [u.lockTimeoutMs]
 * @returns {Promise<{ status: 'committed', row: object } | { status: 'stale' | 'conflict' | 'denied' | 'invalid' | 'busy' }>}
 */
export async function updateTicket(db, { tenantId, id, principalId, accessEpoch, version, changes, authorize, lockTimeoutMs = 2000 }) {
  const fields = Object.keys(changes);
  if (fields.length === 0 || fields.some((f) => !Object.hasOwn(TICKET_WRITABLE, f))) throw new Error('a general update changes only the writable fields');
  if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 1) throw new Error('lockTimeoutMs');
  try {
    // READ COMMITTED explicitly: each statement after the lock sees the commits the lock waited for.
    return await db.transaction().setIsolationLevel('read committed').execute((trx) => withAuthzContext(trx, { 'accesskit.tenant_id': tenantId }, async (t) => {
      await sql`select set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`.execute(t);
      // 1. Lock the rows of the composed epoch, then read the snapshot in a new statement.
      const locked = await sql`select p.epoch, t.policy_epoch from principals p, tenants t
        where p.id = ${principalId} and t.tenant_id = ${tenantId} for share of p, t`.execute(t);
      if (locked.rows.length !== 1) return { status: 'stale' };
      const principal = await snapshotOf(t, principalId, tenantId);
      if (principal === undefined || principal.accessEpoch !== accessEpoch) return { status: 'stale' };
      // 2. The row at the authorized version, locked against other updates.
      const before = (await sql`select ${TICKET_COLUMNS} from tickets where tenant_id = ${tenantId} and id = ${id} for update`.execute(t)).rows[0];
      if (before === undefined || before.version !== version) return { status: 'conflict' };
      // 3. The permission, on this snapshot and this row.
      if ((await authorize(principal, before)) !== true) return { status: 'denied' };
      // 4. The rules on the state after the change.
      const intended = { ...before };
      for (const f of fields) intended[TICKET_WRITABLE[f]] = changes[f];
      if (!rulesHold(intended)) return { status: 'invalid' };
      // 5. Only the writable columns and the version, guarded by the version read in step 2.
      const set = sql.join(fields.map((f) => sql`${sql.ref(TICKET_WRITABLE[f])} = ${changes[f]}`));
      const r = await sql`update tickets set ${set}, version = version + 1
        where tenant_id = ${tenantId} and id = ${id} and version = ${before.version} returning ${TICKET_COLUMNS}`.execute(t);
      if (r.rows.length !== 1) throw new Error('the guarded update did not change exactly one row');
      // 6. The change as intended, and nothing else.
      const after = r.rows[0];
      const changed = new Set(fields.map((f) => TICKET_WRITABLE[f]));
      const same = Object.keys(before).every((k) => k === 'version' || changed.has(k) || before[k] === after[k]);
      if (BigInt(after.version) !== BigInt(before.version) + 1n || [...changed].some((c) => after[c] !== intended[c]) || !same) {
        throw new Error('the update changed more than it was asked to');
      }
      return { status: 'committed', row: after };
    }));
  } catch (e) {
    if (BUSY.has(e?.code)) return { status: 'busy' };
    throw e;
  }
}
