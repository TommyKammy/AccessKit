// I3-01a: type check of @accesskit/plan-kysely inside the throwaway consumer of
// scripts/package-check.mjs, with the consumer's own Kysely. Separate from app.ts because Kysely's
// declarations need lib "dom" (AbortSignal, Blob, File); app.ts keeps checking the other packages
// without it. Not executed; `tsc --noEmit -p tsconfig.plan-kysely.json` must pass with zero errors.
import type { QueryPlan } from '@accesskit/core';
import { attributesOf, checkMapping, checkRls, pageOf, whereOf, withAuthzContext, type PlanMapping } from '@accesskit/plan-kysely';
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
