// I3-04a (docs/measurements/I3-04a-cursor-store.md): faults in the shared cursor store promoted to the
// product (packages/plan-kysely/src/cursor.ts, ADR-055 P1). The sources are TypeScript: the first stage
// builds them, and `after` builds the restored sources again so dist does not keep the last fault.
// Each fault must fail the DB-free tests (cursor.test.mjs) or the PostgreSQL list tests (list.pg.mjs).

const SRC = "packages/plan-kysely/src/cursor.ts";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/plan-kysely"] };

export default {
  id: "I3-04a",
  record: "docs/measurements/I3-04a-cursor-store.md",
  stages: [
    build,
    { name: "cursor.test", argv: ["node", "--test", "packages/plan-kysely/test/cursor.test.mjs"] },
    { name: "list.pg", argv: ["node", "packages/plan-kysely/test/run-postgres.mjs", "--run", "packages/plan-kysely/test/list.pg.mjs"] },
  ],
  after: [build],
  faults: [
    { name: "表に別の値のdigestを入れる", edits: [{ file: SRC, find: "values (${await digestOf(handle)}, ${r.tenantId}", replace: "values (${await digestOf(handle + '.')}, ${r.tenantId}" }] },
    { name: "handleの乱数を16 byteにする", edits: [{ file: SRC, find: "new Uint8Array(32)", replace: "new Uint8Array(16)" }] },
    { name: "handleの形を確かめない", edits: [{ file: SRC, find: "const HANDLE = /^[A-Za-z0-9_-]{43}$/;", replace: "const HANDLE = /^[A-Za-z0-9_-]{42,44}$/;" }] },
    { name: "期限切れの記録をexpiredにしない", edits: [{ file: SRC, find: "expires_at <= clock_timestamp() as expired", replace: "false as expired" }] },
    { name: "期限の単位を秒にする", edits: [{ file: SRC, find: "interval '1 millisecond'", replace: "interval '1 second'" }] },
    { name: "主体ごとの上限を1つ多くする", edits: [{ file: SRC, find: "offset ${maxPerPrincipal - 1})", replace: "offset ${maxPerPrincipal})" }] },
    { name: "sweepで期限を見ない", edits: [{ file: SRC, find: "    where expires_at <= clock_timestamp() limit ${limit})", replace: "    where true limit ${limit})" }] },
    { name: "記録の文字列の検査を弱める", edits: [{ file: SRC, find: "if (typeof v !== 'string' || v.length === 0 || !roundTrips(v))", replace: "if (typeof v !== 'string' || v.length === 0 || (!roundTrips(v) && v.length > 1))" }] },
    { name: "期限切れを拒否しない", edits: [{ file: SRC, find: "  if (found.expired) return Object.freeze({ reason: 'expired', forget: true });\n", replace: "" }] },
    { name: "別のtenantをactorにしない", edits: [{ file: SRC, find: "found.tenantId !== tenantId || found.principalId !== principalId", replace: "found.principalId !== principalId" }] },
    { name: "別のfilterを拒否しない", edits: [{ file: SRC, find: "if (found.filterKey !== filterKey) return", replace: "if (found.filterKey !== filterKey && found.expired) return" }] },
    { name: "actionの違いをplanにしない", edits: [{ file: SRC, find: " || found.action !== plan.action", replace: "" }] },
    { name: "epochの違いをstaleにしない", edits: [{ file: SRC, find: "found.accessEpoch !== plan.accessEpoch || ", replace: "" }] },
    { name: "policyのrevisionの違いをstaleにしない", edits: [{ file: SRC, find: " || found.policyRevision !== plan.policyRef.revision", replace: "" }] },
    { name: "force row level securityを作らない", edits: [{ file: SRC, find: "    `alter table \"${t}\" force row level security`,\n", replace: "" }] },
    { name: "tenant policyのwith checkを外す", edits: [{ file: SRC, find: " with check (tenant_id = ${setting})", replace: "" }] },
    { name: "表の列の型を確かめない", edits: [{ file: SRC, find: "else if (t !== type) problems.push(", replace: "else if (t === undefined) problems.push(" }] },
    { name: "列が合えば表のRLSを確かめない", edits: [{ file: SRC, find: "if (rls.status !== 'ok') problems.push(...rls.problems);", replace: "if (rls.status !== 'ok' && problems.length > 0) problems.push(...rls.problems);" }] },
  ],
};
