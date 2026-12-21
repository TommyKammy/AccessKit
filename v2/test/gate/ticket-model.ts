// D03 business expectations. Keep this module independent of the implementation,
// including TicketContract, CASL, SQL, masks and the production registrar.
export interface TicketSubject {
  readonly tenant: string;
  readonly id: string;
  readonly roles: readonly string[];
  readonly scopes: readonly string[];
  readonly channel: 'http' | 'mcp';
  readonly clock?: { now: number; expiresAt: number; revokedAt?: number };
  readonly actor?: { roles: readonly string[]; scopes: readonly string[] };
}

export interface TicketRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly assignee_id: string | null;
}

// Ticket cursors carry four-digit AD years and either milliseconds or microseconds.
export const invalidCursorTimes = [
  '0000-01-01T00:00:00.000Z', '0000-01-01T00:00:00.000123Z',
  '-000001-01-01T00:00:00.000Z', '+010000-01-01T00:00:00.000Z',
  '2026-02-29T00:00:00.000Z',
] as const;

const ticketFields = [
  'id', 'tenant_id', 'assignee_id', 'status', 'priority', 'title', 'description',
  'customer_email', 'internal_note', 'version', 'comments',
];
export const immutableFields = ['id', 'tenant_id', 'customer_email', 'comments'];
const edits = {
  manager: ['assignee_id', 'status', 'priority', 'title', 'description', 'internal_note'],
  agent: ['status', 'title'],
};

export function admission(who: TicketSubject) {
  const time = who.clock;
  if (time && time.now >= time.expiresAt) return { status: 401, code: 'AUTH_EXPIRED_TOKEN' };
  if (time?.revokedAt !== undefined && time.now >= time.revokedAt) return { status: 403, code: 'AUTHZ_DENIED' };
  if (who.channel === 'mcp' && !who.actor) return { status: 403, code: 'AUTH_INVALID_DELEGATION' };
  return { status: 200 };
}

export function expectTicket(who: TicketSubject, row: TicketRow, registered = false) {
  const { actor } = who;
  const has = (role: string) => who.roles.includes(role) && (!actor || actor.roles.includes(role));
  const scope = (name: string) => who.scopes.includes(name) && (!actor || actor.scopes.includes(name));
  const role = has('manager') ? 'manager' : has('agent') && row.assignee_id === who.id ? 'agent' : undefined;
  const sameTenant = row.tenant_id === who.tenant;
  // Delegation is required at the MCP transport boundary, outside the row provider.
  const access = admission(who);
  const read = sameTenant && !!role && scope('tickets:read');
  const raw = read && role === 'manager' && !actor && who.channel === 'http' && scope('pii:read_raw');
  const fields = read ? ticketFields.filter((key) => key !== 'internal_note' || raw) : [];
  if (raw && registered) fields.push('compliance_hold_code');
  const known = (key: string) => edits.manager.includes(key) || (registered && key === 'compliance_hold_code');
  const writable = (key: string) => {
    if (role === 'agent') return edits.agent.includes(key);
    if (actor && (key === 'internal_note' || key === 'compliance_hold_code')) return false;
    return role === 'manager' && known(key);
  };
  const write = (keys: readonly string[]) => sameTenant && !!role && scope('tickets:write')
    && keys.length > 0 && keys.every(writable);
  return {
    read, raw, fields, write,
    detailStatus: access.status !== 200 ? access.status : !sameTenant ? 404 : read ? 200 : 403,
    patchStatus(keys: readonly string[], stale = false) {
      if (access.status !== 200) return access.status;
      if (who.channel !== 'http') return 403;
      if (!keys.length || keys.some((key) => !known(key))) return 400;
      if (!sameTenant) return 404;
      if (!write(keys)) return 403;
      if (stale) return 409;
      return read ? 200 : 403;
    },
  };
}

export function expectedPage(who: TicketSubject, ordered: readonly TicketRow[], requested: number) {
  if (admission(who).status !== 200) throw new Error('Admission required before row selection');
  const visible = ordered.filter((row) => expectTicket(who, row).read);
  const limit = Math.min(requested, who.channel === 'mcp' ? 10 : 50);
  return { ids: visible.slice(0, limit).map((row) => row.id), hasMore: visible.length > limit };
}

// Independent fixture expectations for the two read contracts. The D06 provider
// replaces every free-text input and reports one detection per input.
export interface StoredTicket extends TicketRow {
  status: string;
  priority: string;
  title: string;
  description: string;
  customer_email: string;
  internal_note: string | null;
  compliance_hold_code: string;
  version: number;
  comments: {
    id: string; author_id: string; is_internal: boolean; body: string; created_at: Date;
  }[];
}

export function expectedStoredRead(who: TicketSubject, rows: readonly StoredTicket[], registered: boolean) {
  const accessed = new Set<string>();
  const redacted = new Set<string>();
  const freeText = new Set<string>();
  const items = rows.map((row) => {
    const access = expectTicket(who, row);
    if (access.detailStatus !== 200) throw new Error('Expected authorized input rows');
    const { raw } = access;
    if (raw) {
      accessed.add('customer_email');
      if (row.internal_note !== null) accessed.add('internal_note');
      if (registered) accessed.add('compliance_hold_code');
    } else {
      redacted.add('customer_email');
      redacted.add('internal_note');
      if (registered) redacted.add('compliance_hold_code');
      if (row.comments.some((c) => c.is_internal)) redacted.add('comments[filtered]');
    }
    function protect(text: string, field: string) {
      if (raw) return text;
      freeText.add(text);
      redacted.add(field + '[dlp]');
      return '[masked]';
    }
    return {
      id: row.id, tenant_id: row.tenant_id, assignee_id: row.assignee_id, status: row.status,
      priority: row.priority, title: row.title, version: row.version,
      description: protect(row.description, 'description'),
      customer_email: raw ? row.customer_email : row.customer_email.replace(/^(.).+@/, '$1***@'),
      ...(raw && { internal_note: row.internal_note }),
      ...(raw && registered && { compliance_hold_code: row.compliance_hold_code }),
      comments: row.comments.filter((c) => raw || !c.is_internal).map((c) => ({
        id: c.id, author_id: c.author_id, is_internal: c.is_internal,
        body: protect(c.body, 'comments[].body'), created_at: c.created_at.toISOString(),
      })),
    };
  });
  return { items, freeText, accessed: [...accessed].sort(), redacted: [...redacted].sort() };
}
