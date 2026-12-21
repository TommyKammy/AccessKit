import { Hono } from 'hono';
import type { Pool } from 'pg';
import { subject } from '@casl/ability';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { SecurityContext } from '@accesskit/contract';
import type { TicketCommentRow, TicketRow } from './db.js';
import {
  buildTicketAbility,
  caslReadRulesToSql,
  decodeCursor,
  encodeCursor,
  insertAuditOutbox,
  projectAndMaskTicket, protectText, ticketRestricted, type DlpClient,
} from './helpers.js';

type Env = {
  Variables: {
    secCtx: SecurityContext;
  };
};

type UpdatedTicket = TicketRow & {
  comments: (Omit<TicketCommentRow, 'created_at'> & { created_at: string })[];
};

const PatchBodySchema = Type.Object(
  {
    version: Type.Integer({ minimum: 1 }),
    assignee_id: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    status: Type.Optional(
      Type.Union([
        Type.Literal('open'),
        Type.Literal('in_progress'),
        Type.Literal('resolved'),
        Type.Literal('closed'),
      ]),
    ),
    priority: Type.Optional(
      Type.Union([
        Type.Literal('low'),
        Type.Literal('medium'),
        Type.Literal('high'),
        Type.Literal('urgent'),
      ]),
    ),
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    description: Type.Optional(Type.String({ maxLength: 10_000 })),
    ...Object.fromEntries(ticketRestricted.map((key) => [key, Type.Optional(Type.Union([Type.String(), Type.Null()]))])),
  },
  { additionalProperties: false },
);

const UPDATABLE_COLUMNS = new Set([
  'assignee_id',
  'status',
  'priority',
  'title',
  'description',
  ...ticketRestricted,
]);

export function createBaselineTicketRoutes(pool: Pool, dlp: DlpClient): Hono<Env> {
  const app = new Hono<Env>();

  app.get('/v1/tickets', async (c) => {
    const ctx = c.get('secCtx');
    const abilities = buildTicketAbility(ctx);

    const statusFilter = c.req.query('status');
    const limitRaw = Number(c.req.query('limit') ?? '20');
    const limit = Number.isInteger(limitRaw) && limitRaw >= 1 ? Math.min(limitRaw, 50) : 20;
    const cursorRaw = c.req.query('cursor');

    const params: unknown[] = [ctx.tenantId];
    const whereParts: string[] = ['tenant_id = $1'];

    for (const ability of abilities) {
      const caslWhere = caslReadRulesToSql(ability, params.length + 1);
      whereParts.push(caslWhere.sql);
      params.push(...caslWhere.params);
    }

    if (statusFilter) {
      params.push(statusFilter);
      whereParts.push(`status = $${params.length}`);
    }

    if (cursorRaw !== undefined) {
      const cur = decodeCursor(cursorRaw);
      if (!cur) return c.json({ code: 'VALIDATION_FAILED', message: 'Invalid cursor' }, 400);
      params.push(cur.createdAt, cur.id);
      whereParts.push(`(created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
    }

    params.push(limit + 1);
    const { rows } = await pool.query<TicketRow & { cursor_time: string }>(
      `SELECT id, tenant_id, assignee_id, status, priority, title,
              description, customer_email, internal_note, compliance_hold_code, version, created_at, updated_at,
              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time
       FROM tickets
       WHERE ${whereParts.join(' AND ')}
       ORDER BY created_at DESC, id DESC
       LIMIT $${params.length}`,
      params,
    );
    const hasMore = rows.length > limit;
    const last = rows[limit - 1];
    const pageRows = rows.slice(0, limit).map(({ cursor_time: _, ...row }) => row);

    const commentsByTicket = new Map<string, TicketCommentRow[]>();
    if (pageRows.length > 0) {
      const commentRes = await pool.query<TicketCommentRow>(
        `SELECT id, tenant_id, ticket_id, author_id, is_internal, body, created_at
         FROM ticket_comments
         WHERE tenant_id = $1 AND ticket_id = ANY($2::uuid[])
         ORDER BY created_at ASC, id ASC`,
        [ctx.tenantId, pageRows.map((r) => r.id)],
      );
      for (const cm of commentRes.rows) {
        const list = commentsByTicket.get(cm.ticket_id) ?? [];
        list.push(cm);
        commentsByTicket.set(cm.ticket_id, list);
      }
    }

    if (pageRows.some((row) => !abilities.every((a) => a.can('read', subject('Ticket', row))))) {
      return c.json({ code: 'AUTHZ_DENIED' }, 403);
    }
    const projected = pageRows.map((row) =>
      projectAndMaskTicket(abilities, ctx, row, commentsByTicket.get(row.id) ?? []));
    let dlpApplied;
    try {
      dlpApplied = await protectText(dlp, projected, ctx, c.req.raw.signal);
    } catch {
      await insertAuditOutbox(pool, { ctx, action: 'ticket:list', resourceId: null,
        decision: 'deny', reasonTag: 'baseline.dlp' });
      return c.json({ code: 'DLP_UNAVAILABLE' }, 503);
    }
    const items = projected.map((item) => item.dto);
    const accessedSet = new Set(projected.flatMap((item) => item.accessedFields));
    const redactedSet = new Set(projected.flatMap((item) => item.redactedFields));

    await insertAuditOutbox(pool, {
      ctx,
      action: 'ticket:list',
      resourceId: null,
      decision: 'allow', dlpApplied,
      reasonTag: `baseline.list.count_${items.length}`,
      accessedFields: [...accessedSet],
      redactedFields: [...redactedSet],
    });

    c.header('cache-control', 'no-store');
    return c.json({
      items,
      nextCursor: hasMore && last ? encodeCursor(last.cursor_time, last.id) : null,
    });
  });

  app.get('/v1/tickets/:id', async (c) => {
    const ctx = c.get('secCtx');
    const abilities = buildTicketAbility(ctx);
    const ticketId = c.req.param('id');

    const { rows } = await pool.query<TicketRow>(
      `SELECT id, tenant_id, assignee_id, status, priority, title,
              description, customer_email, internal_note, compliance_hold_code, version, created_at, updated_at
       FROM tickets
       WHERE id = $1::uuid AND tenant_id = $2`,
      [ticketId, ctx.tenantId],
    );

    const row = rows[0];
    if (!row) return c.json({ error: 'Not found' }, 404);

    if (!abilities.every((a) => a.can('read', subject('Ticket', row)))) {
      await insertAuditOutbox(pool, {
        ctx,
        action: 'ticket:read',
        resourceId: row.id,
        decision: 'deny',
        reasonTag: 'baseline.casl.denied',
      });
      return c.json({ error: 'Forbidden' }, 403);
    }

    const commentRes = await pool.query<TicketCommentRow>(
      `SELECT id, tenant_id, ticket_id, author_id, is_internal, body, created_at
       FROM ticket_comments
       WHERE tenant_id = $1 AND ticket_id = $2::uuid
       ORDER BY created_at ASC, id ASC`,
      [ctx.tenantId, row.id],
    );

    const { dto, accessedFields, redactedFields } = projectAndMaskTicket(
      abilities,
      ctx,
      row,
      commentRes.rows,
    );

    let dlpApplied;
    try {
      dlpApplied = await protectText(dlp, [{ dto, accessedFields, redactedFields }], ctx, c.req.raw.signal);
    } catch {
      await insertAuditOutbox(pool, { ctx, action: 'ticket:read', resourceId: row.id,
        decision: 'deny', reasonTag: 'baseline.dlp' });
      return c.json({ code: 'DLP_UNAVAILABLE' }, 503);
    }
    await insertAuditOutbox(pool, {
      ctx,
      action: 'ticket:read',
      resourceId: row.id,
      decision: 'allow', dlpApplied,
      reasonTag: 'baseline.read.ok',
      accessedFields,
      redactedFields,
    });

    c.header('cache-control', 'no-store');
    return c.json(dto);
  });

  app.patch('/v1/tickets/:id', async (c) => {
    const ctx = c.get('secCtx');
    const abilities = buildTicketAbility(ctx);
    const ticketId = c.req.param('id');

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    if (!Value.Check(PatchBodySchema, rawBody)) {
      return c.json({ error: 'Validation failed' }, 400);
    }

    const { version, ...patchFields } = rawBody;
    const keys = Object.keys(patchFields).filter((k) => UPDATABLE_COLUMNS.has(k));
    if (keys.length === 0) return c.json({ error: 'No updatable fields provided' }, 400);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const lockRes = await client.query<TicketRow>({
        name: 'baseline_ticket_lock_v1',
        text: `SELECT id, tenant_id, assignee_id, status, priority, title,
                description, customer_email, internal_note, compliance_hold_code, version, created_at, updated_at
         FROM tickets
         WHERE id = $1::uuid AND tenant_id = $2
         FOR UPDATE`,
        values: [ticketId, ctx.tenantId],
      });

      const current = lockRes.rows[0];
      if (!current) {
        await client.query('ROLLBACK');
        return c.json({ error: 'Not found' }, 404);
      }

      const target = subject('Ticket', current);
      for (const field of keys) {
        if (!abilities.every((a) => a.can('update', target, field))) {
          await insertAuditOutbox(client, {
            ctx,
            action: 'ticket:update',
            resourceId: current.id,
            decision: 'deny',
            reasonTag: `baseline.update.field_denied.${field}`,
          });
          await client.query('COMMIT');
          return c.json({ error: 'Forbidden' }, 403);
        }
      }

      if (current.version !== version) {
        await client.query('ROLLBACK');
        return c.json({ error: 'Version conflict' }, 409);
      }

      const setClauses: string[] = [];
      const updateParams: unknown[] = [];
      for (const field of keys) {
        updateParams.push((patchFields as Record<string, unknown>)[field]);
        setClauses.push(`${field} = $${updateParams.length}`);
      }
      setClauses.push('version = version + 1', 'updated_at = now()');
      updateParams.push(current.id, ctx.tenantId, version);

      // Cache one shape per allowed column, never the permutations of a multi-field PATCH.
      const updateRes = await client.query<UpdatedTicket>({
        name: keys.length === 1 ? 'baseline_ticket_update_v1_' + keys[0] : undefined,
        text: `UPDATE tickets
         SET ${setClauses.join(', ')}
         WHERE id = $${updateParams.length - 2}::uuid
           AND tenant_id = $${updateParams.length - 1}
           AND version = $${updateParams.length}
         RETURNING id, tenant_id, assignee_id, status, priority, title,
                   description, customer_email, internal_note, compliance_hold_code, version, created_at, updated_at,
                   COALESCE((
                     SELECT json_agg(c ORDER BY c.created_at, c.id)
                     FROM (SELECT id, tenant_id, ticket_id, author_id, is_internal, body, created_at
                           FROM ticket_comments
                           WHERE tenant_id = tickets.tenant_id AND ticket_id = tickets.id) c
                   ), '[]'::json) AS comments`,
        values: updateParams,
      });

      if (!updateRes.rows[0]) {
        await client.query('ROLLBACK');
        return c.json({ error: 'Version conflict' }, 409);
      }

      const { comments, ...updated } = updateRes.rows[0];
      if (!abilities.every((a) => a.can('read', subject('Ticket', updated)))) {
        await client.query('ROLLBACK');
        return c.json({ code: 'AUTHZ_DENIED' }, 403);
      }
      const { dto, accessedFields, redactedFields } = projectAndMaskTicket(
        abilities,
        ctx,
        updated,
        comments.map(c => ({ ...c, created_at: new Date(c.created_at) })),
      );

      let dlpApplied;
      try {
        dlpApplied = await protectText(dlp, [{ dto, accessedFields, redactedFields }], ctx, c.req.raw.signal);
      } catch {
        await client.query('ROLLBACK');
        return c.json({ code: 'DLP_UNAVAILABLE' }, 503);
      }
      await insertAuditOutbox(client, {
        ctx,
        action: 'ticket:update',
        resourceId: updated.id,
        decision: 'allow', dlpApplied,
        reasonTag: 'baseline.update.ok',
        accessedFields: [...new Set([...accessedFields, ...keys])],
        redactedFields,
      });

      await client.query('COMMIT');
      c.header('cache-control', 'no-store');
      return c.json(dto);
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });

  return app;
}
