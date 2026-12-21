// ADR-063. One plan and one protection budget per page. The host may supply
// rows and a continuation, never a prebuilt HTTP answer or an unsealed item.
import { authorize, planAccess, type CompiledPolicy, type PrincipalSnapshot, type QueryPlan } from '@accesskit/core';
import { listPresenterOf, type Awaitable, type ListPresenterPlan, type LoadedResource } from '@accesskit/enforcement';
import type { GatewayRoute, RouteAnswer, RouteInput } from '@accesskit/gateway';
import { markRoute } from '@accesskit/gateway/route';

export interface ListQuery {
  readonly limit: number;
  readonly status?: string;
  readonly cursor?: string;
}

export type ListSelection =
  | { readonly status: 'invalid_cursor' | 'forbidden' | 'unavailable' }
  | { readonly status: 'ok'; readonly rows: readonly LoadedResource[] };

export interface ListSetup extends Omit<ListPresenterPlan, 'signal'> {
  readonly compiled: CompiledPolicy;
  readonly principal: PrincipalSnapshot;
  readonly expectedAccessEpoch: string;
  /** Apply the plan and filters before ordering. Return at most limit + 1 rows. */
  select(plan: Extract<QueryPlan, { status: 'ok' }>): Awaitable<ListSelection>;
  /** Additional host veto after projection and the required output scan. */
  checkItem(row: LoadedResource): Awaitable<boolean>;
  /** Recheck the read set and authority, and persist the decision and any
   * continuation together. A failure cannot be promoted to success. */
  finish(status: 200 | 400 | 403 | 503): Awaitable<
    { status: 200; nextCursor?: string } | { status: 400 | 403 | 503 }
  >;
}

export interface ListRouteOptions<P> {
  readonly path: string;
  readonly statuses: readonly string[];
  prepare(request: Pick<RouteInput<P>, 'principal' | 'signal' | 'correlationId'>, query: ListQuery): Awaitable<ListSetup>;
}

const encoder = new TextEncoder();
const open = encoder.encode('{"items":[');
const comma = encoder.encode(',');
const cursorPattern = /^[A-Za-z0-9_-]{43}$/;

function envelope(items: readonly Uint8Array[], cursor?: string): Uint8Array<ArrayBuffer> {
  const tail = encoder.encode(cursor === undefined ? ']}' : '],"nextCursor":"' + cursor + '"}');
  const chunks = [open, ...items.flatMap((item, i) => i ? [comma, item] : [item]), tail];
  const bytes = new Uint8Array(chunks.reduce((size, part) => size + part.byteLength, 0));
  let at = 0;
  for (const part of chunks) { bytes.set(part, at); at += part.byteLength; }
  return bytes;
}

export function listRoute<P>(options: ListRouteOptions<P>): GatewayRoute<P> {
  if (!options || Object.keys(options).some(key => !['path', 'prepare', 'statuses'].includes(key))) {
    throw new TypeError('listRoute: invalid options');
  }
  const { path, prepare, statuses } = options;
  if (typeof path !== 'string' || path.includes(':') || typeof prepare !== 'function' ||
      !Array.isArray(statuses) || !statuses.every(s => typeof s === 'string' && s.length > 0 && s.length <= 64)) {
    throw new TypeError('listRoute: invalid options');
  }
  const allowed = new Set(statuses);
  const handle = async ({ principal, query, signal, correlationId }: RouteInput<P>): Promise<RouteAnswer> => {
    const error = (status: 400 | 403 | 503, invalid = false): RouteAnswer => ({
      status, body: { code: status === 503 ? 'unavailable' : status === 403 ? 'forbidden' :
        invalid ? 'invalid_cursor' : 'bad_request', correlationId },
    });
    const { limit: raw = '20', status, cursor } = query;
    if (!/^(?:[1-9]|[1-4][0-9]|50)$/.test(raw) || (status !== undefined && !allowed.has(status))) return error(400);
    const limit = Number(raw);
    const page = Object.freeze({ limit, ...(status === undefined ? {} : { status }), ...(cursor === undefined ? {} : { cursor }) });
    const items: Uint8Array[] = [];
    let more = false;
    let setup: ListSetup;
    async function evaluate(): Promise<200 | 400 | 403 | 503> {
      const { compiled, protection, principal: subject, expectedAccessEpoch, dlp } = setup;
      const plan = planAccess(compiled, subject, protection.resourceType, protection.action, expectedAccessEpoch);
      if (plan.status !== 'ok') return plan.status === 'deny' ? 403 : 503;
      const presenter = listPresenterOf({ protection, dlp, signal });
      if (status !== undefined && (!plan.disclosedFields.includes('status') || !presenter.shownFields.includes('status'))) return 403;
      const result = await setup.select(plan);
      if (result.status !== 'ok') return result.status === 'invalid_cursor' ? 400 : result.status === 'forbidden' ? 403 : 503;
      if (!Array.isArray(result.rows) || result.rows.length > limit + 1) return 503;
      more = result.rows.length > limit;
      let previous: string | undefined;
      for (const row of result.rows) {
        const { resource, values } = row;
        if (signal.aborted || resource.type !== plan.subjectType || (previous !== undefined && resource.id <= previous) ||
            values.id !== resource.id || values.status !== resource.attributes.status ||
            (status !== undefined && resource.attributes.status !== status)) return 503;
        previous = resource.id; // Opaque IDs are visible ASCII, matching PostgreSQL COLLATE C.
        const decision = authorize(compiled, { principal: subject, resource, action: plan.action, expectedAccessEpoch });
        if (decision.outcome !== 'allow') return 503;
        if (items.length === limit) break; // The lookahead participates in visibility and freshness only.
        const { type, id, tenantId, version } = resource;
        const presented = await presenter.present({ decision, source: { type, id, tenantId, version, values } });
        if (presented.status !== 'deliver' || signal.aborted || await setup.checkItem(row) !== true) return 503;
        items.push(presented.item.copyBytes());
      }
      return 200;
    }
    try {
      setup = await prepare(Object.freeze({ principal, signal, correlationId }), page);
      let outcome: 200 | 400 | 403 | 503;
      try { outcome = await evaluate(); } catch { outcome = 503; }
      if (signal.aborted) outcome = 503;
      const end = await setup.finish(outcome);
      if (signal.aborted) return error(503);
      if (end.status === 403) return error(403);
      if (end.status === 400 && outcome === 400) return error(400, true);
      if (outcome !== 200 || end.status !== 200) return error(503);
      const next = end.nextCursor;
      if (more ? (typeof next !== 'string' || !cursorPattern.test(next)) : next !== undefined) return error(503);
      return { status: 200, bytes: envelope(items, next) };
    } catch {
      return error(503);
    }
  };
  return markRoute<P>({ method: 'GET', path, handle,
    query: { limit: { maxLength: 2 }, status: { maxLength: 64 }, cursor: { maxLength: 256 } } });
}
