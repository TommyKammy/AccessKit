// readRoute and upstreamLoad (G1-03c; ADR-060 §3, §5; DOC-10 (a), (b); acceptance G04, G05; INV-09,
// INV-10, INV-11, INV-14; S05, S13, S24).
//
// readRoute({ path, prepare, metrics? }) is a single GET of the Gateway, marked for createGateway. One
// request, in this order:
//   1. The Gateway has authenticated the principal and checked the path (canonical segments). The
//      path's one parameter is the resource ID: longer than 256 characters, it is 404 with no host call
//      (contracts/11 §1.1).
//   2. prepare({ principal, id, signal, correlationId }) is the host's: the request's compiled policy,
//      read profile, output DLP, principal snapshot and epoch, load, final check (required) and the
//      optional refresh, confirm, recordRefusal and settled. undefined: 404 (no policy, no profile). A throw, or a
//      setup without its required functions: 500.
//   3. enforceRead composes the stages (load, authorize, protect, output DLP, seal, final check) with
//      the request's signal (the Gateway's deadline and the client going away).
//   4. The answer comes from this closed table; the host chooses neither the status nor the ETag:
//        deliver                                        200, the sealed bytes, ETag = the decision's
//                                                       resourceVersion (DOC-10 (b))
//        load HOST_ERROR (a throwing load)              500 (the Gateway's internal_error)
//        load HOST_ERROR (an unavailable upstream)      503
//        load DEADLINE_EXCEEDED                         503
//        output DLP that could not run (a detector failed, its deadline, an abort), when the host's
//        confirm says the decision still stands now     503 (else 404: the row's existence stays hidden)
//        every other refusal                            404 (existence and permission are not told apart)
//   5. recordRefusal, if present, runs once for a refused read before the
//      handler settles. If recording fails the response is 503.
//   6. settled(outcome), if the setup has it: the answer's status, the run's evidence and what the
//      upstream load did (no body, value or ID). It cannot change the answer.
//
// upstreamLoad(upstream, endpoint, toLoaded, { params? }) is a setup's `load` that calls a registered
// upstream endpoint (@accesskit-js/gateway/upstream, ADR-060 §4) instead of the host's own read:
//   - before the call, planAccess with the run's principal and epoch, for the read profile's type and
//     action: a deny (no candidate grant, inactive, another tenant, a mandatory deny, a stale context)
//     or an error is 404 with no upstream call (ADR-060 §5, S24). RV-02 (DOC-17 R-05):
//     STALE_CONTEXT ranks before the tenant, active and grant checks (contracts/11 §1.2), so letting it
//     through called the upstream for principals those checks would refuse. Instead, readRoute plans
//     once before enforceRead: on STALE_CONTEXT it asks the setup's refreshPrincipal (if any) for the
//     principal as it is now, and the run (the plan before each call, and enforceRead) uses that
//     subject. Still not ok (no refresh, it gave nothing or threw, or the fresh principal is refused):
//     404 with no call. The refresh runs under the request's signal as enforceRead's own does: not
//     called once the signal has ended, not waited for past it (then enforceRead ends the run: 503 on
//     the deadline, 404 on the client going away). enforceRead keeps its own one retry (a final check that answers 'stale');
//   - the call's parameters are `{ id }`, or the host's `params({ id, principal })`;
//   - ok: toLoaded(value, { id, principal }) gives the LoadedResource (undefined: 404). toLoaded must
//     pass an attribute or field value of the wrong type on as it is, not leave it out: enforceRead
//     refuses a present value of the wrong type as a whole (INVALID_INPUT, INVALID_SOURCE), where a
//     missing one may be allowed (RV-04, DOC-17 R-04); not_found: 404;
//     unavailable or the endpoint's deadline: 503; the request's own abort ends the run as enforceRead
//     ends it;
//   - a final check that answers 'stale' makes enforceRead read once more: the upstream is called once
//     more, on the refreshed principal (G04). A late answer of an upstream that ignored the abort is
//     discarded by enforceRead (E1-02) and by the upstream client (G1-03b).
import type { CompiledPolicy, PrincipalSnapshot, ReasonCode } from '@accesskit-js/core';
import { planAccess } from '@accesskit-js/core';
import type { CompiledProtection } from '@accesskit-js/protector-json';
import type {
  Awaitable,
  CallContext,
  FinalCheckContext,
  FinalCheckVerdict,
  MetricsPort,
  ReadEnforcement,
  ReadEvidence,
  ReadPlan,
  Subject,
} from '@accesskit-js/enforcement';
import { enforceRead } from '@accesskit-js/enforcement';
import type { GatewayRoute, RouteAnswer, RouteInput } from '../index.js';
import { protectedRoute, detailAnswer } from './response.js';
import type { JsonValue, Upstream } from '../upstream.js';

/** The request as readRoute gives it to the host's prepare. */
export interface ReadRequest<P> {
  /** The Gateway's authenticated principal. */
  readonly principal: P;
  /** The path parameter: one canonical segment, at most 256 characters. */
  readonly id: string;
  readonly signal: AbortSignal;
  /** Uses the Gateway start time, including authentication and queueing. */
  readonly deadlineExpired?: () => boolean;
  readonly correlationId: string;
}

/** What the upstream load did in the last attempt of the run. */
export type UpstreamUse = 'refused_before_call' | 'ok' | 'not_found' | 'unavailable' | 'deadline' | 'aborted';
export const UPSTREAM_USES: readonly UpstreamUse[] = Object.freeze(['refused_before_call', 'ok', 'not_found', 'unavailable', 'deadline', 'aborted'] as const);

/** How the request ended, for the host's log and counters: no body, value, ID or error text. */
export interface ReadOutcome {
  /** "GET /registered/:pattern". */
  readonly route: string;
  readonly correlationId: string;
  /** The answer's status (500: the Gateway's internal_error). */
  readonly status: 200 | 404 | 500 | 503;
  readonly evidence: ReadEvidence;
  /** With an upstream load: what it did last. */
  readonly upstream?: UpstreamUse;
  /** With upstream 'refused_before_call': planAccess's reason. */
  readonly planReasonCode?: ReasonCode;
}

/** A setup's load: the host's own read (a LoadedResource, or undefined), or an upstreamLoad. */
export type ReadLoad = ((context: CallContext) => Awaitable<unknown>) | UpstreamLoad;

/** One request's composition, from the host's prepare. */
export interface ReadSetup {
  readonly compiled: CompiledPolicy;
  /** The read profile; its resourceType and action are the read's. */
  readonly protection: CompiledProtection;
  readonly principal: PrincipalSnapshot;
  /** The epoch the host confirmed as current for the principal. */
  readonly expectedAccessEpoch: string;
  /** Output DLP (ADR-050), or none. */
  readonly dlp?: ReadPlan['dlp'];
  readonly load: ReadLoad;
  /** Required (INV-11): the last check before delivery; `true` delivers, `'stale'` reads once more. */
  finalCheck(context: FinalCheckContext): Awaitable<FinalCheckVerdict>;
  refreshPrincipal?(context: CallContext): Awaitable<Subject | undefined>;
  /**
   * Only for output DLP that could not run: `true` if the decision (its policy, epoch and version)
   * still stands for the principal now. Anything else (or none) keeps the answer 404.
   */
  confirm?(context: FinalCheckContext): Awaitable<boolean>;
  /** Await a required refusal audit inside the handler's deadline and concurrency
   * slot. It receives no body and cannot grant access. Success auditing belongs
   * in finalCheck, which remains the last asynchronous step before delivery. */
  recordRefusal?(status: 404 | 500 | 503): Awaitable<void>;
  settled?(outcome: ReadOutcome): void;
}

export interface ReadRouteOptions<P> {
  /** "/fixed/:param": fixed segments and exactly one parameter, the resource ID. */
  readonly path: string;
  prepare(request: ReadRequest<P>): Awaitable<ReadSetup | undefined>;
  /** Operational counters of the runs (ADR-018); they cannot change an answer. */
  readonly metrics?: MetricsPort;
}

/** An upstream-backed load, from upstreamLoad. Opaque: only readRoute can run it. */
export interface UpstreamLoad {
  readonly kind: 'upstream';
}

/** What upstreamLoad passes to toLoaded and params. */
export interface UpstreamReadRequest {
  readonly id: string;
  /** The principal of the attempt (after a refresh, the refreshed one). */
  readonly principal: PrincipalSnapshot;
}

export interface UpstreamLoadOptions {
  /** The endpoint's path parameters (default: { id }). */
  params?(request: UpstreamReadRequest): Readonly<Record<string, string>>;
}

interface UpstreamSpec {
  readonly upstream: Upstream;
  readonly endpoint: string;
  readonly toLoaded: (value: JsonValue, request: UpstreamReadRequest) => Awaitable<unknown>;
  readonly params: (request: UpstreamReadRequest) => Readonly<Record<string, string>>;
}

const MAX_ID = 256;
const PARAM = /^:[a-z][A-Za-z0-9]{0,31}$/;
/** Output DLP refusals that are not about the content: the scan could not run (D2-02c). */
const DLP_UNAVAILABLE: readonly string[] = Object.freeze(['DETECTOR_FAILED', 'DEADLINE_EXCEEDED', 'ABORTED']);
const NOT_FOUND = 'not_found';
const UNAVAILABLE = 'unavailable';
/** Thrown to the Gateway for its 500 (internal_error); never leaves the handler otherwise. */
const HOST_ERROR = Symbol('host error');
/** Thrown inside an upstream load so enforceRead refuses at load; readRoute answers 503. */
const UPSTREAM_UNAVAILABLE = Symbol('upstream unavailable');

const upstreamLoads = new WeakMap<object, UpstreamSpec>();
const isFn = (v: unknown): v is (...a: never[]) => unknown => typeof v === 'function';

/**
 * A setup's load that calls `endpoint` of `upstream` (after planAccess; see the module comment).
 * `toLoaded(value, request)` turns the upstream's JSON value into a LoadedResource (or undefined: no
 * such resource). It passes every attribute and field value the answer has on as it is, of the wrong
 * type included: leaving one out would turn a type violation (refused as a whole) into a missing value
 * (RV-04). A TypeError if the endpoint is not registered or an argument is not a function.
 */
export function upstreamLoad(
  upstream: Upstream,
  endpoint: string,
  toLoaded: (value: JsonValue, request: UpstreamReadRequest) => Awaitable<unknown>,
  options: UpstreamLoadOptions = {},
): UpstreamLoad {
  if (typeof upstream !== 'object' || upstream === null || !isFn(upstream.call) || !Array.isArray(upstream.endpoints)) {
    throw new TypeError('upstreamLoad: upstream must be a createUpstream result');
  }
  if (typeof endpoint !== 'string' || !upstream.endpoints.includes(endpoint)) throw new TypeError('upstreamLoad: endpoint must be a registered endpoint name');
  if (!isFn(toLoaded)) throw new TypeError('upstreamLoad: toLoaded must be a function');
  if (typeof options !== 'object' || options === null) throw new TypeError('upstreamLoad: options must be an object');
  for (const key of Object.keys(options)) if (key !== 'params') throw new TypeError(`upstreamLoad: options.${key} is not an option`);
  const params = options.params;
  if (params !== undefined && !isFn(params)) throw new TypeError('upstreamLoad: options.params must be a function');
  const handle: UpstreamLoad = Object.freeze({ kind: 'upstream' });
  upstreamLoads.set(handle, Object.freeze({
    upstream, endpoint, toLoaded,
    params: params === undefined ? (r: UpstreamReadRequest) => ({ id: r.id }) : (r: UpstreamReadRequest) => params.call(options, r),
  }));
  return handle;
}

/** The one parameter's name of a readRoute path, or a TypeError. */
function idParamOf(path: unknown): string {
  if (typeof path !== 'string') throw new TypeError('readRoute: path must be a string');
  const params = path.split('/').filter((s) => s.startsWith(':'));
  if (params.length !== 1 || !PARAM.test(params[0]!)) throw new TypeError('readRoute: path must have exactly one parameter, the resource ID');
  return params[0]!.slice(1);
}

/** The setup's fields read once, or undefined if it lacks a required one (the host's mistake: 500). */
function takeSetup(given: unknown): (ReadSetup & { readonly upstream: UpstreamSpec | undefined }) | undefined {
  if (typeof given !== 'object' || given === null) return undefined;
  const s = given as Record<string, unknown>;
  const { compiled, protection, principal, expectedAccessEpoch, dlp, load, finalCheck, refreshPrincipal, confirm, recordRefusal, settled } = s;
  const upstream = typeof load === 'object' && load !== null ? upstreamLoads.get(load) : undefined;
  if (!isFn(load) && upstream === undefined) return undefined;
  if (!isFn(finalCheck)) return undefined;
  for (const f of [refreshPrincipal, confirm, recordRefusal, settled]) if (f !== undefined && !isFn(f)) return undefined;
  if (typeof protection !== 'object' || protection === null) return undefined;
  const bind = <F>(f: unknown): F | undefined => (f === undefined ? undefined : ((...a: unknown[]) => (f as (...x: unknown[]) => unknown).apply(given, a)) as F);
  return {
    compiled: compiled as CompiledPolicy,
    protection: protection as CompiledProtection,
    principal: principal as PrincipalSnapshot,
    expectedAccessEpoch: expectedAccessEpoch as string,
    ...(dlp === undefined ? {} : { dlp: dlp as ReadPlan['dlp'] }),
    load: load as ReadLoad,
    finalCheck: bind<ReadSetup['finalCheck']>(finalCheck)!,
    ...(refreshPrincipal === undefined ? {} : { refreshPrincipal: bind<NonNullable<ReadSetup['refreshPrincipal']>>(refreshPrincipal)! }),
    ...(confirm === undefined ? {} : { confirm: bind<NonNullable<ReadSetup['confirm']>>(confirm)! }),
    ...(recordRefusal === undefined ? {} : { recordRefusal: bind<NonNullable<ReadSetup['recordRefusal']>>(recordRefusal)! }),
    ...(settled === undefined ? {} : { settled: bind<NonNullable<ReadSetup['settled']>>(settled)! }),
    upstream,
  };
}

/**
 * A single GET route of the Gateway, composed with enforceRead and marked for createGateway. A
 * TypeError if the path does not have exactly one parameter or prepare is not a function (the Gateway
 * checks the rest of the path when it is created).
 */
export function readRoute<P>(options: ReadRouteOptions<P>): GatewayRoute<P> {
  if (typeof options !== 'object' || options === null) throw new TypeError('readRoute: options must be an object');
  for (const key of Object.keys(options)) if (!['path', 'prepare', 'metrics'].includes(key)) throw new TypeError(`readRoute: ${key} is not an option`);
  const { path, prepare, metrics } = options;
  const idParam = idParamOf(path);
  if (!isFn(prepare)) throw new TypeError('readRoute: prepare must be a function');
  if (metrics !== undefined && (typeof metrics !== 'object' || metrics === null || !isFn(metrics.increment))) {
    throw new TypeError('readRoute: metrics must be a MetricsPort');
  }
  const route = `GET ${path}`;

  async function handle({ principal, params, signal, correlationId, deadlineExpired }: RouteInput<P>): Promise<RouteAnswer> {
    const notFound: RouteAnswer = { status: 404, body: { code: NOT_FOUND, correlationId } };
    const id = params[idParam];
    if (id === undefined || id.length > MAX_ID) return notFound;
    let given: unknown;
    try {
      given = await prepare.call(options, Object.freeze({
        principal, id, signal, correlationId, ...(deadlineExpired === undefined ? {} : { deadlineExpired }),
      }));
    } catch {
      throw HOST_ERROR;
    }
    if (given === undefined) return notFound;
    const setup = takeSetup(given);
    if (setup === undefined) throw HOST_ERROR;

    // The subject of the current attempt: the setup's, then each refreshed one (an upstream load plans with it).
    let subject: Subject = { principal: setup.principal, expectedAccessEpoch: setup.expectedAccessEpoch };
    const refresh = setup.refreshPrincipal;
    // RV-02 (DOC-17 R-05): an upstream read whose context is stale is planned again on the principal
    // as it is now, before any call; the plan inside the load then refuses whatever is still not ok.
    if (setup.upstream !== undefined && refresh !== undefined) {
      const first = planAccess(setup.compiled, subject.principal, setup.protection.resourceType, setup.protection.action, subject.expectedAccessEpoch);
      if (first.status === 'deny' && first.reasonCode === 'STALE_CONTEXT') {
        const fresh = await subjectOf(signal, () => refresh(Object.freeze({ signal })));
        if (fresh !== undefined) subject = fresh;
      }
    }
    let use: UpstreamUse | undefined;
    let planReasonCode: ReasonCode | undefined;
    let unavailable = false; // the last load threw UPSTREAM_UNAVAILABLE
    const spec = setup.upstream;
    const load = spec === undefined ? (setup.load as (c: CallContext) => Awaitable<unknown>) : async (): Promise<unknown> => {
      use = undefined;
      planReasonCode = undefined;
      unavailable = false;
      const plan = planAccess(setup.compiled, subject.principal, setup.protection.resourceType, setup.protection.action, subject.expectedAccessEpoch);
      if (plan.status !== 'ok') {
        use = 'refused_before_call';
        planReasonCode = plan.reasonCode;
        return undefined;
      }
      const request: UpstreamReadRequest = Object.freeze({ id, principal: subject.principal });
      const r = await spec.upstream.call(spec.endpoint, spec.params(request), signal);
      use = r.status;
      if (r.status === 'ok') return spec.toLoaded(r.value, request);
      if (r.status === 'not_found') return undefined;
      unavailable = true;
      throw UPSTREAM_UNAVAILABLE;
    };
    const r: ReadEnforcement = await enforceRead({
      compiled: setup.compiled,
      protection: setup.protection,
      resourceId: id,
      principal: subject.principal,
      expectedAccessEpoch: subject.expectedAccessEpoch,
      signal,
      ...(metrics === undefined ? {} : { metrics }),
      ...(setup.dlp === undefined ? {} : { dlp: setup.dlp }),
      load,
      ...(refresh === undefined ? {} : {
        refreshPrincipal: async (c: CallContext): Promise<Subject | undefined> => {
          const fresh = await refresh(c);
          if (fresh !== undefined) subject = { principal: fresh.principal, expectedAccessEpoch: fresh.expectedAccessEpoch };
          return fresh;
        },
      }),
      finalCheck: setup.finalCheck,
    });

    let status: ReadOutcome['status'];
    let answer: RouteAnswer | undefined;
    if (r.status === 'deliver') {
      const etag = r.evidence.decision?.resourceVersion;
      status = 200;
      answer = etag === undefined ? undefined : detailAnswer(r.response, etag);
      if (answer === undefined) status = 500;
    } else if (r.stage === 'load' && r.reasonCode === 'HOST_ERROR') {
      status = spec !== undefined && unavailable ? 503 : 500;
    } else if (r.stage === 'load' && r.reasonCode === 'DEADLINE_EXCEEDED') {
      status = 503;
    } else if (r.stage === 'dlp_output' && DLP_UNAVAILABLE.includes(r.reasonCode) && await stillStands(setup, r, signal)) {
      status = 503;
    } else {
      status = 404;
    }
    if (status !== 200 && setup.recordRefusal !== undefined) {
      try {
        await setup.recordRefusal(status);
      } catch {
        status = 503;
      }
    }
    if (setup.settled !== undefined) {
      const outcome: ReadOutcome = Object.freeze({
        route, correlationId, status, evidence: r.evidence,
        ...(use === undefined ? {} : { upstream: use }),
        ...(planReasonCode === undefined ? {} : { planReasonCode }),
      });
      try {
        void Promise.resolve(setup.settled(outcome)).catch(() => {});
      } catch {
        // the host's log never changes an answer
      }
    }
    if (status === 500) throw HOST_ERROR;
    if (answer !== undefined) return answer;
    return status === 503 ? { status: 503, body: { code: UNAVAILABLE, correlationId } } : notFound;
  }

  return protectedRoute<P>({ method: 'GET', path, handle });
}

/**
 * A refreshed subject, or undefined: the host gave nothing, something of another shape, or threw
 * (a throwing getter included), or the request's signal had ended or ended while waiting. Then the
 * plan refuses (404), or enforceRead ends the run on the signal as for any read (RV-02 M-01: as
 * enforceRead's own guard, refreshPrincipal is not called after the abort and is not waited for past it).
 */
async function subjectOf(signal: AbortSignal, f: () => Awaitable<Subject | undefined>): Promise<Subject | undefined> {
  if (signal.aborted) return undefined;
  let onAbort: () => void = () => {};
  const ended = new Promise<typeof ENDED>((resolve) => {
    onAbort = () => resolve(ENDED);
  });
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const late = new Promise<unknown>((resolve) => resolve(f()));
    late.then(undefined, () => {}); // a rejection after the abort is the host's, and is dropped here
    const v = await Promise.race([late, ended]);
    if (v === ENDED || signal.aborted) return undefined;
    if (typeof v !== 'object' || v === null) return undefined;
    const { principal, expectedAccessEpoch } = v as Record<string, unknown>;
    if (typeof principal !== 'object' || principal === null || typeof expectedAccessEpoch !== 'string') return undefined;
    return { principal: principal as PrincipalSnapshot, expectedAccessEpoch };
  } catch {
    return undefined;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
const ENDED: unique symbol = Symbol('ended');

/** The host's confirm, for output DLP that could not run: true only if it answers exactly true. */
async function stillStands(setup: ReadSetup, r: Extract<ReadEnforcement, { status: 'refused' }>, signal: AbortSignal): Promise<boolean> {
  const d = r.evidence.decision;
  if (setup.confirm === undefined || d?.policyRef === undefined || d.accessEpoch === undefined || d.resourceVersion === undefined) return false;
  try {
    return (await setup.confirm(Object.freeze({ policyRef: Object.freeze({ ...d.policyRef }), accessEpoch: d.accessEpoch, resourceVersion: d.resourceVersion, signal }))) === true;
  } catch {
    return false;
  }
}
