// RV-05 (docs/measurements/RV-05-list-version.md): faults in the fixes of DOC-17 R-07 and R-12 item 5 —
// a list row's NULL version reaches authorize as it is (row_refused), checkListResource lists a version
// column that allows NULL, and issueCursor refuses a policy revision below 1.

const LIST = "packages/plan-kysely/src/list.ts";
const CURSOR = "packages/plan-kysely/src/cursor.ts";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/plan-kysely"] };
const unit = { name: "list+cursor.test", argv: ["node", "--test", "packages/plan-kysely/test/list.test.mjs", "packages/plan-kysely/test/cursor.test.mjs"] };
const pg = { name: "list.pg", argv: ["node", "packages/plan-kysely/test/run-postgres.mjs", "--run", "packages/plan-kysely/test/list.pg.mjs"] };
const VERSION_OF = "const versionOf = (v: unknown): unknown => (typeof v === 'number' ? String(v) : v);";
const NULLABLE = "  if (versionType !== undefined && nullable.has(versionColumn)) problems.push(`column_nullable:${versionColumn}`);";

export default {
  id: "RV-05",
  record: "docs/measurements/RV-05-list-version.md",
  stages: [build, unit, pg],
  after: [build],
  faults: [
    { name: "versionをStringにする（直す前）", edits: [{ file: LIST, find: VERSION_OF, replace: "const versionOf = (v: unknown): unknown => String(v);" }] },
    { name: "ないversion（undefined）を文字列にする", edits: [{ file: LIST, find: VERSION_OF, replace: "const versionOf = (v: unknown): unknown => (typeof v === 'number' || v === undefined ? String(v) : v);" }] },
    { name: "数のversionを文字列にしない", edits: [{ file: LIST, find: VERSION_OF, replace: "const versionOf = (v: unknown): unknown => v;" }] },
    { name: "NULLを許すversion列を見ない", edits: [{ file: LIST, find: NULLABLE, replace: "" }] },
    { name: "is_nullableを読まない", edits: [{ file: LIST, find: "  const nullable = new Set(result.rows.filter((r) => r.is_nullable !== 'NO').map((r) => r.column_name));", replace: "  const nullable = new Set<string>();" }] },
    { name: "policyRevisionの0を許す（直す前）", edits: [{ file: CURSOR, find: "(r.policyRevision as number) < 1)", replace: "(r.policyRevision as number) < 0)" }] },
  ],
};
