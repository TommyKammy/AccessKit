// I1-01: the database-backed directory against a model (ADR-016, ADR-032). Random tenants,
// principals, memberships and roles, then random administration (some of which must fail). After
// every step:
//
// - every (principal, tenant) snapshot equals the model's: the membership and roles of that tenant
//   only, no snapshot without a membership;
// - a snapshot whose content changed has a new access epoch (a cached snapshot can never pass as
//   current), and an epoch never returns to a value it had before;
// - the epoch of a principal the step did not touch, in a tenant whose policy epoch did not move,
//   is unchanged (I10's granularity: one principal's change does not stale others);
// - a step that fails changes nothing (one transaction).
//
// Seed and runs: AK_SEED, AK_RUNS (test/support/fixtures.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Database } from 'node:sqlite';
import fc from 'fast-check';
import { createDatabase, openReadWrite } from '../src/db.mjs';
import { openDirectory } from '../src/directory.mjs';
import { RUNS, SEED } from '../../../test/support/fixtures.mjs';

const TENANTS = ['org-1', 'org-2', 'org-3'];
const ROLES = ['employee', 'agent', 'admin', 'auditor', 'l1-responder', 'ghost-role'];
const IDS = ['p-1', 'p-2', 'p-3', 'svc:p-4'];

const roleSet = fc.uniqueArray(fc.constantFrom(...ROLES), { maxLength: 3 });
const world = fc.record({
  tenants: fc.subarray(TENANTS, { minLength: 1 }),
  principals: fc.uniqueArray(
    fc.record({
      id: fc.constantFrom(...IDS),
      kind: fc.constantFrom('human', 'service'),
      active: fc.boolean(),
      memberships: fc.uniqueArray(fc.record({ tenantId: fc.constantFrom(...TENANTS), active: fc.boolean(), roles: roleSet }), { selector: (m) => m.tenantId, maxLength: 3 }),
    }),
    { selector: (p) => p.id, minLength: 1 },
  ),
}).map((w) => ({ ...w, principals: w.principals.map((p) => ({ ...p, memberships: p.memberships.filter((m) => w.tenants.includes(m.tenantId)) })) }));

const step = fc.oneof(
  fc.record({ op: fc.constant('update'), id: fc.constantFrom(...IDS), tenantId: fc.constantFrom(...TENANTS), active: fc.option(fc.boolean(), { nil: undefined }), membershipActive: fc.option(fc.boolean(), { nil: undefined }), roles: fc.option(roleSet, { nil: undefined }) }),
  fc.record({ op: fc.constant('addMembership'), id: fc.constantFrom(...IDS), tenantId: fc.constantFrom(...TENANTS), roles: roleSet }),
  fc.record({ op: fc.constant('bump'), tenantId: fc.constantFrom(...TENANTS) }),
  fc.record({ op: fc.constant('deleteMembership'), id: fc.constantFrom(...IDS), tenantId: fc.constantFrom(...TENANTS) }),
);

/** The model's snapshot (without the epoch), or undefined. */
function modelSnapshot(state, id, tenantId) {
  const p = state.principals.get(id);
  const m = p?.memberships.get(tenantId);
  if (p === undefined || m === undefined || !state.tenants.has(tenantId)) return undefined;
  return { id, kind: p.kind, tenantId, active: p.active, membershipActive: m.active, roles: [...m.roles].sort() };
}

/** Applies a step to the model; returns { ok, touched: principal ID or undefined, bumped: tenant ID or undefined }. */
function applyModel(state, s) {
  const p = state.principals.get(s.id);
  switch (s.op) {
    case 'update': {
      const m = p?.memberships.get(s.tenantId);
      // The directory fails, and changes nothing, unless the principal exists and every part it names exists.
      if (p === undefined) return { ok: false };
      if ((s.membershipActive !== undefined || s.roles !== undefined) && m === undefined) return { ok: false };
      if (s.active !== undefined) p.active = s.active;
      if (s.membershipActive !== undefined) m.active = s.membershipActive;
      if (s.roles !== undefined) m.roles = new Set(s.roles);
      return { ok: true, touched: s.id };
    }
    case 'addMembership':
      if (p === undefined || p.memberships.has(s.tenantId) || !state.tenants.has(s.tenantId)) return { ok: false };
      p.memberships.set(s.tenantId, { active: true, roles: new Set(s.roles) });
      return { ok: true, touched: s.id };
    case 'bump':
      if (!state.tenants.has(s.tenantId)) return { ok: false };
      return { ok: true, bumped: s.tenantId };
    case 'deleteMembership':
      // Refused by the database for an existing membership; deleting nothing is not an error.
      return p?.memberships.has(s.tenantId) ? { ok: false } : { ok: true };
    default:
      throw new Error(s.op);
  }
}

function applyHost(directory, rw, s) {
  switch (s.op) {
    case 'update': {
      const change = { tenantId: s.tenantId };
      for (const k of ['active', 'membershipActive', 'roles']) if (s[k] !== undefined) change[k] = s[k];
      return directory.update(s.id, change);
    }
    case 'addMembership':
      return directory.addMembership(s.id, s.tenantId, s.roles);
    case 'bump':
      return directory.bumpTenantPolicyEpoch(s.tenantId);
    case 'deleteMembership':
      return rw.prepare('DELETE FROM memberships WHERE principal_id = ? AND tenant_id = ?').run(s.id, s.tenantId);
    default:
      throw new Error(s.op);
  }
}

test('directory: per-tenant snapshots equal the model; content changes move the epoch, nothing else does, failures change nothing', () => {
  let n = 0;
  const seen = { steps: 0, failed: 0, epochMoves: 0, contentChanges: 0 };
  fc.assert(
    fc.property(world, fc.array(step, { maxLength: 8 }), (w, steps) => {
      // A shared in-memory database per run, kept open by `keep` until the run ends.
      const path = `file:ak-directory-${process.pid}-${n++}?mode=memory&cache=shared`;
      const keep = new Database(path);
      createDatabase(path, { tenants: Object.fromEntries(w.tenants.map((t) => [t, 1])), principals: w.principals });
      const directory = openDirectory(path);
      const rw = openReadWrite(path);
      const state = {
        tenants: new Set(w.tenants),
        principals: new Map(w.principals.map((p) => [p.id, { kind: p.kind, active: p.active, memberships: new Map(p.memberships.map((m) => [m.tenantId, { active: m.active, roles: new Set(m.roles) }])) }])),
      };
      const read = () => {
        const out = new Map();
        for (const id of IDS) for (const t of TENANTS) {
          const s = directory.snapshotOf(id, t);
          assert.deepEqual(s === undefined ? undefined : { ...s, roles: [...s.roles], accessEpoch: undefined }, modelSnapshot(state, id, t) === undefined ? undefined : { ...modelSnapshot(state, id, t), accessEpoch: undefined }, `${id}@${t}`);
          assert.equal(directory.currentAccessEpoch(id, t), s?.accessEpoch);
          out.set(`${id}@${t}`, s);
        }
        return out;
      };
      const history = new Map(); // key -> epochs seen, in order
      const remember = (snaps) => {
        for (const [k, s] of snaps) {
          if (s === undefined) continue;
          const h = history.get(k) ?? [];
          if (h.at(-1) !== s.accessEpoch) {
            assert.ok(!h.includes(s.accessEpoch), `${k}: epoch ${s.accessEpoch} came back`);
            h.push(s.accessEpoch);
          }
          history.set(k, h);
        }
      };
      try {
        let before = read();
        remember(before);
        for (const s of steps) {
          const expect = applyModel(state, s);
          let threw = false;
          try {
            applyHost(directory, rw, s);
          } catch {
            threw = true;
          }
          assert.equal(threw, !expect.ok, `${JSON.stringify(s)}: ${threw ? 'failed' : 'succeeded'}`);
          seen.steps++;
          if (threw) seen.failed++;
          const after = read();
          for (const [k, a] of after) {
            const b = before.get(k);
            if (a === undefined || b === undefined) continue;
            const [id, tenantId] = k.split('@');
            const content = (x) => JSON.stringify({ ...x, roles: [...x.roles], accessEpoch: undefined });
            if (content(a) !== content(b)) {
              seen.contentChanges++;
              assert.notEqual(a.accessEpoch, b.accessEpoch, `${k}: content changed, epoch did not`);
            }
            if (a.accessEpoch !== b.accessEpoch) seen.epochMoves++;
            if (!expect.ok || (expect.touched !== id && expect.bumped !== tenantId)) assert.equal(a.accessEpoch, b.accessEpoch, `${k}: epoch moved without a change of its own (${JSON.stringify(s)})`);
          }
          remember(after);
          before = after;
        }
      } finally {
        rw.close();
        directory.close();
        keep.close();
      }
    }),
    { seed: SEED, numRuns: RUNS },
  );
  assert.ok(seen.failed > 0 && seen.contentChanges > 0, JSON.stringify(seen));
});
