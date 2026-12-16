// I3-04c (docs/measurements/I3-04c-outbox.md): faults in the audit outbox promoted to the product
// (packages/audit-kysely/src/index.ts, ADR-057, ADR-055 P3). The faults of the outbox in I3-01c §6
// (O1-O5, run once with a script that was not kept) are here on the product, with the rest of the
// table's rules, the write, the deadline, the sink's answers, the privileges and the start-up check.
// The sources are TypeScript: the first stage builds them, and `after` builds the restored sources
// again so dist does not keep the last fault. Each must fail the DB-free tests (outbox.test.mjs), the
// PostgreSQL outbox tests (outbox.pg.mjs) or the receipts' tests (receipts.pg.mjs: the write in the
// update transaction).

const SRC = "packages/audit-kysely/src/index.ts";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/audit-kysely"] };
const pg = (file) => ({ name: file.replace(/\.mjs$/, ""), argv: ["node", "packages/plan-kysely/test/run-postgres.mjs", "--run", `packages/plan-kysely/test/${file}`] });

export default {
  id: "I3-04c",
  record: "docs/measurements/I3-04c-outbox.md",
  stages: [
    build,
    { name: "outbox.test", argv: ["node", "--test", "packages/audit-kysely/test/outbox.test.mjs"] },
    pg("outbox.pg.mjs"),
    pg("receipts.pg.mjs"),
  ],
  after: [build],
  faults: [
    { name: "取得にSKIP LOCKEDがない（I3-01c O1）", edits: [{ file: SRC, find: "where ${DUE} order by created_at, event_id limit 1 for update skip locked)", replace: "where ${DUE} order by created_at, event_id limit 1 for update)" }] },
    { name: "leaseを「期限が来た」に入れない（O2）", edits: [{ file: SRC, find: "\n  and (lease_until is null or lease_until <= clock_timestamp())`;", replace: "`;" }] },
    { name: "retryの印を取得のattemptsで守らない（O3）", edits: [{ file: SRC, find: "last_error = ${error}\n    where event_id = ${eventId} and attempts = ${attempts} and ${OPEN}`.execute(db));\n}\n\n/** Dead-letters", replace: "last_error = ${error}\n    where event_id = ${eventId} and ${OPEN}`.execute(db));\n}\n\n/** Dead-letters" }] },
    { name: "dead letterの印を取得のattemptsで守らない", edits: [{ file: SRC, find: "next_attempt_at = null, last_error = ${error}\n    where event_id = ${eventId} and attempts = ${attempts} and", replace: "next_attempt_at = null, last_error = ${error}\n    where event_id = ${eventId} and" }] },
    { name: "返却を取得のattemptsで守らない", edits: [{ file: SRC, find: "set lease_until = null where event_id = ${eventId} and attempts = ${attempts} and ${OPEN}", replace: "set lease_until = null where event_id = ${eventId} and ${OPEN}" }] },
    { name: "配送済み・dead letterのeventを最終にしない（trigger、O4）", edits: [{ file: SRC, find: "       if old.delivered_at is not null or old.dead_at is not null then raise exception 'a delivered or dead-lettered audit event is final'; end if;\n", replace: "" }] },
    { name: "eventとscopeの変更を拒否しない（trigger）", edits: [{ file: SRC, find: "       if (new.event_id, new.tenant_id, new.created_at, new.event) is distinct from (old.event_id, old.tenant_id, old.created_at, old.event) then\n         raise exception 'an audit event and its scope never change';\n       end if;\n", replace: "" }] },
    { name: "試行回数が減るのを拒否しない（trigger）", edits: [{ file: SRC, find: "       if new.attempts < old.attempts then raise exception 'delivery attempts never go down'; end if;\n", replace: "" }] },
    { name: "削除を拒否しない（trigger）", edits: [{ file: SRC, find: "if tg_op in ('DELETE', 'TRUNCATE') then", replace: "if tg_op = 'TRUNCATE' then" }] },
    { name: "truncateのtriggerを作らない", edits: [{ file: SRC, find: "    `create trigger \"${t}_no_truncate\" before truncate on \"${t}\" for each statement execute function \"${t}_guard\"()`,\n", replace: "" }] },
    { name: "last_errorを理由のコードに限らない（表のCHECK、INV-14）", edits: [{ file: SRC, find: " check (last_error ~ '^[a-z_]{1,32}$')", replace: "" }] },
    { name: "印の理由をコードか確かめない（INV-14）", edits: [{ file: SRC, find: "if (typeof v !== 'string' || !REASON.test(v)) throw", replace: "if (typeof v !== 'string') throw" }] },
    { name: "保存したeventのtenantを行と照合しない（O5）", edits: [{ file: SRC, find: " && v.event.scope.tenantId === row.tenantId)", replace: ")" }] },
    { name: "保存したeventのIDを行と照合しない", edits: [{ file: SRC, find: "v.status === 'ok' && v.event.eventId === row.eventId && ", replace: "v.status === 'ok' && " }] },
    { name: "書く前にeventを検査しない", edits: [{ file: SRC, find: "  const v = validateAuditEvent(event);\n", replace: "  const v = validateAuditEvent(event).status === 'ok' ? validateAuditEvent(event) : { status: 'ok' as const, event: event as AuditEvent };\n" }] },
    { name: "transactionの外でも書く（INV-15、I3-01c C3）", edits: [{ file: SRC, find: "  if (t?.isTransaction !== true) throw new TypeError('enqueueAuditEvent: t is the host\\'s transaction (INV-15)');\n", replace: "" }] },
    { name: "送信に期限を付けない", edits: [{ file: SRC, find: "AbortSignal.any([signal, AbortSignal.timeout(deliveryTimeoutMs)])", replace: "AbortSignal.any([signal])" }] },
    { name: "leaseが期限より長いか確かめない", edits: [{ file: SRC, find: "  if (leaseMs <= deliveryTimeoutMs) throw new TypeError('deliverOnce: leaseMs is longer than deliveryTimeoutMs');\n", replace: "" }] },
    { name: "portの形にない答えをdead letterにする", edits: [{ file: SRC, find: "  return SINK_ERROR;\n}\n\n/** Calls", replace: "  return { status: 'rejected', reason: 'client_error' };\n}\n\n/** Calls" }] },
    { name: "Retry-Afterを使わない", edits: [{ file: SRC, find: "Math.min(Math.max(delayMs, r.retryAfterMs), MAX_INT)", replace: "Math.min(delayMs, MAX_INT)" }] },
    { name: "取消しで取得を返さない", edits: [{ file: SRC, find: "if (r.status === 'retry' && signal.aborted) return", replace: "if (r.status === 'retry' && signal.aborted && maxAttempts < 0) return" }] },
    { name: "配送の印を未完了のeventに限らない", edits: [{ file: SRC, find: "delivered_ref = ${ref}, lease_until = null, last_error = null\n    where event_id = ${eventId} and ${OPEN}", replace: "delivered_ref = ${ref}, lease_until = null, last_error = null\n    where event_id = ${eventId}" }] },
    { name: "書く側のroleにSELECTも与える", edits: [{ file: SRC, find: "out.push(`grant insert on \"${t}\" to \"${writer}\"`)", replace: "out.push(`grant select, insert on \"${t}\" to \"${writer}\"`)" }] },
    { name: "配送のroleに表全体のUPDATEを与える", edits: [{ file: SRC, find: "`grant select, update (${DELIVERY_COLUMNS.join(', ')}) on", replace: "`grant select, update on" }] },
    { name: "起動時の検査でtriggerが有効か確かめない", edits: [{ file: SRC, find: "else if (found.tgenabled !== 'O' && found.tgenabled !== 'A')", replace: "else if (found.tgenabled === 'X')" }] },
    { name: "起動時の検査で表の所有者を拒否しない", edits: [{ file: SRC, find: "    if (rel.owner !== false) problems.push('role_owner');\n", replace: "" }] },
    { name: "起動時の検査でeventの列のUPDATE権限を確かめない", edits: [{ file: SRC, find: "    if (rel.can_change_event !== false) problems.push('privilege:update_event');\n", replace: "" }] },
  ],
};
