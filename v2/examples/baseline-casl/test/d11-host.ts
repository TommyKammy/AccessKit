import assert from 'node:assert/strict';
import type { PoolClient } from 'pg';
import { Hono } from 'hono';
import { subject } from '@casl/ability';
import type { SecurityContext } from '@accesskit/contract';
import type { DlpProvider } from '@accesskit/protect';
import {
  buildTicketAbility, caslReadRulesToSql, encodeCursor, insertAuditOutbox, projectAndMaskTicket, protectText,
} from '../src/helpers.js';
import type { TicketCommentRow, TicketRow } from '../src/db.js';
import type { TicketOperation } from '../../../scripts/shadow-ticket.js';

// Synthetic incumbent using A's ordinary CASL, projection, DLP and outbox helpers.
// Only the fixed title/priority PATCH cases below are accepted by this fixture.
export async function incumbent(tx: PoolClient, ctx: SecurityContext, input: TicketOperation, dlp: DlpProvider) {
  const abilities = buildTicketAbility(ctx);
  const audit = { ctx, action: 'ticket:' + (input.kind === 'patch' ? 'update' : input.kind),
    resourceId: input.kind === 'list' ? null : input.id };
  async function denied() {
    await insertAuditOutbox(tx, { ...audit, decision: 'deny', reasonTag: 'reference.denied' });
    return Response.json({ code: 'AUTHZ_DENIED' }, { status: 403 });
  }
  let rows: TicketRow[];
  let nextCursor: string | null = null;
  if (input.kind === 'list') {
    const params: unknown[] = [ctx.tenantId];
    const predicates = ['tenant_id=$1'];
    for (const ability of abilities) {
      const condition = caslReadRulesToSql(ability, params.length + 1);
      predicates.push(condition.sql);
      params.push(...condition.params);
    }
    if (input.cursor) {
      params.push(input.cursor.createdAt, input.cursor.id);
      predicates.push(`(created_at,id)<($${params.length - 1}::timestamptz,$${params.length}::uuid)`);
    }
    params.push(input.limit + 1);
    const page = (await tx.query<TicketRow & { cursor_time: string }>(`SELECT *,
      to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time
      FROM tickets WHERE ${predicates.join(' AND ')}
      ORDER BY created_at DESC,id DESC LIMIT $${params.length}`, params)).rows;
    if (page.length > input.limit) {
      page.pop();
      const last = page.at(-1)!;
      nextCursor = encodeCursor(last.cursor_time, last.id);
    }
    rows = page.map(({ cursor_time: _, ...row }) => row);
  } else {
    rows = (await tx.query<TicketRow>(`SELECT * FROM tickets WHERE tenant_id=$1 AND id=$2
      ${input.kind === 'patch' ? 'FOR UPDATE' : ''}`, [ctx.tenantId, input.id])).rows;
    if (!rows.length) return Response.json({ code: 'RESOURCE_NOT_FOUND' }, { status: 404 });
  }

  const changed: string[] = [];
  if (input.kind === 'patch') {
    const current = rows[0]!;
    const field = Object.keys(input.body).find((k) => k !== 'version');
    assert.ok(field === 'title' || field === 'priority');
    assert.equal(Object.keys(input.body).length, 2);
    if (!abilities.every((a) => a.can('update', subject('Ticket', current), field))) return denied();
    assert.equal(current.version, input.body.version);
    rows = (await tx.query<TicketRow>(`UPDATE tickets SET ${field}=$3,version=version+1
      WHERE tenant_id=$1 AND id=$2 AND version=$4 RETURNING *`,
      [ctx.tenantId, input.id, input.body[field], current.version])).rows;
    assert.equal(rows.length, 1);
    changed.push(field);
  }
  if (rows.some((row) => !abilities.every((a) => a.can('read', subject('Ticket', row))))) {
    assert.notEqual(input.kind, 'patch');
    return denied();
  }
  const comments = await tx.query<TicketCommentRow>(
    'SELECT * FROM ticket_comments WHERE tenant_id=$1 AND ticket_id=ANY($2::uuid[]) ORDER BY created_at,id',
    [ctx.tenantId, rows.map((row) => row.id)]);
  const outputs = rows.map((row) => projectAndMaskTicket(abilities, ctx, row,
    comments.rows.filter((c) => c.ticket_id === row.id)));
  const dlpApplied = await protectText(dlp, outputs, ctx, new AbortController().signal);
  await insertAuditOutbox(tx, { ...audit, decision: 'allow', reasonTag: 'reference.allowed', dlpApplied,
    accessedFields: [...new Set([...changed, ...outputs.flatMap((o) => o.accessedFields)])],
    redactedFields: [...new Set(outputs.flatMap((o) => o.redactedFields))] });
  const items = outputs.map((o) => o.dto);
  return Response.json(input.kind === 'list' ? { items, nextCursor } : items[0], {
    headers: { 'cache-control': 'no-store' },
  });
}

// The importer stays read-only even after the original transaction has committed.
export async function shareSnapshot(writer: PoolClient, reader: PoolClient) {
  await writer.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  const { rows: [row] } = await writer.query('SELECT pg_export_snapshot() AS snapshot');
  assert.match(row.snapshot, /^[0-9A-F]+-[0-9A-F]+-[0-9]+$/);
  await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await reader.query(`SET TRANSACTION SNAPSHOT '${row.snapshot}'`);
  assert.equal((await reader.query('SHOW transaction_read_only')).rows[0].transaction_read_only, 'on');
}


// Bind one request to its server-selected operation and signed bearer credential.
export function httpReference(dispatch: (bearer: string, input: TicketOperation) => Promise<Response>) {
  const app = new Hono();
  app.get('/v1/tickets', (c) => {
    const encoded = c.req.query('cursor');
    const cursor = encoded ? JSON.parse(Buffer.from(encoded, 'base64url').toString()) : undefined;
    return dispatch(c.req.header('authorization')!, { kind: 'list', limit: Number(c.req.query('limit')),
      ...(cursor && { cursor: { createdAt: cursor.t, id: cursor.id } }) });
  });
  app.get('/v1/tickets/:id', (c) => dispatch(c.req.header('authorization')!,
    { kind: 'read', id: c.req.param('id') }));
  app.patch('/v1/tickets/:id', async (c) => dispatch(c.req.header('authorization')!,
    { kind: 'patch', id: c.req.param('id'), body: await c.req.json() }));
  return app;
}
