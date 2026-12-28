// I3-01b: RLS alongside the plan on a real PostgreSQL (ADR-037). Not part of `pnpm test`: run with
// `pnpm run test:postgres`.
//
// - checkRls reports each way a connection could skip the policies (superuser, BYPASSRLS, the
//   owner's privileges without FORCE ROW LEVEL SECURITY, RLS disabled, no policy, no table), and each
//   report is backed by the bypass it names, observed on the same database.
// - withAuthzContext sets the context for one transaction: it is gone after COMMIT, after ROLLBACK
//   and on the next use of the same pooled connection.
// - RLS and the plan are ANDed; RLS alone shows rows the plan (and authorize) refuses, so it never
//   replaces them.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { authorize, compilePolicy, planAccess } from '@accesskit-js/core';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { attributesOf, checkRls, whereOf, withAuthzContext } from '@accesskit-js/plan-kysely';
import { catalog, catalogRef, policy } from '../../../test/support/fixtures.mjs';
import { TICKET_MAPPING } from './pg-host.mjs';
import { backendPid, connect, createDatabase, createRole } from './pg-support.mjs';

const DATABASE = 'i301b_rls';
const T = { timeout: 30000 };
let owner;
const pw = {};
const opened = [];
const as = (role, max = 1) => {
  const db = connect({ database: DATABASE, user: role, password: pw[role], max });
  opened.push(db);
  return db;
};
const POLICY = (table) => sql.raw(`create policy ${table}_tenant on ${table}
  using (tenant_id = current_setting('accesskit.tenant_id', true))
  with check (tenant_id = current_setting('accesskit.tenant_id', true))`);

before(async () => {
  owner = await createDatabase(DATABASE);
  pw.ak_rls_app = await createRole(owner, 'ak_rls_app', 'nosuperuser nobypassrls');
  pw.ak_rls_bypass = await createRole(owner, 'ak_rls_bypass', 'nosuperuser bypassrls');
  pw.ak_rls_member = await createRole(owner, 'ak_rls_member', 'nosuperuser nobypassrls');
  pw.ak_rls_super = await createRole(owner, 'ak_rls_super', 'superuser nobypassrls');
  await sql`create role ak_rls_table_owner nologin nosuperuser nobypassrls`.execute(owner);
  await sql`grant ak_rls_table_owner to ak_rls_member`.execute(owner); // inherits the owner's privileges
  const roles = 'ak_rls_app, ak_rls_bypass, ak_rls_member';
  for (const s of [
    `grant usage, create on schema public to ${roles}, ak_rls_table_owner`,
    // tickets: RLS enabled and forced, a tenant policy; owned by the container's owner.
    `create table tickets (tenant_id text not null, id text not null, owner_id text, restricted boolean, status text, priority bigint, primary key (tenant_id, id))`,
    `alter table tickets enable row level security`, `alter table tickets force row level security`,
    // owned_by_role: owned by a role ak_rls_member inherits from; RLS enabled, not forced.
    `create table owned_by_role (tenant_id text not null, id text not null)`,
    `alter table owned_by_role owner to ak_rls_table_owner`, `alter table owned_by_role enable row level security`,
    // plain: no RLS; no_policy: RLS on, no policy.
    `create table plain (tenant_id text not null, id text not null)`,
    `create table no_policy (tenant_id text not null, id text not null)`, `alter table no_policy enable row level security`,
    `grant select, insert, update on tickets, owned_by_role, plain, no_policy to ${roles}`,
  ]) await sql.raw(s).execute(owner);
  await POLICY('tickets').execute(owner);
  await POLICY('owned_by_role').execute(owner);
  // self_owned: owned by the application role itself, RLS enabled with a policy, not forced.
  const appDdl = as('ak_rls_app');
  await sql`create table self_owned (tenant_id text not null, id text not null)`.execute(appDdl);
  await sql`alter table self_owned enable row level security`.execute(appDdl);
  await POLICY('self_owned').execute(appDdl);
  await sql`insert into self_owned values ('org-a', 's-1'), ('org-b', 's-2')`.execute(appDdl);
  await sql`insert into tickets values
    ('org-a', 't-1', 'user-a', false, 'open', 1), ('org-a', 't-2', 'user-b', false, 'open', 1),
    ('org-a', 't-3', 'user-a', true, 'open', 1), ('org-b', 't-1', 'user-a', false, 'open', 1)`.execute(owner);
  await sql`insert into owned_by_role values ('org-a', 'o-1'), ('org-b', 'o-2')`.execute(owner);
});
after(async () => {
  for (const db of opened) await db.destroy();
  await owner?.destroy();
});

const count = async (db, table) => (await sql`select count(*)::int as n from ${sql.table(table)}`.execute(db)).rows[0].n;

test('checkRls: an application role without BYPASSRLS on a forced table with a policy is ok; each bypass is reported', T, async () => {
  const appDb = as('ak_rls_app');
  assert.deepEqual(await checkRls(appDb, ['tickets']), { status: 'ok' });
  assert.deepEqual(await checkRls(appDb, ['plain', 'no_policy', 'missing']), { status: 'mismatch', problems: ['rls_disabled:plain', 'no_policy:plain', 'no_policy:no_policy', 'table_missing:missing'] });
  assert.deepEqual(await checkRls(appDb, ['self_owned']), { status: 'mismatch', problems: ['owner_bypasses:self_owned'] });
  assert.deepEqual(await checkRls(appDb, ['owned_by_role']), { status: 'ok' }); // not a member of its owner
  assert.deepEqual(await checkRls(owner, ['tickets']), { status: 'mismatch', problems: ['role_superuser', 'role_bypassrls'] }); // the bootstrap superuser has both
  assert.deepEqual(await checkRls(as('ak_rls_bypass'), ['tickets']), { status: 'mismatch', problems: ['role_bypassrls'] });
  assert.deepEqual(await checkRls(as('ak_rls_super'), ['tickets']), { status: 'mismatch', problems: ['role_superuser'] });
  const member = as('ak_rls_member');
  assert.deepEqual(await checkRls(member, ['owned_by_role']), { status: 'mismatch', problems: ['owner_bypasses:owned_by_role'] });
  assert.deepEqual(await checkRls(appDb, ['tickets'], { schema: 'other' }), { status: 'mismatch', problems: ['table_missing:tickets'] });
});

test('each reported bypass is real: the role sees rows of every tenant without any authorization context', T, async () => {
  const appDb = as('ak_rls_app');
  assert.equal(await count(appDb, 'tickets'), 0); // the policy, no context: nothing
  assert.equal(await count(as('ak_rls_bypass'), 'tickets'), 4); // BYPASSRLS
  assert.equal(await count(owner, 'tickets'), 4); // superuser
  assert.equal(await count(as('ak_rls_super'), 'tickets'), 4); // superuser without BYPASSRLS: still every row
  assert.equal(await count(appDb, 'self_owned'), 2); // the owner, not forced
  const member = as('ak_rls_member');
  assert.equal(await count(member, 'owned_by_role'), 2); // inherits the owner's privileges, not forced
  assert.equal(await count(appDb, 'owned_by_role'), 0);
  // FORCE ROW LEVEL SECURITY removes the owner's bypass, and checkRls agrees.
  await sql`alter table owned_by_role force row level security`.execute(owner);
  assert.equal(await count(member, 'owned_by_role'), 0);
  assert.deepEqual(await checkRls(member, ['owned_by_role']), { status: 'ok' });
  await sql`alter table owned_by_role no force row level security`.execute(owner);
});

test('withAuthzContext: the context lasts one transaction; the same pooled connection carries nothing into its next use', T, async () => {
  const appDb = as('ak_rls_app'); // one connection: every use below is the same backend
  const pid = await backendPid(appDb);
  const inA = await withAuthzContext(appDb, { 'accesskit.tenant_id': 'org-a' }, async (t) => {
    assert.equal(await backendPid(t), pid);
    return (await sql`select tenant_id, id from tickets order by id`.execute(t)).rows;
  });
  assert.deepEqual(inA.map((r) => r.tenant_id), ['org-a', 'org-a', 'org-a']);
  assert.equal(await backendPid(appDb), pid);
  assert.equal(await count(appDb, 'tickets'), 0);
  assert.deepEqual((await sql`select current_setting('accesskit.tenant_id', true) as v`.execute(appDb)).rows, [{ v: '' }]);
  // A failure in fn rolls the transaction back, the context with it.
  await assert.rejects(withAuthzContext(appDb, { 'accesskit.tenant_id': 'org-b' }, async (t) => {
    await sql`update tickets set status = 'closed' where id = 't-1'`.execute(t);
    throw new Error('host failure');
  }), /host failure/);
  assert.equal(await count(appDb, 'tickets'), 0);
  assert.equal((await sql`select status from tickets where tenant_id = 'org-b'`.execute(owner)).rows[0].status, 'open');
  // On a transaction, the context is set on it (and ends with it).
  const rows = await appDb.transaction().execute(async (trx) => withAuthzContext(trx, { 'accesskit.tenant_id': 'org-b' }, async (t) => {
    assert.equal(t, trx);
    return (await sql`select id from tickets`.execute(t)).rows;
  }));
  assert.deepEqual(rows, [{ id: 't-1' }]);
  assert.equal(await count(appDb, 'tickets'), 0);
});

test('withAuthzContext: the policy\'s WITH CHECK refuses writes into another tenant; malformed contexts are refused before any query', T, async () => {
  const appDb = as('ak_rls_app');
  const code = async (p) => { try { await p; return 'ok'; } catch (e) { return e.code ?? e.name; } };
  assert.equal(await code(withAuthzContext(appDb, { 'accesskit.tenant_id': 'org-a' }, (t) => sql`insert into tickets (tenant_id, id) values ('org-b', 't-9')`.execute(t))), '42501');
  assert.equal(await code(withAuthzContext(appDb, { 'accesskit.tenant_id': 'org-a' }, (t) => sql`update tickets set tenant_id = 'org-b' where id = 't-2'`.execute(t))), '42501');
  for (const ctx of [{}, { tenant_id: 'org-a' }, { 'accesskit.tenant_id': '' }, { 'accesskit.tenant_id': 'org-\ud800' }, { 'accesskit.tenant_id': 'org\u0000' }, { 'Accesskit.tenant_id': 'org-a' }, { 'accesskit.tenant_id; --': 'x' }, { 'accesskit.tenant_id': 1 }]) {
    let called = false;
    await assert.rejects(withAuthzContext(appDb, ctx, async () => { called = true; }), TypeError, JSON.stringify(ctx));
    assert.equal(called, false);
  }
});

test('RLS and the plan are ANDed; RLS alone shows rows authorize refuses, so it never replaces the plan', T, async () => {
  const appDb = as('ak_rls_app');
  const r = compilePolicy(policy, { id: policy.id, revision: policy.revision, digest: 'sha256:test-policy', semanticsVersion: 'strict/1' }, catalog, catalogRef, createCaslProvider());
  const principal = { id: 'user-a', kind: 'human', tenantId: 'org-a', roles: ['employee'], active: true, membershipActive: true, accessEpoch: '1' };
  const plan = planAccess(r.compiled, principal, 'Ticket', 'read', '1');
  const where = whereOf(plan, TICKET_MAPPING);
  assert.equal(where.status, 'ok');
  const listIn = (tenant, clause) => withAuthzContext(appDb, { 'accesskit.tenant_id': tenant }, async (t) =>
    (await t.selectFrom('tickets').selectAll().$if(clause !== undefined, (q) => q.where(clause)).orderBy('id').execute()));
  // The plan inside its own tenant's context: exactly the rows authorize allows.
  const rows = await listIn('org-a', where.where);
  const all = await listIn('org-a');
  const allowed = all.filter((row) => authorize(r.compiled, { principal, resource: { type: 'Ticket', id: row.id, tenantId: row.tenant_id, version: '1', attributes: attributesOf(row, TICKET_MAPPING) }, action: 'read', expectedAccessEpoch: '1' }).outcome === 'allow');
  assert.deepEqual(rows.map((x) => x.id), ['t-1']);
  assert.deepEqual(allowed.map((x) => x.id), ['t-1']);
  // RLS alone (no plan) shows t-2 (another owner) and t-3 (restricted): rows authorize refuses.
  assert.deepEqual(all.map((x) => x.id), ['t-1', 't-2', 't-3']);
  // A plan for org-a in a context of org-b: both apply, so nothing.
  assert.deepEqual(await listIn('org-b', where.where), []);
});
