import { AbilityBuilder, createMongoAbility, subject, type MongoAbility } from '@casl/ability';
import { permittedFieldsOf } from '@casl/ability/extra';
import type { Result, SecurityContext } from '@accesskit/contract';
import type { Queryable, TicketCommentRow, TicketRow } from './db.js';

export type TicketActions = 'read' | 'update';
export type TicketSubjects = 'Ticket' | (Partial<TicketRow> & { __caslSubjectType__?: 'Ticket' });
export type AppAbility = MongoAbility<[TicketActions, TicketSubjects]>;

export const ticketRestricted: (keyof TicketRow)[] = ['internal_note'];

export function authorities(ctx: SecurityContext) {
  const { principal, actor } = ctx;
  const direct = { roles: principal.roles, scopes: principal.scopes, delegated: false };
  if (!actor) return [direct];
  return [direct, {
    roles: principal.roles.filter((r) => actor.allowedRoles.includes(r)),
    scopes: principal.scopes.filter((s) => actor.allowedScopes.includes(s)),
    delegated: true,
  }];
}

export function canReadRaw(ctx: SecurityContext) {
  return !ctx.actor && ctx.principal.roles.includes('manager') && ctx.principal.scopes.includes('pii:read_raw');
}

export const ALL_TICKET_FIELDS = [
  'id',
  'tenant_id',
  'assignee_id',
  'status',
  'priority',
  'title',
  'description',
  'customer_email',
  ...ticketRestricted,
  'version',
] as const;

export function buildTicketAbility(ctx: SecurityContext): AppAbility[] {
  return authorities(ctx).map(({ roles, scopes, delegated }) => {
    const { can, build } = new AbilityBuilder<AppAbility>(createMongoAbility);
    const tenant = { tenant_id: ctx.tenantId };
    const assigned = { ...tenant, assignee_id: ctx.principal.id };
    const ordinary = ALL_TICKET_FIELDS.filter((f) => !ticketRestricted.includes(f));
    if (roles.includes('manager')) {
      if (scopes.includes('tickets:read')) can('read', 'Ticket', delegated ? ordinary : [...ALL_TICKET_FIELDS], tenant);
      if (scopes.includes('tickets:write')) {
        can('update', 'Ticket', ['assignee_id', 'status', 'priority', 'title', 'description',
          ...(delegated ? [] : ticketRestricted)], tenant);
      }
    }
    if (roles.includes('agent')) {
      if (scopes.includes('tickets:read')) can('read', 'Ticket', ordinary, assigned);
      if (scopes.includes('tickets:write')) can('update', 'Ticket', ['status', 'title'], assigned);
    }
    return build();
  });
}

const ALLOWED_SQL_COLUMNS = new Set(['tenant_id', 'assignee_id', 'status', 'priority']);

export function caslReadRulesToSql(
  ability: AppAbility,
  startParamIndex: number,
): { sql: string; params: unknown[] } {
  const rules = ability.rulesFor('read', 'Ticket');
  if (rules.length === 0) return { sql: 'FALSE', params: [] };
  if (rules.some((r) => r.inverted)) return { sql: 'FALSE', params: [] };

  const params: unknown[] = [];
  const orClauses: string[] = [];

  for (const rule of rules) {
    const cond = rule.conditions as Record<string, unknown> | undefined;
    if (!cond || Object.keys(cond).length === 0) return { sql: 'FALSE', params: [] };
    const andParts: string[] = [];
    for (const [col, val] of Object.entries(cond)) {
      if (!ALLOWED_SQL_COLUMNS.has(col) || typeof val !== 'string') {
        return { sql: 'FALSE', params: [] };
      }
      params.push(val);
      andParts.push(`${col} = $${startParamIndex + params.length - 1}`);
    }
    orClauses.push(`(${andParts.join(' AND ')})`);
  }

  return { sql: `(${orClauses.join(' OR ')})`, params };
}

export function maskEmail(email: string): string {
  email = email.trim();
  const at = email.indexOf('@');
  if (at <= 1 || at === email.length - 1) return '***';
  return `${email[0]}***${email.slice(at)}`;
}

export function projectAndMaskTicket(
  abilities: AppAbility[],
  ctx: SecurityContext,
  row: TicketRow,
  comments: TicketCommentRow[],
): { dto: Record<string, unknown>; accessedFields: string[]; redactedFields: string[] } {
  const target = subject('Ticket', row);
  const permissions = abilities.map((ability) => permittedFieldsOf(ability, 'read', target, {
    fieldsFrom: (rule) => rule.fields ?? [...ALL_TICKET_FIELDS],
  }));
  const raw = canReadRaw(ctx);
  const dto: Record<string, unknown> = {};
  const accessedFields: string[] = [];
  const redactedFields: string[] = [];

  for (const field of ALL_TICKET_FIELDS) {
    if (!permissions.every((fields) => fields.includes(field)) || (!raw && ticketRestricted.includes(field))) {
      redactedFields.push(field);
      continue;
    }

    if (field === 'customer_email' && !raw) {
      dto[field] = maskEmail(row[field]);
      redactedFields.push('customer_email');
    } else {
      dto[field] = row[field];
      if (field === 'customer_email' || (ticketRestricted.includes(field) && row[field] != null)) {
        accessedFields.push(field);
      }
    }
  }

  const visibleComments = raw ? comments : comments.filter((c) => !c.is_internal);
  if (visibleComments.length !== comments.length) {
    redactedFields.push('comments[filtered]');
  }

  dto.comments = visibleComments.map((c) => ({
    id: c.id,
    author_id: c.author_id,
    is_internal: c.is_internal,
    body: c.body,
    created_at: c.created_at.toISOString(),
  }));

  return { dto, accessedFields, redactedFields };
}

export interface DlpClient {
  anonymizeText(text: string, signal: AbortSignal): Promise<Result<{ anonymizedText: string; entitiesDetected: number }>>;
}

export async function protectText(client: DlpClient, items: ReturnType<typeof projectAndMaskTicket>[],
  ctx: SecurityContext, request: AbortSignal) {
  if (canReadRaw(ctx)) return false;
  const signal = AbortSignal.any([request, AbortSignal.timeout(300)]);
  type Replacement = { anonymizedText: string; entitiesDetected: number };
  const pending = new Map<string, ((result: Replacement) => void)[]>();
  for (const { dto, redactedFields } of items) {
    function add(row: Record<string, unknown>, key: string, path: string) {
      const text = row[key];
      if (typeof text !== 'string' || !text.trim()) return;
      const writes = pending.get(text) ?? [];
      writes.push((result) => {
        row[key] = result.anonymizedText;
        if (result.entitiesDetected > 0 && !redactedFields.includes(path)) redactedFields.push(path);
      });
      pending.set(text, writes);
    }
    add(dto, 'description', 'description[dlp]');
    for (const comment of dto.comments as Record<string, unknown>[]) add(comment, 'body', 'comments[].body[dlp]');
  }
  const queue = pending.entries();
  async function worker() {
    for (const [text, writes] of queue) {
      const res = await client.anonymizeText(text, signal);
      if (signal.aborted || !res.ok) throw new Error('DLP unavailable');
      for (const write of writes) write(res.value);
    }
  }
  signal.throwIfAborted();
  await Promise.race([
    Promise.all(Array.from({ length: Math.min(6, pending.size) }, worker)),
    new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
  ]);
  signal.throwIfAborted();
  return pending.size > 0;
}

export async function insertAuditOutbox(
  db: Queryable,
  input: {
    ctx: SecurityContext;
    action: string;
    resourceType?: 'Project' | 'Ticket';
    dlpApplied?: boolean;
    resourceId: string | null;
    decision: 'allow' | 'deny';
    reasonTag: string;
    accessedFields?: string[];
    redactedFields?: string[];
  },
): Promise<void> {
  const { ctx } = input;
  const result = await db.query(
    `INSERT INTO audit_outbox (
       tenant_id, correlation_id, principal_id, principal_kind,
       actor_id, actor_kind, channel, action, resource_type, resource_id,
       policy_version, decision, reason_tag, accessed_fields, redacted_fields, dlp_applied
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING 1`,
    [
      ctx.tenantId,
      ctx.correlationId,
      ctx.principal.id,
      ctx.principal.kind,
      ctx.actor?.id ?? null,
      ctx.actor?.kind ?? null,
      ctx.channel,
      input.action,
      input.resourceType ?? 'Ticket',
      input.resourceId,
      ctx.policyVersion,
      input.decision,
      input.reasonTag,
      input.accessedFields ?? [],
      input.redactedFields ?? [],
      input.dlpApplied ?? false,
    ],
  );
  if (result.rowCount !== 1) throw new Error('Audit unavailable');
}

export function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ t: createdAt, id }), 'utf8').toString('base64url');
}

export function decodeCursor(raw: string): { createdAt: string; id: string } | null {
  if (!raw || raw.length > 256) return null;
  try {
    const { t, id } = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (typeof t !== 'string' || typeof id !== 'string') return null;
    // JS also accepts year zero and signed extended years outside our PostgreSQL cursor format.
    if (!/^\d{4}-/.test(t) || t.startsWith('0000-')) return null;
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) return null;
    const millis = t.replace(/(\.\d{3})\d{3}Z$/, '$1Z');
    if (new Date(millis).toISOString() !== millis || encodeCursor(t, id) !== raw) return null;
    return { createdAt: t, id };
  } catch {
    return null;
  }
}
