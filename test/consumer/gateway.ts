// G1-02b: type check of @accesskit/gateway inside the throwaway consumer of scripts/package-check.mjs
// (lib "dom" for Request and Response, as identity-jose.ts). Not executed. No Hono type is reachable.
import {
  createBearerAuthenticator, createGateway, GATEWAY_LIMITS,
  type BearerAuthenticator, type VerifiedIdentity,
  type AnswerStatus, type AuthResult, type Gateway, type GatewayEvent, type GatewayRoute, type JsonValue, type RouteAnswer, type RouteInput,
} from '@accesskit/gateway';
import type { JwksVerifier } from '@accesskit/identity-jose/jwks';
import { parseStrictJson, withinJsonLimits, type JsonLimits, type JsonResult } from '@accesskit/gateway/json';

interface Principal { readonly id: string }
const route: GatewayRoute<Principal> = {
  method: 'PATCH', path: '/v1/tickets/:id', body: 'json', query: { view: { maxLength: 8 } },
  async handle(input: RouteInput<Principal>): Promise<RouteAnswer> {
    const body: JsonValue | undefined = input.body;
    const id: string | undefined = input.params['id'];
    const status: AnswerStatus = 200;
    return { status, body: { id: id ?? null, who: input.principal.id, got: body ?? null } };
  },
};
const authenticate = async (headers: Headers): Promise<AuthResult<Principal>> =>
  headers.get('authorization') === null ? { status: 'rejected' } : { status: 'authenticated', principal: { id: 'svc-1' } };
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
