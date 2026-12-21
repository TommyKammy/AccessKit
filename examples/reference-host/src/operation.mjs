// ADR-041. Shared by the legacy and the integrated Ticket host.
import { createHash } from 'node:crypto';

/** JSON with every object's keys sorted: the same content always gives the same text. */
export const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : typeof v === 'object' && v !== null ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v));

/**
 * I1-05: the fingerprint of an operation's content: its purpose, the ticket, the expected version and
 * the patch as sent (before validation; key order does not matter). The same operation ID with
 * another fingerprint is a conflict (I07, contracts/11 §4 "重複キー異内容拒否").
 */
export const fingerprintOf = (purpose, id, expectedVersion, patch) =>
  `sha256:${createHash('sha256').update(canonical([purpose, id, expectedVersion, patch])).digest('hex')}`;

/** I1-05: a receipt row as the client sees it: the operation and its committed result, no fingerprint or event. */
export const receiptOf = (row) => ({
  operationId: row.operation_id,
  purpose: row.purpose,
  status: row.status,
  resourceType: row.resource_type,
  resourceId: row.resource_id,
  resourceVersion: String(row.resource_version),
  committedAt: row.committed_at,
});
