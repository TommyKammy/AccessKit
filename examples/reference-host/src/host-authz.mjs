// I1-08c: a stand-in for an existing business host's own authorization of projects, composed with
// AccessKit's decision by AND (05 §2: allow only when both allow; a deny or an error of either refuses;
// the results are never ORed; differences are recorded for review). ADR-045.
//
// The existing host knows per-project memberships (project_members: viewer / editor), which strict/1
// does not express (ADR-044). Its rules here, deliberately not the same as the project policy, so that
// the comparison has differences to show:
//   - a principal that is not active, or not an active member of the workspace, is refused;
//   - read: a maintainer reads every project; a human member (or the reporter service) reads the
//     workspace-visible ones; a project member (viewer or editor) reads its project;
//   - update: never an archived project; a maintainer updates every other project; a project editor
//     updates its project. Fields are not its concern: AccessKit's decision still names them.
//
// Two forms of the same rules: `check` for one row (single reads, the update transaction, the final
// checks) and `listClause` for the list's SQL (ANDed with the plan before LIMIT: plan-sql.mjs). The
// test checks they select the same rows. Both read the database's committed state; a change of
// project_members moves the principal's epoch forward (db.mjs), so the AccessKit epoch checks also
// cover the existing host's data.
import { Database } from 'node:sqlite';

const MAINTAINER = 'maintainer';
const workspaceReader = (principal) => (principal.kind === 'human' ? principal.roles.includes('member') : principal.roles.includes('reporter'));

/**
 * Opens the stand-in on the database at `path`.
 *
 * @returns {{
 *   check(c: { principal: object, action: string, row: object }): 'allow' | 'deny',
 *   listClause(c: { principal: object, action: string }): { sql: string, params: unknown[] } | undefined,
 *   close(): void,
 * }}
 */
export function openProjectMembershipAuthorization(path) {
  const db = new Database(path, { readOnly: true, readBigInts: true });
  const roleStmt = db.prepare('SELECT role FROM project_members WHERE tenant_id = ? AND project_id = ? AND principal_id = ?');
  const active = (p) => p.active === true && p.membershipActive === true;
  const maintainer = (p) => p.kind === 'human' && p.roles.includes(MAINTAINER);
  const roleOf = (p, row) => roleStmt.get(row.tenant_id, row.id, p.id)?.role;

  return {
    /** The existing host's decision on one project row (a row of the projects table, as read). */
    check({ principal, action, row }) {
      if (!active(principal) || row.tenant_id !== principal.tenantId) return 'deny';
      if (action === 'read') {
        if (maintainer(principal)) return 'allow';
        if (row.visibility === 'workspace' && workspaceReader(principal)) return 'allow';
        return roleOf(principal, row) === undefined ? 'deny' : 'allow';
      }
      if (action === 'update') {
        if (row.archived !== 0n && row.archived !== 0) return 'deny';
        if (maintainer(principal)) return 'allow';
        return roleOf(principal, row) === 'editor' ? 'allow' : 'deny';
      }
      return 'deny';
    },
    /**
     * The same read rule as a condition on the projects table, for the list (undefined for another
     * action: the list is only for reads). Column names are fixed here; the principal's ID is bound.
     */
    listClause({ principal, action }) {
      if (action !== 'read') return undefined;
      if (!active(principal)) return { sql: '0', params: [] };
      if (maintainer(principal)) return { sql: '1', params: [] };
      const member = 'EXISTS (SELECT 1 FROM project_members pm WHERE pm.tenant_id = projects.tenant_id AND pm.project_id = projects.id AND pm.principal_id = ?)';
      return { sql: workspaceReader(principal) ? `projects.visibility = 'workspace' OR ${member}` : member, params: [principal.id] };
    },
    close: () => db.close(),
  };
}
