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
//      it, at most 1 MiB in all (04 §5; larger: 503).
//
// I1-03 (ADR-039; 03 §5; INV-12, INV-11): keyset paging, one allow-listed filter, server-side cursors.
//   - ?status=S filters on the status attribute, only if every candidate grant discloses the status
//     field (plan.disclosedFields) and the read profile shows it as stored (not removed, blocked or
//     masked); otherwise 400. Rows that come back never reveal a field a row would not show. The
//     page's final check also requires every row to match the filters as re-read (PR #21 review).
//   - A full page with more rows after it ends with "nextCursor": an opaque handle of a server-side
//     record bound to the tenant, the principal, the type and action, the policy ref, the epoch,
//     the filters, the sort (id) and the last row of the page, for 5 minutes (04 §5).
//   - ?cursor=C continues after that row with the same filters. Another principal or tenant, other
//     filters, a changed epoch or policy, an expired or unknown handle: 400 invalid_cursor, the
//     same body for every reason (the reason only in the log). The client starts again without it.
//   - No total count; rows outside the plan take no place in any page.
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { planAccess } from '@accesskit/core';
import { enforceRead } from '@accesskit/enforcement';
import { protectedSchemaOf } from '@accesskit/protector-json';
import { resourceOf, fieldSourceOf } from './snapshot.mjs';

const ROUTE = /^\/v1\/tickets\/([^/?#]+)$/;
const LIST = /^\/v1\/tickets(?:\?(.*))?$/;
const LIMIT = /^([1-9][0-9]?|100)$/;
const CURSOR = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url
const CURSOR_LENGTH = 43;
const DEFAULT_LIMIT = 20;
const MAX_FILTER_BYTES = 2048; // a scalar string (contracts/11 §1)
// I1-03: the list's allow-listed filters: query name -> catalog field (that every listed row must
// disclose, ADR-039) and catalog attribute (compared in SQL). Equality on one value only.
const LIST_FILTERS = Object.freeze({ status: Object.freeze({ field: 'status', attribute: 'status' }) });
const MAX_PAGE_BYTES = 1024 * 1024; // 04 §5: output JSON wire 1 MiB
const PAGE_OPEN = Buffer.from('{"items":[');
const PAGE_SEP = Buffer.from(',');
const PAGE_CLOSE = Buffer.from(']}');
const PAGE_NEXT_OPEN = Buffer.from('],"nextCursor":"');
const PAGE_NEXT_CLOSE = Buffer.from('"}');

/**
 * The list query: limit (1-100), the allow-listed filters, cursor; each at most once, nothing else.
 * Values are percent-decoded ('+' is not a space); a filter value is 1 to 2,048 UTF-8 bytes without
 * a NUL. Undefined: a bad request.
 */
function parseListQuery(raw) {
  const out = { limit: DEFAULT_LIMIT, filters: [], cursor: undefined };
  if (raw === undefined) return out;
  const seen = new Set();
  for (const pair of raw.split('&')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) return undefined;
    const name = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    if (seen.has(name)) return undefined;
    seen.add(name);
    if (name === 'limit') {
      if (!LIMIT.test(value)) return undefined;
      out.limit = Number(value);
    } else if (name === 'cursor') {
      if (!CURSOR.test(value)) return undefined;
      out.cursor = value;
    } else if (Object.hasOwn(LIST_FILTERS, name)) {
      let decoded;
      try {
        decoded = decodeURIComponent(value);
      } catch {
        return undefined;
      }
      if (decoded.length === 0 || decoded.includes('\u0000') || Buffer.byteLength(decoded) > MAX_FILTER_BYTES) return undefined;
      out.filters.push({ name, value: decoded });
    } else {
      return undefined;
    }
  }
  out.filters.sort((a, b) => (a.name < b.name ? -1 : 1));
  return out;
}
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
 * @param {() => number} [deps.now] the clock of cursor expiry (I1-03; ms since the epoch)
 * @param {number} [deps.cursorTtlMs] how long a cursor lives (I1-03; 5 minutes, 04 §5)
 * @param {number} [deps.maxCursors] the most cursors kept at once (I1-03; the oldest go first)
 */
export function createHost({
  policies, protections, store, directory, log = () => {}, deadlineMs = 5000, metrics, maxPageBytes = MAX_PAGE_BYTES,
  now = Date.now, cursorTtlMs = 5 * 60 * 1000, maxCursors = 10000,
}) {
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

  // I1-03: server-side cursors (03 §5, ADR-039). A handle is 32 random bytes; the record holds
  // everything the next page is bound to. Records expire after cursorTtlMs and at most maxCursors
  // are kept (the oldest go first).
  const cursors = new Map();
  const issueCursor = (record) => {
    const t = now();
    for (const [h, r] of cursors) if (r.expiresAt <= t) cursors.delete(h);
    while (cursors.size >= maxCursors) cursors.delete(cursors.keys().next().value);
    const handle = randomBytes(32).toString('base64url');
    cursors.set(handle, Object.freeze({ ...record, expiresAt: t + cursorTtlMs }));
    return handle;
  };

  /** I1-02, I1-03: GET /v1/tickets?limit=N&status=S&cursor=C (see the header). */
  async function listTickets(rawQuery, token, session, signal, correlationId, send, sendBytes, notFound) {
    const route = 'GET /v1/tickets';
    const query = parseListQuery(rawQuery);
    if (query === undefined) return send(400, { code: 'bad_request', correlationId });
    const { limit, filters, cursor } = query;
    const filterKey = JSON.stringify(filters.map((f) => [f.name, f.value]));
    const tenantId = session.snapshot.tenantId;
    const refuseCursor = (reason, forget = false) => {
      if (forget) cursors.delete(cursor);
      log({ correlationId, route, result: 'cursor_refused', reason });
      return send(400, { code: 'invalid_cursor', correlationId });
    };
    // The cursor's record, checked against what does not depend on the plan.
    let bound;
    if (cursor !== undefined) {
      bound = cursors.get(cursor);
      if (bound === undefined) return refuseCursor('unknown');
      if (now() >= bound.expiresAt) return refuseCursor('expired', true);
      const s = session.snapshot;
      // Another principal or tenant: refused like an unknown handle, and the record is kept.
      if (bound.tenantId !== s.tenantId || bound.principalId !== s.id) return refuseCursor('actor');
      if (bound.filterKey !== filterKey) return refuseCursor('filter');
    }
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
      // A cursor continues only the plan it was issued for: same principal, type, action, policy and epoch.
      if (bound !== undefined) {
        if (plan.status !== 'ok' || bound.principalId !== plan.principalId || bound.subjectType !== plan.subjectType || bound.action !== plan.action) return refuseCursor('plan', true);
        if (bound.accessEpoch !== plan.accessEpoch || bound.policyDigest !== plan.policyRef.digest || bound.policyRevision !== plan.policyRef.revision) return refuseCursor('stale', true);
      }
      if (plan.status !== 'ok') {
        log({ correlationId, route, result: 'empty', plan: { status: plan.status, reasonCode: plan.reasonCode } });
        return sendBytes(200, Buffer.concat([PAGE_OPEN, PAGE_CLOSE]));
      }
      // A filter only on a field the response shows as stored: the read profile must neither remove,
      // block nor mask it (its protected output schema has the field, without a fixed value). The
      // plan's disclosedFields (checked by the adapter) covers the grants; this covers the profile.
      const shown = protectedSchemaOf(protection)?.properties ?? {};
      if (filters.some((f) => { const field = LIST_FILTERS[f.name].field; return !Object.hasOwn(shown, field) || 'const' in shown[field]; })) {
        log({ correlationId, route, result: 'unsupported', reason: 'filter_not_shown' });
        return send(400, { code: 'bad_request', correlationId });
      }
      // One more row than the page, to know whether there is a next one.
      const listed = store.listIds(plan, { filters: filters.map((f) => ({ ...LIST_FILTERS[f.name], value: f.value })), after: bound?.position, limit: limit + 1 });
      if (listed.status !== 'ok') {
        log({ correlationId, route, result: 'unsupported', reason: listed.reason });
        // A filter on a field some row would not show: refused as a bad request (it depends only on
        // the principal's grants, never on a row).
        return listed.reason === 'filter_not_disclosed' ? send(400, { code: 'bad_request', correlationId }) : notFound();
      }
      const pageIds = listed.ids.slice(0, limit);
      const more = listed.ids.length > limit;
      const items = [];
      const versions = []; // the resource version each delivered row was authorized and sealed at
      let bytes = PAGE_OPEN.length + PAGE_CLOSE.length + (more ? PAGE_NEXT_OPEN.length + CURSOR_LENGTH + PAGE_NEXT_CLOSE.length : 0);
      for (const [index, id] of pageIds.entries()) {
        const r = await readTicket({ id, token, tenantId, compiled, protection, principal, signal });
        if (r.status !== 'deliver') {
          // Positions only, never IDs (INV-14).
          log({ correlationId, route, result: 'page_refused', row: index, rows: pageIds.length, evidence: r.evidence });
          return send(503, { code: 'unavailable', correlationId });
        }
        const item = r.response.copyBytes();
        bytes += item.length + (items.length > 0 ? PAGE_SEP.length : 0);
        if (bytes > maxPageBytes) {
          log({ correlationId, route, result: 'page_too_large', rows: pageIds.length });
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
      for (const id of pageIds) reread.push(await store.find(tenantId, id));
      const latest = directory.session(token);
      if (latest === undefined || latest.snapshot === undefined) return send(401, { code: 'unauthenticated', correlationId });
      // Each row still at its authorized version, and still matching the filters (a row changed after
      // the listing and before its load would otherwise come back contradicting them).
      const rowsUnchanged = reread.every((row, i) => {
        if (row === undefined) return false;
        const r = resourceOf(row);
        return r.version === versions[i] && filters.every((f) => r.attributes[LIST_FILTERS[f.name].attribute] === f.value);
      });
      if (!rowsUnchanged || !samePolicy(tenantId, plan.policyRef) || epochOf(latest.snapshot) !== plan.accessEpoch) {
        if (attempt === 0) continue;
        log({ correlationId, route, result: 'page_refused', reason: 'stale' });
        return send(503, { code: 'unavailable', correlationId });
      }
      if (signal.aborted) return send(503, { code: 'unavailable', correlationId });
      // 6. The next page's cursor, bound to this plan, the filters and the last row of this page.
      const next = more
        ? issueCursor({
            tenantId, principalId: plan.principalId, subjectType: plan.subjectType, action: plan.action,
            policyDigest: plan.policyRef.digest, policyRevision: plan.policyRef.revision, accessEpoch: plan.accessEpoch,
            filterKey, sort: 'id', position: pageIds.at(-1),
          })
        : undefined;
      log({ correlationId, route, result: 'deliver', rows: items.length, retried: attempt > 0, cursor: bound === undefined ? 'none' : 'used', next: next !== undefined });
      const parts = [PAGE_OPEN];
      items.forEach((item, i) => parts.push(...(i > 0 ? [PAGE_SEP, item] : [item])));
      parts.push(next === undefined ? PAGE_CLOSE : Buffer.concat([PAGE_NEXT_OPEN, Buffer.from(next), PAGE_NEXT_CLOSE]));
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
