// A mock of the Retraced Publisher API for the I1-07 contract tests (ADR-043). It is stricter than
// Retraced, so that an adapter that drifts from the published request shape fails here:
//
// - the request shape of swagger.json at v1.13.1 (blob ee54480a…, last changed in acf6d4c, the same
//   blob at main when checked): POST /publisher/v1/project/{projectId}/event, `Authorization:
//   token=<token>`, an application/json CreateEventRequest with `action` and `crud` (c/r/u/d);
//   `is_anonymous` must be true when there is no actor (the swagger's description);
// - only the properties the swagger lists (the swagger says additionalProperties, but the real
//   v1.13.1 also answers 400 to an unknown property: I1-09), strings where the swagger has strings,
//   `fields` of strings only;
// - and stricter: an actor with `id` and `name` (the docs' "mandatory" fields).
//
// The answer is the swagger's 201 `{ id, hash }` (32 and 64 hex characters). As in the real server
// (I1-09), the hash covers the new event's ID, so the same bytes sent twice get two IDs and two hashes. Faults are queued per
// request (`fault(...)`): a status with headers and body, a redirect, a dropped connection, or a
// delay. Everything the mock accepted is kept in `events` (with the Authorization header seen).
// It listens on a loopback port chosen by the OS and never talks to anything else.
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

const TOP = new Set(['action', 'crud', 'group', 'created', 'actor', 'target', 'source_ip', 'description', 'is_anonymous', 'is_failure', 'fields', 'component', 'version', 'external_id', 'metadata']);
const NODE_KEYS = {
  group: new Set(['id', 'name']),
  actor: new Set(['id', 'name', 'href', 'fields']),
  target: new Set(['id', 'name', 'href', 'type', 'fields']),
};
const STRINGS = ['action', 'created', 'source_ip', 'description', 'component', 'version', 'external_id'];
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const stringMap = (v) => isObject(v) && Object.values(v).every((x) => typeof x === 'string');

/** Why a body is not a CreateEventRequest the mock accepts, or undefined. */
export function createEventRequestProblem(body) {
  if (!isObject(body)) return 'body';
  for (const k of Object.keys(body)) if (!TOP.has(k)) return `unknown property ${k}`;
  if (typeof body.action !== 'string' || body.action.length === 0) return 'action';
  if (!['c', 'r', 'u', 'd'].includes(body.crud)) return 'crud';
  for (const k of STRINGS) if (k in body && typeof body[k] !== 'string') return k;
  if ('created' in body && !DATE_TIME.test(body.created)) return 'created';
  for (const k of ['is_anonymous', 'is_failure']) if (k in body && typeof body[k] !== 'boolean') return k;
  for (const k of ['fields', 'metadata']) if (k in body && !stringMap(body[k])) return k;
  for (const [node, keys] of Object.entries(NODE_KEYS)) {
    if (!(node in body)) continue;
    const v = body[node];
    if (!isObject(v)) return node;
    for (const [k, x] of Object.entries(v)) {
      if (!keys.has(k)) return `unknown property ${node}.${k}`;
      if (k === 'fields' ? !stringMap(x) : typeof x !== 'string') return `${node}.${k}`;
    }
  }
  if ('actor' in body && (typeof body.actor.id !== 'string' || typeof body.actor.name !== 'string')) return 'actor';
  if (!('actor' in body) && body.is_anonymous !== true) return 'is_anonymous';
  return undefined;
}

/**
 * Starts the mock. `fault(f)` queues one answer for the next request instead of the normal one:
 * `{ status, headers?, body? }`, `{ redirect: url }`, `{ drop: true }` (connection destroyed before
 * an answer) or `{ delayMs, then? }` (wait, then answer `then` or normally). A fault that answers
 * a status still records nothing.
 */
export async function startRetracedMock({ projectId = 'project-1', token = 'publisher-token' } = {}) {
  const events = [];
  const requests = [];
  const faults = [];
  const path = `/publisher/v1/project/${encodeURIComponent(projectId)}/event`;

  const answer = (res, status, body, headers = {}) => {
    const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(text);
  };

  const normal = (req, res, raw) => {
    if (req.method !== 'POST' || req.url !== path) return answer(res, 404, { error: 'not found' });
    if (req.headers.authorization !== `token=${token}`) return answer(res, 401, { error: 'unauthorized' });
    if (!/^application\/json(?:;|$)/.test(req.headers['content-type'] ?? '')) return answer(res, 400, { error: 'content-type' });
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return answer(res, 400, { error: 'json' });
    }
    const problem = createEventRequestProblem(body);
    if (problem !== undefined) return answer(res, 400, { error: problem });
    const id = randomBytes(16).toString('hex');
    const hash = createHash('sha256').update(id).update(raw).digest('hex');
    events.push({ id, hash, body, authorization: req.headers.authorization });
    return answer(res, 201, { id, hash });
  };

  const respond = async (req, res, raw, f) => {
    if (f === undefined) return normal(req, res, raw);
    if (f.drop) return req.socket.destroy();
    if (f.redirect) return answer(res, 307, '', { location: f.redirect });
    if (f.delayMs !== undefined) {
      await new Promise((r) => setTimeout(r, f.delayMs));
      if (res.destroyed || req.socket.destroyed) return undefined;
      return respond(req, res, raw, f.then);
    }
    return answer(res, f.status, f.body, f.headers);
  };

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method, url: req.url, headers: { ...req.headers }, body: raw });
      respond(req, res, raw, faults.shift()).catch(() => req.socket.destroy());
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    projectId,
    token,
    events,
    requests,
    fault: (f) => faults.push(f),
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
