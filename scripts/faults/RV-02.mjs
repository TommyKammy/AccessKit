// RV-02 (docs/measurements/RV-02-upstream-stale.md): faults in the fix of DOC-17 R-05 — facade
// readRoute plans an upstream read before the call, refreshes a stale principal first, and refuses
// whatever is still not ok (no refresh, nothing back, a throw, another shape, a refused principal).

const READ = "packages/facade/src/read.ts";
const build = { name: "build", argv: ["node", "node_modules/typescript/bin/tsc", "-b", "packages/facade"] };
const test = (name, ...files) => ({ name, argv: ["node", "--test", "--test-timeout=30000", ...files] });

export default {
  id: "RV-02",
  record: "docs/measurements/RV-02-upstream-stale.md",
  stages: [
    build,
    test("facade.test", "packages/facade/test/read.test.mjs"),
    test("host.test", "examples/reference-host/test/upstream.test.mjs"),
  ],
  after: [build],
  faults: [
    { name: "呼ぶ前の計画でSTALE_CONTEXTを素通しする", edits: [{ file: READ, find: "      if (plan.status !== 'ok') {\n        use = 'refused_before_call';", replace: "      if (plan.status !== 'ok' && !(plan.status === 'deny' && plan.reasonCode === 'STALE_CONTEXT')) {\n        use = 'refused_before_call';" }] },
    { name: "呼ぶ前に主体を更新しない", edits: [{ file: READ, find: "      if (first.status === 'deny' && first.reasonCode === 'STALE_CONTEXT') {", replace: "      if ((first.status as string) === 'never') {" }] },
    { name: "更新した主体をenforceReadに渡さない", edits: [{ file: READ, find: "      principal: subject.principal,\n      expectedAccessEpoch: subject.expectedAccessEpoch,", replace: "      principal: setup.principal,\n      expectedAccessEpoch: setup.expectedAccessEpoch," }] },
    { name: "更新の答えの形を確かめない", edits: [
      { file: READ, find: "  if (typeof principal !== 'object' || principal === null || typeof expectedAccessEpoch !== 'string') return undefined;\n", replace: "  if (typeof principal !== 'object' || principal === null) return undefined;\n" },
      { file: READ, find: "  return { principal: principal as PrincipalSnapshot, expectedAccessEpoch };", replace: "  return { principal: principal as PrincipalSnapshot, expectedAccessEpoch: expectedAccessEpoch as string };" },
    ] },
    { name: "更新が投げたら500にする", edits: [{ file: READ, find: "  try {\n    v = await f();\n  } catch {\n    return undefined;\n  }\n", replace: "  v = await f();\n" }] },
  ],
};
