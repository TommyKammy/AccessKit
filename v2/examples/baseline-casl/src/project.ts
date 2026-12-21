import { AbilityBuilder, createMongoAbility, subject, type MongoAbility } from '@casl/ability';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { SecurityContext } from '@accesskit/contract';
import type { Hono } from 'hono';
import type { Pool } from 'pg';
import { authorities, canReadRaw, insertAuditOutbox, maskEmail } from './helpers.js';

const billingRestricted = true;
const patch = Type.Object({
  version: Type.Integer({ minimum: 1 }),
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
  billing_code: Type.Optional(Type.String({ pattern: '^[A-Z]{2}-[0-9]{4}$' })),
}, { additionalProperties: false });
const columns = 'id, tenant_id, owner_id, name, contact_email, billing_code, version';
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
type Row = {
  id: string; tenant_id: string; owner_id: string; name: string;
  contact_email: string; billing_code: string; version: number;
};

function projectPolicy(ctx: SecurityContext) {
  const abilities = authorities(ctx).map(({ roles, scopes, delegated }) => {
    const { can, build } = new AbilityBuilder<MongoAbility>(createMongoAbility);
    const manager = roles.includes('manager');
    const visible = manager || roles.includes('agent');
    const filter: Record<string, string> = manager ? { tenant_id: ctx.tenantId } : { tenant_id: ctx.tenantId, owner_id: ctx.principal.id };
    const code = !billingRestricted || (manager && !delegated);
    if (visible && scopes.includes('projects:read')) {
      can('read', 'Project', ['id', 'tenant_id', 'owner_id', 'name', 'version', 'contact_email',
        ...(code ? ['billing_code'] : [])], filter);
    }
    if (visible && scopes.includes('projects:write')) {
      can('update', 'Project', code ? ['name', 'billing_code'] : ['name'], filter);
    }
    return { ability: build(), canList: visible && scopes.includes('projects:read'), manager };
  });
  function permits(row: Row, action: 'read' | 'update', field?: string) {
    return abilities.every(({ ability }) => ability.can(action, subject('Project', row), field));
  }
  const accessed = new Set<string>();
  const redacted = new Set<string>();
  function project(row: Row) {
    const raw = canReadRaw(ctx);
    (raw ? accessed : redacted).add('contact_email');
    const showCode = permits(row, 'read', 'billing_code') && (!billingRestricted || raw);
    if (!showCode) redacted.add('billing_code');
    else if (billingRestricted) accessed.add('billing_code');
    return {
      id: row.id, tenant_id: row.tenant_id, owner_id: row.owner_id, name: row.name, version: row.version,
      contact_email: raw ? row.contact_email : maskEmail(row.contact_email),
      ...(showCode && { billing_code: row.billing_code }),
    };
  }
  return {
    permits, project, accessed, redacted,
    list: abilities.every((a) => a.canList),
    allOwners: abilities.every((a) => a.manager),
  };
}

type Env = { Variables: { secCtx: SecurityContext } };

export function addBaselineProjects(app: Hono<Env>, pool: Pool) {
  app.get('/v1/projects', async (c) => {
    const ctx = c.get('secCtx');
    const policy = projectPolicy(ctx);
    const cursor = c.req.query('cursor');
    const limit = Number(c.req.query('limit') ?? 20);
    if ((cursor !== undefined && !uuid.test(cursor)) || !Number.isInteger(limit) || limit < 1 || limit > 20) {
      return c.json({ code: 'VALIDATION_FAILED' }, 400);
    }
    const { rows } = await pool.query<Row>(
      `SELECT ${columns} FROM projects WHERE tenant_id=$1 AND $2::boolean
       AND ($3::boolean OR owner_id=$4) AND ($5::uuid IS NULL OR id>$5)
       ORDER BY id LIMIT $6`,
      [ctx.tenantId, policy.list, policy.allOwners, ctx.principal.id, cursor ?? null, limit + 1]);
    const page = rows.slice(0, limit);
    if (page.some((row) => !policy.permits(row, 'read'))) return c.json({ code: 'AUTHZ_DENIED' }, 403);
    const items = page.map(policy.project);
    await insertAuditOutbox(pool, {
      ctx, resourceType: 'Project', action: 'project:list', resourceId: null, decision: 'allow',
      reasonTag: 'baseline.list', accessedFields: [...policy.accessed], redactedFields: [...policy.redacted],
    });
    c.header('cache-control', 'no-store');
    return c.json({ items, nextCursor: rows.length > limit ? page.at(-1)!.id : null });
  });

  app.get('/v1/projects/:id', async (c) => {
    const ctx = c.get('secCtx');
    const id = c.req.param('id');
    if (!uuid.test(id)) return c.json({ code: 'VALIDATION_FAILED' }, 400);
    const policy = projectPolicy(ctx);
    const { rows: [row] } = await pool.query<Row>(
      `SELECT ${columns} FROM projects WHERE tenant_id=$1 AND id=$2`, [ctx.tenantId, id]);
    if (!row) return c.json({ code: 'RESOURCE_NOT_FOUND' }, 404);
    const dto = policy.permits(row, 'read') ? policy.project(row) : null;
    await insertAuditOutbox(pool, {
      ctx, resourceType: 'Project', action: 'project:read', resourceId: id, decision: dto ? 'allow' : 'deny',
      reasonTag: 'baseline.read', accessedFields: [...policy.accessed], redactedFields: [...policy.redacted],
    });
    if (!dto) return c.json({ code: 'AUTHZ_DENIED' }, 403);
    c.header('cache-control', 'no-store');
    return c.json(dto);
  });

  app.patch('/v1/projects/:id', async (c) => {
    const ctx = c.get('secCtx');
    const id = c.req.param('id');
    const body: unknown = await c.req.json().catch(() => null);
    if (!uuid.test(id) || !Value.Check(patch, body) || Object.keys(body).length < 2) {
      return c.json({ code: 'VALIDATION_FAILED' }, 400);
    }
    const policy = projectPolicy(ctx);
    const keys = Object.keys(body).filter((key) => key !== 'version');
    const audit = { ctx, resourceType: 'Project' as const, action: 'project:update', resourceId: id };
    const tx = await pool.connect();
    try {
      await tx.query('BEGIN');
      const { rows: [row] } = await tx.query<Row>(
        `SELECT ${columns} FROM projects WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [ctx.tenantId, id]);
      if (!row) {
        await tx.query('ROLLBACK');
        return c.json({ code: 'RESOURCE_NOT_FOUND' }, 404);
      }
      if (keys.some((key) => !policy.permits(row, 'update', key))) {
        await insertAuditOutbox(tx, { ...audit, decision: 'deny', reasonTag: 'baseline.field' });
        await tx.query('COMMIT');
        return c.json({ code: 'AUTHZ_DENIED' }, 403);
      }
      if (row.version !== body.version) {
        await tx.query('ROLLBACK');
        return c.json({ code: 'CONFLICT_VERSION' }, 409);
      }
      const { rows: [updated] } = await tx.query<Row>(
        `UPDATE projects SET name=COALESCE($4,name), billing_code=COALESCE($5,billing_code), version=version+1
         WHERE tenant_id=$1 AND id=$2 AND version=$3 RETURNING ${columns}`,
        [ctx.tenantId, id, body.version, body.name, body.billing_code]);
      if (!updated) {
        await tx.query('ROLLBACK');
        return c.json({ code: 'CONFLICT_VERSION' }, 409);
      }
      if (!policy.permits(updated, 'read')) {
        await tx.query('ROLLBACK');
        return c.json({ code: 'AUTHZ_DENIED' }, 403);
      }
      const dto = policy.project(updated);
      await insertAuditOutbox(tx, {
        ...audit, decision: 'allow', reasonTag: 'baseline.update',
        accessedFields: [...new Set([...policy.accessed, ...keys])], redactedFields: [...policy.redacted],
      });
      await tx.query('COMMIT');
      c.header('cache-control', 'no-store');
      return c.json(dto);
    } catch (error) {
      await tx.query('ROLLBACK');
      throw error;
    } finally {
      tx.release();
    }
  });
}
