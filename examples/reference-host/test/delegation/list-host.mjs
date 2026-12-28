// DEL-07. Private, bounded Case example. All inputs except the closed query
// come from the authenticated route, the host's ledger and startup config.
import { isDeepStrictEqual as same } from 'node:util';
import { sql } from 'kysely';
import { authorize, planAccess } from '@accesskit-js/core';
import { attributesOf, checkMapping, checkRls, whereOf, withAuthzContext } from '@accesskit-js/plan-kysely';
import { findCursor, forgetCursor, issueCursor } from '@accesskit-js/plan-kysely/cursor';
import { fingerprintOf } from '../../src/operation.mjs';
import { guarded, Refused } from './refusals.mjs';
import { caseProtector, profileVersion } from './protect.mjs';

const cursors = { table: 'dl_cursors' };
const maxTargets = 20;
const mapping = {
  tenantColumn: 'tenant_id', idColumn: 'id', attributes: {
    owner: { column: 'owner_id', type: 'string', columnType: 'text' },
    worker: { column: 'worker_id', type: 'string', columnType: 'text' },
    humanBlocked: { column: 'human_blocked', type: 'boolean', columnType: 'boolean' },
    serviceBlocked: { column: 'service_blocked', type: 'boolean', columnType: 'boolean' },
  },
};
function requireValid(ok) {
  if (!ok) throw new Refused();
}
const token = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const closed = (obj, keys) => obj && Object.getPrototypeOf(obj) === Object.prototype &&
  Reflect.ownKeys(obj).every(key => keys.includes(key));

function parse(query) {
  const { kind, filter, limit, cursor } = query;
  const page = kind === 'list';
  requireValid(['list', 'count', 'aggregate'].includes(kind) &&
    closed(query, page ? ['kind', 'filter', 'sort', 'limit', 'cursor'] : ['kind', 'filter']));
  if (page) requireValid(query.sort === 'titleAsc' && Number.isInteger(limit) && limit > 0 &&
    limit <= maxTargets && (cursor === undefined || typeof cursor === 'string'));
  if (filter !== undefined) requireValid(closed(filter, ['field', 'value']) && filter.field === 'title' &&
    typeof filter.value === 'string' && filter.value.isWellFormed() && !filter.value.includes('\0') &&
    filter.value.length > 0 && Buffer.byteLength(filter.value) <= 2048);
  const actions = ['read', 'list'];
  if (filter) actions.push('search');
  if (!page) actions.push('count');
  if (kind === 'aggregate') actions.push('aggregate');
  return { actions, step: actions.at(-1), page };
}

function checkGrant(policy, route, { issued: d, facts: c }, actions, now) {
  const { requester: h, delegate: s } = c;
  requireValid(same(route, d.route) && route.mode === 'delegated' && route.semanticsVersion === 'delegated/1' &&
    route.purpose === 'prepareDraft' && route.audience === 'draftWorker' &&
    [route.delegation, route.revision, route.job, route.human, route.service].every(token) &&
    route.tenant === policy.tenantId && h.kind === 'human' && h.id === route.human &&
    s.kind === 'service' && s.id === route.service && s.id !== h.id &&
    [h, s].every(p => p.tenantId === route.tenant && p.active === true && p.membershipActive === true));
  requireValid(c.active === true && token(d.generation) && c.generation === d.generation &&
    Number.isSafeInteger(d.notBefore) && Number.isSafeInteger(d.expiresAt) && Number.isSafeInteger(now) &&
    now >= d.notBefore && now < d.expiresAt && same(c.versions, d.versions) &&
    same(d.policyRef, policy.policyRef) && same(d.catalogRef, policy.catalogRef) &&
    d.versions.protection === profileVersion && ['tenantPolicy', 'requester', 'delegate', 'policy', 'catalog']
      .every(key => token(d.versions[key])));
  requireValid(Array.isArray(d.targets) && d.targets.length > 0 && d.targets.length <= maxTargets &&
    d.targets.every(t => token(t.id) && Number.isSafeInteger(t.version) && t.version > 0) &&
    new Set(d.targets.map(t => t.id)).size === d.targets.length &&
    actions.slice(1).every(a => token(d.operations[a])) &&
    new Set(Object.values(d.operations)).size === Object.keys(d.operations).length);
  const ceilings = [d.fields, c.delegable, c.hostFields, c.audienceFields];
  requireValid(ceilings.every(list => Array.isArray(list) && list.includes('title') &&
    list.every(f => f === 'title' || f === 'contact') && new Set(list).size === list.length));
  return ceilings.every(list => list.includes('contact'));
}

const principals = ({ issued: { versions: v }, facts }) => [
  [facts.requester, v.tenantPolicy + ':' + v.requester],
  [facts.delegate, v.tenantPolicy + ':' + v.delegate],
];

// Exposed to the differential test only. Every operation uses this exact
// intersection, including mandatory denies, before any filter, count or LIMIT.
export function visibleCases(tx, policy, grant, actions, columns = mapping) {
  const targets = grant.issued.targets.map(t => sql`(${t.id}, ${t.version}::integer)`);
  let query = tx.selectFrom('dl_cases').where('tenant_id', '=', policy.tenantId)
    .where(sql`(id, version) in (${sql.join(targets)})`)
    .where('delegable', '=', true).where('host_allowed', '=', true);
  for (const [principal, epoch] of principals(grant)) {
    for (const action of actions) {
      const plan = planAccess(policy, principal, 'Case', action, epoch);
      requireValid(plan.status === 'ok' && plan.disclosedFields.includes('title') &&
        plan.requiredAttributes.every(name => Object.hasOwn(columns.attributes, name)));
      const predicate = whereOf(plan, columns);
      requireValid(predicate.status === 'ok');
      query = query.where(predicate.where);
    }
  }
  return query;
}

// No post-filter. A disagreement or an evaluation error cancels the whole operation.
function evaluate(policy, grant, actions, row, contact) {
  const resource = { id: row.id, type: 'Case', tenantId: row.tenant_id, version: String(row.version),
    attributes: attributesOf(row, mapping) };
  const reads = [];
  for (const [principal, expectedAccessEpoch] of principals(grant)) {
    for (const action of actions) {
      const result = authorize(policy, { principal, resource, action, expectedAccessEpoch });
      requireValid(result.outcome === 'allow' && result.fields.includes('title'));
      if (action === 'read') reads.push(result);
    }
  }
  const both = contact && reads.every(r => r.fields.includes('contact'));
  const decision = { semanticsVersion: 'delegated/1', outcome: 'allow',
    fields: both ? ['title', 'contact'] : ['title'],
    protection: both ? { title: 'dlp', contact: 'mask_email' } : { title: 'dlp' } };
  return { decision, service: reads[1], request: grant };
}

async function positionOf(tx, cursor, binding) {
  if (cursor === undefined) return '';
  const found = await findCursor(tx, cursor, cursors);
  requireValid(found && same(found, { ...binding, position: found.position, expired: false }) && token(found.position));
  return found.position;
}

async function snapshot(tx, config, route, query, spec, lock, trace) {
  const { policy, now, columns } = config;
  const get = tx.selectFrom('dl_grants').select(['issued', 'facts'])
    .where('tenant_id', '=', route.tenant).where('delegation', '=', route.delegation);
  const grant = await (lock ? get.forShare() : get).executeTakeFirstOrThrow();
  // Bind only the authenticated route matched against the immutable issuance.
  const { issued: d, facts } = grant;
  if (same(d.route, route) && route.tenant === policy.tenantId && route.mode === 'delegated' &&
      route.semanticsVersion === 'delegated/1' && facts.requester.kind === 'human' &&
      facts.delegate.kind === 'service' && facts.requester.id === route.human &&
      facts.delegate.id === route.service && facts.requester.tenantId === route.tenant &&
      facts.delegate.tenantId === route.tenant && route.human !== route.service &&
      [route.human, route.service, route.delegation, route.revision, d.operations[spec.step]].every(token)) {
    trace.verified = { tenant_id: route.tenant, human_id: route.human, service_id: route.service,
      delegation: route.delegation, revision: route.revision, operation_id: d.operations[spec.step] };
  }
  const contact = checkGrant(policy, route, grant, spec.actions, now()) && spec.page;
  const base = visibleCases(tx, policy, grant, spec.actions, columns);
  // Check all pinned versions, without retrieving business data. A stale
  // target must not look like a legitimate empty search or zero count.
  const pins = tx.selectFrom('dl_cases').select(['id', 'version']).where('tenant_id', '=', route.tenant)
    .where('id', 'in', grant.issued.targets.map(t => t.id)).orderBy('id');
  const versions = await (lock ? pins.forShare() : pins).execute();
  requireValid(versions.length === grant.issued.targets.length &&
    versions.every(v => grant.issued.targets.some(t => same(v, t))));
  const rows = await base.select(['tenant_id', 'id', 'version', 'owner_id', 'worker_id',
    'human_blocked', 'service_blocked', 'title']).orderBy('id').execute();
  const decisions = rows.map(row => evaluate(policy, grant, spec.actions, row, contact));
  const ids = rows.filter((_, i) => decisions[i].decision.fields.includes('contact')).map(r => r.id);
  const contacts = ids.length ? await base.where('id', 'in', ids).select(['id', 'contact']).orderBy('id').execute() : [];
  requireValid(contacts.length === ids.length);
  const { cursor, ...criteria } = query;
  const binding = { tenantId: route.tenant, principalId: route.human, subjectType: 'Case', action: spec.step,
    policyDigest: policy.policyRef.digest, policyRevision: policy.policyRef.revision,
    accessEpoch: grant.facts.requester.accessEpoch, sort: 'titleAsc',
    filterKey: fingerprintOf('caseList', route.delegation, route.revision, { grant, criteria, rows, contacts }) };
  const position = await positionOf(tx, cursor, binding);
  return { base, decisions, state: { grant, rows, contacts, binding, position } };
}

async function present(view, query, protect) {
  const { rows, contacts, position } = view.state;
  const sealed = new Map();
  const signal = AbortSignal.timeout(300);
  // A title blocked by DLP cannot serve as an ordering key or count oracle.
  for (const [i, row] of rows.entries()) {
    const values = { title: row.title };
    if (view.decisions[i].decision.fields.includes('contact'))
      values.contact = contacts.find(c => c.id === row.id).contact;
    const response = await protect(view.decisions[i], { id: row.id, type: 'Case',
      tenantId: row.tenant_id, version: String(row.version), values }, signal);
    requireValid(response && !signal.aborted);
    sealed.set(row.id, response);
  }
  let result = view.base;
  if (query.filter) result = result.where('title', '=', query.filter.value);
  if (query.kind !== 'list') {
    const metric = query.kind === 'count' ? sql`count(*)::integer`.as('total')
      : sql`count(distinct title)::integer`.as('distinctTitles');
    return { output: await result.select(metric).executeTakeFirstOrThrow() };
  }
  if (position) {
    const last = rows.find(r => r.id === position);
    requireValid(last && (!query.filter || last.title === query.filter.value));
    result = result.where(sql`(title, id) > (${last.title}, ${last.id})`);
  }
  const page = await result.select('id').orderBy('title').orderBy('id').limit(query.limit + 1).execute();
  const items = page.slice(0, query.limit).map(r => sealed.get(r.id).copyBytes());
  return { output: { items }, next: page.length > query.limit ? page[query.limit - 1].id : undefined };
}

export async function listHost(db, { policy, detectors, now = Date.now, columns = mapping }) {
  requireValid((await checkRls(db, ['dl_cases', 'dl_grants', 'dl_cursors', 'dl_uses'])).status === 'ok');
  requireValid((await checkMapping(db, 'dl_cases', columns)).status === 'ok' && same(columns, mapping));
  const protect = caseProtector(policy, detectors);
  const config = { policy, now, columns: mapping };
  return async function run(authenticated, input) {
    return guarded(db, 'list', async trace => {
      const route = structuredClone(authenticated);
      const query = structuredClone(input);
      const spec = parse(query);
      trace.stage = spec.step;
      const context = { 'accesskit.tenant_id': route.tenant };
      const prepared = await db.transaction().setIsolationLevel('repeatable read').execute(tx =>
        withAuthzContext(tx, context, async trx => {
          const view = await snapshot(trx, config, route, query, spec, false, trace);
          return { state: view.state, ...await present(view, query, protect) };
        }));
      // A fresh transaction after protection, locking the grant and all pins
      // through the atomic use record and cursor exchange. No output on rollback.
      return await withAuthzContext(db, context, async tx => {
        const { state } = await snapshot(tx, config, route, query, spec, true, trace);
        requireValid(same(state, prepared.state));
        const { issued } = state.grant;
        const used = await tx.insertInto('dl_uses').values({
          tenant_id: route.tenant, delegation: route.delegation, revision: route.revision,
          human_id: route.human, service_id: route.service, operation_id: issued.operations[spec.step],
          step: spec.step, position: state.position, binding: state.binding.filterKey,
        }).onConflict(oc => oc.doNothing()).executeTakeFirstOrThrow();
        // Both unique keys on dl_uses represent one-shot use of a page.
        requireValid(used.numInsertedOrUpdatedRows === 1n);
        if (state.position) requireValid(await forgetCursor(tx, query.cursor, cursors));
        if (prepared.next) prepared.output.nextCursor = await issueCursor(tx, {
          ...state.binding, position: prepared.next,
        }, cursors);
        checkGrant(policy, route, state.grant, spec.actions, now());
        return prepared.output;
      });
    });
  };
}
