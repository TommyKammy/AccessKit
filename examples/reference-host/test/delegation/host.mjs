// ADR-036, DEL-05. Single-process synthetic reference host. This is not an HTTP
// handler. Only a job reference enters from the queue. All ports are host-owned.
import { isDeepStrictEqual } from 'node:util';
import { caseProtector, profileVersion } from './protect.mjs';

// Only explicit refusals carry this marker. Port exceptions are execution errors.
const DENIED = new Error('denied');

// Never silently drop hidden keys or invoke accessors when adding host-owned
// reservation data. The SDK validates the nested records and closed key sets.
function data(value) {
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new TypeError();
  const result = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !d?.enumerable || !Object.hasOwn(d, 'value')) throw new TypeError();
    result[key] = d.value;
  }
  return result;
}

// Compare even rejected input against the bounded, frozen SDK request. A
// structured clone of rejected input could invoke getters or drop hidden keys.
// Only the host attempt changes. The two field lists are unordered sets.
function sameRequest({ issued, binding, execution }, fixed) {
  function matches(value, expected, key) {
    if (typeof expected !== 'object' || expected === null) return value === expected;
    if (!value || typeof value !== 'object' || Array.isArray(value) !== Array.isArray(expected)) return false;
    const proto = Object.getPrototypeOf(value);
    if (Array.isArray(expected) ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return false;
    const keys = Reflect.ownKeys(expected);
    if (Reflect.ownKeys(value).length !== keys.length) return false;
    const members = key === 'readFields' || key === 'requested' ? new Set(expected) : undefined;
    return keys.every(k => {
      const d = Object.getOwnPropertyDescriptor(value, k);
      if (!d || !Object.hasOwn(d, 'value')) return false;
      if (Array.isArray(expected) && k === 'length') return d.value === expected.length;
      if (!d.enumerable) return false;
      if (key === 'execution' && k === 'attempt') return true;
      return members ? members.delete(d.value) : matches(d.value, expected[k], k);
    });
  }
  return matches({ issued, binding, execution }, fixed);
}

// Match the issued pair and execution separately from current membership.
// Moving tenant can end a reservation without attributing the failed request.
function matchIssuance({ issued: d, execution: e, current: c }) {
  const human = data(d.requester), service = data(d.delegate);
  const h = data(c.requester), s = data(c.delegate);
  const step = data(Object.getOwnPropertyDescriptor(d.steps, '0')?.value);
  if (d.mode !== 'delegated' || d.semanticsVersion !== 'delegated/1' || e.job !== d.job ||
      e.mode !== d.mode || e.semanticsVersion !== d.semanticsVersion ||
      human.kind !== 'human' || service.kind !== 'service' || h.kind !== human.kind || s.kind !== service.kind ||
      h.id !== human.id || s.id !== service.id || h.id === s.id || d.tenant !== e.tenant ||
      e.step !== step.step || step.action !== 'read' ||
      e.action !== step.action || step.operationId !== e.operationId || step.operationId !== c.operationId ||
      d.revision !== e.revision || d.revision !== c.revision || d.delegationId !== e.delegationId ||
      d.delegationId !== c.delegationId) return undefined;
  const link = { tenant: d.tenant, human: h.id, service: s.id, delegationId: d.delegationId,
    revision: d.revision, operationId: step.operationId };
  if (![...Object.values(link), step.step, h.tenantId, s.tenantId].every(v =>
    typeof v === 'string' && /^[!-~]{1,256}$/.test(v))) return undefined;
  return { link, step: step.step, sameTenant: d.tenant === h.tenantId && d.tenant === s.tenantId };
}

export function createReadHost({
  policy, assess, resolve, load, send, detectors,
  recordReady = () => true, afterConsume = () => {}, reconcile = () => 'unknown',
}) {
  const protect = caseProtector(policy, detectors);
  const slots = new Map();
  const operations = new Map();
  const tickets = new WeakMap();
  const records = [];
  const refusals = [];
  function refuse(stage, attempt, link, reason = 'denied') {
    refusals.push(Object.freeze({ ...link, stage, attempt, reason: link ? reason : 'unverified' }));
    return undefined;
  }
  let sequence = 0;
  function rejectQueue(stage) {
    if (stage !== 'submit' && stage !== 'consume') throw new TypeError();
    refuse(stage, 'a' + ++sequence);
  }

  // resolve authenticates the route and reads the authoritative directory, ledger,
  // approval state, resource attributes and clock together. No business values yet.
  function facts(job, attempt, reservation) {
    const input = data(resolve(job));
    const issued = data(input.issued);
    const execution = data(input.execution);
    const current = data(input.current);
    if (Object.keys(input).length !== 4 || issued.job !== job || Object.hasOwn(execution, 'attempt') ||
        Object.hasOwn(current, 'owner') || Object.hasOwn(current, 'reservation')) throw new TypeError();
    return { issued, binding: input.binding, execution: { ...execution, attempt },
      current: { ...current, owner: attempt, reservation } };
  }

  function record(entry, event) {
    records.push(Object.freeze({ ...entry.trace, event }));
  }

  // Synchronous critical section. A retry must own *both* indexes and have
  // explicit proof of non-consumption. A new operation cannot overwrite either.
  function reserve(job, previous) {
    const attempt = 'a' + ++sequence;
    let link;
    try {
      if (typeof job !== 'string' || !job || !Number.isSafeInteger(sequence)) return refuse('admit', attempt);
      const verified = facts(job, attempt, 'reserved');
      const match = matchIssuance(verified);
      if (!match) return refuse('admit', attempt);
      if (match.sameTenant) link = match.link;
      const { tenant, delegationId, revision, human, service, operationId } = match.link;
      const slot = JSON.stringify([tenant, delegationId, revision, match.step]);
      const op = JSON.stringify([tenant, verified.issued.mode, human, service, operationId]);
      // A tenant move can invalidate the issued pair without identifying the caller.
      const admission = assess(policy, verified);
      const active = slots.get(slot);
      // Optional fields can disappear while the mandatory title is still allowed.
      // Bind the decision only during execution, never at reservation time.
      const changed = admission?.outcome === 'allow' && active?.decision &&
        (active.state === 'running' || active.state === 'consumed') &&
        !isDeepStrictEqual(active.decision, admission.decision);
      if (admission?.outcome === 'deny' || changed) {
        if (active && active === operations.get(op) && sameRequest(verified, active.fixed)) {
          if (active.state === 'consumed') {
            // Keep the slot spent and permanently suppress the unsent result.
            active.state = 'withheld';
            record(active, 'withheld');
          } else if (['reserved', 'running', 'pending'].includes(active.state)) {
            active.state = 'stopped';
            record(active, 'stopped');
          }
        }
        return refuse('admit', attempt, link);
      }
      if (!link || admission?.outcome !== 'allow' || admission.request.issued.versions.protection !== profileVersion)
        return refuse('admit', attempt, link, 'error');
      const fixed = admission.request;
      if (slots.get(slot) !== previous || operations.get(op) !== previous) return refuse('admit', attempt, link);
      if (previous && (previous.state !== 'pending' || !sameRequest(fixed, previous.fixed)))
        return refuse('admit', attempt, link);

      const { issued: d } = admission.request;
      const trace = Object.freeze({ ...link, generation: d.generation, job, step: match.step, attempt,
        resourceId: d.resource.id, resourceVersion: d.resource.version });
      const entry = { trace, fixed, link, state: 'reserved' };
      const ticket = Object.freeze({});
      if (previous) previous.state = 'superseded';
      slots.set(slot, entry);
      operations.set(op, entry);
      tickets.set(ticket, entry);
      record(entry, 'reserved');
      return ticket;
    } catch {
      return refuse('admit', attempt, link, 'error');
    }
  }

  // Operator controls, never queue commands. A pending worker loses the right
  // to commit immediately. Elapsed time is not proof that it had no effect.
  function suspend(ticket) {
    const entry = tickets.get(ticket);
    if (!entry || !['reserved', 'running'].includes(entry.state)) return false;
    entry.state = 'pending';
    record(entry, 'pending');
    return true;
  }

  function recover(ticket) {
    const entry = tickets.get(ticket);
    if (entry?.state !== 'pending') return undefined;
    try {
      if (reconcile(entry.trace) !== 'unused-no-effects') return undefined;
      return reserve(entry.trace.job, entry);
    } catch {
      return undefined;
    }
  }

  async function run(ticket, signal = new AbortController().signal) {
    const entry = tickets.get(ticket);
    if (entry?.state !== 'reserved') {
      refuse('run', entry?.trace.attempt ?? 'a' + ++sequence, entry?.link);
      return false;
    }
    entry.state = 'running';
    const { job, attempt } = entry.trace;

    function requireOwner(state) {
      if (signal.aborted || entry.state !== state) throw DENIED;
    }

    function requireAllow(outcome) {
      if (outcome === 'deny') throw DENIED;
      if (outcome !== 'allow') throw new Error();
    }

    function check() {
      requireOwner('running');
      const result = assess(policy, facts(job, attempt, 'reserved'));
      requireOwner('running');
      requireAllow(result?.outcome);
      if (!sameRequest(result.request, entry.fixed) ||
          (entry.decision && !isDeepStrictEqual(entry.decision, result.decision))) throw DENIED;
      return result;
    }

    try {
      const read = check();
      entry.decision = read.decision;
      record(entry, 'authorized');
      const source = await load(read.request.issued.resource, entry.trace.tenant);
      // A delayed read must not send stale data to a detector either.
      const beforeScan = check();
      let blocked = false;
      const response = await protect(beforeScan, source, signal, () => { blocked = true; });
      requireOwner('running');
      if (blocked) throw DENIED;
      if (!response || recordReady(entry.trace) !== true) throw new Error();

      const final = check();
      // No yield or port call between the last ownership check, mandatory
      // record and consumption. A stopped/superseded owner cannot commit.
      record(entry, 'consumed');
      entry.state = 'consumed';

      // Exercise the gap between consumption and release. A failure from
      // here on must never restore the slot, even if no bytes were received.
      await afterConsume();
      requireOwner('consumed');
      const last = facts(job, attempt, 'consumed');
      if (!sameRequest(last, entry.fixed)) throw DENIED;
      requireAllow(final.assessConsumed(last.current));
      requireOwner('consumed');
      entry.state = 'dispatch';
      record(entry, 'dispatch');
      const received = await send(response.copyBytes());
      entry.state = received === true ? 'received' : 'unknown';
      record(entry, entry.state);
      return received === true;
    } catch (error) {
      if (entry.state !== 'dispatch') {
        const denied = error === DENIED || signal.aborted ||
          !['running', 'consumed'].includes(entry.state);
        refuse('run', attempt, entry.link, denied ? 'denied' : 'error');
      }
      if (entry.state === 'running') {
        entry.state = 'stopped';
        record(entry, 'stopped');
      } else if (entry.state === 'consumed' || entry.state === 'dispatch') {
        entry.state = entry.state === 'dispatch' ? 'unknown' : 'withheld';
        record(entry, entry.state);
      }
      return false;
    }
  }

  // Restricted operator view; queue callers get only an opaque ticket and a boolean.
  return Object.freeze({
    accept: job => reserve(job), run,
    operator: Object.freeze({ suspend, recover, rejectQueue, records: () => records.slice(), refusals: () => refusals.slice() }),
  });
}
