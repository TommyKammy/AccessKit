// Benchmark-only, loopback Ticket subset. Raw CASL decisions and explicit projection.
// Share the verifier, mandatory scanners, cursor persistence and durable transaction
// with the reference host. No AccessKit authorization, enforcement or Facade routes.
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { app, fromPackage, host, ticketReadContract } from './candidate.mjs';

const { createMongoAbility, subject } = fromPackage('packages/provider-casl')('@casl/ability');
const { getRequestListener } = app('@hono/node-server');
const { withAuthzContext } = app('@accesskit-js/plan-kysely');
const { issueCursor, findCursor } = app('@accesskit-js/plan-kysely/cursor');
const { parseStrictJson } = app('@accesskit-js/gateway/json');
const { pgOperations } = await host('src/ticket-detail/pg-operations.mjs');
const { fingerprintOf, receiptOf } = await host('src/operation.mjs');
const { ticketRulesHold, auditEventOf } = await host('src/write.mjs');
const { dlpScanners } = await host('src/dlp.mjs');
const { sha256 } = await host('src/policy.mjs');

class Refusal extends Error {
  constructor(status) { super(); this.status = status; }
}
function requireThat(condition, status = 503) {
  if (!condition) throw new Refusal(status);
}
const columns = ['tenant_id','id','version','owner_id','assignee_id','restricted','title','status'];
const epoch = r => 't' + r.policy_epoch + '.p' + r.epoch;
const tenant = (db, tid, fn) => withAuthzContext(db, { 'accesskit.tenant_id': tid }, fn);
const revoked = async (tx, ref) => !!await tx.selectFrom('revoked_credentials')
  .select('credential_ref').where('credential_ref', '=', ref).executeTakeFirst();
const readPrincipal = (tx, id, tid) => tx.selectFrom('ticket_readers as r')
  .innerJoin('ticket_policy as p', 'r.tenant_id', 'p.tenant_id')
  .selectAll('r').select(['p.policy_epoch','p.policy_digest','p.catalog_digest','p.contract_version'])
  .where('r.principal_id', '=', id).where('r.tenant_id', '=', tid).executeTakeFirst();
function lookup(tx, p, id, lock = false) {
  const q = tx.selectFrom('tickets').select(columns).where('tenant_id', '=', p.tenantId).where('id', '=', id);
  return (lock ? q.forUpdate() : q).executeTakeFirst();
}

export async function caslHost({ db, identity, bindings, provider }) {
  const { compiled, def } = ticketReadContract();
  const { policyRef, catalogRef } = compiled;
  const filterKey = JSON.stringify([def.version, catalogRef.digest, catalogRef.revision, 'http', null]);
  const profile = side => resolve('examples/reference-host/config/ticket-' + side + '.dlp.json');
  const scans = dlpScanners({ input: profile('input'), output: profile('output') });
  const eligible = (r, p) => r && r.active && r.member && r.kind === 'human' && r.read_scope &&
    r.roles.includes('agent') && p.tenantId === compiled.tenantId && epoch(r) === p.accessEpoch &&
    r.catalog_digest === catalogRef.digest && r.policy_digest === policyRef.digest && r.contract_version === def.version;
  async function audit(tx, ctx, status, operation) {
    const { principal: p } = ctx;
    const result = await tx.insertInto('ticket_decisions').values({
      correlation_id: ctx.correlationId, tenant_id: p.tenantId, principal_id: p.id, access_epoch: p.accessEpoch,
      operation, resource_id: ctx.id ?? null, resource_version: ctx.version ?? null,
      policy_digest: policyRef.digest, contract_version: def.version,
      decision: status === 200 ? 'allow' : status >= 500 ? 'error' : 'deny',
    }).executeTakeFirst();
    requireThat(result.numInsertedOrUpdatedRows === 1n);
  }
  const ops = await pgOperations({ db, tenant, lookup, revoked, readPrincipal, eligible, audit, loaded: r => r,
    model: { policies: 'ticket_policy', readers: 'ticket_readers', resource: { table: 'tickets' },
      allowedFields: r => r.write_title ? ['title'] : [] } });

  async function handle(req, correlationId) {
    const token = /^Bearer ([^ ]+)$/.exec(req.headers.get('authorization'))?.[1];
    requireThat(token, 401);
    const signal = AbortSignal.any([req.signal, AbortSignal.timeout(5000)]);
    const auth = await identity.verify(token, identity.now(), signal);
    requireThat(auth.status === 'verified', 401);
    const claims = parseStrictJson(Buffer.from(token.split('.')[1], 'base64url'), { maxDepth: 16, maxNodes: 1000 }).value;
    requireThat(Number.isSafeInteger(claims?.exp) && !Object.hasOwn(claims, 'act') &&
      (!Object.hasOwn(claims, 'ak_ch') || (Array.isArray(claims.ak_ch) && claims.ak_ch.includes('http'))), 401);
    const valid = () => requireThat(!signal.aborted && Date.now() < claims.exp * 1000);
    const credential = sha256(token.slice(0, token.lastIndexOf('.')));
    requireThat(!await revoked(db, credential), 401);
    const binding = bindings.find(b => Object.entries(b.verified).every(([k,v]) => auth[k] === v));
    requireThat(binding, 401);
    const { tenantId, principalId: id } = binding;
    const run = fn => tenant(db, tenantId, fn);
    const grants = tx => readPrincipal(tx, id, tenantId);
    const reader = await run(grants);
    requireThat(reader, 401);
    const p = { tenantId, id, accessEpoch: epoch(reader) };
    const ctx = { principal: p, correlationId };
    const ability = createMongoAbility([
      { action: 'read', subject: 'Ticket', fields: ['id','title','status'], conditions: { assignee_id: id, tenant_id: tenantId, restricted: false } },
      { action: 'update', subject: 'Ticket', fields: ['title','status'], conditions: { assignee_id: id, tenant_id: tenantId, restricted: false } },
    ]);
    const can = (row, action, field) => row && ability.can(action, subject('Ticket', { ...row }), field);
    async function fresh(tx) {
      valid();
      requireThat(!await revoked(tx, credential), 401);
      requireThat(eligible(await grants(tx), p), 403);
    }
    async function scan(text, side) {
      const r = await scans[side].scan(text, { signal });
      requireThat(r.status === 'allow' && r.text === text && !r.evidence.skipped.length);
    }
    async function project(row) {
      requireThat(ticketRulesHold(row) && ['id','title','status'].every(f => can(row, 'read', f)), 404);
      await scan(row.title, 'output');
      const start = performance.now();
      const result = await provider.anonymizeText(row.title, AbortSignal.any([signal, AbortSignal.timeout(300)]));
      requireThat(performance.now() - start < 300 && result.ok);
      requireThat(result.value.entitiesDetected === 0 && result.value.anonymizedText === row.title, 404);
      valid();
      return { id: row.id, title: row.title, status: row.status };
    }
    const url = new URL(req.url);
    const query = url.searchParams;
    const reply = (data, version) => Response.json(data, { headers: {
      'cache-control': 'no-store', ...(version ? { etag: '"' + version + '"' } : {}),
    } });
    if (req.method === 'GET' && url.pathname === '/v1/tickets') {
      requireThat([...query.keys()].every(k => ['limit','cursor'].includes(k) && query.getAll(k).length === 1), 400);
      const limit = Number(query.get('limit'));
      requireThat(Number.isInteger(limit) && limit > 0 && limit <= 50, 400);
      const scope = { tenantId, principalId: id, subjectType: 'Ticket', action: 'read',
        policyDigest: policyRef.digest, policyRevision: policyRef.revision, accessEpoch: p.accessEpoch, filterKey, sort: 'id' };
      const position = async (tx, handle) => {
        const cursor = await findCursor(tx, handle);
        requireThat(cursor && !cursor.expired && Object.entries(scope).every(([k,v]) => cursor[k] === v), 400);
        return cursor.position;
      };
      async function page(tx) {
        let q = tx.selectFrom('tickets').select(columns).where('tenant_id', '=', tenantId)
          .where('assignee_id', '=', id).where('restricted', '=', false);
        if (query.has('cursor')) q = q.where('id', '>', await position(tx, query.get('cursor')));
        return q.orderBy('id').limit(limit + 1).execute();
      }
      const rows = await run(async tx => { await fresh(tx); return page(tx); });
      const items = [];
      for (const row of rows.slice(0, limit)) items.push(await project(row));
      const nextCursor = await run(async tx => {
        await fresh(tx);
        requireThat(isDeepStrictEqual(rows, await page(tx)));
        const last = items.at(-1)?.id;
        const cursor = rows.length > limit ? await issueCursor(tx, { ...scope, position: last }, { ttlMs: 300000 }) : undefined;
        await audit(tx, ctx, 200, 'list');
        if (cursor) requireThat(await position(tx, cursor) === last);
        requireThat(isDeepStrictEqual(rows, await page(tx)));
        await fresh(tx);
        valid();
        return cursor;
      });
      return reply({ items, nextCursor });
    }

    const key = /^\/v1\/tickets\/([a-z0-9-]+)$/.exec(url.pathname)?.[1];
    requireThat(key && !url.search, 404);
    ctx.id = key;
    const current = async (tx, row) => {
      await fresh(tx);
      requireThat(isDeepStrictEqual(row, await lookup(tx, p, key)));
    };
    if (req.method === 'GET') {
      const row = await run(async tx => { await fresh(tx); return lookup(tx, p, key); });
      ctx.version = row && String(row.version);
      if (!can(row, 'read', 'id')) {
        await run(tx => audit(tx, ctx, 404, 'read'));
        throw new Refusal(404);
      }
      await run(tx => current(tx, row));
      const item = await project(row);
      await run(tx => current(tx, row));
      await run(async tx => {
        await current(tx, row);
        await audit(tx, ctx, 200, 'read');
        await current(tx, row);
      });
      await run(tx => current(tx, row));
      valid();
      return reply(item, row.version);
    }
    requireThat(req.method === 'PATCH' && req.headers.get('content-type') === 'application/json', 400);
    const body = parseStrictJson(new Uint8Array(await req.arrayBuffer()), { maxDepth: 16, maxNodes: 1000 }).value;
    requireThat(body && Object.keys(body).sort().join() === 'expectedVersion,operationId,patch' &&
      typeof body.operationId === 'string' && /^[a-z0-9-]{1,64}$/.test(body.operationId) &&
      typeof body.expectedVersion === 'string' && /^[1-9][0-9]*$/.test(body.expectedVersion) &&
      body.patch && Object.keys(body.patch).join() === 'title' && typeof body.patch.title === 'string', 400);
    const { operationId, patch, expectedVersion } = body;
    const purpose = 'ticket.update';
    const fingerprint = fingerprintOf(purpose, key, expectedVersion, patch);
    requireThat(await ops.visible(p, credential), 404);
    requireThat(!await ops.lookup(p, operationId), 409);
    requireThat(await ops.writable(p, credential), 404);
    const prior = await run(async tx => { await fresh(tx); return lookup(tx, p, key); });
    requireThat(can(prior, 'update', 'title'), 404);
    await scan(patch.title, 'input');
    await run(tx => current(tx, prior));
    const saved = await ops.transaction(p, key, credential, async tx => {
      requireThat(!await tx.lookup(operationId), 409);
      const held = await tx.lock();
      requireThat(held?.allowedFields.includes('title') && can(held.before, 'update', 'title'), 404);
      requireThat(String(held.before.version) === expectedVersion && isDeepStrictEqual(prior, held.before), 409);
      const intended = { ...prior, ...patch, version: prior.version + 1 };
      requireThat(ticketRulesHold(intended), 400);
      const { row } = await tx.apply(prior, patch);
      requireThat(isDeepStrictEqual(row, intended));
      const item = await project(row);
      const eventId = crypto.randomUUID(), occurredAt = new Date().toISOString();
      const resourceVersion = String(row.version);
      const event = auditEventOf({ eventId, occurredAt, decisionId: correlationId, operationId, purpose,
        resourceVersion, changedFields: ['title'], evidence: { tenantId, principalId: id, principalKind: 'human',
          resourceType: 'Ticket', resourceId: key, policyRef, action: 'update', outcome: 'allow' } });
      const record = { tenant_id: tenantId, principal_id: id, operation_id: operationId, purpose, fingerprint,
        status: 'committed', resource_type: 'Ticket', resource_id: key, resource_version: resourceVersion,
        committed_at: occurredAt, event_id: eventId };
      await tx.save({ event, row: record });
      requireThat(await tx.confirm(row));
      return { row, receipt: receiptOf(record), item };
    }, { checkRequest: valid, beforeCommit: valid });
    await run(tx => current(tx, saved.row));
    requireThat(await ops.visible(p, credential));
    await run(tx => current(tx, saved.row));
    valid();
    return reply({ item: saved.item, receipt: saved.receipt }, saved.row.version);
  }

  const server = createServer(getRequestListener(async req => {
    const correlationId = crypto.randomUUID();
    try { return await handle(req, correlationId); }
    catch (err) {
      const status = err instanceof Refusal ? err.status : 503;
      return Response.json({ correlationId, code: status === 404 ? 'not_found' : status === 401 ? 'unauthenticated' : 'unavailable' },
        { status, headers: { 'cache-control': 'no-store' } });
    }
  }));
  return {
    listen: () => new Promise((ok, fail) => {
      server.once('error', fail);
      server.listen(0, '127.0.0.1', () => ok('http://127.0.0.1:' + server.address().port));
    }),
    close: () => new Promise(resolve => server.close(resolve)),
  };
}
