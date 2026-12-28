// DEL-06: synthetic PostgreSQL host only. The host authenticates the dedicated
// worker route; the only worker-generated business input is the closed patch.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { sql } from 'kysely';
import { deliverOnce, enqueueAuditEvent } from '@accesskit-js/audit-kysely';
import { compileDlpProfile, createScanner } from '@accesskit-js/dlp';
import { emailDetector } from '@accesskit-js/dlp-detectors/email';
import { fingerprintOf } from '../../src/operation.mjs';
import { catalogRef, draftRef, permits } from './draft-policy.mjs';
import { guarded, Refused } from './refusals.mjs';
import { caseProtector, profileVersion } from './protect.mjs';

const profile = compileDlpProfile({
  profileId: 'draftInput', revision: 1, direction: 'input',
  detectors: [{ id: 'email', version: '1', required: true }],
  classifications: { 'contact.email': 'block' }, mask: '***',
});
const requireState = ok => { if (!ok) throw new Refused(); };
const changed = async statement => requireState((await statement).numAffectedRows === 1n);
const clock = async tx => Number((await sql`select floor(extract(epoch from clock_timestamp())*1000) as ms`.execute(tx)).rows[0].ms);
async function validTime(tx, issued) {
  const now = await clock(tx);
  requireState(Number.isSafeInteger(issued.notBefore) && Number.isSafeInteger(issued.expiresAt) &&
    issued.notBefore <= now && now < issued.expiresAt);
  return now;
}

function closed(value, keys) {
  requireState(value && Object.getPrototypeOf(value) === Object.prototype && Reflect.ownKeys(value).length === keys.length);
  return Object.freeze(Object.fromEntries(keys.map(k => {
    const d = Object.getOwnPropertyDescriptor(value, k);
    requireState(d?.enumerable && typeof d.value === 'string' && d.value.length > 0);
    return [k, d.value];
  })));
}

function command(route) {
  return closed(route, ['tenant', 'delegation', 'revision', 'human', 'service', 'job', 'operation', 'action']);
}

function content(input) {
  const patch = closed(input, ['draftText']);
  requireState(patch.draftText.length <= 2048 && patch.draftText.isWellFormed() && !patch.draftText.includes('\0'));
  return patch;
}

// Lock the issuance/current authority first, then the exact resource. Cancellation
// and authority changes update the same row. Read the database clock AFTER waiting.
async function lock(tx, route, phase, trace, { attempted, receiptPatch } = {}) {
  const grant = await tx.selectFrom('dw_grants').selectAll().where('tenant', '=', route.tenant)
    .where('delegation', '=', route.delegation).where('revision', '=', route.revision)
    .where('human_id', '=', route.human).where('service_id', '=', route.service)
    .where('job', '=', route.job).forUpdate().executeTakeFirstOrThrow();
  const { issued, binding, execution } = grant.read_input;
  const write = grant.write_step;
  const facts = grant.current_facts;
  // The SELECT matched the tenant, pair, delegation, revision and job.
  // Never copy a claimed operation or worker-supplied attempt without matching it.
  const operation = phase === 'read' ? execution.operationId : write.operationId;
  requireState(route.action === phase && operation === route.operation);
  trace.verified = { tenant_id: grant.tenant, human_id: grant.human_id, service_id: grant.service_id,
    delegation: grant.delegation, revision: grant.revision, operation_id: operation };
  let receiptAttempt;
  if (phase === 'receipt') {
    // A committed slot survives revocation. Match its exact content for the
    // private audit stage only. Reading the receipt still needs current authority.
    const trial = await slot(tx, route, 'draft');
    requireState(trial.consumed && trial.operation_id === operation &&
      trial.fingerprint === digest({ issued, binding, grant }, receiptPatch));
    receiptAttempt = trial.attempt;
    trace.stage = 'receipt';
  } else if (attempted !== undefined) {
    const trial = await slot(tx, route, 'draft');
    if (trial.attempt === attempted && trial.operation_id === operation) trace.attempt = trial.attempt;
  }
  requireState(grant.active && facts.active === true && facts.businessAllowed === true &&
    issued.mode === 'delegated' && issued.semanticsVersion === 'delegated/1' && issued.purpose === 'prepareDraft' &&
    issued.tenant === route.tenant && issued.job === route.job && issued.delegationId === route.delegation &&
    issued.revision === route.revision && issued.versions.protection === profileVersion &&
    issued.generation === facts.generation && same(issued.versions, facts.versions) &&
    issued.resource.type === 'Case' && issued.resource.id === grant.resource_id &&
    issued.resource.version === String(grant.expected_version) &&
    same(issued.requester, { kind: 'human', id: route.human }) && same(issued.delegate, { kind: 'service', id: route.service }) &&
    facts.requester.kind === 'human' && facts.requester.id === route.human &&
    facts.delegate.kind === 'service' && facts.delegate.id === route.service &&
    same(write, { step: 'draft', action: 'draft', operationId: write.operationId, audience: 'caseStore',
      writeFields: ['draftText'], maxUses: 1, policy: draftRef, catalog: catalogRef }) &&
    write.operationId !== execution.operationId);
  const row = await tx.selectFrom('dw_cases').select(['version', 'attributes']).where('tenant', '=', route.tenant)
    .where('id', '=', grant.resource_id).forUpdate().executeTakeFirstOrThrow();
  if (phase !== 'receipt') requireState(row.version === grant.expected_version);
  const resource = { type: 'Case', tenantId: route.tenant, id: grant.resource_id,
    version: String(row.version), attributes: row.attributes };
  const current = { ...facts, resource, now: await validTime(tx, issued) };
  return { grant, issued, binding, execution, current, receiptAttempt };
}

const key = (r, step) => ({ tenant: r.tenant, delegation: r.delegation, revision: r.revision, step });
async function slot(tx, route, step) {
  const row = await tx.selectFrom('dw_slots').selectAll().where(eb => eb.and(key(route, step))).executeTakeFirst();
  requireState(row);
  return row;
}

function digest(ctx, patch) {
  const { issued: d, binding, grant } = ctx;
  return fingerprintOf(d.purpose, d.resource.id, d.resource.version, { issued: d, binding, step: grant.write_step, patch });
}

async function insertSlot(tx, route, step, fingerprint, attempt) {
  try {
    const insert = await tx.insertInto('dw_slots').values({ ...key(route, step), operation_id: route.operation,
      human_id: route.human, service_id: route.service, fingerprint, attempt }).executeTakeFirst();
    requireState(insert.numInsertedOrUpdatedRows === 1n);
  } catch (error) {
    // Only collisions of the two operation keys are expected. An attempt UUID
    // collision or a failure on another table remains a storage error.
    if (error?.code === '23505' && error.table === 'dw_slots' &&
        ['dw_slots_pkey', 'dw_slots_operation'].includes(error.constraint)) throw new Refused();
    throw error;
  }
}

export function draftHost(db, { readPolicy, prepare, receive, detectors = [emailDetector()] }) {
  const protect = caseProtector(readPolicy);
  const scanner = createScanner(profile.profile, detectors);

  // Consume RW before disclosure. Only an acknowledged handoff to the fixed
  // synthetic worker unlocks W. If the acknowledgement is lost, RW stays spent.
  async function read(trace, route) {
    const r = command(route);
    const attempt = trace.attempt;
    const { prepared, sealed } = await db.transaction().execute(async tx => {
      const ctx = await lock(tx, r, 'read', trace);
      const input = { issued: ctx.issued, binding: ctx.binding, execution: { ...ctx.execution, attempt },
        current: { ...ctx.current, owner: attempt, reservation: 'reserved' } };
      const prepared = prepare(readPolicy, input);
      requireState(prepared);
      await insertSlot(tx, r, 'read', digest(ctx, {}), attempt);
      const { attributes, ...identity } = ctx.current.resource;
      const row = await tx.selectFrom('dw_cases').select('body').where('tenant', '=', r.tenant)
        .where('id', '=', identity.id).executeTakeFirstOrThrow();
      const sealed = await protect(prepared, { ...identity, values: row.body }, new AbortController().signal);
      requireState(sealed);
      await changed(sql`update dw_slots set consumed = true where attempt = ${attempt} and not consumed`.execute(tx));
      await validTime(tx, ctx.issued);
      return { prepared, sealed };
    });
    return db.transaction().execute(async tx => {
      const ctx = await lock(tx, r, 'read', trace);
      const used = await slot(tx, r, 'read');
      requireState(used.attempt === attempt && used.consumed && !used.received && used.fingerprint === digest(ctx, {}));
      requireState(prepared.confirmConsumed({ ...ctx.current, now: await validTime(tx, ctx.issued),
        owner: attempt, reservation: 'consumed' }));
      requireState(receive(sealed.copyBytes()) === true);
      await changed(sql`update dw_slots set received = true where attempt = ${attempt} and not received`.execute(tx));
      return true;
    });
  }

  // Persist the content binding before a write trial. Recovery serializes with
  // any in-flight commit and replaces the previous owner only on proof of rollback.
  async function reserve(trace, route, input, previous) {
    const r = command(route);
    const patch = content(input);
    return db.transaction().execute(async tx => {
      const ctx = await lock(tx, r, 'draft', trace);
      const rw = await slot(tx, r, 'read');
      requireState(rw.received && rw.fingerprint === digest(ctx, {}) && permits(ctx, 'draft', patch));
      const hash = digest(ctx, patch);
      const attempt = trace.attempt;
      if (previous === undefined) await insertSlot(tx, r, 'draft', hash, attempt);
      else {
        const prior = await slot(tx, r, 'draft');
        requireState(prior.attempt === previous && prior.operation_id === r.operation && prior.fingerprint === hash);
        await changed(sql`update dw_slots set attempt = ${attempt} where attempt = ${previous} and not consumed
          and not exists (select 1 from dw_receipts where attempt = ${previous})`.execute(tx));
      }
      await validTime(tx, ctx.issued);
      return attempt;
    });
  }

  async function commit(trace, route, input, attempt) {
    const r = command(route);
    const patch = content(input);
    return db.transaction().execute(async tx => {
      const ctx = await lock(tx, r, 'draft', trace, { attempted: attempt });
      const w = await slot(tx, r, 'draft');
      requireState(!w.consumed && w.attempt === attempt && w.operation_id === r.operation &&
        w.fingerprint === digest(ctx, patch) && permits(ctx, 'draft', patch));
      const signal = AbortSignal.timeout(300);
      const start = performance.now();
      const scan = await scanner.scan(patch.draftText, { signal });
      requireState(scan.status === 'allow' && !signal.aborted && performance.now() - start < 300);
      const row = (await sql`update dw_cases set draft_text = ${patch.draftText},
        version = version + 1, approved_version = null where tenant = ${r.tenant}
        and id = ${ctx.grant.resource_id} and version = ${ctx.grant.expected_version} returning version`.execute(tx)).rows[0];
      requireState(row && row.version === ctx.grant.expected_version + 1);
      const eventId = randomUUID();
      const decisionId = randomUUID();
      await changed(sql`update dw_slots set consumed = true where attempt = ${attempt} and not consumed`.execute(tx));
      await changed(sql`insert into dw_receipts(attempt, event_id, decision_id, version)
        values (${attempt}, ${eventId}, ${decisionId}, ${row.version})`.execute(tx));
      await enqueueAuditEvent(tx, {
        eventId, type: 'case.drafted', occurredAt: new Date(await clock(tx)).toISOString(),
        scope: { tenantId: r.tenant, resourceType: 'Case', resourceId: ctx.grant.resource_id },
        decision: { subjectId: r.service, subjectKind: 'service', action: 'draft', outcome: 'allow', policyRef: draftRef },
        operation: { operationId: r.operation, decisionId, status: 'committed',
          resourceVersion: String(row.version), changedFields: ['draftText'] },
      });
      await validTime(tx, ctx.issued);
      return true;
    });
  }

  async function receipt(trace, route, input) {
    const r = command(route);
    const patch = content(input);
    return db.transaction().execute(async tx => {
      const ctx = await lock(tx, r, 'receipt', trace, { receiptPatch: patch });
      requireState(permits(ctx, 'receipt'));
      const saved = await tx.selectFrom('dw_receipts').select('version')
        .where('attempt', '=', ctx.receiptAttempt).executeTakeFirstOrThrow();
      await validTime(tx, ctx.issued);
      return { status: 'committed', version: String(saved.version) };
    });
  }

  // The worker's commit acknowledgement is never an externally visible result.
  // Both a new request and a replay can expose only a freshly authorized receipt.
  async function submit(trace, route, input) {
    const r = command(route);
    const patch = content(input);
    requireState(r.action === 'draft');
    trace.stage = 'reserve';
    let failure;
    try {
      const attempt = await reserve(trace, r, patch);
      trace.stage = 'commit';
      await commit(trace, r, patch, attempt);
      trace.stage = 'receipt';
    } catch (error) {
      // A replay or lost COMMIT reply still needs a freshly authorized lookup.
      failure = error;
    }
    try {
      return await receipt(trace, { ...r, action: 'receipt' }, patch);
    } catch (error) {
      // An absent or unconsumed slot cannot turn a storage failure into a denial.
      if (trace.stage !== 'receipt' && failure && !(failure instanceof Refused)) throw failure;
      if (!(error instanceof Refused)) trace.stage = 'receipt';
      throw error;
    }
  }

  const operation = (stage, execute) => (...args) => guarded(db, stage, trace => execute(trace, ...args));
  return Object.freeze({
    read: operation('read', read), reserve: operation('reserve', reserve),
    commit: operation('commit', commit), receipt: operation('receipt', receipt), submit: operation('submit', submit),
  });
}

// Host audit obligation, never a send permission of the delegated actor. Every
// attempt reconciles the fixed delivery ID, including after a worker restart.
export function deliverAudit(db, receiver, mayDeliver) {
  return deliverOnce(db, {
    leaseMs: 10000, deliveryTimeoutMs: 1000, maxAttempts: 5, delayMs: 1000,
    sink: {
      async deliver(event, { signal }) {
        const state = await receiver.lookup(event.eventId, { signal });
        if (state === 'received') return { status: 'delivered' };
        if (state !== 'absent' || await mayDeliver(event.scope) !== true || signal.aborted) {
          return { status: 'retry', reason: 'unavailable' };
        }
        return receiver.deliver(event, { signal });
      },
    },
  });
}
