// Cancellation and deadlines of one enforcement run (E1-02; 04 §4 ライフサイクル; acceptance E02,
// E04; INV-11; S05, S23; ADR-029).
//
// The host passes one AbortSignal per request: its own cancellation, its deadline
// (AbortSignal.timeout), or both (AbortSignal.any). The composition owns no timer. It checks the
// signal before each host callback, and races every await of a host callback against it. A
// callback may ignore the abort (04 §4 "外部呼出しはAbortを無視し得る"), so on abort the run
// stops waiting, and whatever the callback settles with later is discarded. The run's own abort
// listener is removed whenever an await ends, so nothing of a finished run stays attached to the
// signal.

/**
 * The part of an AbortSignal the composition uses. A DOM or Node AbortSignal is one; the package
 * stays free of DOM and Node types.
 */
export interface AbortSignalLike {
  readonly aborted: boolean;
  readonly reason?: unknown;
  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

/** Why a run stopped on its signal: a reason named TimeoutError is the deadline, anything else a cancel. */
export type HaltReasonCode = 'ABORTED' | 'DEADLINE_EXCEEDED';

/**
 * Thrown inside the composition only (never exported, so no host code can make one): the signal
 * was aborted. `started`: the guarded callback had been called.
 */
export class Halt {
  readonly reasonCode: HaltReasonCode;
  readonly started: boolean;
  constructor(reasonCode: HaltReasonCode, started: boolean) {
    this.reasonCode = reasonCode;
    this.started = started;
  }
}

/** The signal of a plan: undefined, or an object with the listener methods; anything else throws. */
export function signalOf(signal: unknown): AbortSignalLike | undefined {
  if (signal === undefined) return undefined;
  if (typeof signal !== 'object' || signal === null) throw new TypeError('signal');
  const s = signal as AbortSignalLike;
  if (typeof s.addEventListener !== 'function' || typeof s.removeEventListener !== 'function') throw new TypeError('signal');
  return s;
}

/** The halt reason if the signal is aborted now, else undefined. */
function haltCode(signal: AbortSignalLike | undefined): HaltReasonCode | undefined {
  if (signal === undefined || signal.aborted !== true) return undefined;
  try {
    const reason = signal.reason;
    return typeof reason === 'object' && reason !== null && (reason as { name?: unknown }).name === 'TimeoutError' ? 'DEADLINE_EXCEEDED' : 'ABORTED';
  } catch {
    return 'ABORTED';
  }
}

/** Throws a Halt if the signal is aborted now. */
export function checkHalt(signal: AbortSignalLike | undefined, started = false): void {
  const code = haltCode(signal);
  if (code !== undefined) throw new Halt(code, started);
}

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  (typeof v === 'object' || typeof v === 'function') && v !== null && typeof (v as { then?: unknown }).then === 'function';

/**
 * Calls the host callback `work` unless the signal is already aborted, and waits for it only until
 * the signal aborts (then throws a Halt with `started`; the callback's late value or error is
 * discarded). With `adoptSettled` false (the default), a value that arrives once the signal is
 * aborted is discarded too; with true (the commit), a value that arrived is taken as it is.
 */
export async function guard<T>(signal: AbortSignalLike | undefined, work: () => T | PromiseLike<T>, adoptSettled = false): Promise<T> {
  checkHalt(signal);
  const value = work();
  if (signal === undefined) return await value;
  if (!isThenable(value)) {
    if (!adoptSettled) checkHalt(signal, true);
    return value;
  }
  const late = Promise.resolve(value);
  late.then(undefined, () => {}); // a rejection after the abort is the host's, and is dropped here
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Halt(haltCode(signal) ?? 'ABORTED', true));
  });
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    checkHalt(signal, true); // aborted while the listener was being added
    const v = await Promise.race([late, aborted]);
    if (!adoptSettled) checkHalt(signal, true);
    return v;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
