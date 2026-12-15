// I3-02a (docs/measurements/I3-02a-shadow-and-dual.md §6): faults in Shadow Evaluation and Dual
// Enforcement. Each must fail shadow.pg.mjs. The original script was lost with its scratch directory;
// these are written again from the record's table against the code as it is now (I3-03b).

export default {
  id: "I3-02a",
  record: "docs/measurements/I3-02a-shadow-and-dual.md",
  stages: [
    { name: "shadow.pg", argv: ["node", "packages/plan-kysely/test/run-postgres.mjs", "--run", "packages/plan-kysely/test/shadow.pg.mjs"] },
  ],
  faults: [
    {
      name: "shadowをORにする",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "  if (mode === 'off' || mode === 'shadow') return host === 'allow';", replace: "  if (mode === 'off') return host === 'allow';\n  if (mode === 'shadow') return accesskit === 'allow' || host === 'allow';" },
      ],
    },
    {
      name: "dualをORにする",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "  if (mode === 'dual') return accesskit === 'allow' && host === 'allow';", replace: "  if (mode === 'dual') return accesskit === 'allow' || host === 'allow';" },
      ],
    },
    {
      name: "dualの応答を既存ホストのfieldにする",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "item: project(row, mode === 'shadow' ? fields : ak.fields.filter((f) => fields.includes(f)))", replace: "item: project(row, fields)" },
      ],
    },
    {
      name: "savepointを外す（AccessKitの失敗したSQLがtransactionを中断させる）",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "  await sql`savepoint accesskit_shadow`.execute(t);\n  try {\n    const v = await fn();\n    await sql`release savepoint accesskit_shadow`.execute(t);\n    return v;\n  } catch {\n    await sql`rollback to savepoint accesskit_shadow`.execute(t);\n    return fallback;\n  }", replace: "  try {\n    return await fn();\n  } catch {\n    return fallback;\n  }" },
      ],
    },
    {
      name: "shadowでAccessKitのerrorを拒否にする",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "  if (mode === 'off' || mode === 'shadow') return host === 'allow';", replace: "  if (mode === 'off') return host === 'allow';\n  if (mode === 'shadow') return host === 'allow' && accesskit !== 'error';" },
      ],
    },
    {
      name: "fieldの差異を記録しない",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "    if (accesskitOnly.length > 0 || hostOnly.length > 0) return { accesskit, host, fields: { accesskitOnly, hostOnly } };\n", replace: "" },
      ],
    },
    {
      name: "記録に題を入れる",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "if (diff !== undefined) obs.record({ path: 'read', mode, resourceType: 'Ticket', resourceId: id, principalId, action: 'read', ...diff });", replace: "if (diff !== undefined) obs.record({ path: 'read', mode, resourceType: 'Ticket', resourceId: id, principalId, action: 'read', title: row.title, ...diff });" },
      ],
    },
    {
      name: "dualの読取りの確認（epoch）を外す",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "if (again?.version !== row.version || latest?.accessEpoch !== principal.accessEpoch) {", replace: "if (again?.version !== row.version) {" },
      ],
    },
    {
      name: "dualの一覧に既存ホストの条件を渡さない",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "hostReadFields, host: (principal) => hostListClause({ principal, action: 'read' }) });", replace: "hostReadFields });" },
      ],
    },
    {
      name: "dualの一覧のcursorを既存ホストの条件に束縛しない",
      edits: [
        { file: "packages/plan-kysely/test/pg-list.mjs", find: "const filterKey = JSON.stringify(filters.map((f) => [f.name, f.value])) + (host === undefined ? '' : '+host');", replace: "const filterKey = JSON.stringify(filters.map((f) => [f.name, f.value]));" },
      ],
    },
    {
      name: "既存ホストの一覧の条件から割当てを外す",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "    parts.push(sql`(owner_id = ${principal.id} or exists (select 1 from ticket_assignees a\n      where a.tenant_id = tickets.tenant_id and a.ticket_id = tickets.id and a.principal_id = ${principal.id}))`);", replace: "    parts.push(sql`owner_id = ${principal.id}`);" },
      ],
    },
    {
      name: "割当てのtriggerがepochを進めない",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "  `create trigger ticket_assignees_bump after insert or delete on ticket_assignees for each row execute function bump_principal()`,\n", replace: "" },
      ],
    },
    {
      name: "shadowの更新をAccessKitの判定に従わせる",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "      if (diff !== undefined) obs.record({ path: 'update', mode: 'shadow', resourceType: 'Ticket', resourceId: id, principalId, action: 'update', ...diff });\n    }", replace: "      if (diff !== undefined) obs.record({ path: 'update', mode: 'shadow', resourceType: 'Ticket', resourceId: id, principalId, action: 'update', ...diff });\n      if (ak.outcome !== 'allow') return { status: 'denied' };\n    }" },
      ],
    },
    {
      name: "dualの更新をORにする",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "return admits('dual', { accesskit: ak.outcome, host }) ? { allow: true, evidence: ak.evidence } : { allow: false };", replace: "return ak.outcome === 'allow' || host === 'allow' ? { allow: true, evidence: ak.evidence } : { allow: false };" },
      ],
    },
    {
      name: "形の違うAccessKitの結果をallowにする",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "  : { outcome: 'error', fields: [], planSelects: false });", replace: "  : { outcome: 'allow', fields: ['id', 'title', 'status'], planSelects: true });" },
      ],
    },
    {
      name: "shadowの更新でeventを書く",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "    return { status: 'committed', version: Number(r.rows[0].version) };", replace: "    await sql`insert into audit_outbox (event_id, tenant_id, event) values (${`shadow-${id}-${r.rows[0].version}`}, ${tenantId}, ${'{}'})`.execute(t);\n    return { status: 'committed', version: Number(r.rows[0].version) };" },
      ],
    },
    {
      name: "dualの読取りの確認で行のversionを見ない（PR #43のレビュー）",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "if (again?.version !== row.version || latest?.accessEpoch !== principal.accessEpoch) {", replace: "if (latest?.accessEpoch !== principal.accessEpoch) {" },
      ],
    },
    {
      name: "shadowの一覧で変わった行もplanと比べる（同）",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "at === undefined || at.version !== row.version ? undefined :", replace: "at === undefined ? undefined :" },
      ],
    },
    {
      name: "更新で変更するfieldがAccessKitのfieldに含まれるかを見ない（同）",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "const covering = (ak, changed) => (ak.outcome === 'allow' && !changed.every((f) => ak.fields.includes(f)) ? { ...ak, outcome: 'fields', evidence: undefined } : ak);", replace: "const covering = (ak) => ak;" },
      ],
    },
    {
      name: "dualの更新を既存ホストの結果だけにする",
      equivalent: "AccessKitが許さないときはevidenceがなく、updateTicketがevidenceのない許可を拒否するので、答えが変わらない",
      edits: [
        { file: "packages/plan-kysely/test/pg-shadow.mjs", find: "return admits('dual', { accesskit: ak.outcome, host }) ? { allow: true, evidence: ak.evidence } : { allow: false };", replace: "return host === 'allow' ? { allow: true, evidence: ak.evidence } : { allow: false };" },
      ],
    },
  ],
};
