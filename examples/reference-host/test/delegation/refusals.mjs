// R-02: test-only, private host journal. No body, credential, exception,
// supplied attempt or free-form reason is ever copied from a failed request.
import { sql } from 'kysely';
import { withAuthzContext } from '@accesskit-js/plan-kysely';

export async function installRefusals(db, writer) {
  await sql`create table delegation_refusals (
    id uuid primary key default gen_random_uuid(), recorded_at timestamptz not null default clock_timestamp(),
    attempt uuid not null, stage text not null check (stage in
      ('read','reserve','commit','receipt','submit','list','search','count','aggregate')),
    reason text not null check (reason in ('unverified','denied','error')),
    tenant_id text, human_id text, service_id text, delegation text, revision text, operation_id text,
    check (num_nonnulls(tenant_id, human_id, service_id, delegation, revision, operation_id)
      = case when reason = 'unverified' then 0 else 6 end)
  )`.execute(db);
  await sql`alter table delegation_refusals enable row level security`.execute(db);
  await sql`alter table delegation_refusals force row level security`.execute(db);
  await sql`create policy append_refusal on delegation_refusals for insert
    with check (tenant_id is null or tenant_id = current_setting('accesskit.tenant_id', true))`.execute(db);
  await sql`grant insert on delegation_refusals to ${sql.id(writer)}`.execute(db);
}

export class Refused extends Error {}

// Only for the host operator. A failed audit is never retried as a business operation.
const failures = new WeakMap();
export const refusalFailures = db => failures.get(db) ?? 0;

// Wrap a single external operation, not each internal step of receipt recovery.
// By the time this catch runs, the business transaction has ended. A database
// error (including a lost COMMIT reply) is not proof that the operation failed.
export async function guarded(db, stage, work) {
  const trace = { stage, attempt: crypto.randomUUID() };
  try {
    return await work(trace);
  } catch (error) {
    const who = trace.verified;
    const reason = !who ? 'unverified' : error instanceof Refused ? 'denied' : 'error';
    const append = tx => tx.insertInto('delegation_refusals').values({
      stage: trace.stage, reason, attempt: trace.attempt, ...who,
    }).executeTakeFirstOrThrow();
    try {
      const result = who ? await withAuthzContext(db, { 'accesskit.tenant_id': who.tenant_id }, append)
        : await append(db);
      if (result.numInsertedOrUpdatedRows !== 1n) throw new Error();
    } catch {
      failures.set(db, refusalFailures(db) + 1);
    }
    return undefined;
  }
}
