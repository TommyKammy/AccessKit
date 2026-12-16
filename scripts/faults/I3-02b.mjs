// I3-02b (docs/measurements/I3-02b-compare-report.md): faults in the comparison report on PostgreSQL.
// Each must fail compare.pg.mjs.

export default {
  id: "I3-02b",
  record: "docs/measurements/I3-02b-compare-report.md",
  stages: [
    { name: "compare.pg", argv: ["node", "packages/plan-kysely/test/run-postgres.mjs", "--run", "packages/plan-kysely/test/compare.pg.mjs"] },
  ],
  faults: [
    {
      name: "REPEATABLE READでなくREAD COMMITTEDにする",
      edits: [
        { file: "packages/plan-kysely/test/pg-compare.mjs", find: ".setIsolationLevel('repeatable read')", replace: ".setIsolationLevel('read committed')" },
      ],
    },
    {
      name: "READ ONLYにしない",
      edits: [
        { file: "packages/plan-kysely/test/pg-compare.mjs", find: ".setAccessMode('read only')", replace: "" },
      ],
    },
    {
      name: "既存ホストの判定をsavepointで囲まない",
      edits: [
        { file: "packages/plan-kysely/test/pg-compare.mjs", find: "      await sql`savepoint host_check`.execute(t);\n      try {\n        h = await host.check(t, { principal, action, row });\n      } catch {\n        await sql`rollback to savepoint host_check`.execute(t);\n        h = 'error';\n      }\n      await sql`release savepoint host_check`.execute(t);", replace: "      try {\n        h = await host.check(t, { principal, action, row });\n      } catch {\n        h = 'error';\n      }" },
      ],
    },
    {
      name: "未知の既存ホストの結果をdenyと数える",
      edits: [
        { file: "packages/plan-kysely/test/pg-compare.mjs", find: "if (h !== 'allow' && h !== 'deny') h = 'error';", replace: "if (h !== 'allow' && h !== 'deny') h = 'deny';" },
      ],
    },
    {
      name: "fieldの集合を比べない",
      edits: [
        { file: "packages/plan-kysely/test/pg-compare.mjs", find: "if (accesskitOnly.length > 0 || hostOnly.length > 0) {\n          const key", replace: "if (false) {\n          const key" },
      ],
    },
    {
      name: "planの形をその句で評価しない",
      edits: [
        { file: "packages/plan-kysely/test/pg-compare.mjs", find: "(await sql`select id from tickets where ${w.where}`.execute(t))", replace: "(await sql`select id from tickets where tenant_id = ${tenantId}`.execute(t))" },
      ],
    },
    {
      name: "既存ホストの一覧の形を片方向だけ比べる",
      edits: [
        { file: "packages/plan-kysely/test/pg-compare.mjs", find: "hostRowOnly: bounded([...hostAllow].filter((id) => !hostIds.has(id)), maxIds),", replace: "hostRowOnly: bounded([], maxIds)," },
      ],
    },
    {
      name: "policyのepochを確かめない",
      edits: [
        { file: "packages/plan-kysely/test/pg-compare.mjs", find: "if (!principal.accessEpoch.startsWith(`t${policyEpoch}.`)) return { status: 'policy_changed' };", replace: "" },
      ],
    },
    {
      name: "IDの一覧に上限を付けない",
      edits: [
        { file: "packages/plan-kysely/test/pg-compare.mjs", find: "return { ids: all.slice(0, max), truncated: all.length > max };", replace: "return { ids: all, truncated: false };" },
      ],
    },
    {
      name: "件数を上限つきの一覧から数える",
      edits: [
        { file: "packages/plan-kysely/test/pg-compare.mjs", find: "counts: { both: both.length, accesskitOnly: accesskitOnly.length, hostOnly: hostOnly.length },", replace: "counts: { both: both.length, accesskitOnly: Math.min(accesskitOnly.length, maxIds), hostOnly: Math.min(hostOnly.length, maxIds) }," },
      ],
    },
    {
      name: "行の文からtenantの条件を外す",
      edits: [
        { file: "packages/plan-kysely/test/pg-compare.mjs", find: "from tickets where tenant_id = ${tenantId} order by id collate", replace: "from tickets order by id collate" },
      ],
    },
  ],
};
