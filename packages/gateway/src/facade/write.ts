// writeRoute (G1-03d; ADR-060 §3; contracts/11 §4 PATCH; DOC-10 (a), (b); ADR-040, ADR-041; INV-09,
// INV-10, INV-11, INV-13, INV-14, INV-15; S05, S08, S10).
//
// writeRoute({ path, prepare, metrics? }) is a PATCH of the Gateway, marked for createGateway. The body
// is contracts/11 §4's, exactly {"operationId", "expectedVersion", "patch"}: the two IDs visible ASCII
// (1 to 256 characters), the patch a JSON object. One request, in this order:
//   1. The Gateway has authenticated the principal, checked the path and read the body as strict JSON
//      (its 413, 415, 400). Here: a body of another shape is 400 with no host call; an ID longer than 256
//      characters is 404 with no host call (contracts/11 §1.1).
//   2. prepare({ principal, id, operationId, expectedVersion, patch, signal, correlationId, attempt, deadlineExpired? }) is
//      the host's: the request's compiled policy, write action, read profile (the response's and a
//      replayed item's), DLP, principal snapshot and epoch, and the required load, commit, final check,
//      prior and visible, with the optional refresh, confirm and settled. undefined: 404 (no policy, no
//      profile). A throw, or a setup without its required functions: 500.
//   3. prior(): the principal's operation of that ID, committed already. Its replay (below) is the
//      answer, before any decision (I07).
//   4. enforceWrite composes the stages (load, authorize, validate, input DLP, commit, the response
//      authorized again, sealed and finally checked) with the request's signal. The transaction
//      may prepare the response once before commit, never release it. The commit gets only the
//      validated changes and reports one of a closed set of outcomes. A transaction that found the
//      decision stale or denied is decided once more, once, on a setup prepared again (attempt 2); so is
//      a validation refusal, a version_conflict or an invalid change that confirm did not confirm.
//      Only once: a second such run (the row changed again) is 404 (fail closed).
//   5. The answer comes from this closed table; the host chooses neither the status nor the ETag:
//        committed, the receipt visible now           200 {"receipt", "item"?}, ETag = the response
//                                                     decision's resourceVersion (DOC-10 (b))
//        committed, the receipt not visible now       404 (the commit stands; ADR-041 §4)
//        rejected duplicate (committed meanwhile)     its replay
//        rejected operation_conflict                  409 operation_conflict (404 if not visible)
//        rejected version_conflict, confirmed         409 version_conflict
//        rejected invalid (the host's rules), confirmed  400
//        rejected version_conflict or invalid, not confirmed  decided once more; the second time 404
//        rejected version_conflict or invalid, no confirm     404
//        rejected denied                              404
//        rejected stale (twice) or busy               503
//        commit_unknown                               503 (the client sends the operation again)
//        refused at validate, confirmed               400
//        refused at validate, not confirmed           decided once more; the second time 404
//        refused at validate, no confirm              404
//        refused at load with HOST_ERROR              500
//        refused at input DLP, unless the host's confirm says the decision stands now    404
//        refused at the commit step, at the deadline, aborted, or DLP that could not run 503
//        refused at input DLP (the content)           400
//        any other refusal                            404 (existence and permission are not told apart)
//      A 400 or 404 refusal looks the operation up once more (prior()): committed meanwhile by another
//      request of it, its replay is the answer.
//      "Confirmed" is the host's confirm answering exactly true for the write decision (RV-01; DOC-17
//      R-01, R-02): a 400 or 409 tells the caller that the resource exists, so it is given only while
//      the decision still stands for the principal now, the host's own authorization included. Without
//      confirm, those answers are 404 at once. The host's transaction checks the epoch, the row and the
//      permission before it compares the versions or applies its rules (ADR-040); confirm is the
//      check for a host whose transaction does not, and for a row changed since the decision. Such a
//      change is why an unconfirmed answer is decided once more: the second decision is made on the row
//      as it is. A row changed again before that second answer, or a stale first run followed by such
//      a change, is 404 rather than 400 or 409 (the price of failing closed; RV-01, N-01).
//   6. settled(outcome), if the setup has it: the answer's status, every run's evidence and what the
//      replay did (no body, value or ID). It cannot change the answer.
//
// A replay (ADR-041 §4): only while visible() is true, checked before the content and again after the
// read (else 404). Other content under the operation ID is 409 operation_conflict. The same content is
// 200 with the receipt as committed and the item as it is now, read as a GET (enforceRead, refreshed
// principal, the setup's load, profile, DLP and final check); the item is left out if not delivered.
import type { CompiledPolicy, PrincipalSnapshot } from '@accesskit-js/core';
import type { CompiledProtection } from '@accesskit-js/protector-json';
import type {
  Awaitable,
  CallContext,
  CommitOutcome,
  FinalCheckContext,
  FinalCheckVerdict,
  MetricsPort,
  PreparedResponse,
  PrepareResponse,
  ReadEvidence,
  ReadPlan,
  Subject,
  WriteCommand,
  WriteEnforcement,
  WriteEvidence,
  WritePlan,
} from '@accesskit-js/enforcement';
import { enforceRead, enforceWrite } from '@accesskit-js/enforcement';
import type { GatewayRoute, RouteAnswer, RouteInput } from '../index.js';
import { protectedRoute, receiptAnswer } from './response.js';
import type { JsonValue } from '../upstream.js';
import { isJsonValue } from './fixed.js';

/** A JSON object (a receipt, a patch). */
export type JsonObject = { readonly [key: string]: JsonValue };

/** The request as writeRoute gives it to the host's prepare. */
export interface WriteRequest<P> {
  /** The Gateway's authenticated principal. */
  readonly principal: P;
  /** The path's one parameter, at most 256 characters. */
  readonly id: string;
  /** The client's operation ID (contracts/11 §4; I07): visible ASCII, 1 to 256 characters. */
  readonly operationId: string;
  /** The version the client read (a GET's ETag): visible ASCII, 1 to 256 characters. */
  readonly expectedVersion: string;
  /** The changes as sent (validated against the decision by enforceWrite, never by the host). */
  readonly patch: JsonObject;
  readonly signal: AbortSignal;
  /** The Gateway's monotonic check, shared by both attempts. Recheck after
   * waiting for locks and before committing even if the timer has not run. */
  readonly deadlineExpired?: () => boolean;
  readonly correlationId: string;
  /** 2 when the write is decided once more: its transaction found the decision stale or denied, or a 400 or 409 was not confirmed. */
  readonly attempt: 1 | 2;
}

const RECEIPT_KEYS = ['operationId', 'purpose', 'status', 'resourceType', 'resourceId', 'resourceVersion', 'committedAt'] as const;
type CommittedReceipt = {
  readonly [K in typeof RECEIPT_KEYS[number]]: K extends 'status' ? 'committed' : string;
};

/** prior(): the principal's operation of the request's ID, committed already, and whether its content is the request's. */
export type PriorOperation =
  | { readonly status: 'replay'; readonly receipt: CommittedReceipt }
  | { readonly status: 'conflict' };

/** Why the host's transaction did not commit. */
export type CommitRejection = 'duplicate' | 'operation_conflict' | 'version_conflict' | 'invalid' | 'denied' | 'stale' | 'busy';
export const COMMIT_REJECTIONS: readonly CommitRejection[] = Object.freeze(['duplicate', 'operation_conflict', 'version_conflict', 'invalid', 'denied', 'stale', 'busy'] as const);

/**
 * The host's commit outcome. `after` is the committed resource (a LoadedResource) for the response;
 * `receipt` is the operation's receipt (ADR-041), shown as committed. A duplicate carries the receipt of
 * the operation that was committed meanwhile. For transactional protection,
 * return the exact ready verdict from prepareResponse as `prepared` alongside
 * the same unchanged `after` object. Never commit on a refusal.
 */
export type WriteCommit =
  | { readonly status: 'committed'; readonly after: unknown; readonly prepared?: PreparedResponse; readonly receipt: CommittedReceipt }
  | { readonly status: 'rejected'; readonly reason: 'duplicate'; readonly receipt: CommittedReceipt }
  | { readonly status: 'rejected'; readonly reason: Exclude<CommitRejection, 'duplicate'> };

/** One request's composition, from the host's prepare. */
export interface WriteSetup {
  readonly compiled: CompiledPolicy;
  /** The write action (its resource type is the read profile's). */
  readonly action: string;
  /** The read profile: the response's, and a replayed item's. */
  readonly protection: CompiledProtection;
  readonly principal: PrincipalSnapshot;
  /** The epoch the host confirmed as current for the principal. */
  readonly expectedAccessEpoch: string;
  /** Input DLP on the validated changes (ADR-050), or none. */
  readonly inputDlp?: WritePlan['inputDlp'];
  /** Output DLP of the response and a replayed item (ADR-050), or none. */
  readonly dlp?: ReadPlan['dlp'];
  /** The resource as it is now: a LoadedResource (its snapshot for the write, the values for a replayed item), or undefined. */
  load(context: CallContext): Awaitable<unknown>;
  /** The guarded transaction: only validated changes; it re-checks the epoch, the version and the permission (ADR-040). */
  commit(command: WriteCommand, context: CallContext, prepareResponse: PrepareResponse): Awaitable<WriteCommit>;
  /** Required (INV-11): the last check before the response or a replayed item is delivered. */
  finalCheck(context: FinalCheckContext): Awaitable<FinalCheckVerdict>;
  /** Required (I07): the operation of the request's ID, committed already, or undefined. */
  prior(): Awaitable<PriorOperation | undefined>;
  /** Required (ADR-041 §4): whether the principal's receipts may be shown now. */
  visible(): Awaitable<boolean>;
  refreshPrincipal?(context: CallContext): Awaitable<Subject | undefined>;
  /**
   * `true` if the write decision still stands for the principal now (the host's own authorization
   * included). Asked before an answer that tells the resource exists: a validation or input DLP
   * refusal (400, 503), a version_conflict (409) or an invalid change (400). Without it, or with any
   * other answer, those are 404.
   */
  confirm?(context: FinalCheckContext): Awaitable<boolean>;
  settled?(outcome: WriteOutcome): void;
}

/** One enforceWrite run of a request (a second one after a stale or denied transaction, or an unconfirmed 400 or 409). */
export interface WriteRun {
  readonly status: WriteEnforcement['status'];
  readonly retried: boolean;
  readonly evidence: WriteEvidence;
  /** For `rejected`: the host's reason. */
  readonly rejection?: CommitRejection;
}

/** What a replay did: from prior() at the start, a duplicate commit, or prior() after a refusal. */
export interface WriteReplay {
  readonly from: 'prior' | 'commit' | 'late';
  /** `replayed` (200), `hidden` (not visible: 404) or `conflict` (other content: 409). */
  readonly result: 'replayed' | 'hidden' | 'conflict';
  /** The replayed item's read, if one ran. */
  readonly evidence?: ReadEvidence;
}

/** What settled receives: no body, value or ID. */
export interface WriteOutcome {
  /** "PATCH /registered/:pattern". */
  readonly route: string;
  readonly correlationId: string;
  readonly status: 200 | 400 | 404 | 409 | 500 | 503;
  readonly runs: readonly WriteRun[];
  readonly replay?: WriteReplay;
  /** Committed, but the receipt was not visible now (404). */
  readonly withheld?: true;
}

export interface WriteRouteOptions<P> {
  /** "/fixed/:param": fixed segments and exactly one parameter, the resource ID. */
  readonly path: string;
  prepare(request: WriteRequest<P>): Awaitable<WriteSetup | undefined>;
  /** Operational counters of the runs (ADR-018); they cannot change an answer. */
  readonly metrics?: MetricsPort;
}

const MAX_ID = 256;
const OPAQUE = /^[\x21-\x7e]{1,256}$/;
const PARAM = /^:[a-z][A-Za-z0-9]{0,31}$/;
const BODY_KEYS: readonly string[] = Object.freeze(['operationId', 'expectedVersion', 'patch']);
/** DLP refusals that are not about the content: the scan could not run (D2-02c). */
const DLP_UNAVAILABLE: readonly string[] = Object.freeze(['DETECTOR_FAILED', 'DEADLINE_EXCEEDED', 'ABORTED']);
/** Thrown to the Gateway for its 500 (internal_error); never leaves the handler otherwise. */
const HOST_ERROR = Symbol('host error');
/** Thrown inside the commit wrapper for an outcome of another shape: enforceWrite takes it as commit_unknown. */
const BAD_COMMIT = Symbol('bad commit outcome');

const isFn = (v: unknown): v is (...a: never[]) => unknown => typeof v === 'function';
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
  && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const isJsonObject = (v: unknown): v is JsonObject => isPlainObject(v) && isJsonValue(v);

/** The one parameter's name of a writeRoute path, or a TypeError. */
function idParamOf(path: unknown): string {
  if (typeof path !== 'string') throw new TypeError('writeRoute: path must be a string');
  const params = path.split('/').filter((s) => s.startsWith(':'));
  if (params.length !== 1 || !PARAM.test(params[0]!)) throw new TypeError('writeRoute: path must have exactly one parameter, the resource ID');
  return params[0]!.slice(1);
}

/** The setup's fields read once, or undefined if it lacks a required one (the host's mistake: 500). */
function takeSetup(given: unknown): WriteSetup | undefined {
  if (typeof given !== 'object' || given === null) return undefined;
  const s = given as Record<string, unknown>;
  const { compiled, action, protection, principal, expectedAccessEpoch, inputDlp, dlp, load, commit, finalCheck, prior, visible, refreshPrincipal, confirm, settled } = s;
  for (const f of [load, commit, finalCheck, prior, visible]) if (!isFn(f)) return undefined;
  for (const f of [refreshPrincipal, confirm, settled]) if (f !== undefined && !isFn(f)) return undefined;
  if (typeof protection !== 'object' || protection === null || typeof action !== 'string') return undefined;
  const bind = <F>(f: unknown): F => ((...a: unknown[]) => (f as (...x: unknown[]) => unknown).apply(given, a)) as F;
  return {
    compiled: compiled as CompiledPolicy,
    action,
    protection: protection as CompiledProtection,
    principal: principal as PrincipalSnapshot,
    expectedAccessEpoch: expectedAccessEpoch as string,
    ...(inputDlp === undefined ? {} : { inputDlp: inputDlp as WritePlan['inputDlp'] }),
    ...(dlp === undefined ? {} : { dlp: dlp as ReadPlan['dlp'] }),
    load: bind<WriteSetup['load']>(load),
    commit: bind<WriteSetup['commit']>(commit),
    finalCheck: bind<WriteSetup['finalCheck']>(finalCheck),
    prior: bind<WriteSetup['prior']>(prior),
    visible: bind<WriteSetup['visible']>(visible),
    ...(refreshPrincipal === undefined ? {} : { refreshPrincipal: bind<NonNullable<WriteSetup['refreshPrincipal']>>(refreshPrincipal) }),
    ...(confirm === undefined ? {} : { confirm: bind<NonNullable<WriteSetup['confirm']>>(confirm) }),
    ...(settled === undefined ? {} : { settled: bind<NonNullable<WriteSetup['settled']>>(settled) }),
  };
}

function isReceipt(value: unknown, operationId: string): value is CommittedReceipt {
  return isJsonObject(value) && Object.keys(value).length === RECEIPT_KEYS.length &&
    RECEIPT_KEYS.every(k => Object.hasOwn(value, k) && typeof value[k] === 'string') &&
    value.operationId === operationId && value.status === 'committed';
}

/** The host's commit outcome checked, or undefined for one of another shape. */
function commitOf(v: unknown, operationId: string): WriteCommit | undefined {
  if (!isPlainObject(v)) return undefined;
  if (v.status === 'committed') return isReceipt(v.receipt, operationId) ? (v as WriteCommit) : undefined;
  if (v.status !== 'rejected' || !(COMMIT_REJECTIONS as readonly unknown[]).includes(v.reason)) return undefined;
  if (v.reason === 'duplicate' && !isReceipt(v.receipt, operationId)) return undefined;
  return v as WriteCommit;
}

/** The host's prior(), checked: undefined (none), a replay with its receipt, or a conflict. A value of another shape is the host's mistake. */
function priorOf(v: unknown, operationId: string): PriorOperation | undefined | typeof HOST_ERROR {
  if (v === undefined) return undefined;
  if (!isPlainObject(v)) return HOST_ERROR;
  if (v.status === 'conflict') return { status: 'conflict' };
  if (v.status === 'replay' && isReceipt(v.receipt, operationId)) return { status: 'replay', receipt: v.receipt };
  return HOST_ERROR;
}

/**
 * A PATCH route of the Gateway, composed with enforceWrite and marked for createGateway. A TypeError if
 * the path does not have exactly one parameter or prepare is not a function (the Gateway checks the
 * rest of the path when it is created).
 */
export function writeRoute<P>(options: WriteRouteOptions<P>): GatewayRoute<P> {
  if (typeof options !== 'object' || options === null) throw new TypeError('writeRoute: options must be an object');
  for (const key of Object.keys(options)) if (!['path', 'prepare', 'metrics'].includes(key)) throw new TypeError(`writeRoute: ${key} is not an option`);
  const { path, prepare, metrics } = options;
  const idParam = idParamOf(path);
  if (!isFn(prepare)) throw new TypeError('writeRoute: prepare must be a function');
  if (metrics !== undefined && (typeof metrics !== 'object' || metrics === null || !isFn(metrics.increment))) {
    throw new TypeError('writeRoute: metrics must be a MetricsPort');
  }
  const route = `PATCH ${path}`;

  async function handle({ principal, params, body, signal, correlationId, deadlineExpired }: RouteInput<P>): Promise<RouteAnswer> {
    const error = (status: 400 | 404 | 409 | 503, code: string): RouteAnswer => ({ status, body: { code, correlationId } });
    const id = params[idParam];
    if (id === undefined || id.length > MAX_ID) return error(404, 'not_found');
    if (!isPlainObject(body) || Object.keys(body).length !== BODY_KEYS.length || !BODY_KEYS.every((k) => Object.hasOwn(body, k))) return error(400, 'bad_request');
    const { operationId, expectedVersion, patch } = body;
    if (typeof operationId !== 'string' || !OPAQUE.test(operationId) || typeof expectedVersion !== 'string' || !OPAQUE.test(expectedVersion) || !isPlainObject(patch)) {
      return error(400, 'bad_request');
    }
    const request = (attempt: 1 | 2): WriteRequest<P> => Object.freeze({
      principal, id, operationId, expectedVersion, patch: patch as JsonObject, signal, correlationId, attempt,
      ...(deadlineExpired === undefined ? {} : { deadlineExpired }),
    });
    const prepared = async (attempt: 1 | 2): Promise<WriteSetup | undefined> => {
      let given: unknown;
      try {
        given = await prepare.call(options, request(attempt));
      } catch {
        throw HOST_ERROR;
      }
      if (given === undefined) return undefined;
      const s = takeSetup(given);
      if (s === undefined) throw HOST_ERROR;
      return s;
    };
    const call = async <T>(f: () => Awaitable<T>): Promise<T> => {
      try {
        return await f();
      } catch {
        throw HOST_ERROR;
      }
    };

    const expired = () => signal.aborted || deadlineExpired?.() === true;
    if (expired()) return error(503, 'unavailable');
    const runs: WriteRun[] = [];
    let setup: WriteSetup | undefined;
    let completed = false;

    // The answer and what settled gets; a 500 is thrown to the Gateway after settled.
    const settle = (s: WriteSetup, status: WriteOutcome['status'], extra: { replay?: WriteReplay; withheld?: true } = {}): void => {
      if (s.settled === undefined) return;
      const outcome: WriteOutcome = Object.freeze({ route, correlationId, status, runs: Object.freeze([...runs]), ...extra });
      try {
        void Promise.resolve(s.settled(outcome)).catch(() => {});
      } catch {
        // the host's log never changes an answer
      }
    };
    const finish = (s: WriteSetup, status: WriteOutcome['status'], answer: RouteAnswer | undefined, extra?: { replay?: WriteReplay; withheld?: true }): RouteAnswer => {
      completed = true;
      // A visibility check may cross the deadline before the timer fires.
      // Resolve the final status before notifying the host on every exit.
      if (expired()) {
        settle(s, 503);
        return error(503, 'unavailable');
      }
      settle(s, status, extra);
      if (status === 500 || answer === undefined) throw HOST_ERROR;
      return answer;
    };

    /** The answer to an operation committed already (I07; ADR-041 §4). */
    const replay = async (s: WriteSetup, prior: PriorOperation, from: 'prior' | 'commit' | 'late'): Promise<RouteAnswer> => {
      const hidden = (evidence?: ReadEvidence): RouteAnswer => finish(s, 404, error(404, 'not_found'), { replay: { from, result: 'hidden', ...(evidence === undefined ? {} : { evidence }) } });
      if ((await call(() => s.visible())) !== true) return hidden();
      if (expired()) return finish(s, 503, error(503, 'unavailable'));
      if (prior.status === 'conflict') return finish(s, 409, error(409, 'operation_conflict'), { replay: { from, result: 'conflict' } });
      const fresh: Subject | undefined = s.refreshPrincipal === undefined
        ? { principal: s.principal, expectedAccessEpoch: s.expectedAccessEpoch }
        : await call(() => s.refreshPrincipal!({ signal }));
      if (expired()) return finish(s, 503, error(503, 'unavailable'));
      if (fresh === undefined) return hidden();
      // Whether the receipt may be shown is asked again inside the item's final check, before the
      // host's: the final check stays the last await before the item is delivered (INV-11).
      let shown: boolean | undefined;
      const read = await enforceRead({
        compiled: s.compiled,
        protection: s.protection,
        resourceId: id,
        principal: fresh.principal,
        expectedAccessEpoch: fresh.expectedAccessEpoch,
        signal,
        ...(metrics === undefined ? {} : { metrics }),
        ...(s.dlp === undefined ? {} : { dlp: s.dlp }),
        load: (c) => s.load(c),
        ...(s.refreshPrincipal === undefined ? {} : { refreshPrincipal: (c: CallContext) => s.refreshPrincipal!(c) }),
        finalCheck: async (c) => {
          shown = (await s.visible()) === true;
          return shown && !expired() ? s.finalCheck(c) : false;
        },
      });
      // No item delivered (the read refused, or its final check withheld it, e.g. the principal left
      // during the host's check): asked again now, after the run, for the receipt alone (PR #90 review).
      if (expired()) return finish(s, 503, error(503, 'unavailable'));
      if (read.status !== 'deliver' || shown === undefined) shown = (await call(() => s.visible())) === true;
      if (!shown) return hidden(read.evidence);
      const done = { replay: { from, result: 'replayed' as const, evidence: read.evidence } };
      const etag = read.status === 'deliver' ? read.evidence.decision?.resourceVersion : undefined;
      if (read.status !== 'deliver' || etag === undefined) return finish(s, 200, receiptAnswer(prior.receipt), done);
      return finish(s, 200, receiptAnswer(prior.receipt, read.response, etag), done);
    };

    try {
      setup = await prepared(1);
      if (setup === undefined) return expired() ? error(503, 'unavailable') : error(404, 'not_found');
      // The same operation, committed already: answered from its receipt, before any decision.
      if (expired()) return finish(setup, 503, error(503, 'unavailable'));
      const first = priorOf(await call(() => setup!.prior()), operationId);
      if (expired()) return finish(setup, 503, error(503, 'unavailable'));
      if (first === HOST_ERROR) return finish(setup, 500, undefined);
      if (first !== undefined) return await replay(setup, first, 'prior');

      for (const attempt of [1, 2] as const) {
        if (expired()) return finish(setup, 503, error(503, 'unavailable'));
        if (attempt === 2) {
          const again = await prepared(2);
          if (expired()) return finish(again ?? setup, 503, error(503, 'unavailable'));
          if (again === undefined) return finish(setup, 404, error(404, 'not_found'));
          setup = again;
        }
        const s: WriteSetup = setup;
        let outcome: WriteCommit | undefined; // the host's commit outcome of this run
        // Whether the receipt may be shown, asked inside the response's final check, before the host's:
        // the final check stays the last await before the item is delivered (INV-11).
        let shown: boolean | undefined;
        const r: WriteEnforcement = await enforceWrite({
          compiled: s.compiled,
          resourceType: s.protection.resourceType,
          action: s.action,
          resourceId: id,
          principal: s.principal,
          expectedAccessEpoch: s.expectedAccessEpoch,
          input: patch,
          signal,
          ...(metrics === undefined ? {} : { metrics }),
          ...(s.inputDlp === undefined ? {} : { inputDlp: s.inputDlp }),
          // The write decides on the snapshot; the values are a replayed item's only.
          load: async (c) => {
            const v = await s.load(c);
            return isPlainObject(v) && Object.hasOwn(v, 'resource') ? v.resource : v;
          },
          ...(s.refreshPrincipal === undefined ? {} : { refreshPrincipal: (c: CallContext) => s.refreshPrincipal!(c) }),
          commit: async (command, c, prepareResponse): Promise<CommitOutcome> => {
            const out = commitOf(await s.commit(command, c, prepareResponse), operationId);
            if (out === undefined) throw BAD_COMMIT;
            outcome = out;
            return out.status === 'committed' ? { status: 'committed', after: out.after, ...(out.prepared === undefined ? {} : { prepared: out.prepared }) } : { status: 'rejected' };
          },
          respond: {
            protection: s.protection,
            finalCheck: async (c) => {
              shown = (await s.visible()) === true;
              return shown && !expired() ? s.finalCheck(c) : false;
            },
            ...(s.dlp === undefined ? {} : { dlp: s.dlp }),
          },
        });
        const run: WriteRun = Object.freeze({
          status: r.status, retried: attempt === 2, evidence: r.evidence,
          ...(r.status === 'rejected' && outcome?.status === 'rejected' ? { rejection: outcome.reason } : {}),
        });
        runs.push(run);
        // The request deadline always wins. An input scanner refusal on a
        // live request still needs the disclosure check below.
        if (expired() || (r.status === 'refused' && r.stage !== 'dlp_input' && (r.reasonCode === 'DEADLINE_EXCEEDED' || r.reasonCode === 'ABORTED'))) {
          return finish(s, 503, error(503, 'unavailable'));
        }

        if (r.status === 'committed' && outcome?.status === 'committed') {
          // No item delivered (the response was withheld, e.g. the principal left during the host's final
          // check): asked again now, after the run, for the receipt alone (PR #90 review).
          if (r.response === undefined || shown === undefined) shown = (await call(() => s.visible())) === true;
          if (!shown) return finish(s, 404, error(404, 'not_found'), { withheld: true });
          if (r.response === undefined) return finish(s, 200, receiptAnswer(outcome.receipt));
          const etag = r.evidence.response?.decision?.resourceVersion;
          if (etag === undefined) return finish(s, 500, undefined);
          return finish(s, 200, receiptAnswer(outcome.receipt, r.response, etag));
        }
        if (r.status === 'committed') return finish(s, 500, undefined); // committed without the host's outcome: cannot be
        if (r.status === 'rejected') {
          const why = outcome?.status === 'rejected' ? outcome : undefined;
          if (why === undefined) return finish(s, 503, error(503, 'unavailable'));
          if (why.reason === 'duplicate') return await replay(s, { status: 'replay', receipt: why.receipt }, 'commit');
          if (why.reason === 'operation_conflict') {
            return (await call(() => s.visible())) === true ? finish(s, 409, error(409, 'operation_conflict')) : finish(s, 404, error(404, 'not_found'));
          }
          // The epoch, the policy or the permission changed between the decision and the transaction:
          // decided once more from the start, never committed on the old decision.
          if ((why.reason === 'stale' || why.reason === 'denied') && attempt === 1) continue;
          if (why.reason === 'version_conflict' || why.reason === 'invalid') {
            // 409 and 400 tell the resource exists: only while the decision still stands now (RV-01). Not
            // confirmed (the row changed since the decision, or the host does not allow it): decided once
            // more, as a denied transaction; the second time, 404. Without confirm nothing can confirm
            // it: 404 at once.
            const confirmed = await stillStands(s, r.evidence, signal);
            if (expired()) return finish(s, 503, error(503, 'unavailable'));
            if (confirmed) {
              return why.reason === 'version_conflict' ? finish(s, 409, error(409, 'version_conflict')) : finish(s, 400, error(400, 'bad_request'));
            }
            if (attempt === 1 && s.confirm !== undefined) continue;
            return finish(s, 404, error(404, 'not_found'));
          }
          if (why.reason === 'denied') return finish(s, 404, error(404, 'not_found'));
          return finish(s, 503, error(503, 'unavailable')); // stale twice, busy
        }
        if (r.status === 'commit_unknown') return finish(s, 503, error(503, 'unavailable'));

        // Refused: nothing was committed by this run.
        const dlpStage = r.stage === 'dlp_input';
        // A validation refusal tells the resource exists, as a DLP one does: 400 only while the decision
        // still stands now (RV-01; DOC-17 R-01). Not confirmed (the row may have changed since the
        // decision): decided once more, as a conflict is; without confirm, 404 at once.
        const validated = r.stage === 'validate' ? await stillStands(s, r.evidence, signal) : undefined;
        if (validated === false && attempt === 1 && s.confirm !== undefined) continue;
        const status: 400 | 404 | 500 | 503 = validated !== undefined ? (validated ? 400 : 404)
          : r.stage === 'load' && r.reasonCode === 'HOST_ERROR' ? 500
            : dlpStage && !(await stillStands(s, r.evidence, signal)) ? 404
              : r.stage === 'commit' || (dlpStage && DLP_UNAVAILABLE.includes(r.reasonCode)) ? 503
                : dlpStage ? 400
                  : 404;
        if (expired()) return finish(s, 503, error(503, 'unavailable'));
        if (status === 500) return finish(s, 500, undefined);
        if (status === 503) return finish(s, 503, error(503, 'unavailable'));
        // A refusal by the decision (404) or the validation (400) may come from the change of another
        // request of this same operation, committed after the first lookup: look once more.
        const late = priorOf(await call(() => s.prior()), operationId);
        if (expired()) return finish(s, 503, error(503, 'unavailable'));
        if (late === HOST_ERROR) return finish(s, 500, undefined);
        if (late !== undefined) return await replay(s, late, 'late');
        return status === 400 ? finish(s, 400, error(400, 'bad_request')) : finish(s, 404, error(404, 'not_found'));
      }
      return finish(setup, 503, error(503, 'unavailable'));
    } catch {
      // finish throws on a 500 after notifying. Never notify twice, and keep
      // the last valid setup (and its runs) if preparing a retry failed.
      if (completed) throw HOST_ERROR;
      if (setup !== undefined) return finish(setup, 500, undefined);
      if (expired()) return error(503, 'unavailable');
      throw HOST_ERROR;
    }
  }

  return protectedRoute<P>({ method: 'PATCH', path, body: 'json', handle });
}

/** The host's confirm, before a 400, 409 or 503 that tells the resource exists: true only if it answers exactly true for the write decision. */
async function stillStands(setup: WriteSetup, evidence: WriteEvidence, signal: AbortSignal): Promise<boolean> {
  const d = evidence.decision;
  if (setup.confirm === undefined || d?.policyRef === undefined || d.accessEpoch === undefined || d.resourceVersion === undefined) return false;
  try {
    return (await setup.confirm(Object.freeze({ policyRef: Object.freeze({ ...d.policyRef }), accessEpoch: d.accessEpoch, resourceVersion: d.resourceVersion, signal }))) === true;
  } catch {
    return false;
  }
}

/** ADR-063: lookup is scoped to the authenticated tenant and principal. The
 * host confirms current membership separately, after the receipt was loaded. */
export interface ReceiptRouteOptions<P> {
  /** A fixed path with one strictly decoded operationId query value, including non-path IDs. */
  readonly operationIdInQuery?: true;
  readonly path: string;
  prepare(request: Pick<WriteRequest<P>, 'principal' | 'signal' | 'operationId' | 'correlationId' | 'deadlineExpired'>): Awaitable<{
    lookup(): Awaitable<CommittedReceipt | undefined>;
    visible(): Awaitable<boolean>;
  }>;
}

export function receiptRoute<P>(options: ReceiptRouteOptions<P>): GatewayRoute<P> {
  const { path, prepare, operationIdInQuery } = options;
  if (typeof prepare !== 'function' || (operationIdInQuery !== undefined && operationIdInQuery !== true) ||
      Object.keys(options).some(k => !['path', 'prepare', 'operationIdInQuery'].includes(k))) {
    throw new TypeError('receiptRoute: invalid options');
  }
  if (operationIdInQuery && path.includes(':')) throw new TypeError('receiptRoute: expected a fixed path');
  const param = operationIdInQuery ? undefined : idParamOf(path);
  async function handle({ principal, params, query, signal, correlationId, deadlineExpired }: RouteInput<P>): Promise<RouteAnswer> {
    const missing: RouteAnswer = { status: 404, body: { code: 'not_found', correlationId } };
    const unavailable: RouteAnswer = { status: 503, body: { code: 'unavailable', correlationId } };
    const operationId = param === undefined ? query.operationId : params[param];
    if (!operationId || !OPAQUE.test(operationId)) return missing;
    try {
      const expired = () => signal.aborted || deadlineExpired?.() === true;
      if (expired()) return unavailable;
      const s = await prepare(Object.freeze({ principal, operationId, signal, correlationId,
        ...(deadlineExpired === undefined ? {} : { deadlineExpired }) }));
      if (expired()) return unavailable;
      const receipt = await s.lookup();
      if (expired()) return unavailable;
      if (receipt === undefined) return missing;
      if (!isReceipt(receipt, operationId)) return unavailable;
      const answer = receiptAnswer(receipt);
      const visible = await s.visible();
      return expired() ? unavailable : visible === true ? answer : missing;
    } catch { return unavailable; }
  }
  return protectedRoute<P>({ method: 'GET', path, handle,
    ...(operationIdInQuery ? { query: { operationId: { maxLength: MAX_ID } } } : {}) });
}
