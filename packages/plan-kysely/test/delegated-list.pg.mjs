// DEL-07 / D10. Synthetic examples, only in the disposable PostgreSQL runner.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { sql } from 'kysely';
import { installRefusals, refusalFailures } from '../../../examples/reference-host/test/delegation/refusals.mjs';
import { installWithdrawal, withdrawLists } from '../../../examples/reference-host/test/delegation/withdraw.mjs';
import { createCaslProvider } from '@accesskit-js/provider-casl';
import { cursorTableStatements } from '@accesskit-js/plan-kysely/cursor';
import { withAuthzContext } from '@accesskit-js/plan-kysely';
import { fixture } from '../../core/test/delegation/fixture.mjs';
import { decideDelegatedRead } from '../../core/internal/delegated-read.ts';
import { params } from '../../../test/support/runs.mjs';
import { compileListPolicy } from '../../../examples/reference-host/test/delegation/list-policy.mjs';
import { listHost, visibleCases } from '../../../examples/reference-host/test/delegation/list-host.mjs';
import { connect, createDatabase, createRole } from './pg-support.mjs';

const database = 'delegated_list';
const policy = compileListPolicy();
const dl = { mode: 'delegated', semanticsVersion: 'delegated/1', tenant: 'T', human: 'H', service: 'S',
  delegation: 'DL', revision: '1', job: 'J', purpose: 'prepareDraft', audience: 'draftWorker' };
const dl2 = { ...dl, delegation: 'DL2' };
const list = { kind: 'list', sort: 'titleAsc', limit: 1 };
const count = { kind: 'count' };
const aggregate = { kind: 'aggregate' };
const search = value => ({ ...list, filter: { field: 'title', value } });
const alpha = { title: 'Alpha', contact: 'a***@example.test' };
const delta = { title: 'Delta', contact: 'd***@example.test' };
const items = page => page.items.map(bytes => JSON.parse(new TextDecoder().decode(bytes)));
const roleNames = ['read', 'details', 'list', 'search', 'count', 'aggregate'];
function grantFor(route) {
  const { issued, current } = fixture();
  const operations = Object.fromEntries(['list', 'search', 'count', 'aggregate'].map(a => [a, route.delegation + a]));
  const targets = [{ id: 'A', version: 7 }];
  if (route.delegation === 'DL2') targets.push({ id: 'E', version: 1 });
  return {
    issued: { route, generation: 'g4', notBefore: 1000, expiresAt: 2000, targets, operations,
      fields: ['title', 'contact'], policyRef: policy.policyRef, catalogRef: policy.catalogRef, versions: issued.versions },
    facts: { active: true, generation: 'g4', versions: current.versions, delegable: current.delegable,
      hostFields: current.hostFields, audienceFields: current.audienceFields,
      requester: { ...current.requester, roles: [...roleNames] }, delegate: { ...current.delegate, roles: [...roleNames] } },
  };
}

const row = (id, version, title, user) => ({
  tenant_id: 'T', id, version, owner_id: id === 'C' ? 'other' : 'H', worker_id: id === 'B' ? 'other' : 'S',
  human_blocked: false, service_blocked: false, delegable: true, host_allowed: true,
  title, contact: user + '@example.test', memo: 'memo-' + id,
});
const hidden = [row('B', 2, 'Beta', 'bob'), row('C', 3, 'Gamma', 'carol')];
const statements = [];
let owner, reader, run;
const host = options => listHost(reader, { policy, now: () => 1500, ...options });
const uses = () => owner.selectFrom('dl_uses').selectAll().execute();
// Independent initial conditions. Never rewrite issued data to prepare a variant.
async function seedGrants(route, edit) {
  await sql`truncate dl_grants, dl_uses, dl_cursors`.execute(owner);
  await owner.insertInto('dl_grants').values([dl, dl2].map(r => {
    const grant = grantFor(r);
    if (route === r) edit(grant);
    return { tenant_id: 'T', delegation: r.delegation, ...grant };
  })).execute();
}
async function change(route, edit) {
  const grant = grantFor(route);
  edit(grant);
  await owner.updateTable('dl_grants').set(grant).where('delegation', '=', route.delegation).execute();
}
before(async () => {
  owner = await createDatabase(database);
  const password = await createRole(owner, 'dl_reader', 'nosuperuser nobypassrls');
  for (const stmt of cursorTableStatements({ table: 'dl_cursors' })) await sql.raw(stmt).execute(owner);
  const ddl = readFileSync(new URL('../../../examples/reference-host/test/delegation/list.sql', import.meta.url), 'utf8');
  await sql.raw(ddl).execute(owner);
  await installRefusals(owner, 'dl_reader');
  await installWithdrawal(owner, 'list');
  reader = connect({ database, user: 'dl_reader', password, max: 4, trace: async text => { statements.push(text); } });
  run = await host();
});
after(async () => { await reader?.destroy(); await owner?.destroy(); });
beforeEach(async () => {
  await sql`truncate issuance_state, delegation_refusals`.execute(owner);
  await sql`truncate dl_cases`.execute(owner);
  await owner.insertInto('dl_cases').values([row('A', 7, 'Alpha', 'alice'), ...hidden,
    { ...row('A', 7, 'Alpha', 'alice'), tenant_id: 'U' }]).execute();
  await seedGrants();
  statements.length = 0;
});
const addE = (title = 'Delta') => owner.insertInto('dl_cases').values(row('E', 1, title, 'dora')).execute();

test('DL: SQL before paging, only A, masked response, distinct count and exact search', async () => {
  const page = await run(dl, list);
  assert.ok(page);
  assert.deepEqual(items(page), [alpha]);
  assert.deepEqual(Object.keys(page), ['items']);
  assert.deepEqual(await run(dl, count), { total: 1 });
  assert.deepEqual(await run(dl, aggregate), { distinctTitles: 1 });
  assert.deepEqual(items(await run(dl, search('Alpha'))), [alpha]);
  assert.equal((await uses()).length, 4);
  assert.equal(statements.some(t => /memo|Alpha/.test(t)), false);
});

test('DL2: cursor is bound to delegation, query and actors, consumed once, no replay', async () => {
  await addE();
  const first = await run(dl2, list);
  assert.deepEqual(items(first), [alpha]);
  assert.match(first.nextCursor, /^[A-Za-z0-9_-]{43}$/);
  const next = { ...list, cursor: first.nextCursor };
  for (const route of [dl, { ...dl2, human: 'other' }, { ...dl2, service: 'other' },
    { ...dl2, tenant: 'U' }, { ...dl2, job: 'another' }, { ...dl2, mode: 'autonomous' }])
    assert.equal(await run(route, next), undefined);
  assert.equal(await run(dl2, { ...next, limit: 2 }), undefined);
  assert.equal(await run(dl2, { ...next, filter: search('Alpha').filter }), undefined);
  assert.equal(await run(dl2, list), undefined);
  const results = (await Promise.all([run(dl2, next), run(dl2, next)])).filter(Boolean);
  assert.equal(results.length, 1);
  assert.deepEqual(items(results[0]), [delta]);
  assert.equal(results[0].nextCursor, undefined);
  assert.equal(await run(dl2, next), undefined);
  assert.equal((await uses()).length, 2);
});

test('adding and deleting hidden rows preserves counts, page boundaries and a live cursor', async () => {
  await addE();
  // Include a row that both actors may see but DL2 does not cover, and
  // B and C in the pins to exercise the two independent SQL restrictions.
  await seedGrants(dl2, g => g.issued.targets.push({ id: 'B', version: 2 }, { id: 'C', version: 3 }));
  const extra = [row('N', 1, 'Aardvark', 'ned'), row('O', 1, 'Bravo', 'oscar')];
  for (const withExtra of [false, true, false]) {
    await sql`truncate dl_uses, dl_cursors`.execute(owner);
    if (withExtra) await owner.insertInto('dl_cases').values(extra).execute();
    assert.deepEqual(await run(dl2, count), { total: 2 });
    assert.deepEqual(await run(dl2, aggregate), { distinctTitles: 2 });
    const page = await run(dl2, list);
    assert.deepEqual(items(page), [alpha]);
    assert.ok(page.nextCursor);
    if (withExtra) await owner.deleteFrom('dl_cases').where('id', 'in', ['N', 'O']).execute();
    const last = await run(dl2, { ...list, cursor: page.nextCursor });
    assert.deepEqual(items(last), [delta]);
    assert.equal(last.nextCursor, undefined);
  }
});

test('each independent deny removes E before statistics, no probe of E by title or next-page flag', async () => {
  await addE();
  for (const flags of [{ human_blocked: true }, { service_blocked: true }, { host_allowed: false }, { delegable: false }]) {
    const { version } = await owner.updateTable('dl_cases').set({ human_blocked: false, service_blocked: false,
      host_allowed: true, delegable: true, ...flags }).where('id', '=', 'E').returning('version').executeTakeFirstOrThrow();
    // Pin the current row so the authorization rule itself is exercised.
    await seedGrants(dl2, g => { g.issued.targets[1].version = version; });
    assert.deepEqual(await run(dl2, count), { total: 1 });
    assert.deepEqual(await run(dl2, aggregate), { distinctTitles: 1 });
    assert.deepEqual(await run(dl2, search('Delta')), { items: [] });
    const page = await run(dl2, list);
    assert.deepEqual(items(page), [alpha]);
    assert.equal(page.nextCursor, undefined);
  }
});

test('equal titles use the internal ID as tiebreaker, aggregate is distinct, keys stay private', async () => {
  await addE('Alpha');
  assert.deepEqual(await run(dl2, count), { total: 2 });
  assert.deepEqual(await run(dl2, aggregate), { distinctTitles: 1 });
  const first = await run(dl2, search('Alpha'));
  assert.deepEqual(items(first), [alpha]);
  const last = await run(dl2, { ...search('Alpha'), cursor: first.nextCursor });
  assert.deepEqual(items(last), [{ ...delta, title: 'Alpha' }]);
  assert.equal(last.nextCursor, undefined);
});

test('exact search without a match succeeds empty, no wildcard or case folding', async () => {
  assert.deepEqual(await run(dl, search('Beta')), { items: [] });
  assert.deepEqual(await run(dl, { ...count, filter: search('alpha').filter }), { total: 0 });
  assert.deepEqual(await run(dl, { ...aggregate, filter: search('A%').filter }), { distinctTitles: 0 });
});

test('unsupported fields, sort, mode, paging bounds and unknown parameters stop before data access', async () => {
  for (const field of ['contact', 'memo', 'owner', 'id']) {
    for (const q of [list, count, aggregate]) assert.equal(await run(dl, { ...q, filter: { field, value: 'x' } }), undefined);
    assert.equal(await run(dl, { ...list, sort: field }), undefined);
  }
  for (const q of [{ ...list, mode: 'direct' }, { ...list, limit: 0 }, { ...list, limit: 21 },
    { ...list, cursor: null }, { ...count, cursor: 'x' }, { kind: 'report' }, search('\0'), search('\ud800')])
    assert.equal(await run(dl, q), undefined);
  // No business access, only one unbound journal append per rejected input.
  assert.equal(statements.length, 24);
  assert.ok(statements.every(t => t.startsWith('insert into "delegation_refusals"')));
  const denied = await owner.selectFrom('delegation_refusals').selectAll().execute();
  assert.equal(denied.length, 24);
  assert.ok(denied.every(r => r.reason === 'unverified' && r.tenant_id === null && r.human_id === null));
});

test('each operation needs explicit delegation and both current principals, no report fallback', async () => {
  for (const [action, q] of [['list', list], ['count', count], ['aggregate', aggregate], ['search', search('Alpha')]]) {
    await seedGrants(dl, g => { delete g.issued.operations[action]; });
    assert.equal(await run(dl, q), undefined);
    for (const who of ['requester', 'delegate']) {
      await seedGrants(dl, g => { g.facts[who].roles = [...roleNames.filter(r => r !== action), 'report']; });
      assert.equal(await run(dl, q), undefined);
    }
  }
  assert.deepEqual(await uses(), []);
  assert.equal(statements.some(t => t.includes('from "dl_cases"')), false);
});

test('each ceiling can remove contact before selection, mandatory title cannot be removed', async () => {
  for (const edit of [g => { g.issued.fields = ['title']; }, g => { g.facts.hostFields = ['title']; },
    g => { g.facts.audienceFields = ['title']; }, g => { g.facts.delegable = ['title']; },
    ...['requester', 'delegate'].map(who => g => { g.facts[who].roles = roleNames.filter(r => r !== 'details'); })]) {
    await seedGrants(dl, edit);
    assert.deepEqual(items(await run(dl, list)), [{ title: 'Alpha' }]);
  }
  assert.equal(statements.some(t => t.includes('"contact"')), false);
  await seedGrants(dl, g => { g.facts.delegable = ['contact']; });
  assert.equal(await run(dl, count), undefined);
});

test('stale grant, status, epochs, references, version or missing pin never becomes a successful zero', async () => {
  for (const edit of [g => { g.facts.active = false; }, g => { g.facts.generation = 'g5'; },
    g => { g.facts.requester.accessEpoch = 't2:h4'; }, g => { g.facts.delegate.membershipActive = false; },
    g => { g.facts.versions.catalog = 'c2'; }, g => { g.issued.policyRef = { ...policy.policyRef, revision: 3 }; },
    g => { g.issued.expiresAt = 1500; }, g => { g.issued.notBefore = 1501; },
    g => { g.issued.targets[0].version = 6; }]) {
    await seedGrants(dl, edit);
    assert.equal(await run(dl, count), undefined);
  }
  assert.equal(await run(dl2, count), undefined);
  assert.deepEqual(await uses(), []);
});

test('an issuer cannot edit scope or generation, expired server records stop continuation', async () => {
  await addE();
  const query = { ...list, cursor: (await run(dl2, list)).nextCursor };
  for (const edit of [g => { g.issued.targets.pop(); }, g => { g.issued.generation = 'g5'; }])
    await assert.rejects(change(dl2, edit), /immutable issuance/);
  await sql`update dl_cursors set issued_at = now() - interval '1 day', expires_at = now() - interval '1 hour'`.execute(owner);
  assert.equal(await run(dl2, query), undefined);
  assert.equal((await uses()).length, 1);
});

test('unsupported SQL and missing required mapping fail before any row query', async () => {
  const wrong = { tenantColumn: 'tenant_id', idColumn: 'id', attributes: {
    owner: { column: 'owner_id', type: 'string', columnType: 'text' },
    humanBlocked: { column: 'human_blocked', type: 'string', columnType: 'text' },
  } };
  assert.throws(() => visibleCases(reader, policy, grantFor(dl), ['read'], wrong));
  delete wrong.attributes.humanBlocked;
  assert.throws(() => visibleCases(reader, policy, grantFor(dl), ['read'], wrong));
  await assert.rejects(host({ columns: wrong }));
  assert.equal(statements.some(t => t.includes('from "dl_cases"')), false);
});

test('evaluation exceptions and DLP refusal on a later title abort even page one and statistics', async () => {
  await addE();
  const casl = createCaslProvider();
  let calls = 0;
  const faulty = await host({ policy: compileListPolicy({ ...casl, matchRules() { calls++; throw new Error(); } }) });
  for (const q of [list, count, aggregate, search('Alpha')]) assert.equal(await faulty(dl2, q), undefined);
  assert.ok(calls >= 4);
  const { version } = await owner.updateTable('dl_cases').set({ title: 'private@example.test' })
    .where('id', '=', 'E').returning('version').executeTakeFirstOrThrow();
  await seedGrants(dl2, g => { g.issued.targets[1].version = version; });
  for (const q of [list, count, aggregate, search('Alpha')]) assert.equal(await run(dl2, q), undefined);
  assert.equal(statements.some(t => /count\(|limit \$/i.test(t) && t.includes('from "dl_cases"')), false);
  assert.deepEqual(await uses(), []);
});

test('changes committed during DLP and expiration before issue abort the entire page', async () => {
  let revoked = false;
  const revoking = await host({ detectors: [{ id: 'email', version: '1', port: { async detect() {
    await change(dl, g => { g.facts.active = false; });
    revoked = true;
    return { status: 'ok', findings: [] };
  } } }] });
  assert.equal(await revoking(dl, list), undefined);
  assert.equal(revoked, true);
  assert.ok(statements.some(t => t.includes('from "dl_grants"') && t.includes('for share')));
  await seedGrants();
  const restricting = await host({ detectors: [{ id: 'email', version: '1', port: { async detect() {
    await owner.updateTable('dl_cases').set({ service_blocked: true }).where('tenant_id', '=', 'T').where('id', '=', 'A').execute();
    return { status: 'ok', findings: [] };
  } } }] });
  assert.equal(await restricting(dl, count), undefined);
  assert.deepEqual(await uses(), []);
  const { version } = await owner.updateTable('dl_cases').set({ service_blocked: false })
    .where('tenant_id', '=', 'T').where('id', '=', 'A').returning('version').executeTakeFirstOrThrow();
  await seedGrants(dl, g => { g.issued.targets[0].version = version; });
  let n = 0;
  const expiring = await host({ now: () => ++n >= 3 ? 2000 : 1500 });
  assert.equal(await expiring(dl, list), undefined);
  assert.equal(n, 3);
  assert.deepEqual(await uses(), []);
});

test('cursor storage failure rolls back use, simultaneous attempts receive at most one page', async () => {
  await addE();
  await sql`revoke insert on dl_cursors from dl_reader`.execute(owner);
  try {
    assert.equal(await run(dl2, list), undefined);
    assert.deepEqual(await uses(), []);
  } finally {
    await sql`grant insert on dl_cursors to dl_reader`.execute(owner);
  }
  const results = (await Promise.all([run(dl2, list), run(dl2, list)])).filter(Boolean);
  assert.equal(results.length, 1);
  assert.deepEqual(items(results[0]), [alpha]);
  const records = await uses();
  assert.equal(records.length, 1);
  assert.doesNotMatch(JSON.stringify(records), /Alpha|Delta|@example|memo-/);
});

// Independent oracle: DEL-04 on a fresh hypothetical read per row. No page
// operation, actual reservation or use of D is involved.
function detail(grant, r) {
  const { issued, binding, current, execution } = fixture(r.id);
  const target = grant.issued.targets.find(t => t.id === r.id);
  binding.policyRef = { ...policy.policyRef };
  binding.catalogRef = { ...policy.catalogRef };
  issued.resource.version = String(target?.version ?? r.version);
  current.resource = { id: r.id, version: String(r.version), type: 'Case', tenantId: r.tenant_id,
    attributes: { owner: r.owner_id, worker: r.worker_id, humanBlocked: r.human_blocked, serviceBlocked: r.service_blocked } };
  current.businessAllowed = !!target && r.delegable && r.host_allowed;
  current.requester = structuredClone(grant.facts.requester);
  current.delegate = structuredClone(grant.facts.delegate);
  const decision = decideDelegatedRead(policy, { issued, binding, current, execution });
  assert.notEqual(decision.outcome, 'error');
  return decision.outcome === 'allow';
}

test('same snapshot: individual decisions, SQL IDs, exact search, counts and keyset prefix agree', async () => {
  await addE();
  const flags = fc.record({ owner_id: fc.constantFrom('H', 'H', 'other'), worker_id: fc.constantFrom('S', 'S', 'other'),
    human_blocked: fc.boolean(), service_blocked: fc.boolean(), delegable: fc.boolean(), host_allowed: fc.boolean(),
    pinned: fc.boolean(), title: fc.constantFrom('Alpha', 'Delta', '非公開', 'alpha') });
  await fc.assert(fc.asyncProperty(fc.array(flags, { minLength: 3, maxLength: 14 }), async variants => {
    const grant = grantFor(dl);
    const extra = variants.map(({ pinned, ...attributes }, i) => {
      const id = 'R' + i;
      if (pinned) grant.issued.targets.push({ id, version: 1 });
      return { ...row(id, 1, 'Alpha', 'user'), ...attributes };
    });
    // Guaranteed positive and negative controls, independently of the seed.
    grant.issued.targets.push({ id: 'B', version: 2 }, { id: 'C', version: 3 }, { id: 'E', version: 1 });
    await owner.deleteFrom('dl_cases').where('id', 'like', 'R%').execute();
    await owner.insertInto('dl_cases').values(extra).execute();
    await reader.transaction().setIsolationLevel('repeatable read').execute(tx =>
      withAuthzContext(tx, { 'accesskit.tenant_id': 'T' }, async trx => {
        // Only the test oracle may inspect the fixture universe.
        const all = await trx.selectFrom('dl_cases').select(['tenant_id', 'id', 'version', 'owner_id', 'worker_id',
          'human_blocked', 'service_blocked', 'delegable', 'host_allowed', 'title']).execute();
        assert.equal(all.length, variants.length + 4);
        const compare = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
        const expected = all.filter(r => detail(grant, r)).sort((a, b) => compare(a.title, b.title) || compare(a.id, b.id));
        const ids = expected.map(x => x.id);
        assert.ok(ids.includes('A') && ids.includes('E') && !ids.includes('B') && !ids.includes('C'));
        const base = visibleCases(trx, policy, grant, ['read', 'list', 'search', 'count', 'aggregate']);
        const ordered = base.select('id').orderBy('title').orderBy('id');
        assert.deepEqual((await ordered.execute()).map(x => x.id), ids);
        assert.deepEqual((await ordered.where('title', '=', 'Alpha').execute()).map(x => x.id),
          expected.filter(x => x.title === 'Alpha').map(x => x.id));
        const totals = await base.select([sql`count(*)::int`.as('total'),
          sql`count(distinct title)::int`.as('distinctTitles')]).executeTakeFirstOrThrow();
        assert.deepEqual(totals, { total: expected.length, distinctTitles: new Set(expected.map(x => x.title)).size });
        const [first] = expected;
        const rest = await ordered.where(sql`(title, id) > (${first.title}, ${first.id})`).limit(2).execute();
        assert.deepEqual(rest.map(x => x.id), ids.slice(1, 3));
      }));
  }), params(100));
  assert.deepEqual(await uses(), []);
});

test('DEL-08: stop retires only the delegated Case cursors, preserves uses and blocks reactivation', async () => {
  await addE();
  const first = await run(dl2, list);
  assert.deepEqual(items(first), [alpha]);
  assert.ok(first.nextCursor);
  await sql`insert into dl_cursors select decode(repeat('ab',32),'hex'), 'U', principal_id, subject_type, action,
    policy_digest, policy_revision, access_epoch, filter_key, sort, position, issued_at, expires_at
    from dl_cursors where tenant_id='T'`.execute(owner);
  const records = await uses();
  assert.deepEqual(await withdrawLists(owner, 'T'), { retired: 1, used: 1 });
  const restart = await host();
  for (const q of [list, { ...list, cursor: first.nextCursor }, search('Alpha'), count, aggregate])
    assert.equal(await restart(dl2, q), undefined);
  assert.equal(await restart(dl, list), undefined);
  await assert.rejects(change(dl2, () => {}), /delegation stopped/);
  assert.deepEqual(await withdrawLists(owner, 'T'), { retired: 0, used: 1 });
  assert.deepEqual(await uses(), records);
  assert.deepEqual(await owner.selectFrom('dl_cursors').select('tenant_id').execute(), [{ tenant_id: 'U' }]);
});

test('DEL-08: stop during inspection prevents a late page, a use and a new cursor', async () => {
  await addE();
  let stopped;
  const inFlight = await host({ detectors: [{ id: 'email', version: '1', port: { async detect() {
    stopped ??= await withdrawLists(owner, 'T');
    return { status: 'ok', findings: [] };
  } } }] });
  assert.equal(await inFlight(dl2, list), undefined);
  assert.deepEqual(stopped, { retired: 0, used: 0 });
  assert.ok(statements.some(t => t.includes('from "dl_grants"') && t.includes('for share')));
  assert.deepEqual(await withdrawLists(owner, 'T'), { retired: 0, used: 0 });
});

test('DEL-08: failed cursor cleanup does not undo the stop, retry completes without new disclosures', async () => {
  await addE();
  const first = await run(dl2, list);
  assert.ok(first.nextCursor);
  await sql`create function fail_cleanup() returns trigger language plpgsql as $$
    begin raise exception 'cleanup failed'; end $$`.execute(owner);
  await sql`create trigger fail_cleanup before delete on dl_cursors for each row execute function fail_cleanup()`.execute(owner);
  try {
    await assert.rejects(withdrawLists(owner, 'T'), /cleanup failed/);
    assert.equal(await run(dl2, { ...list, cursor: first.nextCursor }), undefined);
    assert.equal(await run(dl, count), undefined);
  } finally {
    await sql`drop trigger fail_cleanup on dl_cursors`.execute(owner);
    await sql`drop function fail_cleanup()`.execute(owner);
  }
  assert.deepEqual(await withdrawLists(owner, 'T'), { retired: 1, used: 1 });
});

for (const field of ['active', 'roles', 'generation', 'accessEpoch']) {
  test('R-01 DL2: restoring ' + field + ' cannot revive a live cursor or unused step', async () => {
    await addE();
    const first = await run(dl2, list);
    assert.ok(first.nextCursor);
    const next = { ...list, cursor: first.nextCursor };
    await change(dl2, ({ facts }) => {
      if (field === 'active') facts.active = false;
      if (field === 'roles') facts.delegate.roles = ['read'];
      if (field === 'generation') facts.generation = 'g5';
      if (field === 'accessEpoch') facts.requester.accessEpoch = 't2:h4';
    });
    assert.equal(await run(dl2, next), undefined);
    const journal = await owner.selectFrom('delegation_refusals')
      .select(['delegation', 'operation_id', 'stage', 'reason']).execute();
    assert.deepEqual(journal, [{ delegation: 'DL2', operation_id: 'DL2list', stage: 'list', reason: 'denied' }]);
    await assert.rejects(change(dl2, () => {}), /revoked issuance/);
    assert.equal(await run(dl2, next), undefined);
    assert.equal(await run(dl2, count), undefined);
    assert.equal((await uses()).length, 1);
    const fresh = { ...dl2, delegation: 'DLnew' };
    const grant = grantFor(fresh);
    grant.issued.targets.push({ id: 'E', version: 1 });
    grant.issued.generation = grant.facts.generation = 'g7';
    await owner.insertInto('dl_grants').values({ tenant_id: 'T', delegation: 'DLnew', ...grant }).execute();
    assert.equal(await run(fresh, next), undefined);
    const start = await run(fresh, list);
    assert.deepEqual(items(start), [alpha]);
    assert.deepEqual(items(await run(fresh, { ...list, cursor: start.nextCursor })), [delta]);
  });
}

test('R-02 DL: revoked request records one refusal without issuing a cursor, use or content', async () => {
  await change(dl, g => { g.facts.active = false; });
  assert.equal(await run(dl, search('private-title')), undefined);
  const rows = await owner.selectFrom('delegation_refusals').selectAll().execute();
  assert.equal(rows.length, 1);
  const { id, recorded_at, attempt, ...entry } = rows[0];
  assert.ok(id && recorded_at && attempt);
  assert.deepEqual(entry, { tenant_id: 'T', human_id: 'H', service_id: 'S', delegation: 'DL',
    revision: '1', operation_id: 'DLsearch', stage: 'search', reason: 'denied' });
  assert.deepEqual(await uses(), []);
  assert.deepEqual(await owner.selectFrom('dl_cursors').selectAll().execute(), []);
  await assert.rejects(sql`select * from delegation_refusals`.execute(reader), /permission denied/);
  await assert.rejects(sql`delete from delegation_refusals`.execute(reader), /permission denied/);
});

test('R-02 DL: mismatched caller is never attributed to the real grant, missing journal cannot turn into success', async () => {
  assert.equal(await run({ ...dl, human: 'not-the-requester' }, count), undefined);
  const rows = await owner.selectFrom('delegation_refusals').selectAll().execute();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].reason, 'unverified');
  assert.equal(rows[0].operation_id, null);
  assert.doesNotMatch(JSON.stringify(rows), /not-the-requester/);
  const prior = refusalFailures(reader);
  await sql`revoke insert on delegation_refusals from dl_reader`.execute(owner);
  try {
    await change(dl, g => { g.facts.active = false; });
    assert.equal(await run(dl, list), undefined);
    assert.equal(refusalFailures(reader), prior + 1);
    assert.deepEqual(await uses(), []);
  } finally {
    await sql`grant insert on delegation_refusals to dl_reader`.execute(owner);
  }
});

for (const [field, value] of Object.entries({
  human_blocked: true, service_blocked: true, host_allowed: false, delegable: false,
  owner_id: 'other', worker_id: 'other',
})) {
  test('R-04 DL: changing and restoring ' + field + ' retires the pinned page', async () => {
    await addE();
    const first = await run(dl2, list);
    assert.ok(first.nextCursor);
    const next = { ...list, cursor: first.nextCursor };
    const changeE = patch => owner.updateTable('dl_cases').set(patch).where('id', '=', 'E')
      .returning('version').executeTakeFirstOrThrow();
    const original = row('E', 1, 'Delta', 'dora');
    const changed = await changeE({ [field]: value });
    assert.equal(await run(dl2, next), undefined);
    const restored = await changeE({ [field]: original[field] });
    assert.equal(await run(dl2, next), undefined);
    assert.equal((await uses()).length, 1);
    assert.deepEqual([changed.version, restored.version], [2, 3]);
    await assert.rejects(changeE({ version: 1 }), /version rollback/);
    assert.equal(await run(dl2, count), undefined);
    const fresh = { ...dl2, delegation: 'DLfresh' };
    const grant = grantFor(fresh);
    grant.issued.generation = grant.facts.generation = 'g7';
    grant.issued.targets.push({ id: 'E', version: restored.version });
    await owner.insertInto('dl_grants').values({ tenant_id: 'T', delegation: fresh.delegation, ...grant }).execute();
    const page = await run(fresh, list);
    assert.deepEqual(items(page), [alpha]);
    assert.deepEqual(items(await run(fresh, { ...list, cursor: page.nextCursor })), [delta]);
  });
}

test('R-07 DL: repeating the initial page records a denial, not a storage error', async () => {
  assert.ok(await run(dl, list));
  assert.equal(await run(dl, list), undefined);
  assert.equal((await uses()).length, 1);
  assert.deepEqual(await owner.selectFrom('delegation_refusals').select(['stage', 'reason']).execute(),
    [{ stage: 'list', reason: 'denied' }]);
});
