// I0 reference host: GET /v1/tickets/:id (and, since I1-02, the list GET /v1/tickets) on a loopback-only Node HTTP server
// (contracts/11 §4: "Hono導入前のI0/I1ではNodeの最小loopback hostでも可").
//
// G1-02d (ADR-059 §8; G05): GET /v1/tickets/:id is served by @accesskit/gateway only, with Bearer (JWT)
// verified by the host's `identity` (ADR-058) and bound to a principal in a tenant (directory.mjs). Every
// GET under /v1/tickets/ goes there. The other routes stay here, with sessions (ADR-060 §7: the list,
// receipts and the PAP stay on this entry in v0.1).
//
// G1-03c (ADR-060 §2, §3, §5, §6): the Gateway's routes are built by @accesskit/facade (readRoute), the
// only routes the Gateway accepts. The host prepares each request (the tenant's policy and read profile,
// the type's output DLP, the request's snapshot, the row's load, the final check below, and for DLP that
// could not run the same confirmation as before); enforceRead and the answer's status and ETag are the
// facade's. The answers are those of G1-02d. With `upstreamResources`, a type read from a registered
// upstream endpoint (upstreamLoad, @accesskit/gateway/upstream) is served at GET /v1/<path>/:id on the
// Gateway too (G04, G05). The Gateway's answers are counted on the host port as gateway_answer.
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
//
// I1-04 (ADR-040; 03 §4 更新; ADR-016; INV-11, INV-13): PATCH /v1/tickets/:id with
// {"operationId": "<id>", "expectedVersion": "<version>", "patch": {...}}, when the host has a
// writer (write.mjs).
//   - A single GET's 200 carries the version its bytes were authorized at as ETag; the client sends
//     it back as expectedVersion.
//   - enforceWrite decides `update` on the loaded ticket and validates the patch against the
//     decision: only the action's fields (title, status) the grant allows; any other key refuses
//     the whole patch. The commit runs one BEGIN IMMEDIATE transaction that checks the epoch, the
//     version and the permission again under the database's write lock (see updateItem).
//   - The answer is the receipt and the committed ticket authorized again for the read profile,
//     sealed and finally checked: {"receipt": ..., "item": ...} with the item's version as ETag, or
//     {"receipt": ...} alone if the item is withheld.
//
// I1-05 (ADR-041; 05 §3; INV-15; I06, I07): operation receipts and the audit outbox.
//   - The update transaction commits the change, its receipt (tenant, principal, operationId,
//     fingerprint of the content, committed version) and its audit event (decision and operation,
//     no value) together.
//   - The same operation sent again with the same content is answered from its receipt and changes
//     nothing; with other content it is 409 operation_conflict.
//   - GET /v1/operations/:id gives the principal's own receipt (404 for anything else).
//
// I1-06 (ADR-042; 03 §4; INV-18; I08): the PAP, when the host has one (pap.mjs). The permissions are
// the host's (publish, activate), never the tenant policy's; without the permission: 404 (ADR-023).
//   - POST /v1/policies {"operationId", "document": "<the policy JSON as text>"} publishes the
//     document's UTF-8 bytes as an immutable revision, if they pass ADR-024 and compile in full
//     against the host catalog for the session's tenant (else 400 invalid_policy). A revision not
//     above every stored revision of its policy ID: 409 revision_conflict.
//   - GET /v1/policies/active gives the active revision {"policy": {policyId, revision, digest} | null}.
//   - PUT /v1/policies/active {"operationId", "expected": <ref> | null, "target": <ref>} activates the
//     target if the active revision is the expected one (else 409 policy_conflict), moving the tenant
//     policy epoch forward in the same statement: every decision on the old policy is stale.
//   - Each operation commits its change, receipt and audit event together; the same operation sent
//     again is answered from its receipt (ADR-041).
//
// I1-08a: everything type-specific comes from a resource descriptor (resources.mjs): the routes
// /v1/<path>/:id and /v1/<path>, the row lookup and list, the row mappings, the list filters, the
// read profiles and the update. Without `resources`, the host serves the Ticket type of the first
// fixture from `store`, `writer` and `protections`, as before; the behaviour above is unchanged.
//
// D2-02c (ADR-053; 04 §4 D and G; ADR-050): a type's DLP scanners (resources.mjs `dlp`, dlp.mjs).
//   - Every read of the type (a single GET, each list row, a receipt's item, an update's response
//     item) runs the `output` scanner on each string field after the read profile (dlp_output): a
//     block withholds the bytes, redactions are sealed into them. A list page with a row withheld is
//     refused as a whole (503, as above); an update's response item is left out (the commit stands).
//   - An update runs the `input` scanner on the validated values before the commit (dlp_input): any
//     block refuses the update and nothing is committed.
//   - Answers: content refused by DLP is 404 for a read (as any refusal) and 400 bad_request for an
//     update's input; a required detector that failed, or the deadline at a DLP stage, is 503 (the
//     principal was already allowed to read or write: a retry may succeed). The log and the metrics
//     get the run's DLP record (outcome and reason code; no text, field or range).
import { createServer } from 'node:http';
import { createBearerAuthenticator, createGateway } from '@accesskit/gateway';
import { readRoute, writeRoute } from '@accesskit/facade';
import { getRequestListener } from '@hono/node-server';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { authorize, planAccess } from '@accesskit/core';
import { enforceRead, enforceWrite } from '@accesskit/enforcement';
import { protectedSchemaOf } from '@accesskit/protector-json';
// I1-08c (05 §2; ADR-045): a type may carry the existing host's own authorization
// (`hostAuthorization`, resources.mjs), composed with AccessKit's decision by AND: an answer only when
// both allow, a deny or an error of either refuses, never OR. Where it is applied:
//   - a read (single GET, each list row, a receipt's item, an update's response item): in the final
//     check, on the row as read again and the session's current snapshot, after the epoch and the
//     version are confirmed; a refusal withholds the sealed bytes (404);
//   - the list: its SQL condition is ANDed with the plan before LIMIT (plan-sql.mjs), so a row the
//     host refuses takes no place in a page and does not move a cursor;
//   - an update: in the transaction's re-check, on the transaction's snapshot and row (write.mjs).
// A difference between the two decisions is logged (`shadow_diff`: type, resource and principal
// IDs, action, AccessKit's outcome or reason code, the host's outcome; never a value) for review.
import { ACTIVATE_PURPOSE, PAP_ACTIVATE, PAP_PUBLISH, PUBLISH_PURPOSE, sameRef } from './pap.mjs';
import { parseStrictJson } from '@accesskit/gateway/json';
import { sha256 } from './policy.mjs';
import { countingLog } from './metrics.mjs';
import { checkResource, ticketResource } from './resources.mjs';
import { checkUpstreamResource } from './upstream.mjs';

const OPERATION = /^\/v1\/operations\/([^/?#]+)$/;
// I1-06: the PAP routes (only with a PAP).
const PAP_ROUTES = Object.freeze({ '/v1/policies': Object.freeze(['POST']), '/v1/policies/active': Object.freeze(['GET', 'PUT']) });
// G1-03c (PR #89 review): the first segments of the host's own routes. An upstream type's GETs go to the
// Gateway before any other route, so its path must be none of these (with or without a writer or a PAP).
const BUILT_IN_PATHS = Object.freeze(['operations', 'policies']);
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REF_KEYS = ['policyId', 'revision', 'digest'];
const LIMIT = /^([1-9][0-9]?|100)$/;
const CURSOR = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url
const CURSOR_LENGTH = 43;
const DEFAULT_LIMIT = 20;
const MAX_FILTER_BYTES = 2048; // a scalar string (contracts/11 §1)
const MAX_PAGE_BYTES = 1024 * 1024; // 04 §5: output JSON wire 1 MiB
const PAGE_OPEN = Buffer.from('{"items":[');
const PAGE_SEP = Buffer.from(',');
const PAGE_CLOSE = Buffer.from(']}');
const PAGE_NEXT_OPEN = Buffer.from('],"nextCursor":"');
const PAGE_NEXT_CLOSE = Buffer.from('"}');

/**
 * The list query: limit (1-100), the allow-listed filters, cursor; each at most once, nothing else.
 * Values are percent-decoded ('+' is not a space); a filter value is 1 to 2,048 UTF-8 bytes without
 * a NUL. Undefined: a bad request. I1-03: the list's allow-listed filters (`listFilters`, from the
 * resource descriptor): query name -> catalog field (that every listed row must disclose, ADR-039)
 * and catalog attribute (compared in SQL). Equality on one value only.
 */
function parseListQuery(raw, listFilters) {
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
    } else if (Object.hasOwn(listFilters, name)) {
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

// I1-04: PATCH /v1/tickets/:id (contracts/11 §4; 04 §5 limits). The write action and the update's
// purpose come from the resource descriptor (I1-08a).
const MAX_BODY_BYTES = 1024 * 1024; // input JSON wire 1 MiB
const MAX_BODY_DEPTH = 16;
const MAX_BODY_NODES = 10000;
const JSON_TYPE = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
const BODY_KEYS = ['operationId', 'expectedVersion', 'patch'];
const REJECTED = Object.freeze({ status: 'rejected' });

/** JSON with every object's keys sorted: the same content always gives the same text. */
const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : typeof v === 'object' && v !== null ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v));

/**
 * I1-05: the fingerprint of an operation's content: its purpose, the ticket, the expected version and
 * the patch as sent (before validation; key order does not matter). The same operation ID with
 * another fingerprint is a conflict (I07, contracts/11 §4 "重複キー異内容拒否").
 */
const fingerprintOf = (purpose, id, expectedVersion, patch) =>
  `sha256:${createHash('sha256').update(canonical([purpose, id, expectedVersion, patch])).digest('hex')}`;

/** I1-05: a receipt row as the client sees it: the operation and its committed result, no fingerprint or event. */
const receiptOf = (row) => ({
  operationId: row.operation_id,
  purpose: row.purpose,
  status: row.status,
  resourceType: row.resource_type,
  resourceId: row.resource_id,
  resourceVersion: String(row.resource_version),
  committedAt: row.committed_at,
});

/** The answer body {"receipt": ..., "item": <sealed bytes>}; the item only when there is one. */
const receiptBody = (receipt, item) => Buffer.concat([
  Buffer.from(`{"receipt":${JSON.stringify(receipt)}`),
  ...(item === undefined ? [] : [Buffer.from(',"item":'), item]),
  Buffer.from('}'),
]);

/** True if the parsed JSON value is within the DTO limits (04 §5: depth 16, 10,000 nodes). */
// G1-02d (ADR-059 §5, DOC-10 (c)): the request bodies' JSON check is the Gateway's, @accesskit/gateway/json.
const BODY_LIMITS = Object.freeze({ maxDepth: MAX_BODY_DEPTH, maxNodes: MAX_BODY_NODES });

// D2-02c: DLP refusals that are not about the content (a detector failed, or the run was halted).
const DLP_UNAVAILABLE = new Set(['DETECTOR_FAILED', 'DEADLINE_EXCEEDED', 'ABORTED']);
const isDlpStage = (stage) => stage === 'dlp_input' || stage === 'dlp_output';
const UNCONFIRMED = Symbol('unconfirmed'); // rowWithin: no row confirmed in time

const plainObject = (v) => typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === Object.prototype;

/**
 * The request's body bytes, at most MAX_BODY_BYTES, read until the end of the body or until the
 * request's signal aborts (the deadline, or the client going away; PR #22 review): a client that
 * sends only part of its body does not hold the request past its deadline. On 413 and on an abort
 * the rest of the body is not read; the answer then closes the connection.
 */
function readBodyBytes(req, signal) {
  return new Promise((resolve) => {
    const chunks = [];
    let n = 0;
    const finish = (result) => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      signal.removeEventListener('abort', onAbort);
      if (result.status !== 'ok') req.pause();
      resolve(result);
    };
    const onData = (chunk) => {
      n += chunk.length;
      if (n > MAX_BODY_BYTES) finish({ status: 413, code: 'payload_too_large' });
      else chunks.push(chunk);
    };
    const onEnd = () => finish({ status: 'ok', bytes: Buffer.concat(chunks) });
    const onError = () => finish({ status: 400, code: 'bad_request' });
    const onAbort = () => finish({ status: 503, code: 'unavailable' });
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
  });
}

/**
 * A JSON object body (application/json, UTF-8), at most 1 MiB, no duplicate keys, within the DTO
 * limits, with exactly the given keys and an operation ID (visible ASCII, 1-256). I1-06: the PATCH
 * and the PAP bodies.
 */
async function readJsonObject(req, signal, keys) {
  const type = req.headers['content-type'];
  if (type === undefined || !JSON_TYPE.test(type.trim())) return { status: 415, code: 'unsupported_media_type' };
  const declared = req.headers['content-length'];
  if (declared !== undefined && !(Number(declared) <= MAX_BODY_BYTES)) return { status: 413, code: 'payload_too_large' };
  const read = await readBodyBytes(req, signal);
  if (read.status !== 'ok') return read;
  // Fatal UTF-8 (a BOM is refused), no duplicate key, depth and values within the DTO limits, JSON.parse.
  const parsed = parseStrictJson(read.bytes, BODY_LIMITS);
  if (parsed.status !== 'ok') return { status: 400, code: 'bad_request' };
  const value = parsed.value;
  if (!plainObject(value)) return { status: 400, code: 'bad_request' };
  if (!exactKeys(value, keys)) return { status: 400, code: 'bad_request' };
  if (typeof value.operationId !== 'string' || !OPAQUE.test(value.operationId)) return { status: 400, code: 'bad_request' };
  return { status: 'ok', value };
}

// G1-02d: the type whose single GET the Gateway serves; G1-03c: and every upstream type's.
const GATEWAY_PATH = 'tickets';
const UNAUTHENTICATED = Object.freeze({ status: 'rejected' }); // the authenticator's 401
const ANSWER_CODES = Object.freeze({ 404: 'not_found', 500: 'internal_error', 503: 'unavailable' });

const exactKeys = (value, keys) => Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k));
const BAD_BODY = Object.freeze({ status: 400, code: 'bad_request' });

/**
 * The PATCH body: exactly {"operationId": "<id>", "expectedVersion": "<version>", "patch": {...}}
 * (I1-05: the operation ID is required). Nothing here depends on the ticket.
 */
async function readPatchBody(req, signal) {
  const b = await readJsonObject(req, signal, BODY_KEYS);
  if (b.status !== 'ok') return b;
  const { value } = b;
  if (typeof value.expectedVersion !== 'string' || !OPAQUE.test(value.expectedVersion) || !plainObject(value.patch)) return BAD_BODY;
  return { status: 'ok', operationId: value.operationId, expectedVersion: value.expectedVersion, patch: value.patch };
}

/**
 * I1-06: the publish body: exactly {"operationId", "document"}, the document a non-empty string of
 * well-formed Unicode (a lone surrogate would be replaced in UTF-8, so the stored bytes would not be
 * the text sent; ADR-024). Its UTF-8 bytes are what is checked, compiled, digested and stored.
 */
async function readPublishBody(req, signal) {
  const b = await readJsonObject(req, signal, ['operationId', 'document']);
  if (b.status !== 'ok') return b;
  const { value } = b;
  if (typeof value.document !== 'string' || value.document.length === 0 || !value.document.isWellFormed()) return BAD_BODY;
  return { status: 'ok', operationId: value.operationId, bytes: Buffer.from(value.document, 'utf8') };
}

/** I1-06: a policy ref: exactly {"policyId": <id>, "revision": <integer >= 1>, "digest": "sha256:<hex>"}. */
const refOf = (v) => (plainObject(v) && exactKeys(v, REF_KEYS) && typeof v.policyId === 'string' && OPAQUE.test(v.policyId)
  && Number.isSafeInteger(v.revision) && v.revision >= 1 && typeof v.digest === 'string' && DIGEST.test(v.digest)
  ? Object.freeze({ policyId: v.policyId, revision: v.revision, digest: v.digest }) : undefined);

/** I1-06: the activation body: exactly {"operationId", "expected": <ref> | null, "target": <ref>}, the target not the expected one. */
async function readActivateBody(req, signal) {
  const b = await readJsonObject(req, signal, ['operationId', 'expected', 'target']);
  if (b.status !== 'ok') return b;
  const { value } = b;
  const expected = value.expected === null ? null : refOf(value.expected);
  const target = refOf(value.target);
  if (expected === undefined || target === undefined || sameRef(expected, target)) return BAD_BODY;
  return { status: 'ok', operationId: value.operationId, expected, target };
}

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
 * @param {ReturnType<typeof import('./write.mjs').openTicketWriter>} [deps.writer] the update
 *   transaction (I1-04); without it PATCH is not offered (405)
 * @param {{ source: ReturnType<typeof import('./pap.mjs').openPolicySource>,
 *   admin: ReturnType<typeof import('./pap.mjs').openPolicyAdmin> }} [deps.pap] the PAP (I1-06);
 *   without it the PAP routes are not offered (404). `policies` and `protections` are then usually
 *   the source's live views.
 * @param {{ increment: Function, gauge?: Function }} [deps.hostMetrics] I1-08d: the host's own counters
 *   (metrics.mjs, ADR-046): each logged outcome once, with fixed-code labels
 * @param {object[]} [deps.resources] I1-08a: the resource types served (resources.mjs descriptors).
 *   Default: the Ticket type from `store`, `writer`, `protections` and `dlp`. `store` also gives receipts.
 * @param {{ output?: object, input?: object }} [deps.dlp] D2-02c: the default Ticket type's DLP scanners
 *   (dlp.mjs dlpScanners); ignored with `resources` (each descriptor carries its own)
 * @param {object[]} [deps.upstreamResources] G1-03c: types read from an upstream endpoint, served at
 *   GET /v1/<path>/:id by the Gateway only (upstream.mjs descriptors: path, type, protections, load from
 *   upstreamLoad, dlp?). A path is none of the resources' and none of the host's own routes
 *   (operations, policies).
 */
export function createHost({
  policies, protections, store, directory, log: hostLog = () => {}, deadlineMs = 5000, metrics, maxPageBytes = MAX_PAGE_BYTES,
  now = Date.now, cursorTtlMs = 5 * 60 * 1000, maxCursors = 10000, writer, pap, resources, hostMetrics, dlp, identity,
  upstreamResources,
}) {
  // I1-08d: every outcome the host logs is also one counter of the host port (metrics.mjs).
  const log = countingLog(hostLog, hostMetrics);
  const served = (resources ?? [ticketResource({ store, writer, protections, dlp })]).map(checkResource);
  if (served.length === 0 || new Set(served.map((r) => r.path)).size !== served.length || new Set(served.map((r) => r.type)).size !== served.length) {
    throw new TypeError('resources: at least one, with distinct paths and types');
  }
  const routes = served.map((resource) => ({
    resource,
    item: new RegExp(`^/v1/${resource.path}/([^/?#]+)$`),
    list: new RegExp(`^/v1/${resource.path}(?:\\?(.*))?$`),
  }));
  const updatable = served.some((r) => r.update !== undefined);
  // G1-02d (ADR-059 §8): the tickets' single GET is served by the Gateway only, with Bearer (JWT).
  // G1-03c: and the single GET of each upstream type (their paths are not the served types' paths).
  const gatewayResource = served.find((r) => r.path === GATEWAY_PATH);
  const remote = (upstreamResources ?? []).map(checkUpstreamResource);
  const paths = [...served, ...remote].map((r) => r.path);
  if (new Set(paths).size !== paths.length) throw new TypeError('upstreamResources: paths distinct from each other and from the resources');
  for (const r of remote) {
    if (BUILT_IN_PATHS.includes(r.path)) throw new TypeError(`upstreamResources: ${r.path} is the path of the host's own routes`);
  }
  const gatewayPrefixes = [...(gatewayResource === undefined ? [] : [gatewayResource]), ...remote].map((r) => `/v1/${r.path}/`);
  const gatewayListener = gatewayPrefixes.length === 0 ? undefined : getRequestListener(gatewayOf(gatewayResource, remote).fetch);
  const server = createServer(async (req, res) => {
    // Every request under a Gateway type's /v1/<path>/ goes to the Gateway, whatever follows: it alone
    // decides what the path means (canonical, a registered route, the method) and answers. The node:http
    // entry never sees one. G1-03d: the tickets' PATCH too (any method: 405 is the Gateway's).
    if (gatewayListener !== undefined && gatewayPrefixes.some((p) => req.url?.startsWith(p))) return gatewayListener(req, res);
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
    let route = `GET /v1/${served[0].path}/:id`;
    try {
      if (req.url === undefined || req.url.length > MAX_URL) return send(414, { code: 'uri_too_long', correlationId });
      // The resource route: an item (/v1/<path>/:id) or the list (/v1/<path>), of the first type whose path matches.
      let m = null;
      let list = null;
      let resource;
      for (const x of routes) {
        m = x.item.exec(req.url);
        list = m === null ? x.list.exec(req.url) : null;
        if (m !== null || list !== null) {
          resource = x.resource;
          break;
        }
      }
      // Receipts are written by updates and by PAP operations (PR #24 review): offered with either.
      const op = m === null && list === null && (updatable || pap !== undefined) ? OPERATION.exec(req.url) : null;
      const papMethods = m === null && list === null && op === null && pap !== undefined && Object.hasOwn(PAP_ROUTES, req.url) ? PAP_ROUTES[req.url] : undefined;
      if (m === null && list === null && op === null && papMethods === undefined) return send(404, { code: 'not_found', correlationId });
      const writable = m !== null && resource.update !== undefined;
      if (papMethods !== undefined) {
        if (!papMethods.includes(req.method)) return send(405, { code: 'method_not_allowed', correlationId }, { allow: papMethods.join(', ') });
      } else if (req.method !== 'GET' && !(writable && req.method === 'PATCH')) {
        return send(405, { code: 'method_not_allowed', correlationId }, { allow: writable ? 'GET, PATCH' : 'GET' });
      }

      const auth = req.headers.authorization ?? '';
      const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
      const session = token === '' ? undefined : directory.session(token);
      if (session === undefined || session.snapshot === undefined) return send(401, { code: 'unauthenticated', correlationId });

      if (op !== null) {
        route = 'GET /v1/operations/:id';
        return getOperation(op[1], session, correlationId, send, notFound);
      }
      if (papMethods !== undefined) {
        route = `${req.method} ${req.url}`;
        const ctx = { route, token, session, req, signal, correlationId, send, notFound };
        if (req.method === 'POST') return await publishPolicy(ctx);
        if (req.method === 'PUT') return await activatePolicy(ctx);
        return getActivePolicy(ctx);
      }
      if (list !== null) {
        route = `GET /v1/${resource.path}`;
        return await listItems(resource, list[1], token, session, signal, correlationId, send, sendBytes, notFound);
      }

      let id;
      try {
        id = decodeURIComponent(m[1]);
      } catch {
        return notFound();
      }
      if (!OPAQUE.test(id)) return notFound();

      if (req.method === 'PATCH') {
        route = `PATCH /v1/${resource.path}/:id`;
        if (resource === gatewayResource) return notFound(); // G1-03d: nor to the Gateway's PATCH
        return await updateItem(resource, { id, token, session, req, signal, correlationId, send, sendBytes, notFound });
      }

      route = `GET /v1/${resource.path}/:id`;
      // G1-02d: no direct path to what the Gateway serves (the dispatch above sends it there first).
      if (resource === gatewayResource) return notFound();
      const a = await answerRead(resource, { id, caller: sessionCaller(token), tenantId: session.snapshot.tenantId, correlationId, route, signal });
      // The ETag is the version the bytes were authorized and confirmed at: a client sends it back as
      // a PATCH's expectedVersion (I1-04).
      if (a.status === 200) return sendBytes(200, a.bytes, { etag: `"${a.etag}"` });
      return send(a.status, { code: ANSWER_CODES[a.status], correlationId });
    } catch (e) {
      log({ correlationId, route, result: 'host_error', error: e instanceof Error ? e.name : 'unknown' });
      return send(500, { code: 'internal_error', correlationId });
    }
  });

  // GET /v1/<path>/:id, steps 2-7 above, for a caller in its tenant: { status: 200, bytes, etag } or
  // { status: 404 | 500 | 503 }. Shared by the Gateway route (tickets, G1-02d) and the node:http entry
  // (the other types), so both answer alike.
  const answerRead = async (resource, { id, caller, tenantId, correlationId, route, signal }) => {
    const compiled = policies.get(tenantId);
    const protection = resource.protections.get(tenantId);
    if (compiled === undefined || protection === undefined) {
      log({ correlationId, route, result: 'no_policy' });
      return { status: 404 };
    }
    const r = await readItem(resource, { id, caller, tenantId, compiled, protection, principal: caller.snapshot, signal, shadow: { correlationId, route } });
    log({ correlationId, route, result: r.status, evidence: r.evidence });
    if (r.status === 'deliver') return { status: 200, bytes: r.response.copyBytes(), etag: r.evidence.decision.resourceVersion };
    if (r.stage === 'load' && r.reasonCode === 'HOST_ERROR') return { status: 500 };
    if (r.stage === 'load' && r.reasonCode === 'DEADLINE_EXCEEDED') return { status: 503 };
    if (isDlpStage(r.stage) && DLP_UNAVAILABLE.has(r.reasonCode) && await disclosableNow(resource, caller, tenantId, id, 'read', r.evidence?.decision, signal)) return { status: 503 };
    return { status: 404 };
  };

  // G1-02d (ADR-059 §8, ADR-058 §3): the Gateway of the tickets' single GET; G1-03c: its routes are
  // @accesskit/facade's (ADR-060 §2, §3), and each upstream type's single GET is one more route (§5).
  //   - authenticate: exactly one Authorization: Bearer <JWS> header, verified by `identity.verify`
  //     (createJwksVerifier(...).verify) at `identity.now()`; a token is never a session token. The
  //     verified identity must be bound to a principal in a tenant (directory.bindIdentity) that has a
  //     snapshot there now; else 401, as a session without a snapshot. Without `identity`, every
  //     request is 401.
  //   - each route: readRoute with the host's per-request setup (prepareRead, prepareUpstream). The
  //     answers are those of answerRead (the node:http entry's, for the other types): 200 with the ETag
  //     of the decision's version, 404, 500 for a host error while loading, 503 for the deadline while
  //     loading or DLP that could not run on a decision that still stands; for an upstream type also 503
  //     when the upstream is unavailable.
  //   - limits: the Gateway's (ADR-059 §4), with the host's deadline.
  //   - log: the host log gets each route's outcome as before (settled); the Gateway's own events as
  //     their kind (a facade 500 is already logged as the read's outcome, so handler_error is not).
  //   - metrics: gateway_answer { route, status } on the host port (ADR-060 §6, DOC-09 M-2(3)).
  function gatewayOf(resource, remote) {
    const authenticate = identity === undefined ? async () => UNAUTHENTICATED : createBearerAuthenticator({
      verify: (token, at, signal) => identity.verify(token, at, signal),
      now: () => identity.now(),
      async resolve(verified) {
        const bound = directory.identity(verified);
        const snapshot = bound === undefined ? undefined : directory.snapshotOf(bound.principalId, bound.tenantId);
        if (snapshot === undefined) return UNAUTHENTICATED;
        return { status: 'authenticated', principal: { tenantId: bound.tenantId, caller: requestCaller({ ...bound, snapshot }) } };
      },
    });
    const routes = [
      ...(resource === undefined ? [] : [readRoute({ path: `/v1/${resource.path}/:id`, prepare: (request) => prepareRead(resource, request), ...(metrics === undefined ? {} : { metrics }) })]),
      // G1-03d: the type's PATCH, when the host has a writer.
      ...(resource?.update === undefined ? [] : [writeRoute({ path: `/v1/${resource.path}/:id`, prepare: (request) => prepareWrite(resource, request), ...(metrics === undefined ? {} : { metrics }) })]),
      ...remote.map((r) => readRoute({ path: `/v1/${r.path}/:id`, prepare: (request) => prepareUpstream(r, request), ...(metrics === undefined ? {} : { metrics }) })),
    ];
    return createGateway({
      routes,
      authenticate,
      log: (event) => { if (event.kind !== 'handler_error') log({ route: event.route, result: event.kind }); },
      limits: { deadlineMs },
      ...(hostMetrics === undefined ? {} : { metrics: { increment: (name, labels) => hostMetrics.increment(name, labels) } }),
    });
  }

  // G1-03c: the host's part of one Gateway read (readRoute's prepare), for a principal of the Gateway:
  // the same steps as answerRead and readItem. A throw here is logged (host_error) and is the Gateway's 500.
  const guarded = (route, correlationId, f) => {
    try {
      return f();
    } catch (e) {
      log({ correlationId, route, result: 'host_error', error: e instanceof Error ? e.name : 'unknown' });
      throw e;
    }
  };
  const setupBase = (resource, { principal: { tenantId, caller }, correlationId }, route) => {
    const compiled = policies.get(tenantId);
    const protection = resource.protections.get(tenantId);
    if (compiled === undefined || protection === undefined) {
      log({ correlationId, route, result: 'no_policy' });
      return undefined;
    }
    const principal = caller.snapshot;
    return {
      compiled, protection, principal, expectedAccessEpoch: epochOf(principal),
      ...(resource.dlp?.output === undefined ? {} : { dlp: resource.dlp.output }),
      refreshPrincipal: () => {
        const fresh = caller.refresh();
        return fresh === undefined ? undefined : { principal: fresh, expectedAccessEpoch: epochOf(fresh) };
      },
    };
  };

  /** A row of the host's store (the tickets): load, final check and DLP confirmation as answerRead's. */
  const prepareRead = (resource, request) => {
    const route = `GET /v1/${resource.path}/:id`;
    const { id, correlationId, principal: { tenantId, caller } } = request;
    return guarded(route, correlationId, () => {
      const base = setupBase(resource, request, route);
      if (base === undefined) return undefined;
      let loaded; // the row the decision was made on
      let atFinal; // the host's outcome in the last final check
      return {
        ...base,
        // The SQL lookup is tenant-scoped; the snapshot and the field values come from this one row.
        load: async () => {
          const row = await resource.find(tenantId, id);
          loaded = row;
          return row === undefined ? undefined : { resource: resource.resourceOf(row), values: resource.valuesOf(row) };
        },
        finalCheck: finalCheckOf(resource, caller, tenantId, id, (outcome) => { atFinal = outcome; }),
        confirm: (decision) => disclosableNow(resource, caller, tenantId, id, 'read', decision, decision.signal),
        settled: ({ evidence }) => {
          if (resource.hostAuthorization !== undefined && evidence.outcome !== 'deliver') {
            shadowOfRead(resource, { correlationId, route }, { id, current: caller.snapshot ?? base.principal, stage: evidence.stage, reasonCode: evidence.reasonCode, loaded, atFinal });
          }
          log({ correlationId, route, result: evidence.outcome, evidence });
        },
      };
    });
  };

  /**
   * G1-03c (ADR-060 §5): an upstream type's read. The load is the descriptor's upstreamLoad (planAccess
   * first, then the registered endpoint). The final check confirms the policy and the epoch the bytes
   * were decided on; the upstream's answer is the read itself, so its version is not read again here (a
   * 'stale' verdict reads once more, calling the upstream again). DLP that could not run is 503 only if
   * the principal is still active at the decision's epoch under the decision's policy.
   */
  const prepareUpstream = (resource, request) => {
    const route = `GET /v1/${resource.path}/:id`;
    const { correlationId, principal: { tenantId, caller } } = request;
    return guarded(route, correlationId, () => {
      const base = setupBase(resource, request, route);
      if (base === undefined) return undefined;
      return {
        ...base,
        load: resource.load,
        finalCheck: async ({ policyRef, accessEpoch }) => {
          const current = caller.snapshot;
          if (current === undefined) return false;
          if (!samePolicy(tenantId, policyRef)) return 'stale';
          return epochOf(current) === accessEpoch ? true : 'stale';
        },
        confirm: ({ policyRef, accessEpoch }) => {
          const current = caller.current();
          return current !== undefined && current.active && current.membershipActive && current.accessEpoch === accessEpoch && samePolicy(tenantId, policyRef);
        },
        settled: ({ evidence, upstream, planReasonCode }) => log({
          correlationId, route, result: evidence.outcome, evidence,
          ...(upstream === undefined ? {} : { upstream }), ...(planReasonCode === undefined ? {} : { reason: planReasonCode }),
        }),
      };
    });
  };

  /**
   * G1-03d (ADR-060 §3, contracts/11 §4): the type's PATCH on the Gateway (writeRoute's prepare), for a
   * principal of the Gateway: the steps of updateItem and answerFromReceipt, the answers from the
   * facade's table. The second attempt (after a transaction that found the decision stale or denied,
   * or an unconfirmed validation refusal, version_conflict or invalid change: RV-01) starts from the
   * principal's snapshot read from the directory now and the active policy.
   */
  const prepareWrite = (resource, request) => {
    const route = `PATCH /v1/${resource.path}/:id`;
    const { id, operationId, expectedVersion, patch, correlationId, attempt, principal: { tenantId, caller } } = request;
    return guarded(route, correlationId, () => {
      if (attempt === 2 && caller.refresh() === undefined) {
        log({ correlationId, route, result: 'no_principal' });
        return undefined;
      }
      const base = setupBase(resource, request, route);
      if (base === undefined) return undefined;
      const { principal } = base;
      const principalId = principal.id;
      const purpose = resource.updatePurpose;
      const operation = Object.freeze({ operationId, purpose, fingerprint: fingerprintOf(purpose, id, expectedVersion, patch) });
      let txShadow; // I1-08c: both decisions in the transaction's re-check, with the host authorization
      let loaded; // the row the decision was made on
      let atFinal; // I1-08c: the host's outcome in the last final check (the response or the replayed item)
      const check = finalCheckOf(resource, caller, tenantId, id, (outcome) => { atFinal = outcome; });
      const { dlp: _output, ...rest } = base;
      return {
        ...rest,
        action: resource.writeAction,
        ...(resource.dlp?.input === undefined ? {} : { inputDlp: resource.dlp.input }),
        ...(resource.dlp?.output === undefined ? {} : { dlp: resource.dlp.output }),
        load: async () => {
          const row = await resource.find(tenantId, id);
          loaded = row;
          return row === undefined ? undefined : { resource: resource.resourceOf(row), values: resource.valuesOf(row) };
        },
        // Synchronous from here to the transaction's end: nothing else of this process runs between
        // the checks and the COMMIT. The expected version is compared in the transaction, after the
        // receipt lookup (PR #23 review).
        commit: (command) => {
          const out = resource.update({
            tenantId,
            id: command.target.id,
            principalId,
            accessEpoch: command.accessEpoch,
            version: command.target.version,
            expectedVersion,
            changes: command.changes,
            authorize: (p, row) => {
              if (!samePolicy(tenantId, base.compiled.policyRef)) return { allow: false };
              const d = authorize(base.compiled, { principal: p, resource: resource.resourceOf(row), action: command.target.action, expectedAccessEpoch: p.accessEpoch });
              const allow = d.outcome === 'allow' && Object.keys(command.changes).every((f) => d.fields.includes(f));
              if (resource.hostAuthorization !== undefined) {
                const host = hostOutcome(resource, p, command.target.action, row);
                txShadow = { principal: p, accesskit: allow ? 'allow' : d.reasonCode ?? 'fields', host };
                if (host !== 'allow') return { allow: false };
              }
              return allow ? { allow, evidence: d.evidence } : { allow: false };
            },
            operation,
            record: { decisionId: randomUUID(), eventId: randomUUID(), at: new Date(now()).toISOString() },
          });
          if (out.status === 'committed') return { status: 'committed', after: { resource: resource.resourceOf(out.row), values: resource.valuesOf(out.row) }, receipt: receiptOf(out.receipt) };
          if (out.status === 'duplicate') return { status: 'rejected', reason: 'duplicate', receipt: receiptOf(out.receipt) };
          return { status: 'rejected', reason: out.status === 'conflict' ? 'version_conflict' : out.status };
        },
        finalCheck: (c) => {
          atFinal = undefined;
          return check(c);
        },
        prior: () => {
          const p = store.findReceipt(tenantId, principalId, operationId);
          if (p === undefined) return undefined;
          return p.fingerprint === operation.fingerprint && p.purpose === operation.purpose ? { status: 'replay', receipt: receiptOf(p) } : { status: 'conflict' };
        },
        visible: () => receiptVisible(principalId, tenantId),
        confirm: (decision) => disclosableNow(resource, caller, tenantId, id, resource.writeAction, decision, decision.signal),
        settled: ({ status, runs, replay, withheld }) => {
          for (const run of runs) {
            const entry = { correlationId, route, result: run.status, retried: run.retried, evidence: run.evidence };
            if (run.status === 'rejected') log({ ...entry, reason: run.rejection === 'version_conflict' ? 'conflict' : run.rejection });
            else if (run.status === 'committed' && withheld) log({ ...entry, reason: 'receipt_withheld' });
            else log(entry);
          }
          const last = runs.at(-1);
          const current = caller.snapshot ?? principal;
          if (replay !== undefined) {
            if (replay.result === 'hidden') log({ correlationId, route, result: 'replay_refused' });
            else if (replay.result === 'conflict') log({ correlationId, route, result: 'operation_conflict' });
            else {
              const e = replay.evidence;
              if (resource.hostAuthorization !== undefined && e !== undefined && e.outcome !== 'deliver') {
                shadowOfRead(resource, { correlationId, route }, { id, current, stage: e.stage, reasonCode: e.reasonCode, loaded, atFinal });
              }
              log({ correlationId, route, result: 'replayed', item: e?.outcome === 'deliver', evidence: e });
            }
            return;
          }
          if (resource.hostAuthorization === undefined || last === undefined) return;
          // I1-08c: the differences met (only logged).
          const rr = last.evidence.response;
          if (last.status === 'committed' && !withheld && rr?.outcome === 'withheld' && rr.stage === 'final_check' && rr.reasonCode === 'FINAL_CHECK_FAILED' && atFinal !== undefined && atFinal !== 'allow') {
            shadowDiff(resource, { correlationId, route }, { id, principal: current, action: 'read', accesskit: 'allow', host: atFinal });
          } else if (last.status === 'rejected' && last.rejection === 'denied' && status === 404 && txShadow !== undefined && txShadow.accesskit === 'allow' && txShadow.host !== 'allow') {
            shadowDiff(resource, { correlationId, route }, { id, principal: txShadow.principal, action: resource.writeAction, accesskit: 'allow', host: txShadow.host });
          } else if (last.status === 'refused' && status === 404 && last.evidence.stage === 'authorize' && loaded !== undefined && decided(last.evidence.reasonCode)) {
            if (hostOutcome(resource, current, resource.writeAction, loaded) === 'allow') {
              shadowDiff(resource, { correlationId, route }, { id, principal: current, action: resource.writeAction, accesskit: last.evidence.reasonCode, host: 'allow' });
            }
          }
        },
      };
    });
  };

  // G1-02d: whom a read is for. `snapshot` is the one the run decides on (refreshed by `refresh` after a
  // stale decision); `current` is the principal's snapshot as the directory has it now.
  //   - A session's caller (the node:http routes): the session's cached snapshot, as before; a refresh
  //     replaces it for the session's later requests too.
  //   - A bearer request's caller (the Gateway route): the snapshot read when the request was
  //     authenticated, held for that request only.
  const sessionCaller = (token) => ({
    get snapshot() { return directory.session(token)?.snapshot; },
    refresh: () => directory.refreshSession(token),
    current: () => {
      const s = directory.session(token);
      return s === undefined ? undefined : directory.snapshotOf(s.principalId, s.tenantId);
    },
  });
  const requestCaller = ({ principalId, tenantId, snapshot }) => {
    let held = snapshot;
    return {
      get snapshot() { return held; },
      refresh: () => (held = directory.snapshotOf(principalId, tenantId)),
      current: () => directory.snapshotOf(principalId, tenantId),
    };
  };

  // The epoch of the principal in the session's tenant, from the directory now (undefined: no
  // membership there any more; '' never matches, so the run refreshes and then refuses).
  const epochOf = (principal) => directory.currentAccessEpoch(principal.id, principal.tenantId) ?? '';
  const samePolicy = (tenantId, policyRef) => {
    const active = policies.get(tenantId);
    return active !== undefined && active.policyRef.digest === policyRef.digest && active.policyRef.revision === policyRef.revision;
  };

  // I1-08c: the existing host's decision on a row ('error' if it throws or answers anything else).
  const hostOutcome = (resource, principal, action, row) => {
    try {
      const v = resource.hostAuthorization.check({ principal, action, row });
      return v === 'allow' || v === 'deny' ? v : 'error';
    } catch {
      return 'error';
    }
  };
  // AccessKit refusals that are a decision on the row (a stale or expired context is not a difference).
  const decided = (reasonCode) => reasonCode !== 'STALE_CONTEXT' && reasonCode !== 'DEADLINE_EXCEEDED' && reasonCode !== 'ABORTED' && reasonCode !== 'HOST_ERROR';
  const shadowDiff = (resource, { correlationId, route }, { id, principal, action, accesskit, host }) =>
    log({ correlationId, route, result: 'shadow_diff', resourceType: resource.type, resourceId: id, principalId: principal.id, action, accesskit, host });
  // D2-02c (PR #36 review): a DLP stage runs after AccessKit's allow, and enforcement returns on its
  // refusal without the final check or the transaction. An answer that tells a DLP refusal or failure
  // apart from 404 is given only when the decision still stands now, confirmed as the final check
  // confirms it (03 §2); else it would tell a caller no longer allowed that the row exists:
  //   - the row is read first; then, with no await between them and the verdict, the session's
  //     principal as the directory has it now (not the cached snapshot) is active, an active member,
  //     at the decision's epoch, under the decision's policy, and the row is at the decision's version
  //     (a change of the row, such as becoming restricted, moves its version);
  //   - with the type's host authorization, the host allows the action on that row for that principal.
  // The row lookup is bounded by the request's signal: a lookup that has not answered when the signal
  // aborts, or that fails, confirms nothing. A synchronous store answers at once, also past the
  // deadline (a DLP deadline then stays 503). Anything not confirmed is the indistinguishable 404.
  const disclosableNow = async (resource, caller, tenantId, id, action, decision, signal) => {
    if (decision?.policyRef === undefined || decision.accessEpoch === undefined || decision.resourceVersion === undefined) return false;
    const row = await rowWithin(resource, tenantId, id, signal);
    if (row === UNCONFIRMED || row === undefined) return false;
    const current = caller.current();
    if (current === undefined || !current.active || !current.membershipActive || current.accessEpoch !== decision.accessEpoch
      || !samePolicy(tenantId, decision.policyRef) || resource.resourceOf(row).version !== decision.resourceVersion) return false;
    return resource.hostAuthorization === undefined || hostOutcome(resource, current, action, row) === 'allow';
  };
  // The row now, or UNCONFIRMED: the lookup failed, or had not answered when the request's signal aborted.
  const rowWithin = async (resource, tenantId, id, signal) => {
    let found;
    try {
      found = resource.find(tenantId, id);
    } catch {
      return UNCONFIRMED;
    }
    if (typeof found?.then !== 'function') return found;
    if (signal.aborted) {
      found.then(undefined, () => {});
      return UNCONFIRMED;
    }
    let onAbort;
    const aborted = new Promise((resolve) => {
      onAbort = () => resolve(UNCONFIRMED);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const row = await Promise.race([found, aborted]);
      return signal.aborted ? UNCONFIRMED : row;
    } catch {
      return UNCONFIRMED;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  };

  /**
   * One protected read of one row (E1-01, E1-02): the same for GET /v1/<path>/:id and each list row.
   * I1-08c: with the type's host authorization, composed by AND in the final check; `shadow` (the
   * request's correlation ID and route) logs a difference of the two decisions.
   */
  async function readItem(resource, { id, caller, tenantId, compiled, protection, principal, signal, shadow }) {
    const composed = resource.hostAuthorization !== undefined;
    let loaded; // the row the decision was made on
    let atFinal; // the host's outcome in the last final check
    const r = await enforceRead({
      compiled,
      protection,
      resourceId: id,
      principal,
      expectedAccessEpoch: epochOf(principal),
      signal,
      metrics,
      // D2-02c: the type's output DLP on each string field after the read profile (or none).
      dlp: resource.dlp?.output,
      // The SQL lookup is tenant-scoped; the snapshot and the field values come from this one row.
      load: async () => {
        const row = await resource.find(tenantId, id);
        loaded = row;
        return row === undefined ? undefined : { resource: resource.resourceOf(row), values: resource.valuesOf(row) };
      },
      refreshPrincipal: () => {
        const fresh = caller.refresh();
        return fresh === undefined ? undefined : { principal: fresh, expectedAccessEpoch: epochOf(fresh) };
      },
      finalCheck: finalCheckOf(resource, caller, tenantId, id, (outcome) => { atFinal = outcome; }),
    });
    if (composed && shadow !== undefined && r.status !== 'deliver') {
      shadowOfRead(resource, shadow, { id, current: caller.snapshot ?? principal, stage: r.stage, reasonCode: r.reasonCode, loaded, atFinal });
    }
    return r;
  }

  // I1-08c: a refused read of a type with host authorization: was it a difference of the two decisions?
  // (Only logged; the answer is the refusal.) Shared by readItem and the Gateway's reads (G1-03c).
  function shadowOfRead(resource, shadow, { id, current, stage, reasonCode, loaded, atFinal }) {
    if (stage === 'final_check' && reasonCode === 'FINAL_CHECK_FAILED' && atFinal !== undefined && atFinal !== 'allow') {
      shadowDiff(resource, shadow, { id, principal: current, action: 'read', accesskit: 'allow', host: atFinal });
    } else if (stage === 'authorize' && loaded !== undefined && decided(reasonCode)) {
      // AccessKit refused: what would the host have said?
      const host = hostOutcome(resource, current, 'read', loaded);
      if (host === 'allow') shadowDiff(resource, shadow, { id, principal: current, action: 'read', accesskit: reasonCode, host });
    }
  }

  // 03 §2: just before the answer, the decision's epoch and version against the current ones.
  // The row is read first; the session, policy and epoch after it, with no await between
  // them and the verdict (a revocation during the lookup is seen).
  // I1-08c: then, with the type's host authorization, the host's decision on that row and the current
  // snapshot (whose epoch was just confirmed): anything but allow withholds the answer (AND).
  const finalCheckOf = (resource, caller, tenantId, id, onHost) => async ({ policyRef, accessEpoch, resourceVersion }) => {
    const row = await resource.find(tenantId, id);
    const current = caller.snapshot;
    if (current === undefined) return false;
    if (!samePolicy(tenantId, policyRef)) return 'stale';
    if (epochOf(current) !== accessEpoch) return 'stale';
    if (row === undefined || resource.resourceOf(row).version !== resourceVersion) return 'stale';
    if (resource.hostAuthorization === undefined) return true;
    const outcome = hostOutcome(resource, current, 'read', row);
    onHost?.(outcome);
    return outcome === 'allow';
  };

  /**
   * I1-04: PATCH /v1/tickets/:id (03 §4 更新, 04 §4; ADR-016, ADR-040; INV-11, INV-13).
   * enforceWrite loads the ticket, authorizes `update` on it, validates the patch against the
   * decision (unknown or not allowed fields refuse the whole patch), then calls the commit with
   * only the validated changes. The commit runs the update transaction (write.mjs), which checks
   * the epoch, the version and the permission again under the database's write lock. A response is
   * the committed ticket authorized again for the read profile and sealed, then finally checked.
   *
   * Answers: load or authorize refused -> 404 (as GET); the patch refused by validation or the
   * ticket rules -> 400; expectedVersion not the loaded version, or the row changed before the
   * transaction -> 409 (RV-01: the 400 and the 409 only while the host also allows the update on the
   * row now, else 404); the epoch or the policy changed before the transaction -> the write is
   * decided once more on a refreshed session, then 503; no write lock, or the commit's outcome
   * unknown -> 503; committed -> 200 {"receipt": ..., "item": <sealed>} with the item's version as
   * ETag, or {"receipt": ...} alone when the item is withheld (the commit stands; 04 §4).
   *
   * I1-05 (ADR-041; I06, I07; INV-15): the body names the client's operationId. The transaction
   * commits the change, its receipt and its audit event together. The principal's receipt of the
   * same operation ID is looked up first (and once more in the transaction, under the lock): the
   * same content is answered with that receipt and changes nothing again; other content is 409
   * operation_conflict. A client that lost the answer (or got 503) sends the same request again, or
   * reads GET /v1/operations/:id.
   */
  async function updateItem(resource, { id, token, session, req, signal, correlationId, send, sendBytes, notFound }) {
    const route = `PATCH /v1/${resource.path}/:id`;
    const purpose = resource.updatePurpose;
    const body = await readPatchBody(req, signal);
    if (body.status !== 'ok') {
      // 503: the deadline passed (or the client went away) while the body was being read.
      log({ correlationId, route, result: body.status === 503 ? 'body_deadline' : 'bad_body' });
      // The unread rest of the body (413, 503) is not drained: the connection is closed after the answer.
      return send(body.status, { code: body.code, correlationId }, body.status === 413 || body.status === 503 ? { connection: 'close' } : {});
    }
    const { operationId, expectedVersion, patch } = body;
    const tenantId = session.snapshot.tenantId;
    const principalId = session.snapshot.id;
    const operation = Object.freeze({ operationId, purpose, fingerprint: fingerprintOf(purpose, id, expectedVersion, patch) });
    // The same operation, committed already: answered from its receipt, before any decision.
    const prior = store.findReceipt(tenantId, principalId, operationId);
    if (prior !== undefined) return answerFromReceipt({ resource, prior, operation, id, token, tenantId, signal, correlationId, route, send, sendBytes, notFound });
    for (let attempt = 0; attempt < 2; attempt++) {
      // The second attempt starts from a snapshot read from the directory now.
      const principal = attempt === 0 ? directory.session(token)?.snapshot : directory.refreshSession(token);
      if (principal === undefined) return send(401, { code: 'unauthenticated', correlationId });
      const compiled = policies.get(tenantId);
      const protection = resource.protections.get(tenantId);
      if (compiled === undefined || protection === undefined) {
        log({ correlationId, route, result: 'no_policy' });
        return notFound();
      }
      let tx; // what the transaction (or the commit's own checks) found, when the commit ran
      let txReceipt; // the receipt the transaction wrote or found
      let txShadow; // I1-08c: both decisions in the transaction's re-check, with the host authorization
      let loaded; // the row the decision was made on
      let respHost; // I1-08c: the host's outcome in the response's final check (the item read)
      const respCheck = finalCheckOf(resource, sessionCaller(token), tenantId, id, (outcome) => { respHost = outcome; });
      const r = await enforceWrite({
        compiled,
        resourceType: protection.resourceType,
        action: resource.writeAction,
        resourceId: id,
        principal,
        expectedAccessEpoch: epochOf(principal),
        input: patch,
        signal,
        metrics,
        // D2-02c: the type's input DLP on the validated values, before the commit (or none).
        inputDlp: resource.dlp?.input,
        load: async () => {
          const row = await resource.find(tenantId, id);
          loaded = row;
          return row === undefined ? undefined : resource.resourceOf(row);
        },
        refreshPrincipal: () => {
          const fresh = directory.refreshSession(token);
          return fresh === undefined ? undefined : { principal: fresh, expectedAccessEpoch: epochOf(fresh) };
        },
        // Synchronous from here to the transaction's end: nothing else of this process runs between
        // the checks and the COMMIT.
        // The expected version is compared in the transaction, after the receipt lookup (PR #23
        // review): the same operation committed meanwhile is a duplicate, not a conflict.
        commit: (command) => {
          const out = resource.update({
            tenantId,
            id: command.target.id,
            principalId: principal.id,
            accessEpoch: command.accessEpoch,
            version: command.target.version,
            expectedVersion,
            changes: command.changes,
            // The permission again, on the transaction's snapshot and row, with the active policy:
            // an allow for the same action that still covers every changed field. Its evidence goes
            // into the audit event.
            authorize: (p, row) => {
              if (!samePolicy(tenantId, compiled.policyRef)) return { allow: false };
              const d = authorize(compiled, { principal: p, resource: resource.resourceOf(row), action: command.target.action, expectedAccessEpoch: p.accessEpoch });
              const allow = d.outcome === 'allow' && Object.keys(command.changes).every((f) => d.fields.includes(f));
              // I1-08c: and the existing host's decision on the same snapshot and row (AND).
              if (resource.hostAuthorization !== undefined) {
                const host = hostOutcome(resource, p, command.target.action, row);
                txShadow = { principal: p, accesskit: allow ? 'allow' : d.reasonCode ?? 'fields', host };
                if (host !== 'allow') return { allow: false };
              }
              return allow ? { allow, evidence: d.evidence } : { allow: false };
            },
            operation,
            record: { decisionId: randomUUID(), eventId: randomUUID(), at: new Date(now()).toISOString() },
          });
          tx = out.status;
          txReceipt = out.receipt;
          return out.status === 'committed' ? { status: 'committed', after: { resource: resource.resourceOf(out.row), values: resource.valuesOf(out.row) } } : REJECTED;
        },
        respond: { protection, dlp: resource.dlp?.output, finalCheck: (c) => { respHost = undefined; return respCheck(c); } },
      });
      const entry = { correlationId, route, result: r.status, retried: attempt > 0, evidence: r.evidence };
      if (r.status === 'committed') {
        // The receipt only while the principal is still active and a member, as of now (ADR-041 §4;
        // PR #23 review): a deactivation after the COMMIT, during the response's final check, gets
        // the same 404. The commit stands; the receipt shows again if the principal is active again.
        if (!receiptVisible(principalId, tenantId)) {
          log({ ...entry, reason: 'receipt_withheld' });
          return notFound();
        }
        log(entry);
        // I1-08c: the response item withheld by the host's read check, AccessKit having allowed it.
        const rr = r.responseRefused;
        if (rr !== undefined && rr.stage === 'final_check' && rr.reasonCode === 'FINAL_CHECK_FAILED' && respHost !== undefined && respHost !== 'allow') {
          shadowDiff(resource, { correlationId, route }, { id, principal: directory.session(token)?.snapshot ?? principal, action: 'read', accesskit: 'allow', host: respHost });
        }
        const receipt = receiptOf(txReceipt);
        if (r.response === undefined) return sendBytes(200, receiptBody(receipt));
        const version = r.evidence.response.decision.resourceVersion;
        return sendBytes(200, receiptBody(receipt, r.response.copyBytes()), { etag: `"${version}"` });
      }
      if (r.status === 'rejected') {
        log({ ...entry, reason: tx });
        // The same operation committed meanwhile (another request of it reached the lock first).
        if (tx === 'duplicate') return answerFromReceipt({ resource, prior: txReceipt, operation, id, token, tenantId, signal, correlationId, route, send, sendBytes, notFound });
        // Other content under an operation ID committed meanwhile: 409 only while the receipt is
        // visible (PR #23 review; the transaction looks up the receipt before it checks the epoch).
        if (tx === 'operation_conflict') return receiptVisible(principalId, tenantId) ? send(409, { code: 'operation_conflict', correlationId }) : notFound();
        // The epoch, the policy or the permission changed between the decision and the
        // transaction: decided once more from the start, never committed on the old decision.
        if ((tx === 'stale' || tx === 'denied') && attempt === 0) continue;
        // RV-01 (DOC-17 R-02): 409 and 400 tell the row exists, so only while the host also allows the
        // update on the row now, at the decision's version; else decided once more, then 404.
        if (tx === 'conflict' || tx === 'invalid') {
          if (await disclosableNow(resource, sessionCaller(token), tenantId, id, resource.writeAction, r.evidence?.decision, signal)) {
            return tx === 'conflict' ? send(409, { code: 'version_conflict', correlationId }) : send(400, { code: 'bad_request', correlationId });
          }
          if (attempt === 0) continue;
          return notFound();
        }
        if (tx === 'denied') {
          if (txShadow !== undefined && txShadow.accesskit === 'allow' && txShadow.host !== 'allow') {
            shadowDiff(resource, { correlationId, route }, { id, principal: txShadow.principal, action: resource.writeAction, accesskit: 'allow', host: txShadow.host });
          }
          return notFound();
        }
        return send(503, { code: 'unavailable', correlationId }); // stale twice, busy
      }
      log(entry);
      if (r.status === 'commit_unknown') return send(503, { code: 'unavailable', correlationId });
      // Refused: nothing was committed by this run.
      // D2-02c: input content refused by DLP is a bad request; a DLP failure is 503.
      // Either only when the host also allows the update on the row now (PR #36 review); else 404.
      // RV-01 (DOC-17 R-01): a validation refusal (400) likewise; not confirmed (the row may have
      // changed since the decision), decided once more, then 404 (N-01).
      const validated = r.stage === 'validate' ? await disclosableNow(resource, sessionCaller(token), tenantId, id, resource.writeAction, r.evidence?.decision, signal) : undefined;
      if (validated === false && attempt === 0) continue;
      const refused = validated !== undefined ? (validated ? 400 : 404)
        : r.stage === 'load' && r.reasonCode === 'HOST_ERROR' ? 500
          : isDlpStage(r.stage) && !(await disclosableNow(resource, sessionCaller(token), tenantId, id, resource.writeAction, r.evidence?.decision, signal)) ? 404
            : r.stage === 'commit' || r.reasonCode === 'DEADLINE_EXCEEDED' || r.reasonCode === 'ABORTED' || (isDlpStage(r.stage) && DLP_UNAVAILABLE.has(r.reasonCode)) ? 503
              : r.stage === 'dlp_input' ? 400
                : 404;
      if (refused === 500) return send(500, { code: 'internal_error', correlationId });
      if (refused === 503) return send(503, { code: 'unavailable', correlationId });
      // A refusal by the decision (404) or the validation (400) may come from the change of another
      // run of this same operation, committed after this run's receipt lookup and before its load
      // (PR #23 review): the transaction's receipt lookup is never reached, so look once more.
      const late = store.findReceipt(tenantId, principalId, operationId);
      if (late !== undefined) return answerFromReceipt({ resource, prior: late, operation, id, token, tenantId, signal, correlationId, route, send, sendBytes, notFound });
      if (refused === 400) return send(400, { code: 'bad_request', correlationId });
      // I1-08c: AccessKit refused the update; what would the host have said? (Only logged.)
      if (resource.hostAuthorization !== undefined && r.stage === 'authorize' && loaded !== undefined && decided(r.reasonCode)) {
        const current = directory.session(token)?.snapshot ?? principal;
        if (hostOutcome(resource, current, resource.writeAction, loaded) === 'allow') {
          shadowDiff(resource, { correlationId, route }, { id, principal: current, action: resource.writeAction, accesskit: r.reasonCode, host: 'allow' });
        }
      }
      return notFound();
    }
    return send(503, { code: 'unavailable', correlationId });
  }

  /** I1-05 (ADR-041 §4): receipts are shown only while the principal and its membership in the tenant are active, as the directory has them now. */
  const receiptVisible = (principalId, tenantId) => {
    const current = directory.snapshotOf(principalId, tenantId);
    return current !== undefined && current.active && current.membershipActive;
  };

  /**
   * I1-05: the answer to an operation that was committed already (I07). Other content under the same
   * operation ID: 409. The same content: the receipt as committed, and the ticket as it is now,
   * read like a GET (authorized again, sealed, finally checked; left out if it is not delivered).
   * Only for a principal that is still active and a member of the tenant (else 404, as anything, also
   * for other content: PR #23 review), checked before the content and the read and again after it, with no await between that check and the answer
   * (PR #23 review: a deactivation during the read's load or final check is seen).
   */
  async function answerFromReceipt({ resource, prior, operation, id, token, tenantId, signal, correlationId, route, send, sendBytes, notFound }) {
    // Visibility first, then the content (PR #23 review): a 409 would tell a principal no longer
    // active, or no longer a member, that the receipt exists.
    const principal = directory.refreshSession(token);
    if (principal === undefined || !receiptVisible(principal.id, tenantId)) {
      log({ correlationId, route, result: 'replay_refused' });
      return notFound();
    }
    if (prior.fingerprint !== operation.fingerprint || prior.purpose !== operation.purpose) {
      log({ correlationId, route, result: 'operation_conflict' });
      return send(409, { code: 'operation_conflict', correlationId });
    }
    const compiled = policies.get(tenantId);
    const protection = resource.protections.get(tenantId);
    const read = compiled === undefined || protection === undefined ? undefined : await readItem(resource, { id, caller: sessionCaller(token), tenantId, compiled, protection, principal, signal, shadow: { correlationId, route } });
    // Again, now: the read awaited its load and final check.
    if (!receiptVisible(principal.id, tenantId)) {
      log({ correlationId, route, result: 'replay_refused' });
      return notFound();
    }
    log({ correlationId, route, result: 'replayed', item: read?.status === 'deliver', evidence: read?.evidence });
    if (read?.status !== 'deliver') return sendBytes(200, receiptBody(receiptOf(prior)));
    return sendBytes(200, receiptBody(receiptOf(prior), read.response.copyBytes()), { etag: `"${read.evidence.decision.resourceVersion}"` });
  }

  /** I1-06: the answer for a body that did not pass (as the PATCH body). */
  const badBody = (body, { correlationId, route, send }) => {
    log({ correlationId, route, result: body.status === 503 ? 'body_deadline' : 'bad_body' });
    return send(body.status, { code: body.code, correlationId }, body.status === 413 || body.status === 503 ? { connection: 'close' } : {});
  };

  /**
   * I1-06: a PAP operation committed already (ADR-041 §4, as answerFromReceipt without an item): 404
   * unless the principal is still active and a member (checked first: a 409 would tell that the
   * receipt exists), 409 for other content, else the receipt.
   */
  function answerPapFromReceipt(prior, operation, { token, correlationId, route, send, notFound }) {
    const principal = directory.refreshSession(token);
    if (principal === undefined || !receiptVisible(principal.id, principal.tenantId)) {
      log({ correlationId, route, result: 'replay_refused' });
      return notFound();
    }
    if (prior.fingerprint !== operation.fingerprint || prior.purpose !== operation.purpose) {
      log({ correlationId, route, result: 'operation_conflict' });
      return send(409, { code: 'operation_conflict', correlationId });
    }
    log({ correlationId, route, result: 'replayed' });
    return send(200, { receipt: receiptOf(prior) });
  }

  /** I1-06: the PAP transaction's outcome, other than committed, as an answer. */
  function papRejected(r, operation, ctx) {
    const { tenantId, id: principalId } = ctx.session.snapshot;
    const { correlationId, route, send, notFound } = ctx;
    if (r.status === 'commit_unknown') return send(503, { code: 'unavailable', correlationId });
    log({ correlationId, route, result: 'rejected', reason: r.status });
    if (r.status === 'duplicate') return answerPapFromReceipt(r.receipt, operation, ctx);
    if (r.status === 'operation_conflict') return receiptVisible(principalId, tenantId) ? send(409, { code: 'operation_conflict', correlationId }) : notFound();
    if (r.status === 'conflict') return send(409, { code: operation.purpose === PUBLISH_PURPOSE ? 'revision_conflict' : 'policy_conflict', correlationId });
    if (r.status === 'invalid') return send(400, { code: 'invalid_policy', correlationId });
    if (r.status === 'busy') return send(503, { code: 'unavailable', correlationId });
    return notFound(); // denied, not_found
  }

  /**
   * I1-06: before a refusal outside the transaction (permission, document, target), the receipt of the
   * same operation once more (PR #24 review; ADR-041 §2): another run may have committed it after this
   * run's first lookup, and the transaction's own lookup is never reached. True if it answered.
   */
  const lateReceipt = (operation, ctx) => {
    const { tenantId, id: principalId } = ctx.session.snapshot;
    const late = store.findReceipt(tenantId, principalId, operation.operationId);
    if (late === undefined) return false;
    answerPapFromReceipt(late, operation, ctx);
    return true;
  };

  const papRecord = () => ({ decisionId: randomUUID(), eventId: randomUUID(), at: new Date(now()).toISOString() });
  /**
   * I1-06: runs a PAP transaction. One that throws was rolled back (an audit event or receipt that
   * cannot be written rolls back the change with it; INV-15): 503, as a ticket update's commit_unknown.
   */
  const papCommit = (run, { correlationId, route }) => {
    try {
      return run();
    } catch (e) {
      log({ correlationId, route, result: 'commit_unknown', error: e instanceof Error ? e.name : 'unknown' });
      return { status: 'commit_unknown' };
    }
  };
  const operationOf = (operationId, purpose, content) =>
    Object.freeze({ operationId, purpose, fingerprint: `sha256:${createHash('sha256').update(canonical([purpose, ...content])).digest('hex')}` });

  /**
   * I1-06: POST /v1/policies. The body first (as PATCH), then the receipt of the same operation, then
   * the permission (404 without it), then the document: ADR-024 and a full compile against the host
   * catalog, for the session's tenant (400 invalid_policy). The transaction checks the principal and
   * the permission again under the write lock and stores the revision with its receipt and event.
   */
  async function publishPolicy(ctx) {
    const { session, correlationId, route, send, notFound } = ctx;
    const body = await readPublishBody(ctx.req, ctx.signal);
    if (body.status !== 'ok') return badBody(body, ctx);
    const { tenantId, id: principalId } = session.snapshot;
    const operation = operationOf(body.operationId, PUBLISH_PURPOSE, [sha256(body.bytes)]);
    const prior = store.findReceipt(tenantId, principalId, operation.operationId);
    if (prior !== undefined) return answerPapFromReceipt(prior, operation, ctx);
    if (!directory.papPermitted(principalId, tenantId, PAP_PUBLISH)) {
      log({ correlationId, route, result: 'pap_refused' });
      return lateReceipt(operation, ctx) || notFound();
    }
    const c = pap.source.compileBytes(body.bytes);
    if (c.status !== 'ok' || c.compiled.tenantId !== tenantId) {
      log({ correlationId, route, result: 'invalid_policy', reason: c.status !== 'ok' ? c.reason : 'tenant_mismatch' });
      return lateReceipt(operation, ctx) || send(400, { code: 'invalid_policy', correlationId });
    }
    const r = papCommit(() => pap.admin.publish({ tenantId, principalId, bytes: body.bytes, ref: c.ref, catalogDigest: pap.source.catalogRef.digest, operation, record: papRecord() }), ctx);
    if (r.status !== 'committed') return papRejected(r, operation, ctx);
    log({ correlationId, route, result: 'committed' });
    return send(200, { receipt: receiptOf(r.receipt), policy: c.ref });
  }

  /**
   * I1-06: PUT /v1/policies/active. The body, the receipt of the same operation, the permission (404
   * without it); the target must be a stored revision of the tenant with that digest (else 404) that
   * still compiles with the host catalog and with the tenant's read profile (else 400 invalid_policy).
   * The transaction compares the active revision with the expected one (409 policy_conflict) and
   * switches it, moving the tenant policy epoch forward, with the receipt and the event.
   */
  async function activatePolicy(ctx) {
    const { session, correlationId, route, send, notFound } = ctx;
    const body = await readActivateBody(ctx.req, ctx.signal);
    if (body.status !== 'ok') return badBody(body, ctx);
    const { tenantId, id: principalId } = session.snapshot;
    const { expected, target } = body;
    const operation = operationOf(body.operationId, ACTIVATE_PURPOSE, [expected, target]);
    const prior = store.findReceipt(tenantId, principalId, operation.operationId);
    if (prior !== undefined) return answerPapFromReceipt(prior, operation, ctx);
    if (!directory.papPermitted(principalId, tenantId, PAP_ACTIVATE)) {
      log({ correlationId, route, result: 'pap_refused' });
      return lateReceipt(operation, ctx) || notFound();
    }
    const stored = pap.source.revision(tenantId, target);
    if (stored.status === 'not_found') {
      log({ correlationId, route, result: 'no_revision' });
      return lateReceipt(operation, ctx) || notFound();
    }
    if (stored.status !== 'ok') {
      log({ correlationId, route, result: 'invalid_policy', reason: stored.reason });
      return lateReceipt(operation, ctx) || send(400, { code: 'invalid_policy', correlationId });
    }
    const r = papCommit(() => pap.admin.activate({ tenantId, principalId, expected, target, catalogDigest: pap.source.catalogRef.digest, operation, record: papRecord() }), ctx);
    if (r.status !== 'committed') return papRejected(r, operation, ctx);
    log({ correlationId, route, result: 'committed' });
    return send(200, { receipt: receiptOf(r.receipt), policy: target });
  }

  /** I1-06: GET /v1/policies/active, for a principal with either PAP permission (else 404). */
  function getActivePolicy({ session, correlationId, route, send, notFound }) {
    const { tenantId, id: principalId } = session.snapshot;
    if (!directory.papPermitted(principalId, tenantId, PAP_PUBLISH) && !directory.papPermitted(principalId, tenantId, PAP_ACTIVATE)) {
      log({ correlationId, route, result: 'pap_refused' });
      return notFound();
    }
    log({ correlationId, route, result: 'found' });
    return send(200, { policy: pap.source.activeRef(tenantId) });
  }

  /**
   * I1-05: GET /v1/operations/:id (contracts/11 §4): the session's principal's own receipt in the
   * session's tenant. Unknown, another principal's or another tenant's operation, or a principal no
   * longer active there: the same 404 (ADR-023). A 404 also means "not committed": a client that got
   * 503 may send the same operation again.
   */
  function getOperation(rawId, session, correlationId, send, notFound) {
    const route = 'GET /v1/operations/:id';
    let operationId;
    try {
      operationId = decodeURIComponent(rawId);
    } catch {
      return notFound();
    }
    if (!OPAQUE.test(operationId)) return notFound();
    const { id: principalId, tenantId } = session.snapshot;
    const row = receiptVisible(principalId, tenantId) ? store.findReceipt(tenantId, principalId, operationId) : undefined;
    log({ correlationId, route, result: row === undefined ? 'not_found' : 'found' });
    return row === undefined ? notFound() : send(200, { receipt: receiptOf(row) });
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

  /** I1-02, I1-03: GET /v1/<path>?limit=N&<filter>=V&cursor=C (see the header; for tickets, the filter is status). */
  async function listItems(resource, rawQuery, token, session, signal, correlationId, send, sendBytes, notFound) {
    const route = `GET /v1/${resource.path}`;
    const listFilters = resource.listFilters;
    const query = parseListQuery(rawQuery, listFilters);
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
      const protection = resource.protections.get(tenantId);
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
      if (filters.some((f) => { const field = listFilters[f.name].field; return !Object.hasOwn(shown, field) || 'const' in shown[field]; })) {
        log({ correlationId, route, result: 'unsupported', reason: 'filter_not_shown' });
        return send(400, { code: 'bad_request', correlationId });
      }
      // I1-08c: the existing host's read rule as SQL, ANDed with the plan before LIMIT.
      let host;
      if (resource.hostAuthorization !== undefined) {
        host = resource.hostAuthorization.listClause({ principal, action: protection.action });
        if (host === undefined) {
          log({ correlationId, route, result: 'unsupported', reason: 'host_condition' });
          return notFound();
        }
      }
      // One more row than the page, to know whether there is a next one.
      const listed = resource.listIds(plan, { filters: filters.map((f) => ({ ...listFilters[f.name], value: f.value })), after: bound?.position, limit: limit + 1, ...(host === undefined ? {} : { host }) });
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
        const r = await readItem(resource, { id, caller: sessionCaller(token), tenantId, compiled, protection, principal, signal, shadow: { correlationId, route } });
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
      for (const id of pageIds) reread.push(await resource.find(tenantId, id));
      const latest = directory.session(token);
      if (latest === undefined || latest.snapshot === undefined) return send(401, { code: 'unauthenticated', correlationId });
      // Each row still at its authorized version, and still matching the filters (a row changed after
      // the listing and before its load would otherwise come back contradicting them).
      const rowsUnchanged = reread.every((row, i) => {
        if (row === undefined) return false;
        const r = resource.resourceOf(row);
        return r.version === versions[i] && filters.every((f) => r.attributes[listFilters[f.name].attribute] === f.value);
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
