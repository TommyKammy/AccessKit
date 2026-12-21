// Synthetic inputs. Neither implementation generates the other's expectation.
export const id = n => '90000000-0000-4000-8000-00000000000' + n;
export const rows = [1, 2, 3, 4, 5].map(n => ({
  id: id(n), tenant_id: n === 5 ? 'org-b' : 'org-a', owner_id: n === 2 ? 'other' : 'staff',
  restricted: n === 3 ? 1 : 0, version: 1, status: 'open', priority: 2,
  title: 'Example ' + n, internal_note: 'Synthetic note',
}));
export const pgRows = rows.map((r, i) => ({
  id: r.id, tenant_id: r.tenant_id, assignee_id: r.owner_id, status: r.status,
  priority: 'medium', title: r.title, description: '', customer_email: 'sample@example.test',
  internal_note: r.internal_note, compliance_hold_code: null, version: r.version, created_at: new Date(Date.UTC(2026, 0, i + 1)),
}));

const read = (n, status, allow) => ({ kind: 'read', n, status, allow });
const list = (limit, left, right) => ({ kind: 'list', limit, left, right, status: 200, allow: true });
const patch = (n, status, allow, changes = { status: 'resolved' }, version = 1) =>
  ({ kind: 'patch', n, status, allow, changes, version });

export const normal = [
  read(1, 200, true), read(2, 200, false), read(3, 404, true), read(4, 200, true),
  read(5, 404, false), read(6, 404, false),
  list(1, [1], [4]), list(10, [1, 2, 4], [4, 3, 1]),
  patch(3, 404, true), patch(5, 404, false), patch(6, 404, false),
  patch(1, 409, false, { status: 'resolved' }, 2),
  patch(1, 400, false, { internalNote: 'Example' }),
  patch(1, 400, true, { status: 'in_progress' }),
  patch(1, 200, true),
];
// Fresh SQLite per window. A commit must be the last comparison on that database.
export const otherOwner = [patch(2, 200, false)];
export const revoked = [read(1, 404, false), { ...list(10, [], []), allow: false }, patch(1, 404, false)];
export const faults = [
  { ...read(1, 200, true), fault: 'evaluation' },
  { ...list(10, [1, 2, 4], [4, 3, 1]), fault: 'recording' },
  { ...patch(4, 200, true), fault: 'revision' },
];
export const stopped = [read(1, 200, true), list(1, [1], [4]), patch(1, 200, true)];

export const legacyItem = (n, status = 'open') =>
  ({ id: id(n), title: 'Example ' + n, status, internalNote: 'Synthetic note' });
const projected = n => ({
  id: id(n), tenant_id: 'org-a', assignee_id: 'staff', status: 'open', priority: 'medium',
  title: 'Example ' + n, description: '', customer_email: 's***@example.test', version: 1, comments: [],
});
export function expectedBytes(c) {
  if (c.kind === 'read') return Buffer.from(JSON.stringify(projected(c.n)));
  const nextCursor = c.limit === 1
    ? Buffer.from(JSON.stringify({ t: '2026-01-04T00:00:00.000000Z', id: id(4) })).toString('base64url')
    : null;
  return Buffer.from(JSON.stringify({ items: c.right.map(projected), nextCursor }));
}

export function projection(c) {
  if (c.kind === 'patch' || !c.allow || c.status !== 200) return undefined;
  const empty = { rows: 0, order: 0, elements: 0, legacyOnly: 0, akOnly: 0, values: 0, masks: 0, cursor: 0 };
  if (c.kind === 'read') return { ...empty, legacyOnly: 1, akOnly: 7 };
  if (c.limit === 1) return { ...empty, rows: 2, cursor: 1 };
  return { ...empty, rows: 2, order: 2, legacyOnly: 2, akOnly: 15 };
}
