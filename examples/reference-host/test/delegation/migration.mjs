// DEL-08. Single-process synthetic queues. Only the host can mint the opaque
// credentials (symbols) and bind a worker to a mode/version. No HTTP route.
import { createReadHost } from './host.mjs';

function queue(issuer, worker, reserve, run, reject) {
  const waiting = new Map();
  const active = new Set();
  const controller = new AbortController();
  const { signal } = controller;
  const port = Object.freeze({
    submit(credential, job) {
      if (signal.aborted || credential !== issuer || typeof job !== 'string') {
        reject?.('submit');
        return undefined;
      }
      const ticket = reserve(job);
      if (!ticket) return undefined; // The host recorded its own refusal.
      if (signal.aborted) {
        reject?.('submit');
        return undefined;
      }
      const reference = crypto.randomUUID();
      waiting.set(reference, ticket);
      return reference;
    },
    async consume(credential, reference) {
      // Reject misdelivery before touching the real owner's reservation.
      if (signal.aborted || credential !== worker || !waiting.has(reference)) {
        reject?.('consume');
        return false;
      }
      const ticket = waiting.get(reference);
      waiting.delete(reference);
      active.add(ticket);
      try {
        return await run(ticket, signal) === true;
      } catch {
        return false;
      } finally {
        active.delete(ticket);
      }
    },
  });
  function close(suspend) {
    controller.abort();
    for (const ticket of [...waiting.values(), ...active]) suspend(ticket);
    waiting.clear();
  }
  return { port, close };
}

// Two strict/1 paths are pre-existing and have different host credentials even
// when the same S does the reporting. They never receive an unrecognized job.
export function migrationHost({ keys, personal, scheduled, read, retire, pair }) {
  const { human, report, delegated, humanWorker, reportWorker, delegatedWorker } = keys;
  const all = [human, report, delegated, humanWorker, reportWorker, delegatedWorker];
  if (!all.every(k => typeof k === 'symbol') || new Set(all).size !== all.length)
    throw new TypeError('separate credentials required');
  const legacy = (issuer, worker, handler) => queue(issuer, worker,
    job => handler.registered(job) === true ? job : undefined, job => handler.execute(job)).port;
  const { tenant, humanId, serviceId } = pair;
  if (![tenant, humanId, serviceId].every(id => typeof id === 'string' && id.length) ||
      humanId === serviceId || typeof retire !== 'function') throw new TypeError('invalid delegation setup');
  let stopped = false;
  let retired = false;
  const host = createReadHost({ ...read, resolve(job) {
    if (stopped) throw new Error('stopped');
    const input = read.resolve(job);
    if (input.issued.tenant !== tenant || input.issued.requester.id !== humanId ||
        input.issued.delegate.id !== serviceId) throw new Error('wrong credential');
    return input;
  } });
  const delegatedQueue = queue(delegated, delegatedWorker, host.accept, host.run, host.operator.rejectQueue);

  // Terminal for this instance. The operator must retire the issuance at
  // source before any replacement worker is allowed to accept new work.
  function stop() {
    stopped = true;
    delegatedQueue.close(host.operator.suspend);
    // Retry the operator's retirement only. Never reopen on a missing acknowledgement.
    if (!retired) {
      try { retired = retire() === true; } catch { return false; }
    }
    return retired;
  }
  function inventory() {
    const latest = new Map();
    for (const { attempt, event } of host.operator.records()) latest.set(attempt, event);
    const counts = { held: 0, withheld: 0, received: 0, unknown: 0 };
    for (const event of latest.values()) {
      if (event === 'received') counts.received++;
      else if (event === 'withheld' || event === 'stopped') counts.withheld++;
      else if (['dispatch', 'unknown', 'consumed'].includes(event)) counts.unknown++;
      else counts.held++;
    }
    return Object.freeze(counts);
  }
  return Object.freeze({
    personal: legacy(human, humanWorker, personal),
    scheduled: legacy(report, reportWorker, scheduled),
    delegated: delegatedQueue.port,
    operator: Object.freeze({ stop, inventory, refusals: host.operator.refusals }),
  });
}
