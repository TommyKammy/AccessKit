// I0 reference host: GET /v1/tickets/:id (and, since I1-02, the list GET /v1/tickets) on a loopback-only Node HTTP server
// (contracts/11 §4: "Hono導入前のI0/I1ではNodeの最小loopback hostでも可").
//
// Request flow:
//   1. Bearer session -> cached PrincipalSnapshot of the session's tenant (401 if none). I1-01:
//      principals, memberships, roles and epochs come from the host's SQLite database
//      (directory.mjs); a session is bound to one tenant at login.
//   2. Ticket row by (session tenant, id) in SQL (404 if none: same body as a deny). A row of
//      another tenant is never read, so it is answered exactly like an ID that does not exist (I01).
//   3. ResourceSnapshot from the row (snapshot.mjs); expectedAccessEpoch from the directory now.
//   4-5. enforceRead (@accesskit/enforcement, E1-01) composes the rest in the order of 04 §4:
//      the row is loaded once (snapshot and field values), authorized with the tenant's
//      CompiledPolicy (STALE_CONTEXT: the session's snapshot is refreshed from the directory and
//      decided once more; never answered from the old snapshot), and sealed by protectRead
//      (projection of exactly the allowed fields of the same row, the tenant's protection profile,
//      UTF-8 bytes). The sealed bytes are the whole body, sent as they are. Anything else -> 404
//      (existence and permission are not distinguished, and neither are deny and error), except a
//      host error while loading, before any row is known -> 500, and the deadline passing while
//      loading -> 503. Only the correlation ID goes out; the run's evidence goes to the host log.
//   6. E1-02: each request has one AbortSignal: the client going away, or the deadline
//      (`deadlineMs`, 5 s by default; 04 §6; a timer cleared when the response ends). The final
//      check compares the policy ref, epoch and version the bytes were decided on with the
//      current ones, and the session: a changed epoch
//      or version is 'stale' (the bytes are discarded and the read runs once more on a refreshed
//      session and a new row; 03 §2), a closed session withholds the answer.
//   7. E1-03: the host log is the run's evidence as enforceRead made it (no body, field value,
//      attribute value, host error or ID of a tenant, principal or resource), with the
//      correlation ID. The optional `metrics` port gets the run's counters (ADR-018); it cannot
//      change the answer.
//
// I1-02: GET /v1/tickets?limit=N (1-100, default 20; no other query) lists the session's visible
// tickets in ID order (ADR-007, ADR-038; 03 §5; INV-12):
//   1. planAccess (@accesskit/core) gives the plan of the session's principal for the read profile's
//      action; STALE_CONTEXT refreshes the session's snapshot once and plans again. A plan that is
//      not ok (deny or error) is an empty page, its reason only in the log.
//   2. The store applies the plan in SQL before ORDER BY and LIMIT (plan-sql.mjs): rows outside it
//      take no place in the page; no total count is returned (03 §5).
//   3. Each listed ID is read exactly like GET /v1/tickets/:id (enforceRead: load, authorize,
//      protect, final check). The plan never replaces the per-row decision, which also decides each
//      row's fields. If any row is not delivered, the whole page is refused (503): a row the plan
//      listed but authorize refused is an inconsistency (logged), and no partial page goes out.
//   4. Before the answer, every row of the page is read again and must still be at the version it
//      was authorized at, and the session, the policy and the epoch must still be those of the plan
//      (03 §4, INV-11; PR #20 review); if not, the page is made once more from step 1, then refused
//      (503).
//   5. The body is {"items":[...]} around the rows' sealed bytes, each exactly as enforceRead sealed
//      it, at most 1 MiB in all (04 §5; larger: 503). Cursors are I1-03.
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { planAccess } from '@accesskit/core';
import { enforceRead } from '@accesskit/enforcement';
import { resourceOf, fieldSourceOf } from './snapshot.mjs';

const ROUTE = /^\/v1\/tickets\/([^/?#]+)$/;
const LIST = /^\/v1\/tickets(?:\?(.*))?$/;
const LIMIT = /^limit=([1-9][0-9]?|100)$/;
const DEFAULT_LIMIT = 20;
const MAX_PAGE_BYTES = 1024 * 1024; // 04 §5: output JSON wire 1 MiB
const PAGE_OPEN = Buffer.from('{"items":[');
const PAGE_SEP = Buffer.from(',');
const PAGE_CLOSE = Buffer.from(']}');
const OPAQUE = /^[\x21-\x7e]{1,256}$/; // contracts/11 §1.1: ID-like values are visible ASCII, 1-256
const MAX_URL = 2048;

/**
 * @param {object} deps
 * @param {Map<string, import('@accesskit/core').CompiledPolicy>} deps.policies tenantId -> compiled
 * @param {Map<string, import('@accesskit/protector-json').CompiledProtection>} deps.protections tenantId -> read profile
 * @param {ReturnType<typeof import('./db.mjs').openTicketStore>} deps.store
 * @param {ReturnType<typeof import('./directory.mjs').createDirectory>} deps.directory
 * @param {(entry: object) => void} [deps.log] structured host log (no request values)
 * @param {number} [deps.deadlineMs] the deadline of one request (E1-02)
 * @param {import('@accesskit/enforcement').MetricsPort} [deps.metrics] operational counters (E1-03, ADR-018)
 * @param {number} [deps.maxPageBytes] the largest list page body (I1-02; 1 MiB, 04 §5; smaller only in tests)
 */
export function createHost({ policies, protections, store, directory, log = () => {}, deadlineMs = 5000, metrics, maxPageBytes = MAX_PAGE_BYTES }) {
  const server = createServer(async (req, res) => {
    const correlationId = randomUUID();
    // The request's signal: the client went away before the response was sent, or the deadline
    // (a TimeoutError reason). The deadline's timer is cleared when the response ends, so a finished
    // request keeps no timer or signal alive until its deadline (E1-04).
    const request = new AbortController();
    const deadline = setTimeout(() => request.abort(new DOMException('The request deadline passed', 'TimeoutError')), deadlineMs);
    res.once('close', () => {
      clearTimeout(deadline);
      if (!res.writableFinished) request.abort();
    });
    const signal = request.signal;
    const send = (status, body, headers = {}) => sendBytes(status, Buffer.from(JSON.stringify(body)), headers);
    // The only writer: the body is exactly these bytes (sealed ones for a 200), nothing added.
    const sendBytes = (status, bytes, headers = {}) => {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': bytes.length,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...headers,
      });
      res.end(bytes);
    };
    const notFound = () => send(404, { code: 'not_found', correlationId });
    let route = 'GET /v1/tickets/:id';
    try {
      if (req.url === undefined || req.url.length > MAX_URL) return send(414, { code: 'uri_too_long', correlationId });
      const m = ROUTE.exec(req.url);
      const list = m === null ? LIST.exec(req.url) : null;
      if (m === null && list === null) return send(404, { code: 'not_found', correlationId });
      if (req.method !== 'GET') return send(405, { code: 'method_not_allowed', correlationId }, { allow: 'GET' });

      const auth = req.headers.authorization ?? '';
      const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
      const session = token === '' ? undefined : directory.session(token);
      if (session === undefined || session.snapshot === undefined) return send(401, { code: 'unauthenticated', correlationId });

      if (list !== null) {
        route = 'GET /v1/tickets';
        return await listTickets(list[1], token, session, signal, correlationId, send, sendBytes, notFound);
      }

      let id;
      try {
        id = decodeURIComponent(m[1]);
      } catch {
        return notFound();
      }
      if (!OPAQUE.test(id)) return notFound();

      const tenantId = session.snapshot.tenantId;
      const compiled = policies.get(tenantId);
      const protection = protections.get(tenantId);
      if (compiled === undefined || protection === undefined) {
        log({ correlationId, route: 'GET /v1/tickets/:id', result: 'no_policy' });
        return notFound();
      }
      const r = await readTicket({ id, token, tenantId, compiled, protection, principal: session.snapshot, signal });
      log({ correlationId, route: 'GET /v1/tickets/:id', result: r.status, evidence: r.evidence });
      if (r.status === 'deliver') return sendBytes(200, r.response.copyBytes());
      if (r.stage === 'load' && r.reasonCode === 'HOST_ERROR') return send(500, { code: 'internal_error', correlationId });
      if (r.stage === 'load' && r.reasonCode === 'DEADLINE_EXCEEDED') return send(503, { code: 'unavailable', correlationId });
      return notFound();
    } catch (e) {
      log({ correlationId, route, result: 'host_error', error: e instanceof Error ? e.name : 'unknown' });
      return send(500, { code: 'internal_error', correlationId });
    }
  });

  // The epoch of the principal in the session's tenant, from the directory now (undefined: no
  // membership there any more; '' never matches, so the run refreshes and then refuses).
  const epochOf = (principal) => directory.currentAccessEpoch(principal.id, principal.tenantId) ?? '';
  const samePolicy = (tenantId, policyRef) => {
    const active = policies.get(tenantId);
    return active !== undefined && active.policyRef.digest === policyRef.digest && active.policyRef.revision === policyRef.revision;
  };

  /** One protected read of one ticket (E1-01, E1-02): the same for GET /v1/tickets/:id and each list row. */
  function readTicket({ id, token, tenantId, compiled, protection, principal, signal }) {
    return enforceRead({
      compiled,
      protection,
      resourceId: id,
      principal,
      expectedAccessEpoch: epochOf(principal),
      signal,
      metrics,
      // The SQL lookup is tenant-scoped; the snapshot and the field values come from this one row.
      load: async () => {
        const row = await store.find(tenantId, id);
        return row === undefined ? undefined : { resource: resourceOf(row), values: fieldSourceOf(row).values };
      },
      refreshPrincipal: () => {
        const fresh = directory.refreshSession(token);
        return fresh === undefined ? undefined : { principal: fresh, expectedAccessEpoch: epochOf(fresh) };
      },
      // 03 §2: just before the answer, the decision's epoch and version against the current ones.
      // The row is read first; the session, policy and epoch after it, with no await between
      // them and the verdict (a revocation during the lookup is seen).
      finalCheck: async ({ policyRef, accessEpoch, resourceVersion }) => {
        const row = await store.find(tenantId, id);
        const current = directory.session(token);
        if (current === undefined || current.snapshot === undefined) return false;
        if (!samePolicy(tenantId, policyRef)) return 'stale';
        if (epochOf(current.snapshot) !== accessEpoch) return 'stale';
        return row !== undefined && resourceOf(row).version === resourceVersion ? true : 'stale';
      },
    });
  }

  /** I1-02: GET /v1/tickets?limit=N (see the header). */
  async function listTickets(query, token, session, signal, correlationId, send, sendBytes, notFound) {
    const route = 'GET /v1/tickets';
    let limit = DEFAULT_LIMIT;
    if (query !== undefined) {
      const q = LIMIT.exec(query);
      if (q === null) return send(400, { code: 'bad_request', correlationId });
      limit = Number(q[1]);
    }
    const tenantId = session.snapshot.tenantId;
    const emptyPage = () => sendBytes(200, Buffer.concat([PAGE_OPEN, PAGE_CLOSE]));
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = directory.session(token);
      if (current === undefined || current.snapshot === undefined) return send(401, { code: 'unauthenticated', correlationId });
      let principal = current.snapshot;
      const compiled = policies.get(tenantId);
      const protection = protections.get(tenantId);
      if (compiled === undefined || protection === undefined) {
        log({ correlationId, route, result: 'no_policy' });
        return notFound();
      }
      let plan = planAccess(compiled, principal, protection.resourceType, protection.action, epochOf(principal));
      if (plan.status !== 'ok' && plan.reasonCode === 'STALE_CONTEXT') {
        // The session's snapshot is older than the directory: refreshed once, as enforceRead does.
        principal = directory.refreshSession(token);
        if (principal === undefined) return send(401, { code: 'unauthenticated', correlationId });
        plan = planAccess(compiled, principal, protection.resourceType, protection.action, epochOf(principal));
      }
      if (plan.status !== 'ok') {
        log({ correlationId, route, result: 'empty', plan: { status: plan.status, reasonCode: plan.reasonCode } });
        return emptyPage();
      }
      const listed = store.listIds(plan, limit);
      if (listed.status !== 'ok') {
        log({ correlationId, route, result: 'unsupported', reason: listed.reason });
        return notFound();
      }
      const items = [];
      const versions = []; // the resource version each delivered row was authorized and sealed at
      let bytes = PAGE_OPEN.length + PAGE_CLOSE.length;
      for (const [index, id] of listed.ids.entries()) {
        const r = await readTicket({ id, token, tenantId, compiled, protection, principal, signal });
        if (r.status !== 'deliver') {
          // Positions only, never IDs (INV-14).
          log({ correlationId, route, result: 'page_refused', row: index, rows: listed.ids.length, evidence: r.evidence });
          return send(503, { code: 'unavailable', correlationId });
        }
        const item = r.response.copyBytes();
        bytes += item.length + (items.length > 0 ? PAGE_SEP.length : 0);
        if (bytes > maxPageBytes) {
          log({ correlationId, route, result: 'page_too_large', rows: listed.ids.length });
          return send(503, { code: 'unavailable', correlationId });
        }
        items.push(item);
        versions.push(r.evidence.decision.resourceVersion);
      }
      // 4. The page's final check (03 §4, INV-11): every buffered row is read again and must still be
      //    at the version it was authorized at (a row changed while a later one was read is not sent
      //    on its old decision); then the session, the policy and the epoch must be the plan's. The
      //    rows are read first, the rest after them with no await between them and the verdict.
      const reread = [];
      for (const id of listed.ids) reread.push(await store.find(tenantId, id));
      const now = directory.session(token);
      if (now === undefined || now.snapshot === undefined) return send(401, { code: 'unauthenticated', correlationId });
      const rowsUnchanged = reread.every((row, i) => row !== undefined && resourceOf(row).version === versions[i]);
      if (!rowsUnchanged || !samePolicy(tenantId, plan.policyRef) || epochOf(now.snapshot) !== plan.accessEpoch) {
        if (attempt === 0) continue;
        log({ correlationId, route, result: 'page_refused', reason: 'stale' });
        return send(503, { code: 'unavailable', correlationId });
      }
      if (signal.aborted) return send(503, { code: 'unavailable', correlationId });
      log({ correlationId, route, result: 'deliver', rows: items.length, retried: attempt > 0 });
      const parts = [PAGE_OPEN];
      items.forEach((item, i) => parts.push(...(i > 0 ? [PAGE_SEP, item] : [item])));
      parts.push(PAGE_CLOSE);
      return sendBytes(200, Buffer.concat(parts));
    }
    log({ correlationId, route, result: 'page_refused', reason: 'stale' });
    return send(503, { code: 'unavailable', correlationId });
  }

  return {
    server,
    /** Listens on the IPv4 loopback address only, on a free port. Resolves to the base URL. */
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const { address, port } = server.address();
          resolve(`http://${address}:${port}`);
        });
      }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
