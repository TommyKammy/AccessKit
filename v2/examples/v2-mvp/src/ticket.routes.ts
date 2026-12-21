import { Hono } from 'hono';
import { ticketRunner, type HttpTicketHost } from './ticket.session.js';
import type { CompiledSqlWhere } from '@accesskit/authz-casl';
import {
  createHonoAuthMiddleware,
  sendEnforcedResponse,
  type AccessKitHonoEnv,
  type SqlQueryable,
} from '@accesskit/enforce';
import { TicketContract } from './ticket.contract.js';
import { ticketArrayFilters } from './ticket.protect.js';

// Storage projection shared by both transports. A fetched column is not a disclosure grant.
const ticketColumns = `id, tenant_id, assignee_id, status, priority, title, description,
  customer_email, internal_note, compliance_hold_code, version, created_at, updated_at`;

const commentColumns = 'id, tenant_id, ticket_id, author_id, is_internal, body, created_at';

// One statement snapshot for the ticket and its ordered children on reads and writes.
const detailColumns = `${ticketColumns}, COALESCE((
  SELECT json_agg(c ORDER BY c.created_at, c.id)
  FROM (SELECT ${commentColumns} FROM ticket_comments
        WHERE tenant_id = tickets.tenant_id AND ticket_id = tickets.id) c
), '[]'::json) AS comments`;

interface TicketRow extends Record<string, unknown> {
  id: string;
  tenant_id: string;
  assignee_id: string | null;
  status: string;
  priority: string;
  title: string;
  description: string;
  customer_email: string;
  internal_note: string | null;
  compliance_hold_code: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

interface TicketCommentRow {
  id: string;
  tenant_id: string;
  ticket_id: string;
  author_id: string;
  is_internal: boolean;
  body: string;
  created_at: Date;
}

// PostgreSQL JSON carries timestamps as strings, unlike pg's scalar timestamptz decoder.
type TicketDetailRow = TicketRow & {
  comments: (Omit<TicketCommentRow, 'created_at'> & { created_at: string })[];
};

export interface TicketWithComments extends TicketRow {
  comments: TicketCommentRow[];
}

function withCommentDates(row: TicketDetailRow): TicketWithComments {
  return {
    ...row,
    comments: row.comments.map((c) => ({ ...c, created_at: new Date(c.created_at) })),
  };
}

export async function loadTicketPage(
  db: SqlQueryable,
  args: {
    tenantId: string;
    sqlWhere: CompiledSqlWhere;
    limit: number;
    statusFilter?: string;
    cursor?: { createdAt: string; id: string };
  },
): Promise<{ rows: TicketWithComments[]; nextCursor: string | null }> {
  const params: unknown[] = [...args.sqlWhere.params];
  const whereParts: string[] = [`(${args.sqlWhere.sql})`];
  let idx = args.sqlWhere.nextParamIndex;

  if (args.statusFilter) {
    params.push(args.statusFilter);
    whereParts.push(`t.status = $${idx++}`);
  }
  if (args.cursor) {
    params.push(args.cursor.createdAt, args.cursor.id);
    whereParts.push(`(t.created_at, t.id) < ($${idx++}::timestamptz, $${idx++}::uuid)`);
  }

  params.push(args.limit + 1);
  // pg's Date loses the last three fractional digits. Keep the exact ordering
  // key separately so the next query uses the same timestamp as ORDER BY.
  const { rows } = await db.query<TicketRow & { cursor_time: string }>(
    `SELECT ${ticketColumns},
            to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time
     FROM tickets t
     WHERE ${whereParts.join(' AND ')}
     ORDER BY t.created_at DESC, t.id DESC
     LIMIT $${idx}`,
    params,
  );

  const hasMore = rows.length > args.limit;
  const pageRows = rows.slice(0, args.limit);
  const commentsMap = await loadCommentsByTicketIds(db, args.tenantId, pageRows.map((r) => r.id));

  const enriched: TicketWithComments[] = pageRows.map(({ cursor_time: _, ...r }) => ({
    ...r,
    comments: commentsMap.get(r.id) ?? [],
  }));

  const last = pageRows.at(-1);
  const nextCursor =
    hasMore && last
      ? encodeTicketCursor(last.cursor_time, last.id)
      : null;

  return { rows: enriched, nextCursor };
}

export async function loadTicketWithComments(
  db: SqlQueryable,
  tenantId: string,
  ticketId: string,
): Promise<TicketWithComments | null> {
  const { rows } = await db.query<TicketDetailRow>(
    `SELECT ${detailColumns}
     FROM tickets
     WHERE id = $1::uuid AND tenant_id = $2`,
    [ticketId, tenantId],
  );
  return rows[0] ? withCommentDates(rows[0]) : null;
}

async function loadCommentsByTicketIds(
  db: SqlQueryable,
  tenantId: string,
  ticketIds: readonly string[],
): Promise<Map<string, TicketCommentRow[]>> {
  const map = new Map<string, TicketCommentRow[]>();
  if (ticketIds.length === 0) return map;
  const { rows } = await db.query<TicketCommentRow>(
    `SELECT ${commentColumns}
     FROM ticket_comments
     WHERE tenant_id = $1 AND ticket_id = ANY($2::uuid[])
     ORDER BY created_at ASC, id ASC`,
    [tenantId, [...ticketIds]],
  );
  for (const cm of rows) {
    const list = map.get(cm.ticket_id) ?? [];
    list.push(cm);
    map.set(cm.ticket_id, list);
  }
  return map;
}

export function createV2TicketApp(deps: HttpTicketHost): Hono<AccessKitHonoEnv> {
  const run = ticketRunner(deps);
  const app = new Hono<AccessKitHonoEnv>();
  app.use('/v1/*', createHonoAuthMiddleware(deps.jwtFactory));

  app.get('/v1/tickets', async (c) => {
    const ctx = c.get('secCtx');
    const cursorRaw = c.req.query('cursor');
    const cursor = cursorRaw === undefined ? undefined : decodeTicketCursor(cursorRaw);
    if (cursorRaw !== undefined && !cursor) return c.json({ code: 'VALIDATION_FAILED', message: 'Invalid cursor' }, 400);

    const limitParam = c.req.query('limit');
    const res = await run(ctx, c.req.raw.signal, (session) => session.enforcer.enforceList({
      ctx,
      contract: TicketContract,
      action: 'ticket:list',
      tableAlias: 't',
      requestedLimit: limitParam ? Number(limitParam) : undefined,
      signal: c.req.raw.signal,
      arrayItemFilters: ticketArrayFilters,
      loadPage: ({ sqlWhere, limit }) =>
        session.load((db) => loadTicketPage(db, {
          tenantId: ctx.tenantId,
          sqlWhere,
          limit,
          statusFilter: c.req.query('status'),
          cursor,
        })),
    }));

    return sendEnforcedResponse(c, res);
  });

  app.get('/v1/tickets/:id', async (c) => {
    const ctx = c.get('secCtx');
    const ticketId = c.req.param('id');

    const res = await run(ctx, c.req.raw.signal, (session) => session.enforcer.enforceRead({
      ctx,
      contract: TicketContract,
      action: 'ticket:read',
      resourceId: ticketId,
      signal: c.req.raw.signal,
      arrayItemFilters: ticketArrayFilters,
      loadRecord: () => session.load((db) => loadTicketWithComments(db, ctx.tenantId, ticketId)),
    }));

    return sendEnforcedResponse(c, res);
  });

  app.patch('/v1/tickets/:id', async (c) => {
    const ctx = c.get('secCtx');
    const ticketId = c.req.param('id');

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ code: 'VALIDATION_FAILED', message: 'Invalid JSON body' }, 400);
    }

    const res = await run(ctx, c.req.raw.signal, (session) => session.enforcer.enforceWrite({
      ctx,
      contract: TicketContract,
      action: 'ticket:update',
      resourceId: ticketId,
      rawInput: rawBody,
      txRunner: session.txRunner,
      signal: c.req.raw.signal,
      arrayItemFilters: ticketArrayFilters,
      loadForUpdate: async (tx) => {
        const { rows } = await tx.query<TicketRow>({
          name: 'accesskit_ticket_lock_v1',
          text: `SELECT ${ticketColumns}
           FROM tickets
           WHERE id = $1::uuid AND tenant_id = $2
           FOR UPDATE`,
          values: [ticketId, ctx.tenantId],
        });
        session.check();
        return rows[0] ?? null;
      },
      applyPatch: async ({ tx, current, patch, permittedFields, expectedVersion }) => {
        const setClauses: string[] = [];
        const params: unknown[] = [];
        for (const field of permittedFields) {
          params.push(patch[field]);
          setClauses.push(`${field} = $${params.length}`);
        }
        setClauses.push('version = version + 1', 'updated_at = now()');
        params.push(current.id, ctx.tenantId, expectedVersion);

        // Only name single-column shapes. The permitted set bounds the cache per connection.
        const { rows } = await tx.query<TicketDetailRow>({
          name: permittedFields.length === 1 ? 'accesskit_ticket_update_v1_' + permittedFields[0] : undefined,
          text: `UPDATE tickets
           SET ${setClauses.join(', ')}
           WHERE id = $${params.length - 2}::uuid
             AND tenant_id = $${params.length - 1}
             AND version = $${params.length}
           RETURNING ${detailColumns}`,
          values: params,
        });
        const updated = rows[0];
        if (!updated) return null;
        return session.load((db) => loadTicketWithComments(db, ctx.tenantId, updated.id), withCommentDates(updated));
      },
    }));

    return sendEnforcedResponse(c, res);
  });

  return app;
}

function encodeTicketCursor(t: string, id: string): string {
  return Buffer.from(JSON.stringify({ t, id }), 'utf8').toString('base64url');
}

// Both transports accept only the opaque format emitted by loadTicketPage.
// Buffer's base64url decoder alone also accepts malformed encodings.
export function decodeTicketCursor(raw: string): { createdAt: string; id: string } | undefined {
  if (!raw || raw.length > 256) return undefined;
  try {
    const { t, id } = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (typeof t !== 'string' || typeof id !== 'string') return undefined;
    // JS also accepts year zero and signed extended years outside our PostgreSQL cursor format.
    if (!/^\d{4}-/.test(t) || t.startsWith('0000-')) return undefined;
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) return undefined;
    // Validate the calendar at JS precision, but bind the original 3- or
    // 6-digit fractional timestamp to PostgreSQL, including legacy cursors.
    const millis = t.replace(/(\.\d{3})\d{3}Z$/, '$1Z');
    if (new Date(millis).toISOString() !== millis || encodeTicketCursor(t, id) !== raw) return undefined;
    return { createdAt: t, id };
  } catch {
    return undefined;
  }
}
