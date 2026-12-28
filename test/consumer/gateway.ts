// G1-02b: type check of @accesskit-js/gateway inside the throwaway consumer of scripts/package-check.mjs
// (lib "dom" for Request and Response, as identity-jose.ts). Not executed. No Hono type is reachable.
import {
  createBearerAuthenticator, createGateway, GATEWAY_LIMITS,
  type BearerAuthenticator, type VerifiedIdentity,
  type AnswerStatus, type AuthResult, type Gateway, type GatewayEvent, type GatewayRoute, type JsonValue, type RouteAnswer, type RouteInput,
} from '@accesskit-js/gateway';
import type { JwksVerifier } from '@accesskit-js/identity-jose/jwks';
import { parseStrictJson, withinJsonLimits, type JsonLimits, type JsonResult } from '@accesskit-js/gateway/json';

interface Principal { readonly id: string }
const handwritten = {
  method: 'PATCH', path: '/v1/tickets/:id', body: 'json', query: { view: { maxLength: 8 } },
  async handle(input: RouteInput<Principal>): Promise<RouteAnswer> {
    const body: JsonValue | undefined = input.body;
    const id: string | undefined = input.params['id'];
    const status: AnswerStatus = 200;
    return { status, body: { id: id ?? null, who: input.principal.id, got: body ?? null } };
  },
} as const;
const route: GatewayRoute<Principal> = fixedRoute<Principal>({ path: '/v1/ready', body: { ok: true } });
const authenticate = async (headers: Headers): Promise<AuthResult<Principal>> =>
  headers.get('authorization') === null ? { status: 'rejected' } : { status: 'authenticated', principal: { id: 'svc-1' } };
// @ts-expect-error only a Facade-built route is registered
createGateway({ routes: [handwritten], authenticate });
// @ts-expect-error spreading a registered route drops its identity
createGateway({ routes: [{ ...route }], authenticate });
const gateway: Gateway = createGateway({ routes: [route], authenticate, log: (e: GatewayEvent) => void e.kind });
const answer: Promise<Response> = gateway.fetch(new Request('http://consumer.test/v1/tickets/t-1'));
void answer;
// @ts-expect-error a handler answers with a closed status only
const redirect: RouteAnswer = { status: 302, body: {} };
// @ts-expect-error HEAD is never a route's method
const head: GatewayRoute<Principal> = { ...route, method: 'HEAD' };
void redirect; void head;

// G1-02e: an answer may carry an etag (DOC-10 (b)); the JSON check is its own entry (DOC-10 (c)).
const tagged: RouteAnswer = { status: 200, body: { id: 't-1' }, etag: 'v-1' };
// @ts-expect-error an etag is a string
const numbered: RouteAnswer = { status: 200, body: {}, etag: 1 };
// @ts-expect-error exactOptionalPropertyTypes: an etag that is present is a string, never undefined
const missing: RouteAnswer = { status: 200, body: {}, etag: undefined };
const jsonLimits: JsonLimits = { maxDepth: 16, maxNodes: 10000 };
const parsed: JsonResult = parseStrictJson(new Uint8Array(0), jsonLimits);
const within: boolean = withinJsonLimits('{}', jsonLimits);
void tagged; void numbered; void missing; void parsed; void within;

// G1-02c: a JwksVerifier's verify is the verifier the Bearer part takes (ADR-058, ADR-059 §7).
declare const jwks: JwksVerifier;
const bearer: BearerAuthenticator<Principal> = createBearerAuthenticator<Principal>({
  verify: (token, now, signal) => jwks.verify(token, now, signal),
  now: () => new Date(),
  resolve: async (identity: VerifiedIdentity) => ({ status: 'authenticated', principal: { id: `${identity.profileId}:${identity.subject}` } }),
});
// G1-01d: a verify written for G1-02c (no signal) still type-checks.
const older: BearerAuthenticator<Principal> = createBearerAuthenticator<Principal>({
  verify: (token, now) => jwks.verify(token, now),
  now: () => new Date(),
  resolve: async () => ({ status: 'rejected' }),
});
void older;
const withBearer: Gateway = createGateway({ routes: [route], authenticate: bearer, limits: { maxConcurrent: 32 } });
const most: number = GATEWAY_LIMITS.maxConcurrent;
// @ts-expect-error resolve sees the verified identity only: no claims, no token
const claims = (identity: VerifiedIdentity): unknown => identity.claims;
void withBearer; void most; void claims;

// G1-03b: ./upstream (ADR-060 §4). The host's fetch is globalThis.fetch; the result is a closed union.
import {
  createUpstream, UPSTREAM_LIMITS, UNAVAILABLE_REASONS, USER_AGENT,
  type Upstream, type UpstreamEndpoint, type UpstreamEvent, type UpstreamResult, type UnavailableReason,
} from '@accesskit-js/gateway/upstream';
const article: UpstreamEndpoint = { origin: 'https://articles.example', path: '/api/articles/:id', contentType: 'application/json', statuses: { 200: 'ok', 404: 'not_found' } };
const upstream: Upstream = createUpstream({
  endpoints: { article },
  fetch: (url, init) => fetch(url, init),
  credentials: async () => 'Bearer synthetic',
  limits: { deadlineMs: 2000 },
  observe: (e: UpstreamEvent) => void e.outcome,
});
async function readArticle(signal: AbortSignal): Promise<string> {
  const r: UpstreamResult = await upstream.call('article', { id: 'a-1' }, signal);
  switch (r.status) {
    case 'ok': return JSON.stringify(r.value);
    case 'unavailable': { const why: UnavailableReason = r.reason; return why; }
    case 'not_found': case 'deadline': case 'aborted': return r.status;
  }
}
// @ts-expect-error v0.1 is read-only: GET is the only method
const posting: UpstreamEndpoint = { ...article, method: 'POST' };
// @ts-expect-error a status is taken as ok or not_found only
const redirecting: UpstreamEndpoint = { ...article, statuses: { 302: 'follow' } };
void readArticle; void posting; void redirecting; void UPSTREAM_LIMITS.deadlineMs; void UNAVAILABLE_REASONS; void USER_AGENT;

// G1-03c: @accesskit-js/gateway/facade (ADR-060 §1-§3, §5) builds the routes createGateway takes; the gateway's
// metrics hook (§6) has the MetricsPort shape.
import {
  fixedRoute, readRoute, listRoute, receiptRoute, upstreamLoad, MAX_FIXED_BYTES, UPSTREAM_USES,
  type ReadOutcome, type ReadRequest, type ReadSetup, type UpstreamLoad, type UpstreamUse,
} from '@accesskit-js/gateway/facade';
import type { CompiledPolicy, PrincipalSnapshot } from '@accesskit-js/core';
import type { CompiledProtection } from '@accesskit-js/protector-json';
import { UNMATCHED_ROUTE, type GatewayAnswerLabels, type GatewayMetricsPort } from '@accesskit-js/gateway';
declare const compiled: CompiledPolicy;
declare const protection: CompiledProtection;
declare const snapshot: PrincipalSnapshot;
const fromUpstream: UpstreamLoad = upstreamLoad(upstream, 'article', (value, { id, principal }) =>
  (value === null ? undefined : { resource: { type: 'Article', id, tenantId: principal.tenantId, version: '1', attributes: {} }, values: { id, body: JSON.stringify(value) } }),
{ params: ({ id }) => ({ id }) });
const read: GatewayRoute<Principal> = readRoute<Principal>({
  path: '/v1/articles/:id',
  prepare: (request: ReadRequest<Principal>): ReadSetup | undefined => (request.id === '' ? undefined : {
    compiled, protection, principal: snapshot, expectedAccessEpoch: snapshot.accessEpoch, load: fromUpstream,
    finalCheck: ({ accessEpoch }) => (accessEpoch === snapshot.accessEpoch ? true : 'stale'),
    settled: (o: ReadOutcome) => { const use: UpstreamUse | undefined = o.upstream; const status: 200 | 404 | 500 | 503 = o.status; void use; void status; },
  }),
});
// @ts-expect-error the final check is required (INV-11)
const unchecked: ReadSetup = { compiled, protection, principal: snapshot, expectedAccessEpoch: 'e', load: () => undefined };
const list: GatewayRoute<Principal> = listRoute<Principal>({
  path: '/v1/tickets', statuses: ['open'],
  prepare: () => ({
    compiled, protection, principal: snapshot, expectedAccessEpoch: snapshot.accessEpoch,
    select: () => ({ status: 'ok', rows: [] }), checkItem: () => true,
    finish: status => status === 200 ? { status: 200 } : { status },
  }),
});
const receipt: GatewayRoute<Principal> = receiptRoute<Principal>({
  path: '/v1/operations/:id',
  prepare: () => ({ lookup: () => undefined, visible: () => true }),
});
const health: GatewayRoute<Principal> = fixedRoute<Principal>({ path: '/v1/health', body: { ok: true } });
const counted: GatewayMetricsPort = { increment: (name: 'gateway_answer', labels: GatewayAnswerLabels) => void [name, labels.route, labels.status] };
const composed: Gateway = createGateway({ routes: [read, list, receipt, health], authenticate, metrics: counted });
void unchecked; void composed; void MAX_FIXED_BYTES; void UPSTREAM_USES; void UNMATCHED_ROUTE;

// G1-03d: writeRoute (ADR-060 §3; contracts/11 §4): the host's transaction answers from a closed set of
// outcomes; the final check, the operation lookup and the receipt's visibility are required. RV-01:
// confirm is optional, but without it a 400 or 409 is never answered (404).
import {
  writeRoute, COMMIT_REJECTIONS,
  type CommitRejection, type PriorOperation, type WriteCommit, type WriteOutcome, type WriteRequest, type WriteSetup,
} from '@accesskit-js/gateway/facade';
const write: GatewayRoute<Principal> = writeRoute<Principal>({
  path: '/v1/articles/:id',
  prepare: (request: WriteRequest<Principal>): WriteSetup | undefined => (request.attempt === 2 && request.patch['title'] === undefined ? undefined : {
    compiled, action: 'update', protection, principal: snapshot, expectedAccessEpoch: snapshot.accessEpoch,
    load: () => undefined,
    commit: (command): WriteCommit => (command.changes['title'] === undefined
      ? { status: 'rejected', reason: 'invalid' }
      : { status: 'committed', after: undefined, receipt: {
        operationId: request.operationId, status: 'committed', purpose: 'article.update', resourceType: 'Article',
        resourceId: request.id, resourceVersion: '8', committedAt: '2026-12-19T00:00:00.000Z',
      } }),
    finalCheck: () => true,
    prior: (): PriorOperation | undefined => undefined,
    visible: () => true,
    confirm: (c): boolean => c.resourceVersion !== '' && c.accessEpoch === snapshot.accessEpoch && c.signal?.aborted !== true,
    settled: (o: WriteOutcome) => { const status: 200 | 400 | 404 | 409 | 500 | 503 = o.status; const why: CommitRejection | undefined = o.runs[0]?.rejection; void status; void why; },
  }),
});
// @ts-expect-error replay must carry the committed receipt, not the operation ID alone
const partial: PriorOperation = { status: 'replay', receipt: { operationId: 'op' } };
void partial;
// @ts-expect-error a duplicate carries the receipt of the operation committed meanwhile
const dupWithout: WriteCommit = { status: 'rejected', reason: 'duplicate' };
// @ts-expect-error the receipt's visibility is required (ADR-041 §4)
const unseen: WriteSetup = { compiled, action: 'update', protection, principal: snapshot, expectedAccessEpoch: 'e', load: () => undefined, commit: () => ({ status: 'rejected', reason: 'busy' }), finalCheck: () => true, prior: () => undefined };
void createGateway({ routes: [read, write, health], authenticate }); void dupWithout; void unseen; void COMMIT_REJECTIONS;

// ADR-070: the consumer cannot type against the old package or internal registry.
// @ts-expect-error the original distribution unit was retired
type OldFacade = typeof import('@accesskit-js/facade');
// @ts-expect-error no raw marker on the public route composers
type RawMarker = typeof import('@accesskit-js/gateway/facade').markRoute;
// @ts-expect-error the registry cannot be read through the gateway
type CheckMark = typeof import('@accesskit-js/gateway').isMarked;
// @ts-expect-error the byte budget is private
type ConsumeLength = typeof import('@accesskit-js/gateway').takeSealedLength;
