// I0 reference host: one route, GET /v1/tickets/:id, on a loopback-only Node HTTP server
// (contracts/11 §4: "Hono導入前のI0/I1ではNodeの最小loopback hostでも可").
//
// Request flow:
//   1. Bearer session -> cached PrincipalSnapshot (401 if none).
//   2. Ticket row by (session tenant, id) in SQL (404 if none: same body as a deny).
//   3. ResourceSnapshot from the row (snapshot.mjs); expectedAccessEpoch from the directory now.
//   4. authorize with the tenant's CompiledPolicy. STALE_CONTEXT: refresh the session's snapshot
//      from the directory and decide once more; never answer from the old snapshot.
//   5. allow -> protectRead (@accesskit/protector-json, D1-01/D1-02): projection of exactly the
//      allowed fields from the same row the decision was made on, the tenant's protection profile
//      (remove / mask / block), and sealed UTF-8 bytes. Those bytes are the whole body, sent as
//      they are. Anything else, a failed or blocked protection included -> 404 (existence and
//      permission are not distinguished, and neither are deny and error). Only the correlation ID
//      goes out; outcome, reason code and protection result go to the host log, without request
//      values.
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { authorize } from '@accesskit/core';
import { protectRead } from '@accesskit/protector-json';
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
 */
export function createHost({ policies, protections, store, directory, log = () => {} }) {
  const server = createServer((req, res) => {
    const correlationId = randomUUID();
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

      const compiled = policies.get(session.snapshot.tenantId);
      const protection = protections.get(session.snapshot.tenantId);
      const configured = compiled !== undefined && protection !== undefined;
      const row = configured ? store.find(session.snapshot.tenantId, id) : undefined;
      if (row === undefined) {
        log({ correlationId, route: 'GET /v1/tickets/:id', result: configured ? 'no_row' : 'no_policy' });
        return notFound();
      }
      const resource = resourceOf(row);
      const decide = (principal) =>
        authorize(compiled, { principal, resource, action: 'read', expectedAccessEpoch: directory.currentAccessEpoch(principal.id) ?? '' });

      let decision = decide(session.snapshot);
      let retried = false;
      if (decision.outcome === 'deny' && decision.reasonCode === 'STALE_CONTEXT') {
        retried = true;
        const fresh = directory.refreshSession(token);
        decision = fresh === undefined ? decision : decide(fresh);
      }
      const p = decision.outcome === 'allow' ? protectRead(protection, decision, fieldSourceOf(row)) : undefined;
      log({
        correlationId, route: 'GET /v1/tickets/:id', outcome: decision.outcome, reasonCode: decision.reasonCode ?? null, staleRetry: retried,
        protection: p === undefined ? null : p.status === 'protected' ? p.response.evidence.outcome : p.reasonCode,
      });
      if (p?.status !== 'protected') return notFound();
      return sendBytes(200, p.response.copyBytes());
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
