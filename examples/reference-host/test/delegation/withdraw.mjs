// DEL-08. Operator only, one disposable database per synthetic host. Close
// admission first. The marker fences later issuance even after worker restart.
import { sql } from 'kysely';

const grants = { draft: 'dw_grants', list: 'dl_grants' };
export async function installWithdrawal(db, family) {
  await sql`create table issuance_state (tenant text primary key, stopped boolean not null)`.execute(db);
  await sql`create function stop_issuance() returns trigger language plpgsql as $$
    declare scope text;
    begin
      if tg_table_name = 'dw_grants' then scope := new.tenant;
      else scope := new.tenant_id; end if;
      -- Lock the actual row, so an issuer with an older repeatable-read
      -- snapshot cannot admit new work after the stop has committed.
      insert into issuance_state values (scope, false) on conflict do nothing;
      if (select stopped from issuance_state where tenant = scope for share) is not false then
        raise exception 'delegation stopped';
      end if;
      return new;
    end $$`.execute(db);
  await sql`create trigger stop_issuance before insert or update on ${sql.table(grants[family])}
    for each row execute function stop_issuance()`.execute(db);
}

// Serialize against the issuer. Revocation waits on the same grant locks as
// final confirmation. Keep the marker even if later reconciliation is unavailable.
async function stop(tx, family, tenant) {
  await sql`lock table ${sql.table(grants[family])} in share row exclusive mode`.execute(tx);
  const marker = await tx.selectFrom('issuance_state').select('stopped').where('tenant', '=', tenant).executeTakeFirst();
  if (marker?.stopped) return;
  if (family === 'draft') {
    await tx.updateTable('dw_grants').set({ active: false }).where('tenant', '=', tenant).execute();
  } else {
    await sql`update dl_grants set facts = jsonb_set(jsonb_set(facts, '{active}', 'false'),
      '{generation}', to_jsonb(gen_random_uuid()::text)) where tenant_id = ${tenant}`.execute(tx);
  }
  await tx.insertInto('issuance_state').values({ tenant, stopped: true })
    .onConflict(oc => oc.column('tenant').doUpdateSet({ stopped: true })).execute();
}

export async function withdrawLists(db, tenant) {
  await db.transaction().execute(tx => stop(tx, 'list', tenant));
  return db.transaction().execute(async tx => {
    const removed = await tx.deleteFrom('dl_cursors').where('tenant_id', '=', tenant)
      .where('subject_type', '=', 'Case').where('action', 'in', ['list', 'search']).executeTakeFirstOrThrow();
    const { used } = await tx.selectFrom('dl_uses').where('tenant_id', '=', tenant)
      .select(sql`count(*)::int`.as('used')).executeTakeFirstOrThrow();
    return { retired: Number(removed.numDeletedRows), used };
  });
}

export async function withdrawDrafts(db, tenant) {
  await db.transaction().execute(tx => stop(tx, 'draft', tenant));
  // Read-only inventory. An unconfirmed read or a broken chain is never
  // evidence of non-execution. No draft, receipt or event body leaves here.
  const { rows } = await sql`
    select s.step, s.consumed, s.received, r.attempt is not null as receipt,
      (r.version = g.expected_version + 1 and c.version >= r.version
        and o.event->'scope'->>'tenantId' = s.tenant
        and o.event->'scope'->>'resourceId' = g.resource_id
        and o.event->'decision'->>'subjectId' = s.service_id
        and o.event->'operation'->>'operationId' = s.operation_id
        and o.event->'operation'->>'decisionId' = r.decision_id::text
        and o.event->'operation'->>'resourceVersion' = r.version::text) as linked,
      o.delivered_at is not null as delivered, o.dead_at is not null as dead
    from dw_slots s join dw_grants g using (tenant, delegation, revision, human_id, service_id)
    join dw_cases c on c.tenant = g.tenant and c.id = g.resource_id
    left join dw_receipts r on r.attempt = s.attempt
    left join audit_outbox o on o.event_id = r.event_id
    where s.tenant = ${tenant}`.execute(db);
  const report = { reserved: 0, received: 0, unresolved: 0, committed: 0, pending: 0, delivered: 0, dead: 0 };
  for (const row of rows) {
    if (!row.consumed && !row.receipt) report.reserved++;
    else if (row.step === 'read' && row.received && !row.receipt) report.received++;
    else if (row.step === 'draft' && row.consumed && row.linked === true) {
      report.committed++;
      report[row.delivered ? 'delivered' : row.dead ? 'dead' : 'pending']++;
    } else report.unresolved++;
  }
  return report;
}
