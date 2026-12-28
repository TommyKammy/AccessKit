// I1-08c: the shadow comparison report (05 §2 "差異は記録してレビューする"; ADR-045). The request path
// composes the two authorizations by AND and logs each difference it meets (host.mjs `shadow_diff`);
// this report compares them over every row of a tenant, for one principal and one action, before and
// during a migration: which rows each side allows, and where they differ.
//
// It is a reviewer's tool, run by the host's operators: it reads the database read-only, and its result
// holds row and principal IDs (never a field value). It is not served over HTTP.
//
// For a read it also checks each side's list form against its per-row form: the rows of AccessKit's
// plan (plan-sql.mjs whereOf) must be those `authorize` allows, and the rows of the host's list
// condition those its `check` allows. A difference there means a page would be refused (or wrong), so
// it is reported as `listConsistent: false` with the IDs.
import { Database } from 'node:sqlite';
import { authorize, planAccess } from '@accesskit-js/core';
import { whereOf } from './plan-sql.mjs';

const sorted = (xs) => [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const minus = (a, b) => sorted([...a].filter((x) => !b.has(x)));

/**
 * @param {object} c
 * @param {string} c.path the database
 * @param {ReturnType<typeof import('./snapshot.mjs').defineRowType>} c.rowType the table and its type
 * @param {import('@accesskit-js/core').CompiledPolicy} c.compiled the tenant's active policy
 * @param {object} c.principal the principal's snapshot in the tenant (directory.snapshotOf)
 * @param {string} c.action the catalog action
 * @param {{ check: Function, listClause: Function }} c.hostAuthorization the existing host's authorization
 * @returns {{ rows: number, both: string[], accesskitOnly: string[], hostOnly: string[],
 *   accesskit: Record<string, number>, host: Record<string, number>,
 *   listConsistent?: { accesskit: boolean, host: boolean, accesskitPlanOnly: string[], accesskitRowOnly: string[], hostSqlOnly: string[], hostRowOnly: string[] } }}
 *   `accesskit` and `host` count each outcome (allow, or AccessKit's reason code / the host's deny, error)
 */
export function compareAccess({ path, rowType, compiled, principal, action, hostAuthorization }) {
  const db = new Database(path, { readOnly: true, readBigInts: true });
  try {
    const rows = db.prepare(`SELECT ${rowType.select} FROM ${rowType.table} WHERE tenant_id = ? ORDER BY id COLLATE BINARY`).all(principal.tenantId);
    const akAllow = new Set();
    const hostAllow = new Set();
    const akCounts = {};
    const hostCounts = {};
    const count = (m, k) => { m[k] = (m[k] ?? 0) + 1; };
    for (const row of rows) {
      const d = authorize(compiled, { principal, resource: rowType.resourceOf(row), action, expectedAccessEpoch: principal.accessEpoch });
      count(akCounts, d.outcome === 'allow' ? 'allow' : d.reasonCode);
      if (d.outcome === 'allow') akAllow.add(row.id);
      let h;
      try {
        h = hostAuthorization.check({ principal, action, row });
      } catch {
        h = 'error';
      }
      if (h !== 'allow' && h !== 'deny') h = 'error';
      count(hostCounts, h);
      if (h === 'allow') hostAllow.add(row.id);
    }
    const report = {
      rows: rows.length,
      both: sorted([...akAllow].filter((id) => hostAllow.has(id))),
      accesskitOnly: minus(akAllow, hostAllow),
      hostOnly: minus(hostAllow, akAllow),
      accesskit: akCounts,
      host: hostCounts,
    };
    // The list forms, for an action the list serves.
    const clause = hostAuthorization.listClause({ principal, action });
    if (clause !== undefined) {
      const plan = planAccess(compiled, principal, rowType.type, action, principal.accessEpoch);
      let planIds = new Set();
      if (plan.status === 'ok') {
        const w = whereOf(plan, rowType.planMapping);
        if (w.status !== 'ok') throw new Error(`the plan has no SQL form: ${w.reason}`);
        planIds = new Set(db.prepare(`SELECT id FROM ${rowType.table} WHERE ${w.sql}`).all(...w.params).map((r) => r.id));
      }
      const hostIds = new Set(db.prepare(`SELECT id FROM ${rowType.table} WHERE tenant_id = ? AND (${clause.sql})`).all(principal.tenantId, ...clause.params).map((r) => r.id));
      const lc = {
        accesskitPlanOnly: minus(planIds, akAllow),
        accesskitRowOnly: minus(akAllow, planIds),
        hostSqlOnly: minus(hostIds, hostAllow),
        hostRowOnly: minus(hostAllow, hostIds),
      };
      report.listConsistent = {
        accesskit: lc.accesskitPlanOnly.length === 0 && lc.accesskitRowOnly.length === 0,
        host: lc.hostSqlOnly.length === 0 && lc.hostRowOnly.length === 0,
        ...lc,
      };
    }
    return report;
  } finally {
    db.close();
  }
}
