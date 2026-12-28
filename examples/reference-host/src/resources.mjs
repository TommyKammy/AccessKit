// I1-08a: the resource types the reference host serves, one descriptor each. The host's routes, reads,
// list and update (host.mjs) take everything type-specific from a descriptor, so a second type (the
// Workspace/Project fixture, I1-08b) is a second descriptor rather than a copy of the routes.
//
// A descriptor names:
//   - `path`: the route segment (`/v1/<path>/:id`, `/v1/<path>`), lower case letters and '-';
//   - `type`: the catalog resource type (the read profile's and the update's);
//   - `protections`: tenant ID -> the type's read profile (CompiledProtection), `get(tenantId)`;
//   - `listFilters`: list query name -> { field, attribute } (ADR-039: the field every listed row must
//     disclose, the attribute compared in SQL);
//   - `find(tenantId, id)`: the row, tenant-scoped in SQL, or undefined;
//   - `listIds(plan, page)`: one page of IDs of the plan's rows (plan-sql.mjs);
//   - `resourceOf(row)`: the ResourceSnapshot; `valuesOf(row)`: the field values for the projection;
//   - `update(args)`: the update transaction (write.mjs), or undefined when the type is read-only
//     here (PATCH answers 405); `updatePurpose` and `writeAction`: its operation's purpose (receipt,
//     audit event, fingerprint) and its catalog action;
//   - I1-08c, optional: `hostAuthorization`, the existing host's own authorization of the type, composed
//     with AccessKit's decision by AND (host-authz.mjs, ADR-045): `check({ principal, action, row })`
//     -> 'allow' | 'deny' for one row, and `listClause({ principal, action })` -> { sql, params } (or
//     undefined: no list) for the same rule in the list's SQL.
//   - D2-02c, optional: `dlp`, `{ output?, input? }` scanners of @accesskit-js/dlp (dlp.mjs): `output` on
//     every read of the type, `input` on an update's validated values (ADR-053).
import { fieldSourceOf, resourceOf } from './snapshot.mjs';

const PATH = /^[a-z][a-z-]{0,31}$/;

/** D2-02c: no scanner, or a scanner of the direction (enforcement checks it again per run). */
const scannerFor = (s, direction) => s === undefined || (typeof s?.scan === 'function' && s.profile?.direction === direction);

/** Checks a descriptor's shape (a host built from a bad one fails at creation, never per request). */
export function checkResource(r) {
  if (typeof r !== 'object' || r === null || typeof r.path !== 'string' || !PATH.test(r.path) || typeof r.type !== 'string'
    || typeof r.protections?.get !== 'function' || typeof r.find !== 'function' || typeof r.listIds !== 'function'
    || typeof r.resourceOf !== 'function' || typeof r.valuesOf !== 'function' || typeof r.listFilters !== 'object' || r.listFilters === null
    || (r.update !== undefined && (typeof r.update !== 'function' || typeof r.updatePurpose !== 'string' || typeof r.writeAction !== 'string'))
    || (r.hostAuthorization !== undefined && (typeof r.hostAuthorization?.check !== 'function' || typeof r.hostAuthorization.listClause !== 'function'))
    || (r.dlp !== undefined && (typeof r.dlp !== 'object' || r.dlp === null || !scannerFor(r.dlp.output, 'output') || !scannerFor(r.dlp.input, 'input')))) {
    throw new TypeError('resource: a descriptor (see resources.mjs)');
  }
  return r;
}

/**
 * The Ticket type of the first fixture (policy.example.json, catalog.example.json): the rows of the
 * `tickets` table through `store` (db.mjs openTicketStore) and updates through `writer` (write.mjs
 * openTicketWriter; without it, read only). `store` and `writer` are called as given at each use.
 * D2-02c: `dlp`, the type's scanners (dlp.mjs dlpScanners), or none.
 */
export function ticketResource({ store, writer, protections, dlp }) {
  return checkResource(Object.freeze({
    path: 'tickets',
    type: 'Ticket',
    protections,
    // I1-03: equality on the status attribute, shown as the status field.
    listFilters: Object.freeze({ status: Object.freeze({ field: 'status', attribute: 'status' }) }),
    find: (tenantId, id) => store.find(tenantId, id),
    listIds: (plan, page) => store.listIds(plan, page),
    resourceOf,
    valuesOf: (row) => fieldSourceOf(row).values,
    ...(dlp === undefined ? {} : { dlp }),
    ...(writer === undefined ? {} : {
      update: (args) => writer.updateTicket(args),
      updatePurpose: 'ticket.update', // I1-05: the purpose of a ticket update's operation
      writeAction: 'update',
    }),
  }));
}
