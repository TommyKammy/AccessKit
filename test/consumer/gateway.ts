// G1-02b: type check of @accesskit/gateway inside the throwaway consumer of scripts/package-check.mjs
// (lib "dom" for Request and Response, as identity-jose.ts). Not executed. No Hono type is reachable.
import {
  createGateway,
  type AnswerStatus, type AuthResult, type Gateway, type GatewayEvent, type GatewayRoute, type JsonValue, type RouteAnswer, type RouteInput,
} from '@accesskit/gateway';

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
