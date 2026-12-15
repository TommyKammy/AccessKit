// I3-03a: every path's statements interrupted by a change committed on another connection (the
// harness: pg-interleave.mjs; INV-11, 03 §4, ADR-016, ADR-054). Not part of `pnpm test`: run with
// `pnpm run test:postgres`.
//
// Paths: the update transaction (pg-host.mjs, its decision made before it), a list page batched and
// per row (pg-list.mjs, the first page and the page after a cursor), the dual read and the dual list
// (pg-shadow.mjs), and the shadow list (the host's path: only its record is AccessKit's).
// Changes, each committed by the owner: the ticket the path decides on restricted (its version moves and
// the policy denies it), the same ticket retitled (only its version and a value move: no decision
// changes), the principal's role removed (its epoch moves), the tenant's policy epoch moved (an
// activation).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'kysely';
import { authorize, compilePolicy } from '@accesskit/core';
import { createCaslProvider } from '@accesskit/provider-casl';
import { attributesOf, withAuthzContext } from '@accesskit/plan-kysely';
import { catalog, catalogRef, policy } from '../../../test/support/fixtures.mjs';
import { SCHEMA, TICKET_MAPPING, grantsTo, snapshotOf, updateTicket } from './pg-host.mjs';
import { CURSOR_SCHEMA, cursorGrantsTo } from './pg-cursor.mjs';
import { LIST_SCHEMA, listPage } from './pg-list.mjs';
import { HOST_SCHEMA, hostGrantsTo, listTickets, readTicket } from './pg-shadow.mjs';
import { connect, createDatabase, createRole } from './pg-support.mjs';
import { explore, readsRow, readsTable, tally } from './pg-interleave.mjs';

const TEMPLATE = 'i303a_interleave';
const APP = 'ak_interleave_app';
const T = { timeout: 300000 };
const compiled = (() => {
  const r = compilePolicy(policy, { id: policy.id, revision: policy.revision, digest: 'sha256:test-policy', semanticsVersion: 'strict/1' }, catalog, catalogRef, createCaslProvider());
  assert.equal(r.status, 'ok');
  return r.compiled;
})();
const TENANT = 'org-a';
const AGENT = 'agent-1';
let app;

before(async () => {
  const owner = await createDatabase(TEMPLATE);
  try {
    app = { user: APP, password: await createRole(owner, APP, 'nosuperuser nobypassrls') };
    for (const s of [...SCHEMA, ...CURSOR_SCHEMA, ...LIST_SCHEMA, ...HOST_SCHEMA, ...grantsTo(APP), ...cursorGrantsTo(APP), ...hostGrantsTo(APP)]) await sql.raw(s).execute(owner);
    await sql`insert into tenants (tenant_id) values ('org-a'), ('org-b')`.execute(owner);
    for (const [id, tenant] of [[AGENT, 'org-a'], ['agent-2', 'org-a'], ['agent-b', 'org-b']]) {
      await sql`insert into principals (id, kind, active) values (${id}, 'human', true)`.execute(owner);
      await sql`insert into memberships (principal_id, tenant_id, active) values (${id}, ${tenant}, true)`.execute(owner);
      await sql`insert into role_assignments (principal_id, tenant_id, role) values (${id}, ${tenant}, 'agent')`.execute(owner);
    }
    for (let i = 1; i <= 6; i++) {
      await sql`insert into tickets (tenant_id, id, owner_id, restricted, status, title, priority)
        values ('org-a', ${`t-00${i}`}, 'emp-9', false, 'open', ${`ticket ${i}`}, 1)`.execute(owner);
    }
    await sql`insert into tickets (tenant_id, id, owner_id, restricted, status, title, priority) values ('org-b', 't-001', 'emp-9', false, 'open', 'other tenant', 1)`.execute(owner);
    await sql`analyze`.execute(owner);
  } finally {
    // The cases copy this database: no connection may stay open to it.
    await owner.destroy();
  }
});
after(async () => {
  const admin = connect();
  await sql`drop database if exists ${sql.id(TEMPLATE)} with (force)`.execute(admin);
  await admin.destroy();
});

/** The changes: each moves what a decision was made on. */
const restrict = (id) => ({
  name: `ticket ${id} restricted`,
  reads: readsRow('tickets', id),
  apply: (owner) => sql`update tickets set restricted = true, version = version + 1 where tenant_id = ${TENANT} and id = ${id}`.execute(owner),
});
/** A change no decision depends on: only the version (and a value) moves (a lost update, a stale row). */
const retitle = (id) => ({
  name: `ticket ${id} retitled`,
  reads: readsRow('tickets', id),
  apply: (owner) => sql`update tickets set title = 'retitled', version = version + 1 where tenant_id = ${TENANT} and id = ${id}`.execute(owner),
});
const REVOKE = {
  name: 'role removed',
  reads: (text) => readsTable('principals')(text) || readsTable('role_assignments')(text),
  apply: (owner) => sql`delete from role_assignments where principal_id = ${AGENT} and tenant_id = ${TENANT}`.execute(owner),
};
const ACTIVATE = {
  name: 'policy epoch moved',
  reads: readsTable('tenants'),
  apply: (owner) => sql`update tenants set policy_epoch = policy_epoch + 1 where tenant_id = ${TENANT}`.execute(owner),
};
const changesOn = (id) => [restrict(id), retitle(id), REVOKE, ACTIVATE];

const listAnswer = (r) => ({ status: r.status, reason: r.reason, reasonCode: r.reasonCode, items: r.items, more: r.nextCursor !== undefined });
const LIST = { kind: 'read', refusal: (r) => r.status === 'unavailable', answer: listAnswer };
const noRecord = () => {};

/** Runs `path` against every change; logs the tallies. */
async function exploreAll(t, path, changes) {
  for (const change of changes) {
    const r = await explore({ template: TEMPLATE, app, path, change });
    t.diagnostic(`${path.name} × ${change.name}: ${r.cases.length} cases ${JSON.stringify(tally(r))}`);
  }
}

test('the update transaction: a change committed before its COMMIT refuses it; a change after its locks waits for it', T, async (t) => {
  const decide = (principal, row) => {
    const d = authorize(compiled, {
      principal,
      resource: { type: 'Ticket', id: row.id, tenantId: row.tenant_id, version: String(row.version), attributes: attributesOf(row, TICKET_MAPPING) },
      action: 'update',
      expectedAccessEpoch: principal.accessEpoch,
    });
    return { allow: d.outcome === 'allow', evidence: d.evidence };
  };
  await exploreAll(t, {
    name: 'update',
    kind: 'write',
    // The write decision outside the transaction, as the host makes it.
    prepare: async (db) => {
      const principal = await snapshotOf(db, AGENT, TENANT);
      const row = await withAuthzContext(db, { 'accesskit.tenant_id': TENANT }, async (x) => (await sql`select * from tickets where id = 't-001'`.execute(x)).rows[0]);
      assert.ok(decide(principal, row).allow);
      return { accessEpoch: principal.accessEpoch, version: row.version };
    },
    run: (db, { accessEpoch, version }) => updateTicket(db, {
      tenantId: TENANT, id: 't-001', principalId: AGENT, accessEpoch, version, changes: { title: 'changed title' }, authorize: decide,
      operation: { operationId: 'op-1', purpose: 'ticket.update', fingerprint: 'fp-1' },
      record: { decisionId: 'd-1', eventId: 'e-1', at: '2026-12-01T00:00:00.000Z' },
    }),
    refusal: (r) => ['stale', 'conflict', 'denied', 'busy'].includes(r.status),
    answer: (r) => (r.status === 'committed' ? { status: r.status, version: r.row.version, title: r.row.title } : r),
  }, changesOn('t-001'));
});

for (const mode of ['batched', 'per_row']) {
  test(`a list page (${mode}): never answered older than what it read; its confirmation catches a change after its rows`, T, async (t) => {
    await exploreAll(t, {
      ...LIST,
      name: `list ${mode}`,
      run: (db) => listPage(db, { compiled, policyEpoch: 1, tenantId: TENANT, principalId: AGENT, limit: 2, mode }),
    }, changesOn('t-001'));
  });
}

test('the page after a cursor: the cursor\'s checks and the page\'s confirmation under every interruption', T, async (t) => {
  await exploreAll(t, {
    ...LIST,
    name: 'list after a cursor',
    prepare: async (db) => {
      const first = await listPage(db, { compiled, policyEpoch: 1, tenantId: TENANT, principalId: AGENT, limit: 2 });
      assert.equal(first.status, 'ok');
      return { cursor: first.nextCursor };
    },
    run: (db, { cursor }) => listPage(db, { compiled, policyEpoch: 1, tenantId: TENANT, principalId: AGENT, limit: 2, cursor }),
    answer: (r) => (r.status === 'invalid_cursor' ? r : listAnswer(r)),
  }, changesOn('t-003'));
});

test('dual: the read and the list confirm what both decided on', T, async (t) => {
  await exploreAll(t, {
    name: 'dual read',
    kind: 'read',
    run: (db) => readTicket(db, { mode: 'dual', compiled, policyEpoch: 1, tenantId: TENANT, principalId: AGENT, id: 't-002', recordDifference: noRecord }),
    refusal: (r) => r.status === 'not_found',
    answer: (r) => r,
  }, changesOn('t-002'));
  await exploreAll(t, {
    ...LIST,
    name: 'dual list',
    run: (db) => listTickets(db, { mode: 'dual', compiled, policyEpoch: 1, tenantId: TENANT, principalId: AGENT, limit: 2, recordDifference: noRecord }),
  }, changesOn('t-001'));
});

test('shadow: the host\'s list answers as the host; AccessKit records no plan mismatch under any interruption', T, async (t) => {
  await exploreAll(t, {
    name: 'shadow list',
    kind: 'read',
    answers: false,
    prepare: async () => ({ records: [] }),
    run: (db, ctx) => listTickets(db, { mode: 'shadow', compiled, policyEpoch: 1, tenantId: TENANT, principalId: AGENT, limit: 3, recordDifference: (e) => ctx.records.push(e) }),
    refusal: () => false,
    answer: (r) => r,
    check: (c) => {
      assert.equal(c.result.status, 'ok');
      // A row changed between the host's page and AccessKit's clause is not compared (PR #43 review).
      assert.deepEqual(c.ctx.records.filter((e) => e.plan_mismatch === true), [], `after statement ${c.at}: no plan mismatch`);
    },
  }, changesOn('t-001'));
});
