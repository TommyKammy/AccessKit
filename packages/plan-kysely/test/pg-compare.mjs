// I3-02b: the comparison report on PostgreSQL (test side, not product code; ADR-054 §5 3, ADR-045 §4;
// INV-01, INV-12, INV-14). The SQLite reference host's compareAccess (examples/reference-host/src/
// shadow.mjs) on the PostgreSQL reference: for one tenant, one principal and one action, it compares
// AccessKit and the existing host over every row of the tenant, and, for a read, each side's list form
// against its per-row form. It is a reviewer's tool for the decision to move from shadow to dual: run by
// the host's operators, never served over HTTP.
//
// What it adds to the SQLite report:
//   - one state: every statement (the rows, the plan's clause, the host's clause and whatever the
//     host's check reads) runs in one REPEATABLE READ, READ ONLY transaction, so concurrent commits
//     cannot make the two sides (or the two forms of one side) look different; it writes nothing;
//   - the tenant's session (RLS) and the principal's snapshot are read in that transaction, and the
//     report names what it was run on (the policy's ref, the tenant policy epoch and the access epoch);
//     a policy that is not the tenant's active one at that epoch is not compared (`policy_changed`);
//   - field sets (D17): for the rows both allow, the field names only one side shows, grouped;
//   - bounded ID lists: counts are complete, each ID list holds at most `maxIds` IDs (`truncated`).
// The report holds row and principal IDs, outcomes, reason codes and field names; never a value (INV-14).
import { sql } from 'kysely';
import { authorize, planAccess } from '@accesskit-js/core';
import { attributesOf, whereOf, withAuthzContext } from '@accesskit-js/plan-kysely';
import { TICKET_MAPPING, snapshotOf } from './pg-host.mjs';
import { policyHolds } from '@accesskit-js/plan-kysely/list';

const COLUMNS = ['tenant_id', 'id', 'version', 'owner_id', 'restricted', 'status', 'title', 'priority'];
const columns = sql.join(COLUMNS.map((c) => sql.ref(c)));
const byteOrder = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** A bounded, ordered ID list: at most `max` IDs, and whether more were left out. */
function bounded(ids, max) {
  const all = [...ids].sort(byteOrder);
  return { ids: all.slice(0, max), truncated: all.length > max };
}

/**
 * @param {import('kysely').Kysely<any>} db a connection that can read the tenant's tickets and the host's data
 * @param {object} o
 * @param {object} o.compiled the tenant's active policy (compiled)
 * @param {number} o.policyEpoch the tenant policy epoch `compiled` was loaded at
 * @param {string} o.tenantId @param {string} o.principalId @param {'read' | 'update'} o.action
 * @param {{ check: (t: object, c: { principal: object, action: string, row: object }) => Promise<string> | string,
 *   listClause: (c: { principal: object, action: string }) => import('kysely').Expression<import('kysely').SqlBool> | undefined,
 *   fields?: (principal: object, row: object, action: string) => readonly string[] }} o.host the existing host's authorization;
 *   `fields` (optional) the fields it shows or writes for an allowed row
 * @param {number} [o.maxIds] the most IDs in each list (default 1000)
 */
export async function compareAccess(db, { compiled, policyEpoch, tenantId, principalId, action, host, maxIds = 1000 }) {
  if (!Number.isSafeInteger(maxIds) || maxIds < 0) throw new TypeError('maxIds');
  return db.transaction().setIsolationLevel('repeatable read').setAccessMode('read only').execute((trx) => withAuthzContext(trx, { 'accesskit.tenant_id': tenantId }, async (t) => {
    const principal = await snapshotOf(t, principalId, tenantId);
    if (principal === undefined) return { status: 'no_principal' };
    if (!policyHolds(principal, policyEpoch)) return { status: 'policy_changed' };
    const rows = (await sql`select ${columns} from tickets where tenant_id = ${tenantId} order by id collate "C"`.execute(t)).rows;

    const akAllow = new Set();
    const hostAllow = new Set();
    const counts = { accesskit: {}, host: {} };
    const count = (m, k) => { m[k] = (m[k] ?? 0) + 1; };
    const fieldGroups = new Map();
    for (const row of rows) {
      let d;
      try {
        d = authorize(compiled, {
          principal,
          resource: { type: 'Ticket', id: row.id, tenantId: row.tenant_id, version: String(row.version), attributes: attributesOf(row, TICKET_MAPPING) },
          action,
          expectedAccessEpoch: principal.accessEpoch,
        });
      } catch {
        d = { outcome: 'error' };
      }
      const ak = d.outcome === 'allow' ? 'allow' : d.outcome === 'error' ? 'error' : d.reasonCode ?? d.outcome;
      count(counts.accesskit, ak);
      if (ak === 'allow') akAllow.add(row.id);
      // The host's check reads in the same transaction; a failed statement of it would abort the
      // transaction, so it runs under a savepoint and counts as `error`. `rollback to savepoint`
      // keeps the savepoint, so it is released on both paths; otherwise each failed check would
      // leave one more open subtransaction until the report ends.
      let h;
      await sql`savepoint host_check`.execute(t);
      try {
        h = await host.check(t, { principal, action, row });
      } catch {
        await sql`rollback to savepoint host_check`.execute(t);
        h = 'error';
      }
      await sql`release savepoint host_check`.execute(t);
      if (h !== 'allow' && h !== 'deny') h = 'error';
      count(counts.host, h);
      if (h === 'allow') hostAllow.add(row.id);
      if (ak === 'allow' && h === 'allow' && host.fields !== undefined) {
        const hostFields = host.fields(principal, row, action);
        const accesskitOnly = d.fields.filter((f) => !hostFields.includes(f)).sort();
        const hostOnly = hostFields.filter((f) => !d.fields.includes(f)).sort();
        if (accesskitOnly.length > 0 || hostOnly.length > 0) {
          const key = JSON.stringify([accesskitOnly, hostOnly]);
          if (!fieldGroups.has(key)) fieldGroups.set(key, { accesskitOnly, hostOnly, ids: [] });
          fieldGroups.get(key).ids.push(row.id);
        }
      }
    }
    const both = [...akAllow].filter((id) => hostAllow.has(id));
    const accesskitOnly = [...akAllow].filter((id) => !hostAllow.has(id));
    const hostOnly = [...hostAllow].filter((id) => !akAllow.has(id));
    const report = {
      status: 'ok',
      asOf: { policyId: compiled.policyRef.id, policyRevision: compiled.policyRef.revision, policyDigest: compiled.policyRef.digest, policyEpoch, accessEpoch: principal.accessEpoch },
      tenantId, principalId, action,
      rows: rows.length,
      counts: { both: both.length, accesskitOnly: accesskitOnly.length, hostOnly: hostOnly.length },
      accesskit: counts.accesskit,
      host: counts.host,
      accesskitOnly: bounded(accesskitOnly, maxIds),
      hostOnly: bounded(hostOnly, maxIds),
      fields: [...fieldGroups.values()]
        .map((g) => ({ accesskitOnly: g.accesskitOnly, hostOnly: g.hostOnly, rows: g.ids.length, ...bounded(g.ids, maxIds) }))
        .sort((a, b) => byteOrder(JSON.stringify([a.accesskitOnly, a.hostOnly]), JSON.stringify([b.accesskitOnly, b.hostOnly]))),
    };

    // The list forms, for an action the list serves.
    const clause = host.listClause({ principal, action });
    if (clause !== undefined) {
      const plan = planAccess(compiled, principal, 'Ticket', action, principal.accessEpoch);
      let planIds = new Set();
      if (plan.status === 'ok') {
        const w = whereOf(plan, TICKET_MAPPING);
        if (w.status !== 'ok') return { status: 'unsupported', reason: w.reason };
        planIds = new Set((await sql`select id from tickets where ${w.where}`.execute(t)).rows.map((r) => r.id));
      }
      const hostIds = new Set((await sql`select id from tickets where tenant_id = ${tenantId} and (${clause})`.execute(t)).rows.map((r) => r.id));
      const lc = {
        accesskitPlanOnly: bounded([...planIds].filter((id) => !akAllow.has(id)), maxIds),
        accesskitRowOnly: bounded([...akAllow].filter((id) => !planIds.has(id)), maxIds),
        hostSqlOnly: bounded([...hostIds].filter((id) => !hostAllow.has(id)), maxIds),
        hostRowOnly: bounded([...hostAllow].filter((id) => !hostIds.has(id)), maxIds),
      };
      const none = (l) => l.ids.length === 0 && !l.truncated;
      report.listConsistent = {
        accesskit: none(lc.accesskitPlanOnly) && none(lc.accesskitRowOnly),
        host: none(lc.hostSqlOnly) && none(lc.hostRowOnly),
        ...lc,
      };
    }
    return report;
  }));
}
