// ADR-036, DEL-05. Single-process synthetic reference host. This is not an HTTP
// handler. Only a job reference enters from the queue. All ports are host-owned.
import { isDeepStrictEqual } from 'node:util';
import { caseProtector, profileVersion } from './protect.mjs';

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

// The SDK validates the issued record and the two field sets before admission.
// Order is immaterial, but duplicates are invalid. Attempt IDs are never part of
// the operation identity. Compare the whole request, including refs and versions.
function identity({ issued, binding, execution }) {
  const copy = structuredClone({ issued, binding, execution });
  copy.issued.steps[0].readFields.sort();
  copy.binding.requested.sort();
  delete copy.execution.attempt;
  return copy;
}

// Only link a refusal to an issued identity when the authenticated host facts
// agree. Never record the job reference or other values supplied by a queue.
function verifiedLink({ issued: d, execution: e, current: c }) {
  const human = data(d.requester), service = data(d.delegate);
  const h = data(c.requester), s = data(c.delegate);
  const step = data(Object.getOwnPropertyDescriptor(d.steps, '0')?.value);
  if (d.mode !== 'delegated' || d.semanticsVersion !== 'delegated/1' || e.job !== d.job ||
      e.mode !== d.mode || e.semanticsVersion !== d.semanticsVersion ||
      human.kind !== 'human' || service.kind !== 'service' || h.kind !== human.kind || s.kind !== service.kind ||
      h.id !== human.id || s.id !== service.id || h.id === s.id || d.tenant !== h.tenantId ||
      d.tenant !== s.tenantId || d.tenant !== e.tenant || e.step !== step.step || step.action !== 'read' ||
      e.action !== step.action || step.operationId !== e.operationId || step.operationId !== c.operationId ||
      d.revision !== e.revision || d.revision !== c.revision || d.delegationId !== e.delegationId ||
      d.delegationId !== c.delegationId) return undefined;
  const link = { tenant: d.tenant, human: h.id, service: s.id, delegationId: d.delegationId,
    revision: d.revision, operationId: step.operationId };
  return Object.values(link).every(v => typeof v === 'string' && /^[!-~]{1,256}$/.test(v)) ? link : undefined;
}

export function createReadHost({
  policy, prepare, resolve, load, send, detectors,
  recordReady = () => true, afterConsume = () => {}, reconcile = () => 'unknown',
}) {
  const protect = caseProtector(policy, detectors);
  const slots = new Map();
  const operations = new Map();
  const tickets = new WeakMap();
  const records = [];
  const refusals = [];
  function refuse(stage, attempt, link) {
    refusals.push(Object.freeze({ ...link, stage, attempt, reason: link ? 'denied' : 'unverified' }));
    return undefined;
  }
  let sequence = 0;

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
      link = verifiedLink(verified);
      const admission = prepare(policy, verified);
      if (!link || admission?.request.issued.versions.protection !== profileVersion) {
        // A confirmed loss of current authority on this exact pending request
        // is terminal. A mismatched request must not cancel a legitimate one.
        if (previous && link && isDeepStrictEqual(identity(verified), previous.fixed)) {
          previous.state = 'stopped';
          record(previous, 'stopped');
        }
        return refuse('admit', attempt, link);
      }
      const { issued: d } = admission.request;
      const [step] = d.steps;
      const slot = JSON.stringify([d.tenant, d.delegationId, d.revision, step.step]);
      const op = JSON.stringify([d.tenant, d.mode, d.requester.id, d.delegate.id, step.operationId]);
      const fixed = identity(admission.request);
      if (slots.get(slot) !== previous || operations.get(op) !== previous) return refuse('admit', attempt, link);
      if (previous && (previous.state !== 'pending' || !isDeepStrictEqual(fixed, previous.fixed)))
        return refuse('admit', attempt, link);

      const trace = Object.freeze({ tenant: d.tenant, human: d.requester.id, service: d.delegate.id,
        delegationId: d.delegationId, revision: d.revision, generation: d.generation, operationId: step.operationId,
        job, step: step.step, attempt, resourceId: d.resource.id, resourceVersion: d.resource.version });
      const entry = { trace, fixed, link, state: 'reserved' };
      const ticket = Object.freeze({});
      if (previous) previous.state = 'superseded';
      slots.set(slot, entry);
      operations.set(op, entry);
      tickets.set(ticket, entry);
      record(entry, 'reserved');
      return ticket;
    } catch {
      return refuse('admit', attempt, link);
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
    if (entry?.state !== 'reserved') return false;
    entry.state = 'running';
    const { job, attempt } = entry.trace;
    let dispatched = false;

    function check() {
      const result = prepare(policy, facts(job, attempt, 'reserved'));
      if (signal.aborted || entry.state !== 'running' || !result ||
          !isDeepStrictEqual(identity(result.request), entry.fixed)) throw new Error();
      return result;
    }

    try {
      const read = check();
      record(entry, 'authorized');
      const source = await load(read.request.issued.resource, entry.trace.tenant);
      // A delayed read must not send stale data to a detector either.
      const beforeScan = check();
      if (!isDeepStrictEqual(read.decision, beforeScan.decision)) throw new Error();
      const response = await protect(beforeScan, source, signal);
      if (!response || entry.state !== 'running' || recordReady(entry.trace) !== true) throw new Error();

      const final = check();
      if (!isDeepStrictEqual(beforeScan.decision, final.decision)) throw new Error();
      // No yield or port call between the last ownership check, mandatory
      // record and consumption. A stopped/superseded owner cannot commit.
      record(entry, 'consumed');
      entry.state = 'consumed';

      // Exercise the gap between consumption and release. A failure from
      // here on must never restore the slot, even if no bytes were received.
      await afterConsume();
      const last = facts(job, attempt, 'consumed');
      if (!isDeepStrictEqual(identity(last), entry.fixed) || !final.confirmConsumed(last.current) ||
          signal.aborted) throw new Error();
      dispatched = true;
      record(entry, 'dispatch');
      const received = await send(response.copyBytes());
      record(entry, received === true ? 'received' : 'unknown');
      return received === true;
    } catch {
      if (!dispatched) refuse('run', attempt, entry.link);
      if (entry.state === 'running') {
        entry.state = 'stopped';
        record(entry, 'stopped');
      } else if (entry.state === 'consumed') {
        record(entry, dispatched ? 'unknown' : 'withheld');
      }
      return false;
    }
  }

  // Restricted operator view; queue callers get only an opaque ticket and a boolean.
  return Object.freeze({
    accept: job => reserve(job), run,
    operator: Object.freeze({ suspend, recover, records: () => records.slice(), refusals: () => refusals.slice() }),
  });
}
