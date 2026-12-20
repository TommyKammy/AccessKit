import type { Hono } from 'hono';
import type { Pool, PoolClient } from 'pg';
import type { SecurityContext } from '@accesskit/contract';
import {
  sendEnforcedResponse, type AccessKitEnforcer, type AccessKitHonoEnv, type TransactionRunner,
} from '@accesskit/enforce';
import { ProjectContract, type Project } from './project.contract.js';

export interface ProjectHost {
  pool: Pool;
  enforcer: AccessKitEnforcer<PoolClient>;
}

export const projectId = /^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$/;
const columns = 'id, tenant_id, owner_id, name, contact_email, billing_code, version';

function loadProject(db: Pool | PoolClient, tenant: string, id: string, lock = false) {
  return db.query<Project>(
    `SELECT ${columns} FROM projects WHERE tenant_id=$1 AND id=$2 ${lock ? 'FOR UPDATE' : ''}`,
    [tenant, id]).then(({ rows }) => rows[0] ?? null);
}

export function readProjects(host: ProjectHost, ctx: SecurityContext,
  input: { projectId?: string; limit?: number; cursor?: string }, signal?: AbortSignal) {
  const { projectId: id, cursor } = input;
  const common = { ctx, contract: ProjectContract, signal };
  if (id) {
    return host.enforcer.enforceRead({
      ...common, action: 'project:read', resourceId: id,
      loadRecord: () => loadProject(host.pool, ctx.tenantId, id),
    });
  }
  return host.enforcer.enforceList({
    ...common, action: 'project:list', requestedLimit: input.limit,
    loadPage: async ({ sqlWhere, limit }) => {
      const n = sqlWhere.nextParamIndex;
      const { rows } = await host.pool.query<Project>(
        `SELECT ${columns} FROM projects WHERE (${sqlWhere.sql})
         AND ($${n}::uuid IS NULL OR id>$${n}) ORDER BY id LIMIT $${n + 1}`,
        [...sqlWhere.params, cursor ?? null, limit + 1]);
      return { rows: rows.slice(0, limit), nextCursor: rows.length > limit ? rows[limit - 1]!.id : null };
    },
  });
}

export function addProjects(app: Hono<AccessKitHonoEnv>, host: ProjectHost, txRunner: TransactionRunner<PoolClient>) {
  app.get('/v1/projects', async (c) => {
    const max = ProjectContract.channelDefaults.http.maxItemsPerCall;
    const limit = Number(c.req.query('limit') ?? max);
    const cursor = c.req.query('cursor');
    if ((cursor !== undefined && !projectId.test(cursor)) || !Number.isInteger(limit) || limit < 1 || limit > max) {
      return c.json({ code: 'VALIDATION_FAILED' }, 400);
    }
    return sendEnforcedResponse(c, await readProjects(host, c.get('secCtx'), { cursor, limit }, c.req.raw.signal));
  });
  app.get('/v1/projects/:id', async (c) => {
    const id = c.req.param('id');
    if (!projectId.test(id)) return c.json({ code: 'VALIDATION_FAILED' }, 400);
    return sendEnforcedResponse(c, await readProjects(host, c.get('secCtx'), { projectId: id }, c.req.raw.signal));
  });
  app.patch('/v1/projects/:id', async (c) => {
    const ctx = c.get('secCtx');
    const id = c.req.param('id');
    if (!projectId.test(id)) return c.json({ code: 'VALIDATION_FAILED' }, 400);
    const rawInput: unknown = await c.req.json().catch(() => null);
    return sendEnforcedResponse(c, await host.enforcer.enforceWrite({
      ctx, contract: ProjectContract, resourceId: id, action: 'project:update', txRunner,
      rawInput, signal: c.req.raw.signal,
      loadForUpdate: (tx) => loadProject(tx, ctx.tenantId, id, true),
      applyPatch: async ({ tx, patch, expectedVersion, permittedFields }) => {
        const { rows } = await tx.query<Project>(
          `UPDATE projects SET name=COALESCE($4,name), billing_code=COALESCE($5,billing_code), version=version+1
           WHERE tenant_id=$1 AND id=$2 AND version=$3 RETURNING ${columns}`,
          [ctx.tenantId, id, expectedVersion, permittedFields.includes('name') ? patch.name : null,
            permittedFields.includes('billing_code') ? patch.billing_code : null]);
        return rows[0] ?? null;
      },
    }));
  });
}
