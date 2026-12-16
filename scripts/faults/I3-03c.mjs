// I3-03c (docs/measurements/I3-03c-recheck.md): faults in the shared confirmation. A fault here
// reaches every path that confirms through it; each must fail the PostgreSQL suite. Since I3-04b
// (ADR-055 P2) the confirmation is the product's src/list.ts: the faults edit the TypeScript source,
// the first stage builds it, and `after` builds the restored source again.

const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/plan-kysely"] };

export default {
  id: "I3-03c",
  record: "docs/measurements/I3-03c-recheck.md",
  stages: [
    build,
    { name: "test:postgres", argv: ["node", "packages/plan-kysely/test/run-postgres.mjs"] },
  ],
  after: [build],
  faults: [
    {
      name: "行の確認でversionを見ない",
      edits: [
        { file: "packages/plan-kysely/src/list.ts", find: "if (again === undefined || again[versionColumn] !== row.version) return true;", replace: "if (again === undefined) return true;" },
      ],
    },
    {
      name: "行の確認でfilterを見ない",
      edits: [
        { file: "packages/plan-kysely/src/list.ts", find: "return !filters.every((f) => attrs[f.attribute] === f.value);", replace: "return attrs === undefined;" },
      ],
    },
    {
      name: "消えた行を変わっていないとみなす",
      edits: [
        { file: "packages/plan-kysely/src/list.ts", find: "if (again === undefined || again[versionColumn] !== row.version) return true;", replace: "if (again === undefined) return false;\n    if (again[versionColumn] !== row.version) return true;" },
      ],
    },
    {
      name: "行を読み直さない",
      edits: [
        { file: "packages/plan-kysely/src/list.ts", find: "if (rows.length === 0) return false;", replace: "if (rows.length >= 0) return false;" },
      ],
    },
    {
      name: "epochの確認でepochを比べない",
      edits: [
        { file: "packages/plan-kysely/src/list.ts", find: "return latest !== undefined && latest.accessEpoch === accessEpoch ? 'held' : 'changed';", replace: "return latest !== undefined ? 'held' : 'changed';" },
      ],
    },
    {
      name: "主体が消えたらheldとする",
      edits: [
        { file: "packages/plan-kysely/src/list.ts", find: "return latest !== undefined && latest.accessEpoch === accessEpoch ? 'held' : 'changed';", replace: "return latest === undefined || latest.accessEpoch === accessEpoch ? 'held' : 'changed';" },
      ],
    },
    {
      name: "policy_changedを返さない",
      edits: [
        { file: "packages/plan-kysely/src/list.ts", find: "  if (latest !== undefined && policyEpoch !== undefined && !holds(latest, policyEpoch)) return 'policy_changed';\n", replace: "" },
      ],
    },
    {
      name: "policyのepochを確かめない",
      edits: [
        { file: "packages/plan-kysely/src/list.ts", find: "export const policyHolds = (snapshot: Pick<PrincipalSnapshot, 'accessEpoch'>, policyEpoch: number): boolean => snapshot.accessEpoch.startsWith(`t${policyEpoch}.`);", replace: "export const policyHolds = (snapshot: Pick<PrincipalSnapshot, 'accessEpoch'>, policyEpoch: number): boolean => snapshot !== undefined && policyEpoch > 0;" },
      ],
    },
  ],
};
