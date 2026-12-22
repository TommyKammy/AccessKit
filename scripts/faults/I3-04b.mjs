// I3-04b (docs/measurements/I3-04b-list.md): faults in the list page and the confirmation promoted to
// the product (packages/plan-kysely/src/list.ts, ADR-055 P2). The faults of the confirmation's
// comparisons and of the page's checks moved here from their earlier lists are in I3-03c, I3-03a and
// I3-02a (retargeted to the same file); these are the rest. The sources are TypeScript: the first
// stage builds them, and `after` builds the restored sources again so dist does not keep the last
// fault. Each must fail the DB-free tests (list.test.mjs), the PostgreSQL list tests (list.pg.mjs) or
// the dual list (shadow.pg.mjs).

const SRC = "packages/plan-kysely/src/list.ts";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/plan-kysely"] };
const pg = (file) => ({ name: file.replace(/\.mjs$/, ""), argv: ["node", "packages/plan-kysely/test/run-postgres.mjs", "--run", `packages/plan-kysely/test/${file}`] });

export default {
  id: "I3-04b",
  record: "docs/measurements/I3-04b-list.md",
  stages: [
    build,
    { name: "list.test", argv: ["node", "--test", "packages/plan-kysely/test/list.test.mjs"] },
    pg("list.pg.mjs"),
    pg("shadow.pg.mjs"),
  ],
  after: [build],
  faults: [
    { name: "許可されない行を拒否せずに飛ばす", edits: [{ file: SRC, find: "if (d.outcome !== 'allow') return { status: 'unavailable', reason: 'row_refused' };", replace: "if (d.outcome !== 'allow') continue;" }] },
    { name: "既存ホストのfieldを重ねない", edits: [{ file: SRC, find: "const fields = hostReadFields === undefined ? d.fields : d.fields.filter((f) => hostReadFields(principal, row).includes(f));", replace: "const fields = d.fields;" }] },
    { name: "itemを表にあるfieldに限らない", edits: [{ file: SRC, find: "Object.fromEntries(fields.filter((f) => Object.hasOwn(fieldColumns, f)).map(", replace: "Object.fromEntries(fields.map(" }] },
    { name: "変化の後にやり直さない", edits: [{ file: SRC, find: "if (attempt === 0) continue;", replace: "if (attempt < 0) continue;" }] },
    {
      // The loop's bound alone is equivalent: whether to try again is `attempt === 0`.
      name: "2回より多くやり直す",
      edits: [
        { file: SRC, find: "for (let attempt = 0; attempt < 2; attempt++) {", replace: "for (let attempt = 0; attempt < 3; attempt++) {" },
        { file: SRC, find: "if (attempt === 0) continue;", replace: "if (attempt <= 1) continue;" },
      ],
    },
    { name: "1行多く読まない", edits: [{ file: SRC, find: "filters: pageFilters, limit: limit + 1,", replace: "filters: pageFilters, limit,"}] },
    { name: "cursorの位置をページの最初の行にする", edits: [{ file: SRC, find: "position: decided[limit - 1]!.id,", replace: "position: decided[0]!.id," }] },
    { name: "表の名前を確かめない", edits: [{ file: SRC, find: "if (typeof table !== 'string' || !COLUMN.test(table)) return 'table_name';", replace: "if (typeof table !== 'string') return 'table_name';" }] },
    { name: "列の名前を確かめない", edits: [{ file: SRC, find: "if (!columns.every((c) => typeof c === 'string' && COLUMN.test(c))) return 'column_name';", replace: "if (!columns.every((c) => typeof c === 'string')) return 'column_name';" }] },
    { name: "filterの値の型を確かめない", edits: [{ file: SRC, find: "!Object.hasOwn(allowed, f?.name) || !scalar(f.value)", replace: "!Object.hasOwn(allowed, f?.name)" }] },
    { name: "tenantのsettingの名前を使わない", edits: [{ file: SRC, find: "withAuthzContext(trx, { [tenantSetting]: tenantId },", replace: "withAuthzContext(trx, { 'accesskit.tenant_id': tenantId }," }] },
    { name: "行の確認で表のtenantを条件にしない", edits: [{ file: SRC, find: "where ${sql.ref(mapping.tenantColumn)} = ${tenantId} and ${sql.ref(mapping.idColumn)}", replace: "where ${sql.ref(mapping.idColumn)}" }] },
    { name: "epochの確認でホストのpolicyHoldsを使わない", edits: [{ file: SRC, find: "  const holds = principals.policyHolds ?? policyHolds;\n  const latest", replace: "  const holds = policyHolds;\n  const latest" }] },
    { name: "起動時の検査でversionとfieldの列を確かめない", edits: [{ file: SRC, find: "if (!present.has(c) && !problems.includes(`column_missing:${c}`)) problems.push(`column_missing:${c}`);", replace: "void c;" }] },
    { name: "起動時の検査でversion列の型を確かめない", edits: [{ file: SRC, find: "if (versionType !== undefined && !VERSION_TYPES.includes(versionType) && ", replace: "if (versionType === '' && " }] },
    { name: "起動時の検査でRLSを確かめない", edits: [{ file: SRC, find: "if (rls.status !== 'ok') problems.push(...rls.problems);", replace: "void rls;" }] },
  ],
};
