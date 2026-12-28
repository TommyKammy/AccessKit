// ADR-063. Both storage engines supply the same guarded transaction. An
// exception inside it always rolls back, including failures after UPDATE.
import { isDeepStrictEqual } from 'node:util';
import { authorize } from '@accesskit-js/core';
import { validateAuditEvent } from '@accesskit-js/audit';
import { receiptRoute, writeRoute } from '@accesskit-js/gateway/facade';
import { fingerprintOf, receiptOf } from '../operation.mjs';
import { auditEventOf } from '../write.mjs';

const rejected = reason => ({ status: 'rejected', reason });
class Withhold extends Error {}

function priorOf(row, fingerprint, { purpose, type }) {
  if (!row) return undefined;
  return row.fingerprint === fingerprint && row.purpose === purpose && row.resource_type === type
    ? { status: 'replay', receipt: receiptOf(row) } : { status: 'conflict' };
}

function records(request, evidence, version, fields, fingerprint, { purpose, type }) {
  const { operationId, id, principal: p, correlationId } = request;
  const eventId = crypto.randomUUID();
  const at = new Date().toISOString();
  const event = auditEventOf({ eventId, occurredAt: at, decisionId: correlationId,
    evidence, operationId, purpose, resourceVersion: version, changedFields: fields });
  if (validateAuditEvent(event).status !== 'ok') throw new Error('Invalid update audit');
  const row = { tenant_id: p.tenantId, principal_id: p.id, operation_id: operationId, purpose, fingerprint,
    status: 'committed', resource_type: type, resource_id: id, resource_version: version,
    committed_at: at, event_id: eventId };
  return { event, row };
}

export function operationRoutes({ store, bind, trackSetup, model, inspectText, inputDlp, dlp }) {
  const { compiled, protection, ops } = store;
  const { purpose, type, path, writable, rulesHold } = model;
  function operation(request) {
    const { state, context, valid } = bind(request);
    const { principal, credential, correlationId } = context;
    const { operationId } = request;
    state.operation ??= { correlationId, credential, signal: context.signal, deadlineExpired: context.deadlineExpired };
    const visible = async () => valid() && await ops.visible(principal, credential) && valid();
    const lookup = () => ops.lookup(principal, operationId);
    return { state, valid, visible, lookup, credential };
  }

  function prepare(request) {
    const { principal: p, id, operationId, patch, expectedVersion, signal, attempt } = request;
    const { state, valid, visible, lookup, credential } = operation(request);
    // Only a version race may be re-authorized. In particular, never repeat
    // a committed field denial or a failed post-update protection check.
    if (attempt === 2 && !state.operation?.versionRace) return undefined;
    const fingerprint = fingerprintOf(purpose, id, expectedVersion, patch);
    const expectedAccessEpoch = p.accessEpoch;
    // A removed field fails validation before commit. Only record the
    // configured field IDs on a confirmed 400, never arbitrary client keys.
    const denied = model.removed?.filter(key => Object.hasOwn(patch, key));
    if (denied?.length) state.operation.recordDenied = () => ops.recordDenied(request, denied);
    let replay = false;
    let checkedVersion;
    let text;
    const canWrite = async () => valid() && await ops.writable(p, credential) && valid();
    const current = async c => c.accessEpoch === expectedAccessEpoch && valid() &&
      await store.current(p, id, c.resourceVersion) && await visible();
    return trackSetup(state, {
      compiled, protection, action: 'update', principal: p, expectedAccessEpoch, inputDlp, dlp,
      visible,
      async prior() {
        const result = priorOf(await lookup(), fingerprint, model);
        replay = result?.status === 'replay';
        return result;
      },
      async load() {
        if (replay ? !valid() : !await canWrite()) return undefined;
        const loaded = await store.load(p, id);
        text = loaded?.values[model.text];
        return loaded;
      },
      async confirm(c) {
        return await canWrite() && await current(c);
      },
      async finalCheck(c) {
        if (!await current(c)) return false;
        // Only this request's protected, committed version may reuse its scan.
        if (checkedVersion !== c.resourceVersion && await inspectText(text, signal) !== 'clean') return false;
        return current(c);
      },
      async commit(command, _context, prepareResponse) {
        const { changes, target } = command;
        const fields = Object.keys(changes).sort();
        if (!fields.length || fields.some(k => !writable.includes(k))) return rejected('invalid');
        let readyToCommit = false;
        const checkRequest = () => {
          if (!valid()) throw new Error('Expired request');
        };
        try {
          const result = await ops.transaction(p, id, credential, async tx => {
            checkRequest();
            const prior = priorOf(await tx.lookup(operationId), fingerprint, model);
            if (prior?.status === 'conflict') return rejected('operation_conflict');
            if (prior) {
              replay = true;
              return { ...rejected('duplicate'), receipt: prior.receipt };
            }
            checkRequest();
            const held = await tx.lock();
            checkRequest();
            if (!held) return rejected('denied');
            const { before, loaded, allowedFields } = held;
            const decision = authorize(compiled, { principal: p, resource: loaded.resource, action: 'update', expectedAccessEpoch });
            if (decision.outcome !== 'allow' || command.accessEpoch !== expectedAccessEpoch) return rejected('denied');
            if (fields.some(k => !decision.fields.includes(k) || !allowedFields.includes(k))) {
              await tx.deny(request.correlationId, loaded.resource.version);
              return rejected('denied');
            }
            // A second run can confirm the conflict, never apply the command.
            if (attempt === 2 || target.version !== loaded.resource.version || expectedVersion !== target.version) return rejected('version_conflict');
            const intended = { ...before, ...changes, version: typeof before.version === 'bigint' ? before.version + 1n : before.version + 1 };
            if (!rulesHold(intended)) return rejected('invalid');
            checkRequest();
            const { row, after } = await tx.apply(before, changes);
            if (!isDeepStrictEqual({ ...row }, intended)) throw new Error('Unintended change');
            const checked = await prepareResponse(after);
            if (checked.status !== 'ready') {
              if (checked.stage === 'authorize' || checked.reasonCode === 'BLOCK_FINDING') throw new Withhold();
              throw new Error('Required protection failed');
            }
            const scan = await inspectText(after.values[model.text], signal);
            if (scan === 'block') throw new Withhold();
            if (scan !== 'clean' || !valid()) throw new Error('Required scan unavailable');
            const saved = records(request, decision.evidence, after.resource.version, fields, fingerprint, model);
            await tx.save(saved);
            if (!await tx.confirm(row) || !valid()) throw new Error('Row changed before commit');
            checkedVersion = after.resource.version;
            return { status: 'committed', after, prepared: checked, receipt: receiptOf(saved.row) };
          }, {
            checkRequest,
            beforeCommit(result) {
              // Still inside the transaction: an expired request rolls back.
              // Only a subsequent COMMIT failure can leave the outcome unknown.
              checkRequest();
              readyToCommit = result.status === 'committed';
            },
          });
          state.operation.versionRace = result.status === 'rejected' && result.reason === 'version_conflict';
          return result;
        } catch (error) {
          if (error instanceof Withhold) return rejected('denied');
          // A failed COMMIT may already have taken effect. Never retry here.
          if (readyToCommit) {
            state.operation.unknown = true;
            throw error;
          }
          // A known pre-commit failure may reveal that a row exists.
          // Reconfirm the original authorization on the rolled-back row.
          if (!await canWrite() || !await store.current(p, id, target.version)) {
            return rejected('denied');
          }
          throw error;
        }
      },
    });
  }
  function prepareReceipt(request) {
    const { state, lookup, visible } = operation(request);
    return trackSetup(state, { visible, async lookup() {
      const row = await lookup();
      return row?.purpose === purpose && row.resource_type === type ? receiptOf(row) : undefined;
    } });
  }
  return [
    writeRoute({ path: path + '/:id', prepare }),
    receiptRoute({ path: '/v1/operations/:id', prepare: prepareReceipt }),
    receiptRoute({ path: '/v1/operations', operationIdInQuery: true, prepare: prepareReceipt }),
  ];
}
