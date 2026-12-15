// I3-02c (docs/measurements/I3-02c-shadow-latency.md): faults in the `off` mode (the host alone, the
// latency baseline). Each must fail shadow.pg.mjs. (The record's sixth fault, "off observed as shadow",
// hit code that was removed as dead after it went undetected.)

export default {
  id: "I3-02c",
  record: "docs/measurements/I3-02c-shadow-latency.md",
  stages: [
    { name: "shadow.pg", argv: ["node", "packages/plan-kysely/test/run-postgres.mjs", "--run", "packages/plan-kysely/test/shadow.pg.mjs"] },
  ],
  faults: [
    {
      name: "offの読取りでAccessKitを評価する",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "      if (mode === 'off') {\n        if (host !== 'allow') return { status: 'not_found' };", replace: "      if (mode === 'off_') {\n        if (host !== 'allow') return { status: 'not_found' };" },
      ],
    },
    {
      name: "offの一覧でAccessKitを評価する",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "    if (mode === 'off') return { status: 'ok', items", replace: "    if (mode === 'off_') return { status: 'ok', items" },
      ],
    },
    {
      name: "offの更新でAccessKitを評価する",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "    if (mode !== 'off') {\n      const ak = covering", replace: "    if (true) {\n      const ak = covering" },
      ],
    },
    {
      name: "admits('off')をdualと同じにする",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "  if (mode === 'off' || mode === 'shadow') return host === 'allow';", replace: "  if (mode === 'off') return accesskit === 'allow' && host === 'allow';\n  if (mode === 'shadow') return host === 'allow';" },
      ],
    },
    {
      name: "offの読取りで既存ホストのfieldを使わない",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "        return { status: 'ok', item: project(row, hostReadFields(principal, row)) };\n      }", replace: "        return { status: 'ok', item: project(row, ['id', 'title']) };\n      }" },
      ],
    },
  ],
};
