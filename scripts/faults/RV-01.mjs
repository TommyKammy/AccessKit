// RV-01 (docs/measurements/RV-01-write-oracles.md): faults in the fixes of DOC-17 R-01 and R-02 —
// facade writeRoute's validation refusal and version_conflict/invalid answers asked of confirm, the
// node:http entry's same answers asked of disclosableNow, and the update transactions' order (the
// epoch, the row and the permission before the versions and the rules) on SQLite and PostgreSQL.

const WRITE = "packages/facade/src/write.ts";
const HOST = "examples/reference-host/src/host.mjs";
const TX = "examples/reference-host/src/write.mjs";
const PG = "packages/plan-kysely/test/pg-host.mjs";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/gateway", "packages/facade", "packages/plan-kysely"] };
const test = (name, ...files) => ({ name, argv: ["node", "--test", "--test-timeout=30000", ...files] });

export default {
  id: "RV-01",
  record: "docs/measurements/RV-01-write-oracles.md",
  stages: [
    build,
    test("facade.test", "packages/facade/test/write.test.mjs"),
    test("host.test", "examples/reference-host/test/gateway-write.test.mjs", "examples/reference-host/test/shadow.test.mjs", "examples/reference-host/test/write.test.mjs"),
    { name: "toctou.pg", argv: ["node", "packages/plan-kysely/test/run-postgres.mjs", "--run", "packages/plan-kysely/test/toctou.pg.mjs"] },
  ],
  after: [build],
  faults: [
    // facade writeRoute (R-01, R-02)
    { name: "validateの拒否でconfirmを聞かずに400にする", edits: [{ file: WRITE, find: "r.stage === 'validate' ? ((await stillStands(s, r.evidence, signal)) ? 400 : 404)", replace: "r.stage === 'validate' ? 400" }] },
    { name: "version_conflictとinvalidでconfirmを聞かない", edits: [{ file: WRITE, find: "          if (await stillStands(s, r.evidence, signal)) {\n            return why.reason", replace: "          if (true) {\n            return why.reason" }] },
    { name: "確かめられない衝突を決め直さずに404にする", edits: [{ file: WRITE, find: "          if (attempt === 1) continue;\n          return finish(s, 404, error(404, 'not_found'));", replace: "          return finish(s, 404, error(404, 'not_found'));" }] },
    { name: "2回目も確かめられない衝突を409にする", edits: [{ file: WRITE, find: "          if (attempt === 1) continue;\n          return finish(s, 404, error(404, 'not_found'));", replace: "          if (attempt === 1) continue;\n          return finish(s, 409, error(409, 'version_conflict'));" }] },
    // the node:http entry (Projects and the direct tickets)
    { name: "旧入口のvalidateの拒否をdisclosableNowなしで400にする", edits: [{ file: HOST, find: "const refused = r.stage === 'validate' ? ((await disclosableNow(resource, sessionCaller(token), tenantId, id, resource.writeAction, r.evidence?.decision, signal)) ? 400 : 404)", replace: "const refused = r.stage === 'validate' ? 400" }] },
    { name: "旧入口のconflictとinvalidをdisclosableNowなしで答える", edits: [{ file: HOST, find: "          if (await disclosableNow(resource, sessionCaller(token), tenantId, id, resource.writeAction, r.evidence?.decision, signal)) {\n            return tx === 'conflict'", replace: "          if (true) {\n            return tx === 'conflict'" }] },
    // the SQLite transaction (write.mjs)
    { name: "SQLite: expectedVersionを権限より先に比べる", edits: [{ file: TX, find: "      if (prior !== undefined) return prior.fingerprint === operation.fingerprint ? { status: 'duplicate', receipt: prior } : { status: 'operation_conflict' };\n", replace: "      if (prior !== undefined) return prior.fingerprint === operation.fingerprint ? { status: 'duplicate', receipt: prior } : { status: 'operation_conflict' };\n      if (expectedVersion !== version) return { status: 'conflict' };\n" }] },
    { name: "SQLite: 行のversionを権限より先に比べる", edits: [{ file: TX, find: "      if (before === undefined) return { status: 'denied' };\n", replace: "      if (before === undefined) return { status: 'denied' };\n      if (String(before.version) !== version) return { status: 'conflict' };\n" }] },
    { name: "SQLite: 行がなければconflictにする", edits: [{ file: TX, find: "      if (before === undefined) return { status: 'denied' };\n", replace: "      if (before === undefined) return { status: 'conflict' };\n" }] },
    { name: "SQLite: 規則を権限より先に確かめる", edits: [{ file: TX, find: "      // 3. The permission, on this snapshot and this row.\n      const decision = authorize(principal, before);", replace: "      { const pre = { ...before }; for (const f of fields) pre[writable[f]] = changes[f]; if (!rulesHold(pre)) return { status: 'invalid' }; }\n      // 3. The permission, on this snapshot and this row.\n      const decision = authorize(principal, before);" }] },
    { name: "SQLite: expectedVersionを比べない", edits: [{ file: TX, find: "if (String(before.version) !== version || expectedVersion !== version) return { status: 'conflict' };", replace: "if (String(before.version) !== version) return { status: 'conflict' };" }] },
    // the PostgreSQL transaction (pg-host.mjs)
    { name: "PostgreSQL: expectedVersionを権限より先に比べる", edits: [{ file: PG, find: "      if (prior !== undefined) return answerOf(prior, operation.fingerprint);\n      // 3. The epoch", replace: "      if (prior !== undefined) return answerOf(prior, operation.fingerprint);\n      if (expectedVersion !== version) return { status: 'conflict' };\n      // 3. The epoch" }] },
    { name: "PostgreSQL: 行のversionを権限より先に比べる", edits: [{ file: PG, find: "      if (before === undefined) return { status: 'denied' };\n", replace: "      if (before === undefined) return { status: 'denied' };\n      if (before.version !== version) return { status: 'conflict' };\n" }] },
    { name: "PostgreSQL: 行がなければconflictにする", edits: [{ file: PG, find: "      if (before === undefined) return { status: 'denied' };\n", replace: "      if (before === undefined) return { status: 'conflict' };\n" }] },
    { name: "PostgreSQL: 規則を権限より先に確かめる", edits: [{ file: PG, find: "      // 4. The permission, on this snapshot and this row.\n      const decision = await authorize(principal, before);", replace: "      { const pre = { ...before }; for (const f of fields) pre[TICKET_WRITABLE[f]] = changes[f]; if (!rulesHold(pre)) return { status: 'invalid' }; }\n      // 4. The permission, on this snapshot and this row.\n      const decision = await authorize(principal, before);" }] },
  ],
};
