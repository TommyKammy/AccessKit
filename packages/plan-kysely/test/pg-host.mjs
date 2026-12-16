// I3-01b, I3-01c: a reference of the host's update transaction on PostgreSQL (test side, not product
// code; ADR-016 and its DOC-01 conditions, ADR-037, ADR-040, ADR-041; INV-11, INV-13, INV-15;
// acceptance I03, I06, I07, I10). The schema and the row type are this test's; a host follows the
// pattern with its own tables (I3-02). The outbox delivery is pg-outbox.mjs, the PAP pg-pap.mjs.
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
// I3-01c: the operation receipt and the audit event commit with the change (ADR-041, INV-15). Two
// runs of one operation commit at most once, without SQLite's database-wide write lock:
//   - on the same ticket, the ticket's FOR UPDATE orders them, and the receipt is looked up only after
//     it: the later run sees the earlier one's receipt (a new statement) and is answered from it;
//   - on different tickets (the same operation ID with other content), nothing orders the lookups;
//     the receipts' primary key does: the later INSERT waits for the earlier transaction and fails
//     with unique_violation when it commits. The whole transaction is rolled back (the change with
//     it) and the run is answered from the committed receipt.
//
// Inside the transaction (03 §4, as ADR-040 §3 and ADR-041):
//   1. lock the principal and tenant rows, then the ticket FOR UPDATE (in the tenant);
//   2. the principal's receipt of this operation ID: the same content committed already
//      (`duplicate`, with the receipt) or other content (`operation_conflict`); then the client's
//      expected version against the authorized one (else `conflict`; after the receipt, so a run that
//      loaded the version its own operation committed is answered from the receipt);
//   3. the principal's snapshot (a statement after the lock); its composed access epoch must be the
//      decision's (else `stale`); the ticket's version must be the authorized one (else `conflict`);
//   4. the host's authorization on that snapshot and row (it may await: the locks hold) (else
//      `denied`); on an allow, the decision's evidence for the audit event;
//   5. the ticket rules on the state after the change (else `invalid`);
//   6. one UPDATE of only the writable columns and the version, guarded by the version; the row as
//      returned: only the changed columns differ and the version moved by one;
//   7. the audit event into the outbox and the receipt; then COMMIT.
// A lock not granted within lock_timeout, or a deadlock PostgreSQL broke, is `busy` (rolled back:
// nothing changed).
//
// RLS: tickets has a tenant policy on the authorization context; the update runs in
// withAuthzContext, on a role without BYPASSRLS that does not own the table (rls.pg.mjs checks the
// rules). FOR SHARE needs UPDATE privilege on a column of each locked table: the role gets UPDATE of
// the epoch columns only, which the triggers let only grow (a bump can only revoke).
import { sql } from 'kysely';
import { withAuthzContext } from '@accesskit/plan-kysely';
import { cursorTableStatements } from '@accesskit/plan-kysely/cursor';

/** The schema, as the owner (statements in order). */
export const SCHEMA = [
  `create table tenants (tenant_id text primary key, policy_epoch bigint not null default 1,
     active_policy_id text, active_revision bigint, check ((active_policy_id is null) = (active_revision is null)))`,
  `create table principals (id text primary key, kind text not null check (kind in ('human', 'service')), active boolean not null, epoch bigint not null default 1)`,
  `create table memberships (principal_id text not null references principals, tenant_id text not null references tenants, active boolean not null,
     primary key (principal_id, tenant_id))`,
  `create table role_assignments (principal_id text not null, tenant_id text not null, role text not null,
     primary key (principal_id, tenant_id, role), foreign key (principal_id, tenant_id) references memberships)`,
  `create table tickets (tenant_id text not null references tenants, id text not null, version bigint not null default 1,
     owner_id text, restricted boolean, status text not null, title text not null, priority bigint, primary key (tenant_id, id))`,
  // I3-01c: the outbox, the receipts, the PAP's revisions and permissions (as db.mjs of the SQLite host).
  `create table audit_outbox (event_id text primary key, tenant_id text not null references tenants,
     created_at timestamptz not null default clock_timestamp(), event jsonb not null,
     attempts integer not null default 0 check (attempts >= 0), delivered_at timestamptz, delivered_ref text,
     next_attempt_at timestamptz, lease_until timestamptz, last_error text, dead_at timestamptz,
     check (delivered_at is null or dead_at is null), check (delivered_ref is null or delivered_at is not null))`,
  `create index audit_outbox_pending on audit_outbox (created_at, event_id) where delivered_at is null and dead_at is null`,
  `create table operation_receipts (tenant_id text not null references tenants, principal_id text not null references principals,
     operation_id text not null, purpose text not null, fingerprint text not null, status text not null check (status = 'committed'),
     resource_type text not null, resource_id text not null, resource_version bigint not null check (resource_version >= 1),
     committed_at timestamptz not null, event_id text not null unique references audit_outbox,
     primary key (tenant_id, principal_id, operation_id))`,
  `create table policy_revisions (tenant_id text not null references tenants, policy_id text not null, revision bigint not null check (revision >= 1),
     digest text not null check (digest ~ '^sha256:[0-9a-f]{64}$'), document bytea not null, catalog_digest text not null,
     published_at timestamptz not null, published_by text references principals, event_id text unique references audit_outbox,
     primary key (tenant_id, policy_id, revision))`,
  `alter table tenants add foreign key (tenant_id, active_policy_id, active_revision) references policy_revisions (tenant_id, policy_id, revision)`,
  `create table pap_permissions (principal_id text not null, tenant_id text not null, permission text not null,
     primary key (principal_id, tenant_id, permission), foreign key (principal_id, tenant_id) references memberships)`,
  // Epochs only grow; a change of the principal itself moves its epoch in the same statement.
  `create function principals_guard() returns trigger language plpgsql as $$
   begin
     if new.id is distinct from old.id then raise exception 'a principal id never changes'; end if;
     if new.epoch < old.epoch then raise exception 'a principal epoch only grows'; end if;
     if (new.kind, new.active) is distinct from (old.kind, old.active) and new.epoch = old.epoch then new.epoch := old.epoch + 1; end if;
     return new;
   end $$`,
  `create trigger principals_guard before update on principals for each row execute function principals_guard()`,
  // A tenant's policy epoch only grows; changing the active revision moves it in the same statement.
  `create function tenants_guard() returns trigger language plpgsql as $$
   begin
     if new.tenant_id is distinct from old.tenant_id then raise exception 'a tenant id never changes'; end if;
     if new.policy_epoch < old.policy_epoch then raise exception 'a tenant policy epoch only grows'; end if;
     if (new.active_policy_id, new.active_revision) is distinct from (old.active_policy_id, old.active_revision)
       and new.policy_epoch <= old.policy_epoch then raise exception 'an activation moves the tenant policy epoch forward'; end if;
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
  // I3-01c: an audit event and its scope never change; a delivered or dead-lettered event is final;
  // attempts only grow; nothing is deleted (as db.mjs).
  `create function audit_outbox_guard() returns trigger language plpgsql as $$
   begin
     if tg_op = 'DELETE' then raise exception 'audit events are never deleted here'; end if;
     if (new.event_id, new.tenant_id, new.created_at, new.event) is distinct from (old.event_id, old.tenant_id, old.created_at, old.event) then
       raise exception 'an audit event and its scope never change';
     end if;
     if old.delivered_at is not null or old.dead_at is not null then raise exception 'a delivered or dead-lettered audit event is final'; end if;
     if new.attempts < old.attempts then raise exception 'delivery attempts never go down'; end if;
     return new;
   end $$`,
  `create trigger audit_outbox_guard before update or delete on audit_outbox for each row execute function audit_outbox_guard()`,
  `create function fixed_row() returns trigger language plpgsql as $$
   begin raise exception '% rows are inserted once and never changed or deleted', tg_table_name; end $$`,
  `create trigger operation_receipts_fixed before update or delete on operation_receipts for each row execute function fixed_row()`,
  `create trigger pap_permissions_fixed before update on pap_permissions for each row execute function fixed_row()`,
  // A policy's revisions only grow and never change (03 §4). Publications of one policy are ordered by
  // a transaction lock (pg-pap.mjs); this guard is the database's own rule for any writer.
  `create function policy_revisions_forward() returns trigger language plpgsql as $$
   begin
     if tg_op <> 'INSERT' then raise exception 'policy revisions never change and are never deleted'; end if;
     if exists (select 1 from policy_revisions where tenant_id = new.tenant_id and policy_id = new.policy_id and revision >= new.revision) then
       raise exception 'a policy revision is inserted once, above every earlier revision of its policy' using errcode = '23514';
     end if;
     return new;
   end $$`,
  `create trigger policy_revisions_forward before insert or update or delete on policy_revisions for each row execute function policy_revisions_forward()`,
  // RLS on the business table: the tenant of the authorization context, for reads and writes.
  `alter table tickets enable row level security`,
  `alter table tickets force row level security`,
  `create policy tickets_tenant on tickets
     using (tenant_id = current_setting('accesskit.tenant_id', true))
     with check (tenant_id = current_setting('accesskit.tenant_id', true))`,
];

/** The application role's privileges (`role` is a plain lower-case name). */
/** The shared cursor store's table (I3-04a: generated by @accesskit/plan-kysely/cursor), as the owner; needs tenants. */
export const CURSOR_SCHEMA = cursorTableStatements({ tenantsTable: 'tenants' });
/** The application role's privileges on the cursor table (a record is inserted, read and deleted, never changed). */
export const cursorGrantsTo = (role) => [`grant select, insert, delete on list_cursors to ${role}`];

export const grantsTo = (role) => [
  `grant usage on schema public to ${role}`,
  `grant select on tenants, principals, memberships, role_assignments, policy_revisions, pap_permissions to ${role}`,
  `grant update (epoch) on principals to ${role}`,
  // Activation sets the active revision and moves the epoch (the trigger refuses one without the other).
  `grant update (policy_epoch, active_policy_id, active_revision) on tenants to ${role}`,
  `grant select, update (title, status, version) on tickets to ${role}`,
  `grant select, insert on audit_outbox, operation_receipts to ${role}`,
  `grant insert on policy_revisions to ${role}`,
  // FOR SHARE of a permission row needs UPDATE on a column; the trigger refuses every UPDATE.
  `grant update (permission) on pap_permissions to ${role}`,
];

/** The delivery worker's privileges: read events, move their delivery state (never the event). */
export const workerGrantsTo = (role) => [
  `grant usage on schema public to ${role}`,
  `grant select, update (attempts, lease_until, delivered_at, delivered_ref, next_attempt_at, last_error, dead_at) on audit_outbox to ${role}`,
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

/**
 * I3-04b: the tickets as a list reads them (@accesskit/plan-kysely/list ListResource): the mapping, the
 * version, the fields an item may show, and the allow-listed filters (query name -> field, attribute).
 */
export const TICKET_RESOURCE = Object.freeze({
  table: 'tickets',
  subjectType: 'Ticket',
  mapping: TICKET_MAPPING,
  versionColumn: 'version',
  fieldColumns: Object.freeze({ id: 'id', title: 'title', status: 'status' }),
  filters: Object.freeze({ status: Object.freeze({ field: 'status', attribute: 'status' }) }),
});

/** The principal's snapshot in the tenant (one statement), or undefined. */
export async function snapshotOf(db, principalId, tenantId) {
  const row = (await SNAPSHOT(principalId, tenantId).execute(db)).rows[0];
  if (row === undefined) return undefined;
  return Object.freeze({
    id: row.id, kind: row.kind, tenantId: row.tenant_id, active: row.active, membershipActive: row.membership_active,
    roles: Object.freeze([...row.roles]), accessEpoch: `t${row.policy_epoch}.p${row.epoch}`,
  });
}

/** The principal's receipt of an operation ID in the tenant, or undefined. */
export const receiptOf = async (db, tenantId, principalId, operationId) => (await sql`select * from operation_receipts
  where tenant_id = ${tenantId} and principal_id = ${principalId} and operation_id = ${operationId}`.execute(db)).rows[0];

/** The answer to a run whose operation ID has a receipt: the same content, or other content. */
export const answerOf = (prior, fingerprint) => (prior.fingerprint === fingerprint ? { status: 'duplicate', receipt: prior } : { status: 'operation_conflict' });

/** The audit event of a committed update: the decision and the operation; no value of the request or the row (05 §3). */
export function auditEventOf({ eventId, occurredAt, decisionId, evidence, operationId, purpose, resourceVersion, changedFields }) {
  return {
    eventId,
    type: purpose,
    occurredAt,
    scope: { tenantId: evidence.tenantId, resourceType: evidence.resourceType, resourceId: evidence.resourceId },
    decision: {
      subjectId: evidence.principalId,
      subjectKind: evidence.principalKind,
      action: evidence.action,
      policyRef: { id: evidence.policyRef.id, revision: evidence.policyRef.revision, digest: evidence.policyRef.digest },
      outcome: evidence.outcome,
    },
    operation: { operationId, decisionId, status: 'committed', resourceVersion, changedFields },
  };
}

const TICKET_COLUMNS = sql`tenant_id, id, version, owner_id, restricted, status, title, priority`;
export const BUSY = new Set(['55P03', '40P01']); // lock_not_available (lock_timeout), deadlock_detected
const UNIQUE = '23505';

/**
 * Updates one ticket with its receipt and audit event, or changes nothing (see the header).
 *
 * @param {import('kysely').Kysely<any>} db the application role's connection
 * @param {object} u
 * @param {string} u.tenantId @param {string} u.id @param {string} u.principalId
 * @param {string} u.accessEpoch the access epoch of the write decision
 * @param {string} u.version the authorized resource version
 * @param {string} [u.expectedVersion] the client's expected version (default: the authorized one)
 * @param {Readonly<Record<string, string>>} u.changes catalog write field -> value
 * @param {(principal: object, row: object) => Promise<{ allow: boolean, evidence?: object }> | { allow: boolean, evidence?: object }} u.authorize
 *   the host's re-check; on an allow, the decision's evidence
 * @param {{ operationId: string, purpose: string, fingerprint: string }} u.operation
 * @param {{ decisionId: string, eventId: string, at: string }} u.record
 * @param {number} [u.lockTimeoutMs]
 * @returns {Promise<{ status: 'committed', row: object, receipt: object } | { status: 'duplicate', receipt: object }
 *   | { status: 'operation_conflict' | 'stale' | 'conflict' | 'denied' | 'invalid' | 'busy' }>}
 */
export async function updateTicket(db, { tenantId, id, principalId, accessEpoch, version, expectedVersion = version, changes, authorize, operation, record, lockTimeoutMs = 2000 }) {
  const fields = Object.keys(changes);
  if (fields.length === 0 || fields.some((f) => !Object.hasOwn(TICKET_WRITABLE, f))) throw new Error('a general update changes only the writable fields');
  if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 1) throw new Error('lockTimeoutMs');
  if (typeof operation?.operationId !== 'string' || typeof operation.fingerprint !== 'string' || typeof record?.eventId !== 'string') throw new Error('operation and record');
  try {
    // READ COMMITTED explicitly: each statement after a lock sees the commits the lock waited for.
    return await db.transaction().setIsolationLevel('read committed').execute((trx) => withAuthzContext(trx, { 'accesskit.tenant_id': tenantId }, async (t) => {
      await sql`select set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`.execute(t);
      // 1. Lock the rows of the composed epoch, then the ticket.
      const locked = await sql`select p.epoch, t.policy_epoch from principals p, tenants t
        where p.id = ${principalId} and t.tenant_id = ${tenantId} for share of p, t`.execute(t);
      if (locked.rows.length !== 1) return { status: 'stale' };
      const before = (await sql`select ${TICKET_COLUMNS} from tickets where tenant_id = ${tenantId} and id = ${id} for update`.execute(t)).rows[0];
      // 2. The same operation, committed already? (After the ticket's lock: see the header.)
      const prior = await receiptOf(t, tenantId, principalId, operation.operationId);
      if (prior !== undefined) return answerOf(prior, operation.fingerprint);
      if (expectedVersion !== version) return { status: 'conflict' };
      // 3. The epoch (a statement after the lock), and the row at the authorized version.
      const principal = await snapshotOf(t, principalId, tenantId);
      if (principal === undefined || principal.accessEpoch !== accessEpoch) return { status: 'stale' };
      if (before === undefined || before.version !== version) return { status: 'conflict' };
      // 4. The permission, on this snapshot and this row.
      const decision = await authorize(principal, before);
      if (decision?.allow !== true || typeof decision.evidence !== 'object' || decision.evidence === null) return { status: 'denied' };
      // 5. The rules on the state after the change.
      const intended = { ...before };
      for (const f of fields) intended[TICKET_WRITABLE[f]] = changes[f];
      if (!rulesHold(intended)) return { status: 'invalid' };
      // 6. Only the writable columns and the version, guarded by the version read in step 1.
      const set = sql.join(fields.map((f) => sql`${sql.ref(TICKET_WRITABLE[f])} = ${changes[f]}`));
      const r = await sql`update tickets set ${set}, version = version + 1
        where tenant_id = ${tenantId} and id = ${id} and version = ${before.version} returning ${TICKET_COLUMNS}`.execute(t);
      if (r.rows.length !== 1) throw new Error('the guarded update did not change exactly one row');
      const after = r.rows[0];
      const changed = new Set(fields.map((f) => TICKET_WRITABLE[f]));
      const same = Object.keys(before).every((k) => k === 'version' || changed.has(k) || before[k] === after[k]);
      if (BigInt(after.version) !== BigInt(before.version) + 1n || [...changed].some((c) => after[c] !== intended[c]) || !same) {
        throw new Error('the update changed more than it was asked to');
      }
      // 7. The audit event and the receipt, in the same transaction as the change.
      const event = auditEventOf({
        eventId: record.eventId, occurredAt: record.at, decisionId: record.decisionId, evidence: decision.evidence,
        operationId: operation.operationId, purpose: operation.purpose, resourceVersion: after.version, changedFields: fields,
      });
      await sql`insert into audit_outbox (event_id, tenant_id, event) values (${record.eventId}, ${tenantId}, ${JSON.stringify(event)})`.execute(t);
      const receipt = (await sql`insert into operation_receipts
        (tenant_id, principal_id, operation_id, purpose, fingerprint, status, resource_type, resource_id, resource_version, committed_at, event_id)
        values (${tenantId}, ${principalId}, ${operation.operationId}, ${operation.purpose}, ${operation.fingerprint}, 'committed', 'Ticket', ${id},
          ${after.version}, clock_timestamp(), ${record.eventId}) returning *`.execute(t)).rows[0];
      return { status: 'committed', row: after, receipt };
    }));
  } catch (e) {
    if (BUSY.has(e?.code)) return { status: 'busy' };
    // Another run of this operation committed first: this transaction is rolled back; its receipt answers.
    if (e?.code === UNIQUE && e.constraint === 'operation_receipts_pkey') {
      const prior = await receiptOf(db, tenantId, principalId, operation.operationId);
      if (prior !== undefined) return answerOf(prior, operation.fingerprint);
    }
    throw e;
  }
}

/**
 * I3-04b: the principals as the list and the confirmation read them (@accesskit/plan-kysely/list
 * PrincipalSource): snapshotOf above (one statement on the given transaction) and the default
 * policyHolds (the access epoch t<tenant policy epoch>.p<principal epoch>, ADR-016).
 */
export const TICKET_PRINCIPALS = Object.freeze({ snapshotOf });
