// I3-03a (docs/measurements/I3-03a-interleaving.md §3): faults in the paths the interleaving harness
// interrupts. Each must fail interleave.pg.mjs; one is equivalent (no answer changes).

const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/plan-kysely"] };

export default {
  id: "I3-03a",
  record: "docs/measurements/I3-03a-interleaving.md",
  stages: [
    build,
    { name: "interleave.pg", argv: ["node", "packages/plan-kysely/test/run-postgres.mjs", "--run", "packages/plan-kysely/test/interleave.pg.mjs"] },
  ],
  after: [build],
  faults: [
    {
      name: "一覧（batched）の行の確認を外す",
      edits: [
        { file: "packages/plan-kysely/src/list.ts", find: "const changed = await rowsChanged(t, resource, { tenantId, rows: decided, filters: pageFilters });", replace: "const changed = false;" },
      ],
    },
    {
      name: "一覧のepochの確認を外す",
      edits: [
        { file: "packages/plan-kysely/src/list.ts", find: "if (changed || epoch !== 'held') {", replace: "if (changed) {" },
      ],
    },
    {
      name: "一覧（per_row）のページの確認で変化を見ない",
      edits: [
        { file: "packages/plan-kysely/test/pg-list.mjs", find: "if (await rowsChanged(t, TICKET_RESOURCE, { tenantId, rows: [{ id, version: versions[i] }], filters: pageFilters })) changed = true;", replace: "await rowsChanged(t, TICKET_RESOURCE, { tenantId, rows: [{ id, version: versions[i] }], filters: pageFilters });" },
      ],
    },
    {
      name: "一覧（per_row）の確認を2つとも外す（行の読み直しの文ごと）",
      edits: [
        { file: "packages/plan-kysely/test/pg-list.mjs", find: "        if (await rowsChanged(t, TICKET_RESOURCE, { tenantId, rows: [row] })) return { status: 'unavailable', reason: 'row_refused' };\n", replace: "" },
        { file: "packages/plan-kysely/test/pg-list.mjs", find: "for (const [i, { id }] of pageRows.entries()) {", replace: "for (const [i, { id }] of [].entries()) {" },
      ],
    },
    {
      name: "一覧の始めのpolicyの確認を外す",
      equivalent: "ページの後の確認も同じpolicyのepochを見て拒否するので、1つの変更の下では答えが変わらない",
      edits: [
        { file: "packages/plan-kysely/src/list.ts", find: "      if (!holds(principal, policyEpoch)) return { status: 'unavailable', reason: 'policy_changed' };\n", replace: "" },
      ],
    },
    {
      name: "一覧のpolicyの確認を2つとも外す",
      edits: [
        { file: "packages/plan-kysely/src/list.ts", find: "if (!holds(principal, policyEpoch)) return { status: 'unavailable', reason: 'policy_changed' };", replace: "void 0;" },
        { file: "packages/plan-kysely/src/list.ts", find: "const epoch = await epochConfirmed(t, principals, { tenantId, principalId, accessEpoch: plan.accessEpoch, policyEpoch });", replace: "const epoch = await epochConfirmed(t, principals, { tenantId, principalId, accessEpoch: plan.accessEpoch });" },
      ],
    },
    {
      name: "更新の主体・tenantのFOR SHAREを外す",
      edits: [
        { file: "packages/plan-kysely/test/pg-host.mjs", find: "where p.id = ${principalId} and t.tenant_id = ${tenantId} for share of p, t`", replace: "where p.id = ${principalId} and t.tenant_id = ${tenantId}`" },
      ],
    },
    {
      name: "更新のticketのFOR UPDATEを外す",
      edits: [
        { file: "packages/plan-kysely/test/pg-host.mjs", find: "where tenant_id = ${tenantId} and id = ${id} for update`", replace: "where tenant_id = ${tenantId} and id = ${id}`" },
      ],
    },
    {
      name: "更新のepochの比較を外す",
      edits: [
        { file: "packages/plan-kysely/test/pg-host.mjs", find: "if (principal === undefined || principal.accessEpoch !== accessEpoch) return { status: 'stale' };", replace: "if (principal === undefined) return { status: 'stale' };" },
      ],
    },
    {
      name: "更新のversionの比較を外す",
      edits: [
        { file: "packages/plan-kysely/test/pg-host.mjs", find: "if (before.version !== version || expectedVersion !== version) return { status: 'conflict' };", replace: "if (expectedVersion !== version) return { status: 'conflict' };" },
      ],
    },
    {
      name: "dualの読取りの確認を外す",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "if (changed || epoch !== 'held') {", replace: "if (false) {" },
      ],
    },
    {
      name: "dualの読取りの確認からversionを外す",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "if (changed || epoch !== 'held') {", replace: "if (epoch !== 'held') {" },
      ],
    },
    {
      name: "shadowの一覧でversionの違う行も比べる",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "at === undefined || at.version !== row.version ? undefined :", replace: "at === undefined ? undefined :" },
      ],
    },
  ],
};
