// I3-03c: the confirmation after a decision (03 §4, INV-11), in one place.
//
// A path that decides on rows and a principal's snapshot read under READ COMMITTED confirms the
// decision with statements after it, before it answers:
//   1. the rows (rowsChanged): each still at the version it was decided on, and still matching the
//      page's filters; a row that is gone has changed;
//   2. then the principal's snapshot (epochConfirmed): its access epoch still the one decided on (a
//      revocation, a change of membership or roles, or an activated policy moves it).
// Until I3-03c each path wrote these comparisons itself (pg-list.mjs: the batched page, the per_row
// single read and page, the epoch; pg-shadow.mjs: the dual read), and the test of the policy epoch
// was written four times (pg-list.mjs twice, pg-shadow.mjs, pg-compare.mjs).
//
// The paths still choose what to confirm and what a change means (tried once more, refused), so the
// fault lists can still take one path's confirmation away (scripts/faults).
//
// Not here: the update (pg-host.mjs updateTicket) locks the principal, the tenant and the ticket first
// (FOR SHARE, FOR UPDATE) and compares under the locks, so nothing can change between its comparison
// and its write; the shadow list's version gate (pg-shadow.mjs) decides which rows are compared, it
// refuses nothing.
import { sql } from 'kysely';
import { attributesOf } from '@accesskit/plan-kysely';
import { TICKET_MAPPING, snapshotOf } from './pg-host.mjs';

const COLUMNS = sql.join(['tenant_id', 'id', 'version', 'owner_id', 'restricted', 'status', 'title', 'priority'].map((c) => sql.ref(c)));

/**
 * Whether a snapshot was taken at the tenant policy epoch `policyEpoch` (the epoch the policy in use was
 * loaded at). A snapshot's access epoch is t<tenant policy epoch>.p<principal epoch> (pg-host.mjs snapshotOf).
 */
export const policyHolds = (snapshot, policyEpoch) => snapshot.accessEpoch.startsWith(`t${policyEpoch}.`);

/**
 * Whether any of `rows` ({ id, version }, as decided on) has changed since, in one statement: gone, at
 * another version, or no longer matching `filters` ({ attribute, value }, TICKET_MAPPING's attributes).
 *
 * @param {object} t the transaction
 * @param {{ tenantId: string, rows: readonly { id: string, version: unknown }[], filters?: readonly { attribute: string, value: unknown }[] }} o
 */
export async function rowsChanged(t, { tenantId, rows, filters = [] }) {
  if (rows.length === 0) return false;
  const ids = rows.map((r) => r.id);
  const now = new Map((await sql`select ${COLUMNS} from tickets
    where tenant_id = ${tenantId} and id = any(cast(${ids} as text[]))`.execute(t)).rows.map((r) => [r.id, r]));
  return rows.some((row) => {
    const again = now.get(row.id);
    if (again === undefined || again.version !== row.version) return true;
    const attrs = attributesOf(again, TICKET_MAPPING);
    return !filters.every((f) => attrs[f.attribute] === f.value);
  });
}

/**
 * The principal's snapshot read again (a statement after the rows' confirmation):
 *   `held`: its access epoch is still `accessEpoch`;
 *   `policy_changed`: `policyEpoch` is given and the tenant's policy epoch has moved from it (the policy
 *     in use is not the active one: load it again, do not try again with this one);
 *   `changed`: anything else (a revocation, a change of membership or roles, the principal gone).
 *
 * @param {object} t the transaction
 * @param {{ tenantId: string, principalId: string, accessEpoch: string, policyEpoch?: number }} o
 * @returns {Promise<'held' | 'policy_changed' | 'changed'>}
 */
export async function epochConfirmed(t, { tenantId, principalId, accessEpoch, policyEpoch }) {
  const latest = await snapshotOf(t, principalId, tenantId);
  if (latest !== undefined && policyEpoch !== undefined && !policyHolds(latest, policyEpoch)) return 'policy_changed';
  return latest !== undefined && latest.accessEpoch === accessEpoch ? 'held' : 'changed';
}
