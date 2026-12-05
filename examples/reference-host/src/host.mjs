// I0 reference host: one route, GET /v1/tickets/:id, on a loopback-only Node HTTP server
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
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { enforceRead } from '@accesskit/enforcement';
import { resourceOf, fieldSourceOf } from './snapshot.mjs';

const ROUTE = /^\/v1\/tickets\/([^/?#]+)$/;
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
 */
export function createHost({ policies, protections, store, directory, log = () => {}, deadlineMs = 5000, metrics }) {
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
    try {
      if (req.url === undefined || req.url.length > MAX_URL) return send(414, { code: 'uri_too_long', correlationId });
      const m = ROUTE.exec(req.url);
      if (m === null) return send(404, { code: 'not_found', correlationId });
      if (req.method !== 'GET') return send(405, { code: 'method_not_allowed', correlationId }, { allow: 'GET' });

      const auth = req.headers.authorization ?? '';
      const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
      const session = token === '' ? undefined : directory.session(token);
      if (session === undefined || session.snapshot === undefined) return send(401, { code: 'unauthenticated', correlationId });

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
      // The epoch of the principal in the session's tenant, from the directory now (undefined: no
      // membership there any more; '' never matches, so the run refreshes and then refuses).
      const epochOf = (principal) => directory.currentAccessEpoch(principal.id, principal.tenantId) ?? '';
      const r = await enforceRead({
        compiled,
        protection,
        resourceId: id,
        principal: session.snapshot,
        expectedAccessEpoch: epochOf(session.snapshot),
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
          const active = policies.get(tenantId);
          if (active === undefined || active.policyRef.digest !== policyRef.digest || active.policyRef.revision !== policyRef.revision) return 'stale';
          if (epochOf(current.snapshot) !== accessEpoch) return 'stale';
          return row !== undefined && resourceOf(row).version === resourceVersion ? true : 'stale';
        },
      });
      log({ correlationId, route: 'GET /v1/tickets/:id', result: r.status, evidence: r.evidence });
      if (r.status === 'deliver') return sendBytes(200, r.response.copyBytes());
      if (r.stage === 'load' && r.reasonCode === 'HOST_ERROR') return send(500, { code: 'internal_error', correlationId });
      if (r.stage === 'load' && r.reasonCode === 'DEADLINE_EXCEEDED') return send(503, { code: 'unavailable', correlationId });
      return notFound();
    } catch (e) {
      log({ correlationId, route: 'GET /v1/tickets/:id', result: 'host_error', error: e instanceof Error ? e.name : 'unknown' });
      return send(500, { code: 'internal_error', correlationId });
    }
  });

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
