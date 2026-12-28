// I3-01a: type check of @accesskit-js/plan-kysely inside the throwaway consumer of
// scripts/package-check.mjs, with the consumer's own Kysely. Separate from app.ts because Kysely's
// declarations need lib "dom" (AbortSignal, Blob, File); app.ts keeps checking the other packages
// without it. Not executed; `tsc --noEmit -p tsconfig.plan-kysely.json` must pass with zero errors.
import type { QueryPlan } from '@accesskit-js/core';
import { attributesOf, checkMapping, checkRls, pageOf, whereOf, withAuthzContext, type PlanMapping } from '@accesskit-js/plan-kysely';
import {
  checkCursorTable, cursorTableStatements, findCursor, forgetCursor, issueCursor, refusalAfterPlan, refusalBeforePlan, sweepExpired,
  type CursorRecord, type CursorRefusal, type FoundCursor,
} from '@accesskit-js/plan-kysely/cursor';
import {
  MAX_LIST_LIMIT, checkListResource, epochConfirmed, listPage, policyHolds, rowsChanged,
  type ListPage, type ListPresenter, type ListResource, type PrincipalSource,
} from '@accesskit-js/plan-kysely/list';
import { listPresenterOf } from '@accesskit-js/enforcement';
import type { ProtectedResponse } from '@accesskit-js/protector-json';
import type { Kysely, SqlBool, RawBuilder } from 'kysely';

interface Database {
  tickets: { tenant_id: string; id: string; version: string; owner_id: string | null; restricted: boolean | null; status: string | null; priority: string | null };
}

declare const db: Kysely<Database>;
declare const plan: QueryPlan;

const mapping: PlanMapping = {
  tenantColumn: 'tenant_id',
  idColumn: 'id',
  attributes: { ownerId: { column: 'owner_id', type: 'string', columnType: 'text' }, priority: { column: 'priority', type: 'integer', columnType: 'bigint' } },
};
// @ts-expect-error a column type outside the supported set
const wrong: PlanMapping = { tenantColumn: 'tenant_id', idColumn: 'id', attributes: { ownerId: { column: 'owner_id', type: 'string', columnType: 'json' } } };
void wrong;

const w = whereOf(plan, mapping);
if (w.status === 'ok') {
  const clause: RawBuilder<SqlBool> = w.where;
  void db.selectFrom('tickets').select('id').where(clause);
} else {
  const reason: string = w.reason;
  void reason;
}
const page = pageOf(db.selectFrom('tickets').select(['id', 'status']), plan, mapping, { limit: 21, after: 't-1' });
if (page.status === 'ok') {
  const rows: Promise<{ id: string; status: string | null }[]> = page.query.execute();
  void rows;
}
// @ts-expect-error the limit is required
pageOf(db.selectFrom('tickets').select('id'), plan, mapping, {});
const attributes: Record<string, unknown> = attributesOf({ owner_id: 'user-a', priority: '1' }, mapping);
void attributes;
const checked: Promise<{ readonly status: 'ok' } | { readonly status: 'mismatch'; readonly problems: readonly string[] }> = checkMapping(db, 'tickets', mapping);
void checked;
// I3-01b: the RLS start-up check and the transaction-local authorization context.
const rls: Promise<{ readonly status: 'ok' } | { readonly status: 'mismatch'; readonly problems: readonly string[] }> = checkRls(db, ['tickets']);
void rls;
const inTenant: Promise<number> = withAuthzContext(db, { 'accesskit.tenant_id': 'org-a' }, async (trx) => {
  const rows: { id: string }[] = await trx.selectFrom('tickets').select('id').execute();
  return rows.length;
});
void inTenant;
// @ts-expect-error context values are strings
void withAuthzContext(db, { 'accesskit.tenant_id': 1 }, async () => 0);
// I3-04a: the shared cursor store (./cursor).
const statements: readonly string[] = cursorTableStatements({ table: 'list_cursors', tenantSetting: 'accesskit.tenant_id', tenantsTable: 'tenants' });
void statements;
const record: CursorRecord = {
  tenantId: 'org-a', principalId: 'u-1', subjectType: 'Ticket', action: 'read', policyDigest: 'sha256:x', policyRevision: 1,
  accessEpoch: 't1.p1', filterKey: '[]', sort: 'id', position: 't-1',
};
const issued: Promise<string> = issueCursor(db, record, { ttlMs: 60_000, maxPerPrincipal: 10 });
void issued;
// @ts-expect-error policyRevision is a number
void issueCursor(db, { ...record, policyRevision: '1' });
const found: Promise<FoundCursor | undefined> = findCursor(db, 'handle', { table: 'list_cursors' });
void found;
const forgotten: Promise<boolean> = forgetCursor(db, 'handle');
void forgotten;
const swept: Promise<number> = sweepExpired(db, { limit: 100 });
void swept;
const table: Promise<{ readonly status: 'ok' } | { readonly status: 'mismatch'; readonly problems: readonly string[] }> = checkCursorTable(db);
void table;
declare const stored: FoundCursor;
const before: CursorRefusal | undefined = refusalBeforePlan(stored, { tenantId: 'org-a', principalId: 'u-1', filterKey: '[]' });
const afterPlan: CursorRefusal | undefined = refusalAfterPlan(stored, plan);
if (before !== undefined && before.forget) {
  const reason: 'expired' | 'plan' | 'stale' = before.reason;
  void reason;
}
void afterPlan;
// I3-04b: the list page (./list).
const resource: ListResource = {
  table: 'tickets', subjectType: 'Ticket', mapping, versionColumn: 'version',
  fieldColumns: { id: 'id', title: 'title' }, filters: { status: { field: 'status', attribute: 'status' } },
};
declare const principals: PrincipalSource;
declare const compiledPolicy: Parameters<typeof listPage>[3]['compiled'];
// I3-04d: the presenter is required; @accesskit-js/enforcement's listPresenterOf is one, its items the sealed responses.
declare const protection: Parameters<typeof listPresenterOf>[0]['protection'];
const presenter = listPresenterOf({ protection });
const listed: Promise<ListPage<ProtectedResponse>> = listPage(db, resource, principals, {
  compiled: compiledPolicy, policyEpoch: 1, tenantId: 'org-a', principalId: 'u-1', filters: [{ name: 'status', value: 'open' }], limit: MAX_LIST_LIMIT, presenter,
});
void listed.then((p) => {
  if (p.status === 'ok') { const bytes: Uint8Array | undefined = p.items[0]?.copyBytes(); void bytes; }
  else if (p.status === 'unavailable' && p.reason === 'item_refused') { const at: number = p.row; const code: string = p.reasonCode; void at; void code; }
  else if (p.status === 'unavailable') { const r: 'policy_changed' | 'row_refused' | 'stale' | 'aborted' = p.reason; void r; }
});
// A presenter of the host's own items (synchronous).
const own: ListPresenter<{ readonly id: unknown }> = { shownFields: ['status'], present: ({ source }) => ({ status: 'deliver', item: { id: source.values['id'] } }) };
const ownPage: Promise<ListPage<{ readonly id: unknown }>> = listPage(db, resource, principals, { compiled: compiledPolicy, policyEpoch: 1, tenantId: 'org-a', principalId: 'u-1', presenter: own });
void ownPage;
// @ts-expect-error the presenter is required
void listPage(db, resource, principals, { compiled: compiledPolicy, policyEpoch: 1, tenantId: 'org-a', principalId: 'u-1' });
// @ts-expect-error the policy epoch is a number
void listPage(db, resource, principals, { compiled: compiledPolicy, policyEpoch: '1', tenantId: 'org-a', principalId: 'u-1', presenter });
const changedRows: Promise<boolean> = rowsChanged(db, resource, { tenantId: 'org-a', rows: [{ id: 't-1', version: '1' }] });
void changedRows;
const confirmed: Promise<'held' | 'policy_changed' | 'changed'> = epochConfirmed(db, principals, { tenantId: 'org-a', principalId: 'u-1', accessEpoch: 't1.p1', policyEpoch: 1 });
void confirmed;
const holds: boolean = policyHolds({ accessEpoch: 't1.p1' }, 1);
void holds;
void checkListResource(db, resource, { schema: 'public' });
