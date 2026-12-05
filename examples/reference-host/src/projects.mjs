// I1-08b: the Project type of the second fixture (05 §2; fixtures/workspace-project/). A workspace is
// a tenant: its members, their workspace roles and its policy are the host's directory and PAP, as for
// the Ticket fixture. A project is a row of the `projects` table (db.mjs).
//
// Project role and visibility are expressed in strict/1 (PO decision, 2026-12-05; ADR-033): the
// policy compares the project's lead with the principal (`leadId` eqPrincipalId) and its visibility
// and archived flag with fixed values. A per-project member list is a relation, which strict/1 does
// not express; a host that has one keeps that check as its own authorization, composed with
// AccessKit's decision by AND (I1-08c), never by OR.
//
// The table, the snapshot mapping, the store, the update transaction and the descriptor all come
// from the generic pieces (snapshot.mjs defineRowType, db.mjs openRowStore, write.mjs openRowWriter,
// resources.mjs checkResource): only the columns and the rules are Project's.
import { openRowStore } from './db.mjs';
import { checkResource } from './resources.mjs';
import { defineRowType } from './snapshot.mjs';
import { openRowWriter } from './write.mjs';

export const PROJECT = defineRowType({
  type: 'Project',
  table: 'projects',
  selectName: 'PROJECT_SELECT',
  attributes: {
    leadId: { column: 'lead_id', type: 'string' },
    visibility: { column: 'visibility', type: 'string' },
    archived: { column: 'archived', type: 'boolean' },
    status: { column: 'status', type: 'string' },
  },
  fields: { id: 'id', name: 'name', status: 'status', visibility: 'visibility', description: 'description' },
});

/**
 * Catalog write field -> column: the only columns a general update can change (03 §4, INV-13). The
 * lead, the visibility, the archived flag, the tenant and the ID are not among them (I05).
 */
export const PROJECT_WRITABLE = Object.freeze({ name: 'name', status: 'status', description: 'description' });

/** The project rules on the state after a change (03 §4 "変更後の業務制約"). */
export const PROJECT_STATUSES = Object.freeze(['planned', 'active', 'done']);
export const PROJECT_VISIBILITIES = Object.freeze(['workspace', 'private']);
const MAX_NAME_CODE_POINTS = 120;
const MAX_DESCRIPTION_CODE_POINTS = 2000;
const CONTROL = /[\u0000-\u001f\u007f]/;
const CONTROL_BUT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f]/;
export function projectRulesHold(row) {
  if (!PROJECT_STATUSES.includes(row.status) || !PROJECT_VISIBILITIES.includes(row.visibility)) return false;
  if (typeof row.name !== 'string' || CONTROL.test(row.name)) return false;
  const n = [...row.name].length;
  if (n < 1 || n > MAX_NAME_CODE_POINTS) return false;
  return typeof row.description === 'string' && !CONTROL_BUT_NEWLINE.test(row.description) && [...row.description].length <= MAX_DESCRIPTION_CODE_POINTS;
}

/** The read-only connection of the Project routes (tenant-scoped lookups, the list plan, receipts). */
export const openProjectStore = (path) => openRowStore(path, PROJECT);

/** The project update connection: `update` is the transaction of write.mjs on the projects table. */
export const openProjectWriter = (path, { busyTimeoutMs = 2000 } = {}) =>
  openRowWriter(path, { rowType: PROJECT, writable: PROJECT_WRITABLE, rulesHold: projectRulesHold, busyTimeoutMs });

/**
 * The Project descriptor (resources.mjs): `/v1/projects/:id`, `/v1/projects`; filters on status and
 * visibility (each a field every listed row must disclose, ADR-039); updates through `writer`
 * (without it, read only). `store` and `writer` are called as given at each use. I1-08c: with
 * `hostAuthorization` (host-authz.mjs), the existing host's authorization is composed by AND.
 */
export function projectResource({ store, writer, protections, hostAuthorization }) {
  return checkResource(Object.freeze({
    path: 'projects',
    type: 'Project',
    protections,
    listFilters: Object.freeze({
      status: Object.freeze({ field: 'status', attribute: 'status' }),
      visibility: Object.freeze({ field: 'visibility', attribute: 'visibility' }),
    }),
    find: (tenantId, id) => store.find(tenantId, id),
    listIds: (plan, page) => store.listIds(plan, page),
    resourceOf: PROJECT.resourceOf,
    valuesOf: (row) => PROJECT.fieldSourceOf(row).values,
    ...(writer === undefined ? {} : {
      update: (args) => writer.update(args),
      updatePurpose: 'project.update',
      writeAction: 'update',
    }),
    ...(hostAuthorization === undefined ? {} : { hostAuthorization }),
  }));
}
